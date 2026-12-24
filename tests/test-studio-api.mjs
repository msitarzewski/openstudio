/**
 * test-studio-api.mjs
 * Exercises the studio API over real HTTP on a free port, with a clock and
 * timers the tests control. Run: node tests/test-studio-api.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { AddressLimit, createStudioApi, LIMITS } from '../server/lib/studio-api.js';

const START = 1_800_000_000_000;
const ROOM = 'room-a';
const TOKENS = {
  good: { type: 'crew', roomId: ROOM },
  second: { type: 'crew', roomId: ROOM },
  other: { type: 'crew', roomId: 'room-b' },
  invite: { type: 'invite', roomId: ROOM, role: 'host' },
  short: { type: 'crew', roomId: ROOM, exp: START / 1000 + 60 }
};

class FakeTime {
  constructor() {
    this.now = START;
    this.jobs = new Map();
    this.nextId = 1;
    const add = (every) => (run, ms) => {
      this.jobs.set(this.nextId, { run, at: this.now + ms, every: every ? ms : 0 });
      return this.nextId++;
    };
    const remove = (id) => this.jobs.delete(id);
    this.timers = { setTimeout: add(false), setInterval: add(true), clearTimeout: remove, clearInterval: remove };
  }

  advance(ms) {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.jobs].filter(([, job]) => job.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, job] = due;
      this.now = job.at;
      if (job.every) job.at += job.every;
      else this.jobs.delete(id);
      job.run();
    }
    this.now = end;
  }
}

const snapshot = (extra = {}) => ({
  now: START,
  onAirSince: START - 1000,
  people: [
    { peerId: 'h', name: 'Alex', role: 'host', isSelf: true, muted: false, gain: 100, link: 'good', level: 0.1, peak: 0.4 },
    { peerId: 'g', name: 'Sam', role: 'guest', isSelf: false, muted: false, gain: 100, link: 'good', level: 0, peak: 0 }
  ],
  waiting: [{ peerId: 'w', name: 'Jo', since: START }],
  recording: { status: 'recording', since: START },
  ...extra
});

async function until(check, what) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function setup(t, options = {}) {
  const time = new FakeTime();
  const rooms = new Map([[ROOM, { hasParticipant: (id) => id === 'h' || id === 'g' }], ['room-b', {}]]);
  const received = [];
  const api = createStudioApi({
    getRoom: (id) => rooms.get(id),
    verifyToken: (token) => (Object.hasOwn(TOKENS, token)
      ? { valid: true, payload: TOKENS[token] } : { valid: false, error: 'bad' }),
    onCue: (roomId, cue) => { received.push({ roomId, cue }); },
    now: () => time.now,
    timers: time.timers,
    ...options
  });
  const server = http.createServer((req, res) => {
    if (api.handle(req, res)) return;
    res.writeHead(418);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    api.close();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });

  const call = async (path, { token = 'good', method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method, body, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...headers }
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  };
  const post = (cue, options = {}) => call(`/api/crew/${ROOM}/cues`, {
    method: 'POST', body: typeof cue === 'string' ? cue : JSON.stringify(cue), ...options
  });
  const listen = (token = 'good') => new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/crew/${ROOM}/events`, { headers: { Authorization: `Bearer ${token}` } }, (res) => {
      const stream = { status: res.statusCode, headers: res.headers, raw: '', ended: false, close: () => req.destroy() };
      stream.events = () => stream.raw.split('\n\n').filter((part) => part.startsWith('event: ')).map((part) => {
        const [first, second] = part.split('\n');
        return { event: first.slice(7), data: JSON.parse(second.slice(6)) };
      });
      stream.count = (event) => stream.events().filter((entry) => entry.event === event).length;
      res.setEncoding('utf8');
      res.on('data', (chunk) => { stream.raw += chunk; });
      res.on('end', () => { stream.ended = true; });
      res.on('error', () => {});
      resolve(stream);
    });
    req.on('error', reject);
  });
  return { api, time, rooms, received, base, server, call, post, listen };
}

const note = { from: 'Claude', text: 'Ask Sam about the album.' };

test('other paths are not taken, and unknown routes and methods are refused', async (t) => {
  const { base, call } = await setup(t);
  assert.equal((await fetch(`${base}/api/station`)).status, 418);
  assert.equal((await call(`/api/crew/${ROOM}/nope`)).status, 404);
  assert.equal((await call(`/api/crew/${ROOM}/state/more`)).status, 404);
  assert.equal((await call('/api/crew/%E0%A4%A/state')).status, 404);
  assert.equal((await call(`/api/crew/${ROOM}/constructor`)).status, 404);
  const wrong = await call(`/api/crew/${ROOM}/cues`);
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get('allow'), 'POST');
});

test('every endpoint refuses missing, bad, wrong-type and wrong-room tokens', async (t) => {
  const { call, received, api } = await setup(t);
  for (const [route, method] of [['state', 'GET'], ['events', 'GET'], ['cues', 'POST']]) {
    const status = async (token) => (await call(`/api/crew/${ROOM}/${route}`, {
      token, method, body: method === 'POST' ? JSON.stringify(note) : undefined
    })).status;
    assert.equal(await status(null), 401);
    assert.equal(await status('forged'), 401);
    assert.equal(await status('invite'), 403);
    assert.equal(await status('other'), 403);
  }
  assert.equal((await call(`/api/crew/${ROOM}/state?token=good`, { token: null })).status, 401);
  assert.equal(received.length, 0);
  assert.deepEqual(api.stats(), { rooms: 0, clients: 0 });
});

test('state is honest before the first snapshot and bounded after it', async (t) => {
  const { api, call, time } = await setup(t);
  const empty = await call(`/api/crew/${ROOM}/state`);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.snapshot, null);
  assert.equal(empty.body.updatedAt, null);

  const people = Array.from({ length: 200 }, (_, i) => ({ peerId: `p${i}`, name: `A\u0000\u202E${'x'.repeat(500)}`, level: 'loud', gain: 9999, secret: 'no' }));
  assert.equal(api.publish(ROOM, snapshot({ people, junk: 'x'.repeat(10000) })), true);
  const { body } = await call(`/api/crew/${ROOM}/state`);
  assert.equal(body.updatedAt, time.now);
  assert.equal(body.snapshot.people.length, LIMITS.people);
  assert.equal(body.snapshot.junk, undefined);
  const [first] = body.snapshot.people;
  assert.equal(first.secret, undefined);
  assert.equal(first.level, null);
  assert.equal(first.gain, 200);
  assert.equal(first.name.length, LIMITS.nameLength);
  assert.ok(first.name.startsWith('A x'));
  assert.equal(api.publish(ROOM, null), false);
});

test('a cue is cleaned, delivered, returned and kept', async (t) => {
  const { api, call, post, received, time } = await setup(t);
  api.publish(ROOM, snapshot());
  const res = await post({
    id: 'mine', at: 1, external: false, from: ' Cl\u200Baude\u0007 ', kind: 'tip', severity: 'warn', peerId: 'g',
    text: 'Turn\nSam \u001b[31mup\u202E', extra: 'x',
    action: { label: 'Free money', type: 'gain', args: { peerId: 'g', gain: 140.4, more: 1 } }
  });
  assert.equal(res.status, 201);
  const { id, ...cue } = res.body.cue;
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(cue, {
    at: time.now, kind: 'tip', severity: 'warn', text: 'Turn Sam [31mup', from: 'Claude', external: true, peerId: 'g',
    action: { label: 'Set Sam to 140%', type: 'gain', args: { peerId: 'g', gain: 140 } }
  });
  assert.deepEqual(received, [{ roomId: ROOM, cue: res.body.cue }]);
  assert.deepEqual((await call(`/api/crew/${ROOM}/state`)).body.cues, [res.body.cue]);
});

test('every allowed action works', async (t) => {
  const { api, post } = await setup(t);
  api.publish(ROOM, snapshot());
  const label = async (action) => (await post({ ...note, action })).body.cue.action.label;
  assert.equal(await label({ type: 'mute', args: { peerId: 'g' } }), 'Mute Sam');
  assert.equal(await label({ type: 'unmute', args: { peerId: 'g' } }), 'Unmute Sam');
  assert.equal(await label({ type: 'admit', args: { peerId: 'w' } }), 'Let Jo in');
  assert.equal(await label({ type: 'goOnAir' }), 'Go live');
});

test('invalid cues are refused and never delivered', async (t) => {
  const { api, post, received, time } = await setup(t);
  api.publish(ROOM, snapshot());
  const action = (type, args) => ({ ...note, action: { type, args } });
  const bad = [
    '{nope', '[]', 'null', '"text"', '',
    { from: 'Claude' }, { text: 'Hi' }, { ...note, text: 42 }, { ...note, text: '\u0000\u200B ' },
    { ...note, text: 'x'.repeat(LIMITS.textLength + 1) }, { ...note, from: 'x'.repeat(LIMITS.fromLength + 1) },
    { ...note, from: 'pro\u200Bducer' }, { ...note, severity: 'panic' }, { ...note, kind: 'Not OK' },
    { ...note, peerId: 'stranger' }, { ...note, peerId: {} }, { ...note, action: 'mute' },
    action('removePerson', { peerId: 'g' }), action('__proto__', {}), action('mute', {}), action('mute', []),
    action('mute', { peerId: 'w' }), action('admit', { peerId: 'g' }),
    action('gain', { peerId: 'g', gain: 201 }), action('gain', { peerId: 'g', gain: '80' }), action('gain', { peerId: 'g' })
  ];
  for (const cue of bad) {
    time.advance(60_000);
    const res = await post(cue);
    assert.equal(res.status, 400, JSON.stringify(cue));
    assert.ok(res.body.error);
  }
  assert.equal(received.length, 0);
});

test('oversized bodies are refused, with or without a declared length', async (t) => {
  const { base, post, received } = await setup(t);
  const big = JSON.stringify({ ...note, pad: 'x'.repeat(LIMITS.bodyBytes) });
  assert.equal((await post(big)).status, 413);

  const status = await new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/crew/${ROOM}/cues`, {
      method: 'POST', headers: { Authorization: 'Bearer good', 'Transfer-Encoding': 'chunked' }
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write(big.slice(0, 5000));
    req.write(big.slice(5000));
    req.end();
  });
  assert.equal(status, 413);

  const exact = JSON.stringify({ ...note, pad: '' });
  const fits = JSON.stringify({ ...note, pad: 'x'.repeat(LIMITS.bodyBytes - exact.length) });
  assert.equal(Buffer.byteLength(fits), LIMITS.bodyBytes);
  assert.equal((await post(fits)).status, 201);
  assert.equal(received.length, 1);
});

test('cues are rate limited per token, then recover', async (t) => {
  const { post, received, time } = await setup(t);
  for (let i = 0; i < LIMITS.tokenBurst; i++) assert.equal((await post(note)).status, 201);
  const limited = await post(note);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '5');
  assert.equal((await post(note, { token: 'second' })).status, 201);
  time.advance(LIMITS.tokenRefillMs);
  assert.equal((await post(note)).status, 201);
  assert.equal((await post(note)).status, 429);
  assert.equal(received.length, LIMITS.tokenBurst + 2);
});

test('many tokens together share a room limit, and stored cues are bounded', async (t) => {
  const { call, post, received, time } = await setup(t, {
    verifyToken: () => ({ valid: true, payload: { type: 'crew', roomId: ROOM } })
  });
  for (let i = 0; i < LIMITS.roomBurst; i++) assert.equal((await post(note, { token: `t${i}` })).status, 201);
  assert.equal((await post(note, { token: 'one-more' })).status, 429);
  for (let i = 0; i < 10; i++) {
    time.advance(LIMITS.roomRefillMs);
    assert.equal((await post(note, { token: `u${i}` })).status, 201);
  }
  assert.equal(received.length, LIMITS.roomBurst + 10);
  assert.equal((await call(`/api/crew/${ROOM}/state`)).body.cues.length, LIMITS.recentCues);
});

test('an unreachable host is reported, and failures do not leak details', async (t) => {
  const lines = [];
  t.mock.method(console, 'error', (...args) => lines.push(args.join(' ')));
  const away = await setup(t, { onCue: () => false });
  assert.equal((await away.post(note)).status, 503);
  assert.deepEqual((await away.call(`/api/crew/${ROOM}/state`)).body.cues, []);
  const broken = await setup(t, { onCue: () => { throw new Error('inner detail'); } });
  const res = await broken.post(note);
  assert.equal(res.status, 500);
  assert.ok(!JSON.stringify(res.body).includes('inner detail'));
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes('Bearer') && !lines[0].includes('good'));
});

test('events carry snapshots at most once a second, always ending on the latest', async (t) => {
  const { api, listen, time } = await setup(t);
  api.publish(ROOM, snapshot({ now: 0 }));
  const stream = await listen();
  assert.equal(stream.status, 200);
  assert.match(stream.headers['content-type'], /^text\/event-stream/);
  await until(() => stream.count('snapshot') === 1, 'the first snapshot');

  for (let i = 1; i <= 10; i++) {
    time.advance(250);
    api.publish(ROOM, snapshot({ now: i }));
  }
  time.advance(5000);
  api.publish(ROOM, snapshot({ now: 99 }));
  await until(() => stream.events().some((e) => e.data.snapshot?.now === 99), 'the last snapshot');
  const seen = stream.events().filter((e) => e.event === 'snapshot').map((e) => e.data.snapshot.now);
  assert.deepEqual(seen, [0, 3, 7, 10, 99]);
});

test('events carry joins, leaves and cues', async (t) => {
  const { api, listen, post } = await setup(t);
  api.publish(ROOM, snapshot());
  const stream = await listen();
  const { people } = snapshot();
  const newcomer = { peerId: 'n', name: 'Priya', role: 'guest' };
  api.publish(ROOM, snapshot({ people: [...people, newcomer] }));
  api.publish(ROOM, snapshot({ people: [people[0], newcomer] }));
  const { body } = await post(note);
  await until(() => stream.count('cue') === 1, 'the cue');
  const rest = stream.events().filter((e) => !['snapshot', 'caption-status'].includes(e.event));
  assert.deepEqual(rest, [
    { event: 'join', data: newcomer },
    { event: 'leave', data: { peerId: 'g', name: 'Sam', role: 'guest' } },
    { event: 'cue', data: body.cue }
  ]);
});

test('the cues that the host sees are passed on, cleaned', async (t) => {
  const { api, call } = await setup(t);
  const cue = { id: 'crew-1', from: 'Engineer', text: 'Sam is\nquiet.\u202E', severity: 'warn', kind: 'too-quiet', peerId: 'g', action: {} };
  api.publish(ROOM, snapshot({ cues: [cue, { id: 'x', text: 'Hi', severity: 'panic', kind: 'No!' }, { id: 'y' }, null,
    ...Array.from({ length: 90 }, (_, i) => ({ id: `n${i}`, text: 'x'.repeat(5000) }))] }));
  const { cues } = (await call(`/api/crew/${ROOM}/state`)).body.snapshot;
  assert.deepEqual(cues[0], { id: 'crew-1', from: 'Engineer', text: 'Sam is quiet.', severity: 'warn', kind: 'too-quiet', peerId: 'g' });
  assert.deepEqual(cues[1], { id: 'x', from: '', text: 'Hi', severity: null, kind: null, peerId: null });
  assert.equal(cues.length, LIMITS.shownCues);
  assert.equal(cues[2].text.length, LIMITS.textLength);
  api.publish(ROOM, snapshot({ cues: 'nope' }));
  assert.deepEqual((await call(`/api/crew/${ROOM}/state`)).body.snapshot.cues, []);
});

test('agents hear what became of a cue', async (t) => {
  const { api, listen, post, call, time } = await setup(t);
  api.publish(ROOM, snapshot({ cues: [{ id: 'crew-1', text: 'Hi' }] }));
  const stream = await listen();
  const { id } = (await post(note)).body.cue;
  assert.equal(api.cueResult(ROOM, { id, result: 'dismissed' }), true);
  assert.equal(api.cueResult(ROOM, { id, result: 'dismissed' }), false);
  assert.equal(api.cueResult(ROOM, { id, result: 'done' }), true);
  assert.equal(api.cueResult(ROOM, { id, result: 'dismissed' }), false);
  assert.equal(api.cueResult(ROOM, { id: 'crew-1', result: 'dismissed' }), true);
  for (const [room, answer] of [[ROOM, { id: 'who', result: 'done' }], [ROOM, { id, result: 'hacked' }], [ROOM, undefined], ['room-b', { id, result: 'done' }]]) {
    assert.equal(api.cueResult(room, answer), false);
  }
  await until(() => stream.count('cue-result') === 3, 'the results');
  assert.deepEqual(stream.events().filter((e) => e.event === 'cue-result').map((e) => e.data), [
    { id, result: 'dismissed', at: time.now }, { id, result: 'done', at: time.now }, { id: 'crew-1', result: 'dismissed', at: time.now }
  ]);
  assert.equal((await call(`/api/crew/${ROOM}/state`)).body.cues[0].result, 'done');
});

test('captions run only while an agent follows, and reach state and events', async (t) => {
  const captions = new EventEmitter();
  const caption = { id: 'c1', start: START, end: START + 900, text: 'Hello.', speaker: 'Sam', speakerId: 'g' };
  const log = [];
  Object.assign(captions, {
    watch: (id) => { log.push(`watch ${id}`); return () => log.push('release'); },
    observe: (id, seen) => log.push(`observe ${seen.people.length}`),
    recent: () => [caption],
    status: () => ({ status: 'on', message: null }),
    closeRoom: (id) => log.push(`close ${id}`)
  });
  const { api, call, listen } = await setup(t, { captions });
  api.publish(ROOM, snapshot());
  const { body } = await call(`/api/crew/${ROOM}/state`);
  assert.deepEqual(body.captions, [caption]);
  assert.deepEqual(body.captionStatus, { status: 'on', message: null });
  assert.deepEqual(log, ['observe 2']);

  const one = await listen();
  const two = await listen('second');
  captions.emit('caption', { roomId: 'room-b', caption: { ...caption, text: 'Secret.' } });
  captions.emit('caption', { roomId: ROOM, caption });
  captions.emit('status', { roomId: ROOM, status: { status: 'behind', message: 'Slow.' } });
  await until(() => two.count('caption-status') === 2, 'the status');
  assert.deepEqual(two.events().filter((e) => e.event.startsWith('caption')), [
    { event: 'caption-status', data: { status: 'on', message: null } },
    { event: 'caption', data: caption },
    { event: 'caption-status', data: { status: 'behind', message: 'Slow.' } }
  ]);
  one.close();
  await until(() => api.stats().clients === 1, 'the first client to go');
  assert.deepEqual(log, ['observe 2', `watch ${ROOM}`]);
  two.close();
  await until(() => api.stats().clients === 0, 'the second client to go');
  api.closeRoom(ROOM);
  assert.deepEqual(log, ['observe 2', `watch ${ROOM}`, 'release', `close ${ROOM}`]);
});

test('a station without captions says so', async (t) => {
  const { call } = await setup(t);
  const { body } = await call(`/api/crew/${ROOM}/state`);
  assert.deepEqual(body.captions, []);
  assert.equal(body.captionStatus.status, 'unavailable');
});

test('a client that disconnects is cleaned up, with all timers', async (t) => {
  const { api, listen, time } = await setup(t);
  api.publish(ROOM, snapshot());
  const one = await listen();
  const two = await listen('second');
  api.publish(ROOM, snapshot());
  assert.equal(api.stats().clients, 2);
  assert.equal(time.jobs.size, 2);
  one.close();
  await until(() => api.stats().clients === 1, 'the first client to go');
  two.close();
  await until(() => api.stats().clients === 0, 'the second client to go');
  assert.equal(time.jobs.size, 0);
});

test('one address cannot take every place, and gives its places back', async (t) => {
  let address = '192.0.2.1';
  const { api, call, listen } = await setup(t, { clientIp: () => address });
  const streams = [];
  for (let i = 0; i < LIMITS.clientsPerAddress; i++) streams.push(await listen());
  assert.equal((await call(`/api/crew/${ROOM}/events`)).status, 429);
  address = '192.0.2.2';
  assert.equal((await listen()).status, 200);
  address = '192.0.2.1';
  streams[0].close();
  await until(() => api.stats().clients === LIMITS.clientsPerAddress, 'a client to go');
  assert.equal((await listen()).status, 200);
  assert.equal((await call(`/api/crew/${ROOM}/events`)).status, 429);
});

test('addresses are counted per visitor', () => {
  const limit = new AddressLimit(1);
  const leave = limit.take('2001:db8:1:2::1');
  assert.equal(limit.take('2001:DB8:1:2:ffff::9'), null);
  assert.ok(limit.take('2001:db8:1:3::1'));
  assert.ok(limit.take('::ffff:192.0.2.1'));
  assert.equal(limit.take('192.0.2.1'), null);
  assert.ok(limit.take('::1'));
  leave();
  assert.ok(limit.take('2001:db8:1:2::7'));
  assert.equal(limit.open.size, 4);
});

test('withdrawn access ends an open stream, with snapshots, captions or silence', async (t) => {
  const captions = new EventEmitter();
  Object.assign(captions, { watch: () => () => {}, observe() {}, recent: () => [], status: () => ({ status: 'on', message: null }), closeRoom() {} });
  const withdrawn = new Set();
  let checks = 0;
  const { api, listen, time } = await setup(t, {
    captions,
    verifyToken: (token) => { checks += 1; return withdrawn.has(token) ? { valid: false } : { valid: true, payload: TOKENS.good }; }
  });
  for (const [name, happens] of [
    ['snapshot', () => { time.advance(1000); api.publish(ROOM, snapshot()); }],
    ['caption', () => { time.advance(1000); captions.emit('caption', { roomId: ROOM, caption: { id: 'c', text: 'Secret.' } }); }],
    ['heartbeat', () => time.advance(LIMITS.heartbeatMs)]
  ]) {
    const removed = await listen(name);
    const stays = await listen('stays');
    withdrawn.add(name);
    happens();
    await until(() => removed.ended, `the ${name} stream to end`);
    assert.deepEqual(removed.events().at(-1), { event: 'end', data: { reason: 'access-withdrawn' } });
    assert.ok(!removed.raw.includes('Secret.'));
    assert.equal(stays.ended, false);
  }
  checks = 0;
  for (let i = 0; i < 50; i++) captions.emit('caption', { roomId: ROOM, caption: { id: 'c', text: 'Hi.' } });
  assert.ok(checks <= api.stats().clients, 'tokens are not checked for every event');
});

test('watchers are capped per room', async (t) => {
  let visitor = 0;
  const { api, call, listen } = await setup(t, { clientIp: () => `visitor ${visitor++}` });
  for (let i = 0; i < LIMITS.clientsPerRoom; i++) await listen();
  assert.equal((await call(`/api/crew/${ROOM}/events`)).status, 429);
  assert.equal(api.stats().clients, LIMITS.clientsPerRoom);
});

test('a client that stops reading is dropped', async (t) => {
  const { api, listen, server } = await setup(t);
  let response;
  server.prependListener('request', (req, res) => { response = res; });
  await listen();
  // Stand in for a full buffer, whose real size depends on the system's sockets.
  Object.defineProperty(response, 'writableLength', { value: LIMITS.clientBufferBytes + 1 });
  api.publish(ROOM, snapshot());
  assert.equal(api.stats().clients, 0);
  assert.equal(response.destroyed, true);
});

test('a stream ends when its token expires', async (t) => {
  const { api, listen, time } = await setup(t);
  const stream = await listen('short');
  time.advance(45_000);
  assert.equal(api.stats().clients, 1);
  time.advance(15_000);
  await until(() => stream.ended, 'the stream to end');
  assert.deepEqual(stream.events().at(-1), { event: 'end', data: { reason: 'token-expired' } });
  assert.equal(api.stats().clients, 0);
});

test('closing a room ends its streams and forgets its state', async (t) => {
  const { api, call, listen, post, rooms, time } = await setup(t);
  api.publish(ROOM, snapshot());
  const stream = await listen();
  await post(note);
  rooms.delete(ROOM);
  api.closeRoom(ROOM);
  await until(() => stream.ended, 'the stream to end');
  assert.deepEqual(stream.events().at(-1), { event: 'end', data: { reason: 'room-ended' } });
  assert.deepEqual(api.stats(), { rooms: 0, clients: 0 });
  assert.equal(time.jobs.size, 0);
  assert.equal((await call(`/api/crew/${ROOM}/state`)).status, 404);
  assert.equal((await post(note)).status, 404);
  assert.equal(api.publish(ROOM, snapshot()), false);
  assert.deepEqual(api.stats(), { rooms: 0, clients: 0 });
});
