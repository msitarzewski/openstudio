/**
 * Running a show, over real WebSockets: green room, shared mix, invites,
 * coming back after a dropped connection, going on air.
 *
 *   node --test tests/test-show.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { createRequire } from 'node:module';

process.env.JWT_SECRET = 'test-secret';
process.env.MAX_CONNECTIONS_PER_IP = '1000';
process.env.MAX_SHOWS_PER_HOUR = '1000';
// Stands in for Icecast, or for whoever got hold of its port
const icecast = http.createServer((req, res) => {
  if (req.url === '/live.opus') return res.writeHead(200, { 'Content-Type': 'audio/webm' }).end('sound');
  res.writeHead(200, { 'Content-Type': 'text/html' }).end('<script>alert(1)</script>');
});
await new Promise(resolve => icecast.listen(0, '127.0.0.1', resolve));
process.env.ICECAST_HOST = '127.0.0.1';
process.env.ICECAST_PORT = icecast.address().port;
process.env.DATA_DIR = mkdtempSync(path.join(os.tmpdir(), 'openstudio-show-test-'));
const { WebSocket } = createRequire(new URL('../server/package.json', import.meta.url))('ws');
const { verifyToken } = await import('../server/lib/auth.js');
const { createWebSocketServer, getClientIp, relay } = await import('../server/lib/websocket-server.js');
const { cleanName } = await import('../server/lib/show.js');
const { proxyIcecastListener } = await import('../server/lib/icecast-listener-proxy.js');

let server;
let wss;
let url;
const sockets = new Set();

before(async () => {
  server = http.createServer();
  wss = createWebSocketServer(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `ws://127.0.0.1:${server.address().port}`;
});

after(() => {
  for (const ws of sockets) ws.terminate();
  server.close();
  icecast.close();
  rmSync(process.env.DATA_DIR, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 100).unref();
});

// The smallest broadcast that counts as one
const webm = Buffer.from('1a45dfa380' + '18538067' + '01ffffffffffffff' + '1f43b675' + '01ffffffffffffff' + 'e78100', 'hex');

/** A browser tab, reduced to its messages. */
async function connect(peerId = randomUUID(), roomToken, address = url) {
  const ws = new WebSocket(address);
  sockets.add(ws);
  const inbox = [];
  const waiters = new Set();
  ws.on('message', (data) => {
    inbox.push(JSON.parse(data));
    for (const check of waiters) check();
  });
  await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
  const peer = {
    peerId,
    ws,
    send: (message) => ws.send(JSON.stringify(message)),
    /** Next unread message of this type; everything before it stays readable. */
    next: (type) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`No "${type}" arrived. Unread: ${inbox.map(m => m.type).join(', ')}`));
      }, 3000);
      const check = () => {
        const index = inbox.findIndex(m => m.type === type);
        if (index < 0) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(inbox.splice(index, 1)[0]);
      };
      waiters.add(check);
      check();
    }),
    /** Proves nothing of this type arrived, using a round trip instead of a delay. */
    async none(type) {
      ws.ping();
      await new Promise(resolve => ws.once('pong', resolve));
      assert.equal(inbox.find(m => m.type === type), undefined, `unexpected "${type}"`);
    }
  };
  peer.send({ type: 'register', peerId, roomToken });
  await peer.next('registered');
  return peer;
}

async function openStudio() {
  const host = await connect();
  host.send({ type: 'create-or-join-room', role: 'host', name: 'Harry', greenRoom: true, resumable: true });
  const { roomId, token } = await host.next('room-created');
  return { host, roomId, token };
}

function knock(guest, roomId, extra = {}) {
  guest.send({ type: 'create-or-join-room', roomId, name: 'Nora', resumable: true, ...extra });
}

async function admitGuest(host, roomId, name = 'Nora') {
  const guest = await connect();
  knock(guest, roomId, { name });
  await host.next('guest-waiting');
  host.send({ type: 'admit-guest', peerId: guest.peerId });
  const joined = await guest.next('room-joined');
  await host.next('peer-joined');
  return { guest, joined };
}

test('a guest waits in the green room until the host lets them in', async () => {
  const { host, roomId } = await openStudio();
  const guest = await connect();
  knock(guest, roomId);
  await guest.next('waiting');
  assert.equal((await host.next('guest-waiting')).name, 'Nora');
  await guest.none('room-joined');

  host.send({ type: 'admit-guest', peerId: guest.peerId });
  const { participants, role } = await guest.next('room-joined');
  assert.equal(role, 'guest');
  assert.deepEqual(participants.map(p => p.name).sort(), ['Harry', 'Nora']);
  assert.equal((await host.next('peer-joined')).name, 'Nora');
});

test('a declined guest is told, and a guest who gives up disappears', async () => {
  const { host, roomId } = await openStudio();
  const first = await connect();
  knock(first, roomId);
  await host.next('guest-waiting');
  host.send({ type: 'decline-guest', peerId: first.peerId });
  await first.next('declined');
  await host.next('guest-gone');

  const second = await connect();
  knock(second, roomId);
  await host.next('guest-waiting');
  second.ws.close();
  assert.equal((await host.next('guest-gone')).peerId, second.peerId);
});

test('arriving before the host does not create a room', async () => {
  const guest = await connect();
  knock(guest, randomUUID());
  assert.equal((await guest.next('error')).code, 'no-room');
});

test('a guest cannot claim to be the host', async () => {
  const { roomId } = await openStudio();
  const guest = await connect();
  knock(guest, roomId, { role: 'host' });
  await guest.next('waiting');
});

test('a co-host invite skips the green room, but only for its own room', async () => {
  const { host, roomId } = await openStudio();
  const other = await openStudio();
  host.send({ type: 'request-invite', inviteRole: 'ops' });
  const { inviteToken } = await host.next('invite-token');

  const intruder = await connect();
  knock(intruder, other.roomId, { inviteToken });
  assert.equal((await intruder.next('error')).code, 'bad-invite');

  const cohost = await connect();
  knock(cohost, roomId, { inviteToken });
  assert.equal((await cohost.next('room-joined')).role, 'ops');
});

test('only producers can run the show', async () => {
  const { host, roomId } = await openStudio();
  const { guest } = await admitGuest(host, roomId);
  for (const message of [
    { type: 'set-gain', peerId: host.peerId, gain: 0 },
    { type: 'remove-person', peerId: host.peerId },
    { type: 'start-stream', mimeType: 'audio/webm' },
    { type: 'end-show' },
    { type: 'request-crew-token' },
    { type: 'claim-station', title: 'Mine', stationKey: 'x' },
    { type: 'crew-cue-result', id: 'x', result: 'done' }
  ]) {
    guest.send(message);
    assert.equal((await guest.next('error')).code, 'not-allowed', message.type);
  }
  await host.none('mix');
});

test('mute and fader are shared, and a guest cannot undo the host\'s mute', async () => {
  const { host, roomId } = await openStudio();
  const { guest } = await admitGuest(host, roomId);
  host.send({ type: 'mute', from: host.peerId, peerId: guest.peerId, muted: true, authority: 'producer' });
  await guest.next('mute');
  host.send({ type: 'set-gain', peerId: guest.peerId, gain: 500 });
  assert.equal((await guest.next('mix')).gain, 200);

  guest.send({ type: 'mute', from: guest.peerId, peerId: guest.peerId, muted: false, authority: 'self' });
  assert.equal((await guest.next('error')).code, 'muted-by-host');

  const { joined } = await admitGuest(host, roomId, 'Mark');
  const nora = joined.participants.find(p => p.name === 'Nora');
  assert.deepEqual([nora.muted, nora.mutedBy, nora.gain], [true, 'producer', 200]);
});

test('a dropped guest comes back to the same place, unnoticed', async () => {
  const { host, roomId } = await openStudio();
  const { guest, joined } = await admitGuest(host, roomId);
  host.send({ type: 'set-gain', peerId: guest.peerId, gain: 50 });
  await guest.next('mix');
  guest.ws.terminate();

  const back = await connect(guest.peerId, joined.token);
  knock(back, roomId, { roomToken: joined.token });
  const state = await back.next('room-joined');
  assert.equal(state.participants.find(p => p.peerId === guest.peerId).gain, 50);
  await host.none('peer-left');
});

test('a new socket with the right token replaces a dead one; without it, it cannot', async () => {
  const { host, token, roomId } = await openStudio();
  const closed = new Promise(resolve => host.ws.once('close', resolve));
  const back = await connect(host.peerId, token);
  await closed;
  back.send({ type: 'create-or-join-room', roomId, role: 'host', roomToken: token });
  assert.equal((await back.next('room-joined')).role, 'host');

  await assert.rejects(connect(host.peerId), /No "registered"/);
});

test('a removed guest is out and cannot return', async () => {
  const { host, roomId } = await openStudio();
  const { guest, joined } = await admitGuest(host, roomId);
  host.send({ type: 'remove-person', peerId: guest.peerId });
  await guest.next('removed');
  await host.next('peer-left');
  knock(guest, roomId, { roomToken: joined.token });
  assert.equal((await guest.next('error')).code, 'removed');
});

test('on air means listeners can hear it; ending the show stops everything', async () => {
  const { host, roomId } = await openStudio();
  const { guest } = await admitGuest(host, roomId);
  host.send({ type: 'start-stream', mimeType: 'audio/webm;codecs=opus' });
  assert.equal((await guest.next('on-air')).status, 'starting');
  assert.equal(relay.info(roomId).live, false);

  // EBML header, then a Segment of unknown size holding one Cluster
  host.send({ type: 'stream-chunk', chunk: webm.toString('base64') });
  let state = await guest.next('on-air');
  if (state.status !== 'live') state = await guest.next('on-air');
  assert.equal(state.status, 'live');

  host.send({ type: 'end-show' });
  await guest.next('show-ended');
  assert.equal(relay.info(roomId), null);
});

test('names are made safe to show and store', () => {
  assert.equal(cleanName('  Happy \u202E Harry\n\n Hard-on '), 'Happy Harry Hard-on');
  assert.equal([...cleanName('🎙'.repeat(90))].length, 40);
  assert.equal(cleanName({ toString: 'x' }), '');
});

test('forwarded addresses count only behind a trusted proxy', () => {
  const request = { headers: { 'x-forwarded-for': '9.9.9.9, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(getClientIp(request), '127.0.0.1');
  process.env.TRUST_PROXY = '1';
  assert.equal(getClientIp(request), '10.0.0.1', 'the one our proxy added, not what the visitor sent');
  request.headers['cf-connecting-ip'] = '8.8.8.8';
  assert.equal(getClientIp(request), '10.0.0.1');
  process.env.TRUST_PROXY = 'cloudflare';
  assert.equal(getClientIp(request), '8.8.8.8');
  delete process.env.TRUST_PROXY;
});

// ------------------------------------------------------------------ intruders

test('a show that is over cannot be reopened by someone who knows its address', async () => {
  const { host, roomId, token } = await openStudio();
  host.send({ type: 'end-show' });
  const listener = await connect();
  await listener.none('error');
  listener.send({ type: 'create-or-join-room', roomId, role: 'host' });
  assert.equal((await listener.next('error')).code, 'no-room');

  // The host's own browser can, for instance after the station restarted
  host.send({ type: 'create-or-join-room', roomId, role: 'host', roomToken: token });
  assert.equal((await host.next('room-created')).role, 'host');
  knock(listener, roomId);
  await listener.next('waiting');
});

test('nobody outside the studio can call the people inside', async () => {
  const { host, roomId } = await openStudio();
  const offer = (from) => ({ type: 'offer', from: from.peerId, to: host.peerId, sdp: 'v=0' });

  const stranger = await connect();
  stranger.send(offer(stranger));
  await stranger.next('error');
  knock(stranger, roomId);
  await stranger.next('waiting');
  stranger.send(offer(stranger));
  await stranger.next('error');
  stranger.send({ type: 'join-room', roomId });
  await stranger.next('error');

  const { guest } = await admitGuest(host, roomId);
  guest.send(offer(guest));
  await host.next('offer');
  host.send({ type: 'remove-person', peerId: guest.peerId });
  await guest.next('removed');
  guest.send(offer(guest));
  await guest.next('error');
  await host.none('offer');
});

test('nobody can take the place of a host whose connection dropped', async () => {
  const { host, roomId, token } = await openStudio();
  const { guest, joined } = await admitGuest(host, roomId);
  host.ws.terminate();
  await new Promise(resolve => setTimeout(resolve, 50));
  await assert.rejects(connect(host.peerId), /No "registered"/);
  await assert.rejects(connect(host.peerId, joined.token), /No "registered"/);
  const back = await connect(host.peerId, token);
  back.send({ type: 'create-or-join-room', roomId, roomToken: token });
  assert.equal((await back.next('room-joined')).role, 'host');
  await guest.none('peer-left');
});

test('one connection is one person', async () => {
  const peer = await connect();
  peer.send({ type: 'register', peerId: randomUUID() });
  await peer.next('error');
});

test('claiming authority gives none', async () => {
  const { host, roomId } = await openStudio();
  const { guest } = await admitGuest(host, roomId);
  for (const authority of ['producer', 'x', undefined]) {
    guest.send({ type: 'mute', from: host.peerId, peerId: host.peerId, muted: true, authority });
    assert.equal((await guest.next('error')).code, 'not-allowed');
  }
  host.send({ type: 'mute', peerId: guest.peerId, muted: true });
  await guest.next('mute');
  guest.send({ type: 'mute', peerId: guest.peerId, muted: false, authority: 'producer' });
  assert.equal((await guest.next('error')).code, 'muted-by-host');
  assert.equal((await host.next('mute')).peerId, guest.peerId);
  await host.none('mute');
});

test('the host cannot open the microphone of someone who muted themselves', async () => {
  const { host, roomId } = await openStudio();
  const { guest } = await admitGuest(host, roomId);
  guest.send({ type: 'mute', peerId: guest.peerId, muted: true });
  await host.next('mute');
  host.send({ type: 'mute', peerId: guest.peerId, muted: true });
  assert.equal((await host.next('mute')).authority, 'producer');
  host.send({ type: 'mute', peerId: guest.peerId, muted: false });
  const { muted, authority, from } = await host.next('mute');
  assert.deepEqual([muted, authority, from], [true, 'self', null]);
});

test('removing a co-host ends everything they could use to return', async () => {
  const { host, roomId } = await openStudio();
  host.send({ type: 'request-invite', inviteRole: 'ops' });
  const { inviteToken } = await host.next('invite-token');
  const cohost = await connect();
  knock(cohost, roomId, { inviteToken });
  const { token } = await cohost.next('room-joined');
  cohost.send({ type: 'request-crew-token' });
  const { crewToken } = await cohost.next('crew-token');
  assert.ok([token, crewToken, inviteToken].every(t => verifyToken(t).valid));

  host.send({ type: 'remove-person', peerId: cohost.peerId });
  await cohost.next('removed');
  assert.ok([token, crewToken, inviteToken].every(t => !verifyToken(t).valid));
});

test('someone who left and came back still survives a dropped connection', async () => {
  const { host, roomId } = await openStudio();
  const { guest } = await admitGuest(host, roomId);
  guest.send({ type: 'leave' });
  await host.next('peer-left');
  knock(guest, roomId);
  await host.next('guest-waiting');
  host.send({ type: 'admit-guest', peerId: guest.peerId });
  await guest.next('room-joined');
  guest.ws.terminate();
  await new Promise(resolve => setTimeout(resolve, 100));
  await host.none('peer-left');
});

test('noise instead of audio is never called live, and is not kept', async () => {
  const { host, roomId } = await openStudio();
  host.send({ type: 'start-stream', mimeType: 'audio/webm' });
  await host.next('on-air');
  host.send({ type: 'stream-chunk', chunk: Buffer.alloc(100000).toString('base64') });
  host.send({ type: 'stream-chunk', chunk: Buffer.alloc(100000).toString('base64') });
  await host.none('error');
  assert.equal(relay.info(roomId).live, false);
  assert.ok(relay.rooms.get(roomId).received <= 100000);
});

test('nobody stays in a green room they have left', async () => {
  const first = await openStudio();
  const second = await openStudio();
  const guest = await connect();
  knock(guest, first.roomId);
  await first.host.next('guest-waiting');
  knock(guest, second.roomId);
  assert.equal((await first.host.next('guest-gone')).peerId, guest.peerId);
  await second.host.next('guest-waiting');

  guest.send({ type: 'leave' });
  assert.equal((await second.host.next('guest-gone')).peerId, guest.peerId);
  await guest.next('waiting');
  await guest.next('waiting');
  second.host.send({ type: 'admit-guest', peerId: guest.peerId });
  await guest.none('room-joined');
});

test('a whole IPv6 network counts as one visitor', () => {
  const from = (remoteAddress) => getClientIp({ headers: {}, socket: { remoteAddress } });
  assert.equal(from('2001:db8:1:2::1'), from('2001:db8:1:2:ffff::9'));
  assert.notEqual(from('2001:db8:1:2::1'), from('2001:db8:1:3::1'));
  assert.equal(from('::ffff:10.0.0.1'), '10.0.0.1');
});

test('only sound comes through from Icecast, never a page', async () => {
  const front = http.createServer((req, res) => proxyIcecastListener(req, res) || res.writeHead(404).end());
  await new Promise(resolve => front.listen(0, '127.0.0.1', resolve));
  const get = (name) => fetch(`http://127.0.0.1:${front.address().port}/stream/${name}`);
  const sound = await get('live.opus');
  assert.deepEqual([sound.status, sound.headers.get('content-type'), await sound.text()], [200, 'audio/webm', 'sound']);
  const page = await get('status.xsl');
  assert.equal(page.status, 502);
  assert.doesNotMatch(await page.text(), /script/);
  front.close();
});

test('a made-up message type is neither repeated nor logged as it came', async () => {
  const lines = [];
  const { log, warn } = console;
  console.log = console.warn = (...args) => lines.push(args.join(' '));
  try {
    const stranger = await connect();
    const type = `x\n[2027-01-01] [INFO] Station key: made up ${'y'.repeat(5000)}`;
    stranger.send({ type });
    let answer;
    do answer = await stranger.next('error'); while (!/Unknown message type/.test(answer.message));
    assert.ok(answer.message.length < 100);
  } finally {
    Object.assign(console, { log, warn });
  }
  assert.ok(lines.every(line => !line.includes('made up')));
});

test('a station with no ffmpeg, whisper, model or voice still runs a whole show', async () => {
  const nowhere = path.join(process.env.DATA_DIR, 'bare');
  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const free = probe.address().port;
      probe.close(() => resolve(free));
    });
  });
  // Set and wrong is as good as missing, whatever this computer or its .env has
  const station = spawn(process.execPath, [fileURLToPath(new URL('../server/server.js', import.meta.url))], {
    env: {
      PATH: nowhere, HOME: nowhere, DATA_DIR: nowhere, PORT: port, BIND_ADDRESS: '127.0.0.1', JWT_SECRET: 'x',
      WHISPER_BIN: path.join(nowhere, 'whisper'), WHISPER_MODEL: path.join(nowhere, 'model'),
      LLM_BASE_URL: 'http://127.0.0.1:9/v1', LLM_API_KEY: '', TTS_COMMAND: '', TTS_BASE_URL: '', TTS_API_KEY: '', AI_OWN_SHOW_ONLY: '', ICECAST_ENABLED: ''
    }
  });
  let log = '';
  for (const output of [station.stdout, station.stderr]) output.on('data', (text) => { log += text; });
  const ended = new Promise(resolve => station.once('exit', resolve));
  try {
    const base = `http://127.0.0.1:${port}`;
    while (!await fetch(`${base}/health`).then(({ ok }) => ok, () => false)) {
      assert.equal(station.exitCode, null, log);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const join = () => connect(randomUUID(), undefined, base.replace('http', 'ws'));
    const host = await join();
    host.send({ type: 'create-or-join-room', role: 'host', name: 'Harry', greenRoom: true, resumable: true });
    const { roomId } = await host.next('room-created');
    const guest = await join();
    knock(guest, roomId);
    await host.next('guest-waiting');
    host.send({ type: 'admit-guest', peerId: guest.peerId });
    await guest.next('room-joined');

    host.send({ type: 'start-stream', mimeType: 'audio/webm;codecs=opus' });
    host.send({ type: 'stream-chunk', chunk: webm.toString('base64') });
    let state = await guest.next('on-air');
    while (state.status !== 'live') state = await guest.next('on-air');
    // What needs a missing part says so, and nothing else stops
    const captions = await fetch(`${base}/api/live/${roomId}/captions`);
    assert.equal(captions.status, 200);
    let told = '';
    for await (const piece of captions.body) if ((told += Buffer.from(piece)).includes('unavailable')) break;
    let notes = await host.next('producer-notes');
    while (notes.status !== 'unavailable') notes = await host.next('producer-notes');
    assert.match(notes.message, /No language model can be reached/);
    host.send({ type: 'seat-voice', name: 'Ava', voice: 'Delia' });
    assert.match((await host.next('error')).message, /No language model can be reached/);
    assert.equal((await (await fetch(`${base}/api/live/${roomId}`)).json()).live, true);
    await guest.none('room-closed');
  } finally {
    station.kill('SIGTERM');
  }
  assert.equal(await ended, 0, log);
  assert.doesNotMatch(log, /Uncaught|Unhandled/);
});

test('a connection that ignores the rate limit is cut', async () => {
  // Seen from the server: the end of a cut connection does not always reach the one that is still sending
  const closed = new Promise(resolve => wss.once('connection', ws => ws.once('close', resolve)));
  const flood = await connect();
  for (let i = 0; i < 2100; i++) flood.send({ type: 'ping' });
  await closed;
});
