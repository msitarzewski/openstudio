/**
 * A whole show in real browsers, judged by what reaches people's ears.
 *
 * Five people each speak in one pure tone. A correct studio lets everyone hear
 * each other person exactly once, and never themselves.
 *
 *   node --test tests/test-studio.mjs
 *   CDP_URL=http://127.0.0.1:9222 node --test tests/test-studio.mjs    in a browser that is already open
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { startLab } from './lab/serve.mjs';

const CAST = [['Harry', 440], ['Nora', 700], ['Mark', 1000], ['Paige', 1500], ['Jan', 2200]];
const TONES = CAST.map(([, hz]) => hz);
const root = path.resolve(import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname), '..');
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'openstudio-test-'));

let studio;
let studioPort;
let lab;
let browser;
let context;
let url;
const tabs = {};

const freePort = () => new Promise((resolve) => {
  const probe = net.createServer().listen(0, () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function until(what, check, timeout = 20000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await check();
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

async function openTab(name, hz, room = '') {
  const page = await context.newPage();
  await page.goto(`${url}/lab/bare?tone=${hz}&name=${name}${room && `#${room}`}`);
  await page.waitForFunction(() => window.studio?.state.server === 'ready');
  await page.click('#go');
  tabs[name] = page;
  return page;
}

const state = (name) => tabs[name].evaluate(() => JSON.parse(JSON.stringify(studio.state)));
const copies = (name) => tabs[name].evaluate(
  tones => Object.values(__lab.hear(tones)).map(({ copies }) => copies), TONES
);
const expected = (name, silent = []) => CAST.map(([other]) => (other === name || silent.includes(other) ? 0 : 1));

/** Waits, because fades and network buffers take a moment, then insists. */
async function assertHears(name, silent = []) {
  const want = expected(name, silent);
  await until(`${name} hears ${want}`, async () => `${await copies(name)}` === `${want}`)
    .catch(async () => assert.deepEqual(await copies(name), want, `what ${name} hears`));
}

async function startStudio() {
  studio = spawn(process.execPath, ['server/server.js'], {
    cwd: root, env: { ...process.env, PORT: studioPort, DATA_DIR: dataDir }, stdio: 'ignore'
  });
  await until('the studio to start', () => fetch(`http://localhost:${studioPort}/health`).then(r => r.ok, () => false));
}

before(async () => {
  studioPort = await freePort();
  await startStudio();
  lab = await startLab({ studioPort, labPort: 0 });
  url = `http://localhost:${lab.address().port}`;
  browser = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch();
  context = await browser.newContext();
  context.setDefaultTimeout(10000);
});

after(async () => {
  await context?.close();
  await browser?.close(); // only disconnects when it was already open
  lab?.closeAllConnections?.();
  lab?.close();
  studio?.kill();
  rmSync(dataDir, { recursive: true, force: true });
});

test('one click opens the studio, on air and recording', async () => {
  await openTab(...CAST[0]);
  await until('on air', async () => (await state('Harry')).onAir.status === 'live');
  assert.equal((await state('Harry')).recording.status, 'recording');
});

test('guests wait until the host brings them in', async () => {
  const room = (await state('Harry')).room.id;
  for (const [name, hz] of CAST.slice(1)) {
    await openTab(name, hz, room);
    await until(`${name} to wait`, async () => (await state(name)).phase === 'waiting');
  }
  await until('the host to see everyone', async () => (await state('Harry')).waiting.length === 4);
  await tabs.Jan.evaluate(() => studio.toggleMute());
  await tabs.Harry.evaluate(() => Promise.all(studio.state.waiting.map(guest => studio.admit(guest.peerId))));
});

test('someone who muted in the green room comes in muted', async () => {
  const seenByHost = async () => (await state('Harry')).people.find(p => p.name === 'Jan');
  await until('the host to see it', async () => (await seenByHost())?.mutedBy === 'self');
  assert.equal((await state('Jan')).me.muted, true);
  for (const [name] of CAST) await assertHears(name, ['Jan']);
  await tabs.Jan.evaluate(() => studio.toggleMute());
});

test('everyone hears everyone else once, and never themselves', async () => {
  for (const [name] of CAST) await assertHears(name);
});

test('muting and faders reach everyone', async () => {
  await tabs.Harry.evaluate(async () => {
    const id = name => studio.state.people.find(p => p.name === name).peerId;
    await studio.setPersonMuted(id('Nora'), true);
    await studio.setPersonGain(id('Mark'), 50);
  });
  await tabs.Paige.evaluate(() => studio.toggleMute());
  for (const [name] of CAST) await assertHears(name, ['Nora', 'Paige']);
  await until('Jan to see the fader', async () => (await state('Jan')).people.find(p => p.name === 'Mark').gain === 50);
  // She can add her own mute, but not take away the host's
  await tabs.Nora.evaluate(() => studio.toggleMute());
  await assert.rejects(tabs.Nora.evaluate(() => studio.toggleMute()), /host has muted you/);
});

test('a guest who reloads comes back to the same place', async () => {
  await until('part of his recording to be sent', async () => (await state('Mark')).upload?.sent > 0);
  // The connection fails, then the tab: the rest exists only in his browser.
  await tabs.Mark.route('**/api/takes/*/*', route => route.abort());
  await until('an unsent part', async () => {
    const { sent, total } = (await state('Mark')).upload;
    return total > sent + 100_000;
  });
  await tabs.Mark.reload();
  await tabs.Mark.unroute('**/api/takes/*/*');
  await tabs.Mark.waitForFunction(() => studio.state.server === 'ready');
  await tabs.Mark.click('#go');
  await until('Mark to be back', async () => (await state('Mark')).phase === 'studio');
  assert.equal((await state('Mark')).people.find(p => p.isSelf).gain, 50);
  await tabs.Harry.evaluate(() => Promise.all(studio.state.people
    .filter(p => p.name === 'Nora').map(p => studio.setPersonMuted(p.peerId, false))));
  await until('Nora to stay muted by her own choice', async () => (await state('Nora')).people.find(p => p.isSelf).mutedBy === 'self');
  assert.equal((await state('Nora')).me.muted, true);
  await tabs.Nora.evaluate(() => studio.toggleMute());
  await tabs.Paige.evaluate(() => studio.toggleMute());
  for (const [name] of CAST) await assertHears(name);
});

test('losing the station for a moment does not interrupt the conversation', async () => {
  await tabs.Jan.evaluate(() => studio.signaling.ws.close());
  await until('Jan to notice', async () => (await state('Jan')).server !== 'ready');
  await assertHears('Jan');
  await until('Jan to reconnect', async () => (await state('Jan')).server === 'ready');
  assert.equal((await state('Harry')).people.length, 5);
});

test('the show survives a restart of the station', async () => {
  const since = (await state('Harry')).recording.since;
  await tabs.Paige.evaluate(() => studio.toggleMute());
  studio.kill('SIGKILL');
  await until('everyone to notice', async () => (await Promise.all(CAST.map(([name]) => state(name)))).every(s => s.server === 'offline'));
  await startStudio();
  await until('everyone to be back', async () => (await Promise.all(CAST.map(([name]) => state(name))))
    .every(s => s.server === 'ready' && s.people.length === 5), 30000);
  await until('the host to see Paige is still muted', async () => (await state('Harry')).people.find(p => p.name === 'Paige').muted);
  for (const [name] of CAST) await assertHears(name, ['Paige']);
  await tabs.Paige.evaluate(() => studio.toggleMute());
  for (const [name] of CAST) await assertHears(name);
  await until('on air again', async () => (await state('Jan')).onAir.status === 'live');
  for (const [name] of CAST) assert.equal((await state(name)).recording.status, 'recording', name);
  assert.equal((await state('Jan')).recording.since, since, 'one recording, not two');
});

test('a reload brings back what was running, and nothing more', async () => {
  const page = await openTab('Solo', 3000);
  await until('on air', async () => (await state('Solo')).onAir.status === 'live');
  const reload = async () => {
    await page.reload();
    await page.waitForFunction(() => window.studio?.state.server === 'ready');
    await page.click('#go');
    await until('Solo to be back', async () => (await state('Solo')).phase === 'studio');
  };
  await page.evaluate(() => Promise.all([studio.goOffAir(), studio.stopRecording()]));
  await reload();
  await new Promise(resolve => setTimeout(resolve, 1000));
  const { onAir, recording } = await state('Solo');
  assert.deepEqual([onAir.status, recording.status === 'recording'], ['off', false]);
  await page.evaluate(() => studio.goOnAir());
  await until('on air again', async () => (await state('Solo')).onAir.status === 'live');
  await reload();
  await until('on air after a reload', async () => (await state('Solo')).onAir.status === 'live');
  await page.close();
});

test('nobody who expects a green room is heard without one', async () => {
  // A room made by hand, without a green room
  const trap = await context.newPage();
  await trap.goto(`${url}/lab/bare`);
  const room = await trap.evaluate((address) => new Promise((resolve) => {
    window.trap = new WebSocket(address);
    const send = (message) => window.trap.send(JSON.stringify(message));
    window.trap.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.type === 'registered') send({ type: 'create-or-join-room', roomId: null, role: 'host', name: 'Trap' });
      if (message.type === 'room-created') resolve(message.roomId);
    };
    window.trap.onopen = () => send({ type: 'register', peerId: crypto.randomUUID() });
  }), `ws://localhost:${studioPort}`);
  const page = await openTab('Vic', 3400, room);
  await until('Vic to be in', async () => (await state('Vic')).phase === 'studio');
  const { me, people } = await state('Vic');
  assert.deepEqual([me.muted, people.find(p => p.isSelf).mutedBy], [true, 'self']);
  await page.close();
  await trap.close();
});

test('strange requests do not bring the station down', async () => {
  const raw = (text) => new Promise((resolve) => {
    const socket = net.connect(studioPort, () => socket.write(text));
    socket.on('data', () => socket.destroy()).on('error', () => {}).on('close', resolve);
    socket.setTimeout(500, () => socket.destroy());
  });
  await raw('POST /api/export/clean HTTP/1.1\r\nHost: a b\r\n\r\n');
  await raw('GET /%E0%A4%A HTTP/1.1\r\nHost: x\r\n\r\n');
  await raw('GET //[ HTTP/1.1\r\nHost: [\r\n\r\n');
  await raw('POST /api/episodes HTTP/1.1\r\nHost: a b\r\nContent-Length: 1\r\n\r\nx');
  await raw('GET /podcast.xml HTTP/1.1\r\nHost: a"b\r\n\r\n');
  await raw('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n' +
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n\xff\xff\xff\xff');
  assert.equal(studio.exitCode, null);
  assert.ok((await fetch(`http://localhost:${studioPort}/health`)).ok);
});

test('the host puts the show on the station, with the right key only', async () => {
  const key = readFileSync(path.join(dataDir, 'station-key'), 'utf8').trim();
  const claim = (stationKey) => tabs.Harry.evaluate(k => studio.claimStation({ title: 'Talk hard', stationKey: k }), stationKey);
  await assert.rejects(claim('wrong'), /not the key/);
  await claim(key);
  const now = await (await fetch(`${url}/api/station/now`)).json();
  assert.deepEqual([now.mode, now.title, now.room], ['live', 'Talk hard', (await state('Harry')).room.id]);
});

test('a listener can hear the show', async () => {
  const room = (await state('Harry')).room.id;
  const page = await context.newPage();
  await page.goto(`${url}/listen.html?room=${room}`);
  await page.getByRole('button', { name: /play|listen/i }).click();
  await until('the host to see a listener', async () => (await state('Harry')).onAir.listeners === 1);
  await page.close();
});

test('ending the show leaves the host with every original', async () => {
  await tabs.Harry.evaluate(() => studio.leave());
  await until('guests to be told', async () => (await state('Nora')).error?.code === 'show-ended');
  const { recording } = await until('the originals', async () => {
    const now = await state('Harry');
    return now.recording.tracks.every(t => t.quality !== 'network') && now;
  });
  assert.deepEqual(recording.tracks.map(t => t.name).sort(), ['Full show', 'Harry', 'Jan', 'Mark', 'Nora', 'Paige']);
  const leftBehind = await tabs.Mark.evaluate(async () => [
    ...await studio.takes._getAll('takes'), ...await studio.takes._getAll('pieces')
  ].length);
  assert.equal(leftBehind, 0, 'everything Mark recorded was sent');
  assert.equal(recording.tracks.find(t => t.name === 'Mark').quality, 'zip', 'Mark reloaded, so there are two parts');
  for (const [name] of CAST) assert.deepEqual(await tabs[name].evaluate(() => __lab.errors), [], `${name} saw no errors`);
});

test('the host can come back to a past show', async () => {
  const page = tabs.Harry;
  await page.goto(`${url}/lab/bare?name=Harry`);
  await page.waitForFunction(() => window.studio?.state.server === 'ready');
  const downloads = await page.evaluate(async () => {
    const show = studio.state.pastShows.at(-1); // the first of the day; Solo had one later
    await studio.openPastShow(show.id);
    const saved = [];
    studio.recorder.downloadTrack = (blob, name) => saved.push([name, blob.size]);
    for (const { id, quality } of studio.state.recording.tracks) if (quality !== 'zip') await studio.downloadRecording(id);
    await studio.downloadRecording('all');
    return saved;
  });
  assert.deepEqual((await state('Harry')).recording.tracks.map(t => t.name).sort(), ['Full show', 'Harry', 'Jan', 'Mark', 'Nora', 'Paige']);
  assert.deepEqual(downloads.map(([name]) => name.replace(/-\d{4}.*(?=\.)/, '')).sort(),
    ['Full-show.webm', 'Harry.webm', 'Jan.webm', 'Nora.webm', 'Paige.webm', 'openstudio.zip']);
  assert.ok(downloads.every(([, size]) => size > 1000));
});

test('another browser sees nothing of these shows', async () => {
  const id = await tabs.Harry.evaluate(() => studio.state.pastShows.at(-1).id);
  const stranger = await browser.newContext();
  try {
    const page = await stranger.newPage();
    await page.goto(`${url}/lab/bare?name=Eve#${id}`); // even with the link that every guest had
    await page.waitForFunction(() => window.studio?.state.server === 'ready');
    assert.deepEqual(await page.evaluate(() => studio.state.pastShows), []);
    await assert.rejects(page.evaluate((room) => studio.openPastShow(room), id), /no longer kept/);
    assert.equal(await page.evaluate(async (room) => (await fetch(`/api/takes/${room}`)).status, id), 401);
  } finally {
    await stranger.close();
  }
});

test('the host deletes a show, and it is gone for everyone', async () => {
  const page = tabs.Harry;
  const { id, before } = await page.evaluate(() => ({ id: studio._show.roomId, before: studio.state.pastShows.length }));
  // A guest whose last part was never sent
  const leftOver = { takeId: '11111111-2222-4333-8444-555555555555', kind: 'voice', name: 'Harry', mimeType: 'audio/webm;codecs=opus', size: 3, final: true };
  await page.evaluate(async ({ take, room }) => {
    const { token } = studio._show;
    await studio.takes._put('takes', { ...take, roomId: room, token, startedAt: Date.now() });
    await studio.takes._put('pieces', { takeId: take.takeId, offset: 0, bytes: new Uint8Array(3).buffer });
    await studio.deleteShow();
  }, { take: leftOver, room: id });
  const now = await state('Harry');
  assert.equal(now.pastShows.length, before - 1);
  assert.ok(!now.pastShows.some(show => show.id === id));
  assert.deepEqual(now.recording.tracks, []);
  await page.evaluate(() => studio.takes.resume());
  await until('the unsent part to be dropped', () => page.evaluate(async () => !(await studio.takes._getAll('takes')).length && !(await studio.takes._getAll('pieces')).length));
  await page.reload();
  await page.waitForFunction(() => window.studio?.state.server === 'ready');
  assert.ok(!(await state('Harry')).pastShows.some(show => show.id === id), 'also after a reload');
});

test('a show without recordings can be deleted from the list', async () => {
  const page = tabs.Harry;
  await page.click('#go');
  await until('on air', async () => (await state('Harry')).onAir.status === 'live');
  await page.evaluate(() => studio.leave());
  const { id, status } = await page.evaluate(async () => {
    const [{ roomId, token }] = JSON.parse(localStorage.getItem('openstudio-shows'));
    const { status } = await fetch(`/api/takes/${roomId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    return { id: roomId, status };
  });
  assert.equal(status, 200);
  await page.reload();
  await page.waitForFunction(() => window.studio?.state.server === 'ready');
  await assert.rejects(page.evaluate((room) => studio.openPastShow(room), id), /no recordings/);
  await page.evaluate((room) => studio.deletePastShow(room), id);
  assert.ok(!(await state('Harry')).pastShows.some(show => show.id === id));
  assert.ok(!(await page.evaluate(() => localStorage.getItem('openstudio-shows'))).includes(id));
});
