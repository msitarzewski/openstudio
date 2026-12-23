/**
 * The station's fixed address: live show, replays by the clock, schedule.
 *
 *   node --test tests/test-station.mjs
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

process.env.JWT_SECRET = 'test-secret';
const { createStation, nextStart, replayAt } = await import('../server/lib/station.js');

const dir = mkdtempSync(path.join(os.tmpdir(), 'openstudio-station-'));
const live = new Map();
let episodes = [];
const make = () => createStation({
  dir, name: 'Pirate, Radio', stationKey: 'right', relay: { info: id => live.get(id) || null },
  listEpisodes: () => episodes, baseUrl: () => 'https://radio.example', clientIp: req => req.headers['x-test-ip'] || 'someone'
});
let station = make();
const server = http.createServer((req, res) => { if (!station.handle(req, res)) res.writeHead(404).end(); });
let base;
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const now = async () => (await fetch(`${base}/api/station/now`)).json();
const schedule = (body, ip) => fetch(`${base}/api/station/schedule`, {
  method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body), headers: ip ? { 'x-test-ip': ip } : {}
});

test('off, then a replay, then a live show, then the replay again', async () => {
  assert.equal((await now()).mode, 'off');
  episodes = [{ id: 'a', title: 'First', author: 'Harry', duration: 100, audioUrl: 'https://radio.example/episodes/a.mp3' }];
  const replay = await now();
  assert.deepEqual([replay.mode, replay.title], ['replay', 'First']);
  assert.ok(replay.offset >= 0 && replay.offset < 100);

  station.claim('room-1', 'Friday Night', 'right', 'host');
  assert.equal((await now()).mode, 'replay', 'claimed, but no sound yet');
  live.set('room-1', { live: true, since: 5, listeners: 2 });
  const show = await now();
  assert.deepEqual([show.mode, show.title, show.room], ['live', 'Friday Night', 'room-1']);
  assert.throws(() => station.claim('room-2', 'Other', 'right', 'host'), /Another show/);

  station.release('room-1');
  assert.equal((await now()).mode, 'replay');
});

test('everyone hears the same moment of the same episode', () => {
  const list = [{ id: 'a', duration: 100 }, { id: 'broken', duration: 0 }, { id: 'b', duration: 50 }];
  const at = (seconds) => { const { episode, offset } = replayAt(list, seconds * 1000); return [episode.id, offset]; };
  assert.deepEqual([at(0), at(99), at(100), at(149), at(150)], [['a', 0], ['a', 99], ['b', 0], ['b', 49], ['a', 0]]);
  assert.equal(replayAt([], 5), null);
});

test('weekly shows come back, single ones do not', () => {
  const week = 7 * 24 * 3600 * 1000;
  assert.equal(nextStart({ at: 1000, weekly: true }, 1000 + week / 2), 1000 + week);
  assert.equal(nextStart({ at: 1000, weekly: true }, 1000), 1000);
  assert.equal(nextStart({ at: 1000, weekly: false }, 2000), null);
  assert.equal(nextStart({ at: 3000, weekly: false }, 2000), 3000);
});

test('the schedule needs the key, is checked, and survives a restart', async () => {
  const at = Date.now() + 3600000;
  assert.equal((await schedule({ stationKey: 'wrong', shows: [] })).status, 403);
  assert.equal((await schedule('nonsense')).status, 400);
  assert.equal((await schedule({ stationKey: 'right', shows: [{ title: 'x' }] })).status, 400);
  assert.equal((await schedule({ stationKey: 'right', shows: [{ title: 'x', at: 1e300 }] })).status, 400);
  assert.equal((await schedule({ stationKey: 'right', shows: 'x'.repeat(70000) })).status, 413);
  const saved = await schedule({ stationKey: 'right', shows: [
    { title: 'Later\r\nBEGIN:VEVENT', at: at + 1000 }, { title: 'Talk; hard, 日本語'.padEnd(39, '語'), at, weekly: true }, { title: 'Long gone', at: 1000 }
  ] });
  assert.equal(saved.status, 200);

  station = make();
  assert.deepEqual((await now()).upcoming.map(show => show.at), [at, at + 1000]);
  const response = await fetch(`${base}/station.ics`);
  assert.match(response.headers.get('content-type'), /^text\/calendar/);
  const text = await response.text();
  assert.equal(text.match(/^BEGIN:VEVENT\r$/gm).length, 2, 'a title cannot add an event');
  assert.ok(text.includes('SUMMARY:Talk\\; hard\\,'));
  assert.ok(text.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
});

test('guessing the key is slowed down, for that address only', async () => {
  let last;
  for (let i = 0; i < 11; i++) last = await schedule({ stationKey: `guess ${i}`, shows: [] }, 'guesser');
  assert.equal(last.status, 429);
  assert.equal((await schedule({ stationKey: 'right', shows: [] }, 'guesser')).status, 429);
  assert.equal((await schedule({ stationKey: 'right', shows: [] }, 'owner')).status, 200);
});
