/**
 * Recordings made in people's browsers and sent to the station in pieces.
 *
 *   node --test tests/test-takes.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

process.env.JWT_SECRET = 'test-secret';
const { generateCrewToken, generateRoomToken, verifyToken } = await import('../server/lib/auth.js');
const { createTakes } = await import('../server/lib/takes.js');
const { writeWav } = await import('../server/lib/speech.js');

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const dir = mkdtempSync(path.join(os.tmpdir(), 'openstudio-takes-test-'));
const limits = { pieceBytes: 200000, takeBytes: 300000, takesPerRoom: 8, guestTakes: 3, guestBytes: 300000, zips: 2, downloads: 10, stalledMs: 300, roomBytes: 600000, totalBytes: 2000000, keepMs: 60000 };
const now = Date.now();
let onStation = null;
const names = new Map(); // peerId -> name at the table
const [live, published, removed] = [new Set(), new Set(), []];
const episodes = { isPublished: async roomId => published.has(roomId), removeShow: async roomId => { if (!removed.includes(roomId)) removed.push(roomId); } };
const options = { dir, episodes, isLive: roomId => live.has(roomId), verifyToken, limits, clientIp: req => req.headers['x-test-ip'] || req.headers.authorization, isPriority: roomId => roomId === onStation, nameIn: (roomId, peerId) => names.get(peerId) };
const takes = createTakes(options);
const server = http.createServer((req, res) => {
  if (!takes.handle(req, res)) res.writeHead(404).end();
});
let base;

before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/api/takes`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function person(roomId, role = 'guest') {
  const peerId = randomUUID();
  return { peerId, headers: { Authorization: `Bearer ${generateRoomToken(peerId, roomId, role)}` } };
}

function send(who, roomId, takeId, offset, body, extra = {}) {
  const query = new URLSearchParams({ offset, type: 'audio/webm;codecs=opus', startedAt: now, name: 'Nora', ...extra });
  return fetch(`${base}/${roomId}/${takeId}?${query}`, { method: 'PUT', headers: who.headers, body });
}

test('pieces are joined in order, and a repeated piece says where to resume', async () => {
  const roomId = randomUUID();
  const takeId = randomUUID();
  const nora = person(roomId);
  const host = person(roomId, 'host');
  assert.deepEqual(await (await send(nora, roomId, takeId, 0, 'abc')).json(), { size: 3 });

  const repeated = await send(nora, roomId, takeId, 0, 'abc');
  assert.equal(repeated.status, 409);
  assert.equal((await repeated.json()).size, 3);

  await send(nora, roomId, takeId, 3, 'def', { final: '1' });
  const [take] = (await (await fetch(`${base}/${roomId}`, { headers: host.headers })).json()).takes;
  assert.deepEqual([take.name, take.size, take.complete, take.peerId], ['Nora', 6, true, nora.peerId]);
  assert.equal(await (await fetch(`${base}/${roomId}/${takeId}`, { headers: host.headers })).text(), 'abcdef');
});

test('an answer of the AI voice is a take of its own, which nobody can send or crowd out', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
  const roomId = randomUUID();
  const host = person(roomId, 'host');
  const wav = path.join(dir, 'answer.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.2:r=24000', '-ac', '1', wav]);
  assert.equal((await send(host, roomId, randomUUID(), 0, 'RIFF', { type: 'audio/wav' })).status, 400, 'only the station makes these');
  for (let i = 0; i < limits.takesPerRoom; i++) {
    await takes.keepVoice(roomId, { peerId: 'ai-1', name: 'Ava', startedAt: now + 1000 * i, wav: readFileSync(wav) });
  }
  await assert.rejects(takes.keepVoice(roomId, { peerId: 'ai-1', name: 'Ava', startedAt: now, wav: readFileSync(wav) }), /too many/);
  assert.equal((await send(person(roomId), roomId, randomUUID(), 0, 'abc')).status, 200, 'people still have their places');
  const take = (await takes.list(roomId)).find(({ role }) => role === 'ai');
  assert.deepEqual([take.role, take.kind, take.mimeType, take.complete], ['ai', 'voice', 'audio/wav', true]);
  const zip = path.join(dir, 'voice.zip');
  writeFileSync(zip, Buffer.from(await (await fetch(`${base}/${roomId}/tracks.zip`, { headers: host.headers })).arrayBuffer()));
  assert.match(execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }), /Ava - AI voice\.flac/);
});

test('answers of AI voices use the space of whoever let them sit down, and are remembered without it', async () => {
  const small = mkdtempSync(path.join(os.tmpdir(), 'openstudio-takes-test-'));
  const store = createTakes({ ...options, dir: small, limits: { ...limits, totalBytes: 40000 } });
  const wav = writeWav({ pcm: Buffer.alloc(8000), rate: 8000, channels: 1 }); // half a second
  const keep = (roomId, address, startedAt = now, peerId = 'ai-1') => store.keepVoice(roomId, { peerId, name: 'Ava', address, startedAt, wav });
  const rooms = [randomUUID(), randomUUID(), randomUUID()];
  await keep(rooms[0], 'x');
  await assert.rejects(keep(rooms[1], 'x'), /no room/, 'a quarter for each address');
  await keep(rooms[2], 'y');

  assert.deepEqual(await store.list(rooms[1]), []);
  assert.deepEqual(await store.voices(rooms[1]), [{ peerId: 'ai-1', name: 'Ava', start: now, end: now + 500 }]);
  await assert.rejects(keep(rooms[1], 'x', now + 9000));
  await assert.rejects(keep(rooms[1], 'x', now + 9000, 'ai-2'));
  assert.deepEqual((await store.voices(rooms[1])).map(({ peerId, start, end }) => [peerId, start - now, end - now]), [['ai-1', 0, 9500], ['ai-2', 9000, 9500]]);
  assert.deepEqual(await store.voices(randomUUID()), []);
  await store.close();
  rmSync(small, { recursive: true, force: true });
});

test('a recording has the name that its owner has at the table', async () => {
  const roomId = randomUUID();
  const [guest, gone] = [person(roomId), person(roomId)];
  names.set(guest.peerId, 'Ava 2');
  await send(guest, roomId, randomUUID(), 0, 'abc', { name: 'Ava' });
  await send(gone, roomId, randomUUID(), 0, 'abc', { name: 'Nora' });
  assert.deepEqual((await takes.list(roomId)).map(({ name }) => name).sort(), ['Ava 2', 'Nora']);
});

test('two copies of the same piece at once are stored once', async () => {
  const roomId = randomUUID();
  const takeId = randomUUID();
  const nora = person(roomId);
  const results = await Promise.all([1, 2, 3].map(() => send(nora, roomId, takeId, 0, 'abc')));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409, 409]);
});

test('nobody reaches recordings that are not theirs', async () => {
  const roomId = randomUUID();
  const takeId = randomUUID();
  const nora = person(roomId);
  await send(nora, roomId, takeId, 0, 'abc');

  assert.equal((await send(person(roomId), roomId, takeId, 3, 'x')).status, 403, 'another guest adds to it');
  assert.equal((await fetch(`${base}/${roomId}`, { headers: nora.headers })).status, 403, 'a guest lists');
  assert.equal((await fetch(`${base}/${roomId}/${takeId}`, { headers: nora.headers })).status, 403, 'a guest downloads');
  const otherHost = person(randomUUID(), 'host');
  assert.equal((await fetch(`${base}/${roomId}`, { headers: otherHost.headers })).status, 403, 'another show\'s host');
  assert.equal((await fetch(`${base}/${roomId}`)).status, 401, 'no token');
  const crew = { Authorization: `Bearer ${generateCrewToken(roomId, randomUUID())}` };
  assert.equal((await fetch(`${base}/${roomId}`, { headers: crew })).status, 401, 'an outside agent');
  const host = person(roomId, 'host');
  assert.equal((await fetch(`${base}/${roomId}/..%2f..%2fsecret`, { headers: host.headers })).status, 404, 'a path trick');
});

test('only its host deletes a show, all of it, and late pieces do not bring it back', async () => {
  const [roomId, other] = [randomUUID(), randomUUID()];
  const [nora, ops, host] = [person(roomId), person(roomId, 'ops'), person(roomId, 'host')];
  const [late, kept] = [randomUUID(), randomUUID()];
  await send(nora, roomId, late, 0, 'abc');
  await send(host, roomId, randomUUID(), 0, 'mix', { kind: 'mix' });
  await takes.keepNotes(roomId, { id: 'x', segments: [], moments: [] });
  await send(person(other), other, kept, 0, 'abc');
  const remove = (who, room = roomId) => fetch(`${base}/${room}`, { method: 'DELETE', headers: who.headers });

  assert.equal((await remove(nora)).status, 403, 'a guest');
  assert.equal((await remove(ops)).status, 403, 'a co-host');
  assert.equal((await remove(person(other, 'host'))).status, 403, 'the host of another show');
  assert.equal((await fetch(`${base}/${roomId}`, { method: 'DELETE' })).status, 401, 'a stranger');
  live.add(roomId);
  assert.equal((await remove(host)).status, 409, 'while it runs');
  live.delete(roomId);
  published.add(roomId);
  assert.match((await (await remove(host)).json()).error, /published/);
  published.delete(roomId);
  assert.equal((await takes.list(roomId)).length, 2, 'nothing was deleted until now');

  assert.deepEqual(await (await remove(host)).json(), { deleted: true });
  assert.deepEqual(removed, [roomId], 'its episodes too');
  assert.deepEqual(readdirSync(path.join(dir, roomId)), ['deleted']);
  assert.equal((await send(nora, roomId, late, 3, 'def')).status, 410);
  assert.equal((await send(nora, roomId, randomUUID(), 0, 'abc')).status, 410);
  await takes.keepVoice(roomId, { peerId: 'ai-1', name: 'Ava', startedAt: now, wav: Buffer.alloc(100) });
  assert.deepEqual(readdirSync(path.join(dir, roomId)), ['deleted']);
  assert.equal((await remove(host)).status, 200, 'a second click');
  assert.equal((await takes.list(other)).length, 1, 'other shows stay');
});

test('sizes and numbers are limited, and a guest cannot pose as the mix', async () => {
  const roomId = randomUUID();
  const nora = person(roomId);
  const takeId = randomUUID();
  assert.equal((await send(nora, roomId, takeId, 0, Buffer.alloc(limits.pieceBytes + 1))).status, 413);
  assert.equal((await send(nora, roomId, takeId, 0, Buffer.alloc(200000), { kind: 'mix' })).status, 200);
  assert.equal((await send(nora, roomId, takeId, 200000, Buffer.alloc(200000))).status, 413);
  assert.equal((await takes.list(roomId))[0].kind, 'voice');
  await send(nora, roomId, randomUUID(), 0, 'a');
  await send(nora, roomId, randomUUID(), 0, 'a');
  assert.equal((await send(nora, roomId, randomUUID(), 0, 'a')).status, 429);
  assert.equal((await send(person(roomId, 'host'), roomId, randomUUID(), 0, 'a')).status, 200, 'the host still can');
  for (const startedAt of [1, now - 3600000, now + 3600000]) {
    assert.equal((await send(person(randomUUID()), randomUUID(), randomUUID(), 0, 'a', { startedAt })).status, 403);
    const room = randomUUID();
    assert.equal((await send(person(room), room, randomUUID(), 0, 'a', { startedAt })).status, 400, 'an impossible start time');
  }
  assert.equal((await send(nora, roomId, randomUUID(), 0, 'a', { type: 'text/html' })).status, 400);
});

test('old shows are deleted, recent ones are not', async () => {
  const roomId = randomUUID();
  await send(person(roomId), roomId, randomUUID(), 0, 'abc');
  await takes.sweep(Date.now());
  assert.equal((await takes.list(roomId)).length, 1);
  await takes.sweep(Date.now() + 120000);
  assert.equal((await takes.list(roomId)).length, 0);
});

test('tracks come out lined up', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
  const roomId = randomUUID();
  const host = person(roomId, 'host');
  const work = mkdtempSync(path.join(os.tmpdir(), 'openstudio-align-'));
  try {
    const source = path.join(work, 'tone.webm');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=700:duration=1', '-c:a', 'libopus', source]);
    const audio = readFileSync(source);
    await send(host, roomId, randomUUID(), 0, audio, { startedAt: now - 5000, name: 'Harry', final: '1' });
    await send(person(roomId), roomId, randomUUID(), 0, audio, { startedAt: now - 3500, name: 'Nora/../x', final: '1' });

    const response = await fetch(`${base}/${roomId}/tracks.zip`, { headers: host.headers });
    assert.equal(response.status, 200);
    writeFileSync(path.join(work, 'tracks.zip'), Buffer.from(await response.arrayBuffer()));
    execFileSync('unzip', ['-q', 'tracks.zip', '-d', 'out'], { cwd: work });
    const files = readdirSync(path.join(work, 'out')).sort();
    assert.deepEqual(files, ['01 Harry.flac', '02 Nora_x.flac']);

    // Nora came in 1.5 s later, so that track opens with 1.5 s of silence
    const { stderr } = spawnSync('ffmpeg', [
      '-i', path.join(work, 'out', files[1]), '-af', 'silencedetect=noise=-50dB:d=0.5', '-f', 'null', '-'
    ], { encoding: 'utf8' });
    const heard = Number(/silence_end: ([\d.]+)/.exec(stderr)[1]);
    assert.ok(Math.abs(heard - 1.5) < 0.03, `voice starts at ${heard} s`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('a damaged take does not cost the host the others', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
  const roomId = randomUUID();
  const host = person(roomId, 'host');
  const work = mkdtempSync(path.join(os.tmpdir(), 'openstudio-damaged-'));
  try {
    const source = path.join(work, 'tone.webm');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=700:duration=1', '-c:a', 'libopus', source]);
    await send(host, roomId, randomUUID(), 0, readFileSync(source), { name: 'Harry', final: '1' });
    await send(person(roomId), roomId, randomUUID(), 0, 'not audio at all', { final: '1' });
    const response = await fetch(`${base}/${roomId}/tracks.zip`, { headers: host.headers });
    assert.equal(response.status, 200);
    writeFileSync(path.join(work, 'tracks.zip'), Buffer.from(await response.arrayBuffer()));
    const names = execFileSync('unzip', ['-Z1', 'tracks.zip'], { cwd: work, encoding: 'utf8' }).trim().split('\n').sort();
    assert.equal(names.length, 2);
    assert.ok(names.some(name => name.endsWith('Harry.flac')));
    assert.ok(names.some(name => /^damaged\/.*Nora\.webm$/.test(name)));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('guests cannot use up the room that the host needs', async () => {
  const roomId = randomUUID();
  const [nora, mark, host] = [person(roomId), person(roomId), person(roomId, 'host')];
  const piece = Buffer.alloc(150000);
  assert.equal((await send(nora, roomId, randomUUID(), 0, piece)).status, 200);
  assert.equal((await send(nora, roomId, randomUUID(), 0, piece)).status, 200);
  assert.equal((await send(nora, roomId, randomUUID(), 0, 'a')).status, 507, 'one guest');
  assert.equal((await send(mark, roomId, randomUUID(), 0, piece)).status, 200);
  assert.equal((await send(mark, roomId, randomUUID(), 0, 'a')).status, 507, 'all guests together');
  assert.equal((await send(host, roomId, randomUUID(), 0, piece)).status, 200, 'the host');
  assert.equal((await send(host, roomId, randomUUID(), 0, 'a')).status, 507, 'one show');
});

test('strangers cannot fill the station, and its own show always has room', async () => {
  const fill = async (address, count) => (await Promise.all(Array.from({ length: count }, async () => {
    const roomId = randomUUID();
    const host = person(roomId, 'host');
    host.headers['x-test-ip'] = address;
    return (await send(host, roomId, randomUUID(), 0, Buffer.alloc(150000))).status;
  }))).filter(status => status === 200).length;
  const show = randomUUID();
  const host = person(show, 'host');
  const takeId = randomUUID();
  onStation = show;
  await send(host, show, takeId, 0, 'a');
  onStation = null; // it has ended; its last pieces are still on their way

  assert.equal(await fill('one', 8), 3, 'one address gets a quarter, also with many uploads at once');
  for (const address of ['two', 'three', 'four']) await fill(address, 8);
  assert.equal(await fill('five', 1), 0, 'all strangers together get three quarters');
  assert.equal((await send(host, show, takeId, 1, Buffer.alloc(150000))).status, 200);
});

test('a cancelled download leaves nothing behind', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
  onStation = randomUUID();
  const roomId = onStation;
  const host = person(roomId, 'host');
  const work = mkdtempSync(path.join(os.tmpdir(), 'openstudio-cancel-'));
  const left = () => readdirSync(path.join(dir, '.work'));
  try {
    const source = path.join(work, 'noise.webm');
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=duration=60:sample_rate=48000', '-ac', '2', '-c:a', 'libopus', '-b:a', '16k', source]);
    await send(host, roomId, randomUUID(), 0, readFileSync(source), { final: '1' });
    // During the transfer: read a little, then go
    await new Promise((resolve, reject) => {
      const request = http.get(`${base}/${roomId}/tracks.zip`, { headers: host.headers }, (response) => {
        assert.equal(response.statusCode, 200);
        response.once('data', () => { request.destroy(); resolve(); });
      }).on('error', reject);
    });
    for (let i = 0; i < 40 && left().length; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(left(), []);

    // Many at once: only the last request is served
    const statuses = await Promise.all(Array.from({ length: 6 }, async () => {
      const response = await fetch(`${base}/${roomId}/tracks.zip`, { headers: host.headers });
      await response.arrayBuffer().catch(() => {});
      return response.status;
    }));
    assert.equal(statuses.filter(status => status === 200).length, 1, statuses.join());

    // Someone who stops reading does not keep others waiting
    const stalled = await new Promise((resolve, reject) => {
      http.get(`${base}/${roomId}/tracks.zip`, { headers: { ...host.headers, 'x-test-ip': 'slow' } }, resolve).on('error', reject);
    });
    stalled.on('error', () => {}); // never read
    await new Promise(resolve => setTimeout(resolve, 900));
    assert.deepEqual(left(), []);

    // Closing the station in the middle
    const interrupted = fetch(`${base}/${roomId}/tracks.zip`, { headers: host.headers }).then(r => r.status, () => 0);
    await new Promise(resolve => setTimeout(resolve, 30));
    await takes.close();
    assert.notEqual(await interrupted, 200);
    assert.deepEqual(left(), []);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

/** A station of its own, because the tests above have filled theirs. */
async function emptyStation(changed = {}) {
  const folder = mkdtempSync(path.join(os.tmpdir(), 'openstudio-takes-test-'));
  const store = createTakes({ ...options, dir: folder, limits: { ...limits, takeBytes: 9e6, roomBytes: 9e6, pieceBytes: 9e6, totalBytes: 4e7, ...changed } });
  const own = http.createServer((req, res) => store.handle(req, res));
  await new Promise(resolve => own.listen(0, '127.0.0.1', resolve));
  const at = `http://127.0.0.1:${own.address().port}/api/takes`;
  return {
    folder,
    address: (roomId, takeId = randomUUID(), startedAt = now) => `${at}/${roomId}/${takeId}?${new URLSearchParams({ offset: 0, type: 'audio/webm', startedAt })}`,
    zip: (roomId, { headers }) => fetch(`${at}/${roomId}/tracks.zip`, { headers }),
    async close() {
      await store.close();
      own.closeAllConnections?.();
      own.close();
      rmSync(folder, { recursive: true, force: true });
    }
  };
}

test('an upload that is really a list of other files is not followed', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
  const station = await emptyStation();
  const roomId = randomUUID();
  const host = person(roomId, 'host');
  const tone = path.join(station.folder, 'tone.webm');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1', '-c:a', 'libopus', tone]);
  const real = randomUUID();
  const put = (address, body) => fetch(address, { method: 'PUT', headers: host.headers, body });
  assert.equal((await put(station.address(roomId, real), readFileSync(tone))).status, 200);
  const list = `ffconcat version 1.0\n${`file ${real}.webm\n`.repeat(20)}`;
  assert.equal((await put(station.address(roomId, randomUUID(), now + 1), list)).status, 200);
  const zip = path.join(station.folder, 'list.zip');
  writeFileSync(zip, Buffer.from(await (await station.zip(roomId, host)).arrayBuffer()));
  const names = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n');
  assert.equal(names.length, 2);
  assert.equal(names.filter(name => name.startsWith('damaged/')).length, 1, 'the list is handed over as it came');
  await station.close();
});

test('a small upload that unpacks to something enormous is stopped', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
  const station = await emptyStation({ zipBytes: 3e6, watchMs: 20 });
  const roomId = randomUUID();
  const host = person(roomId, 'host');
  const noise = path.join(station.folder, 'noise.webm');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=300:r=48000', '-c:a', 'libopus', '-b:a', '6k', noise]);
  assert.equal((await fetch(station.address(roomId), { method: 'PUT', headers: host.headers, body: readFileSync(noise) })).status, 200);
  assert.equal((await station.zip(roomId, host)).status, 507);
  assert.deepEqual(readdirSync(path.join(station.folder, '.work')), []);
  await station.close();
});

test('one address cannot fill the memory with uploads that never end', async () => {
  const station = await emptyStation();
  const roomId = randomUUID();
  const nora = person(roomId, 'host');
  const open = [];
  const start = () => new Promise((resolve) => {
    const req = http.request(station.address(roomId), { method: 'PUT', headers: { ...nora.headers, 'x-test-ip': 'greedy', 'Content-Length': 1000 } });
    req.on('response', ({ statusCode }) => resolve(statusCode)).on('error', () => {});
    req.write('abc');
    open.push(req);
    setTimeout(resolve, 300, 'waiting');
  });
  const answers = await Promise.all(Array.from({ length: 15 }, start));
  assert.deepEqual([answers.filter(a => a === 'waiting').length, answers.filter(a => a === 503).length], [12, 3]);
  assert.equal((await fetch(station.address(roomId), { method: 'PUT', headers: nora.headers, body: 'abc' })).status, 200, 'others can still send');
  for (const req of open) req.destroy();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await start(), 'waiting', 'and the places are free again');
  open.at(-1).destroy();
  await station.close();
});
