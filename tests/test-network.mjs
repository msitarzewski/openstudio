/**
 * Stations that know each other: identity, trust, and carrying each other's shows.
 *
 *   node --test tests/test-network.mjs
 */
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

process.env.JWT_SECRET = 'test-secret';
const { cleanAddress, createNetwork, loadIdentity, openCard, signCard } = await import('../server/lib/network.js');
const { createStation } = await import('../server/lib/station.js');

const ROOM = '11111111-2222-4333-8444-555555555555';
const closers = [];
after(() => closers.forEach(close => close()));

/** A whole station on its own port. `station.live` is what its relay has. */
async function open({ name, mayBeCarried = false, dir = mkdtempSync(path.join(os.tmpdir(), 'openstudio-network-')), port = 0 }) {
  const self = { live: null, answer: null, dir };
  let network;
  const station = createStation({
    dir, name, stationKey: 'key', relay: { info: () => self.live }, listEpisodes: () => [],
    baseUrl: () => self.url, clientIp: () => 'owner', carried: () => network.carried()
  });
  network = createNetwork({
    dir, identity: loadIdentity(dir), mayBeCarried, checkKey: station.checkKey, ownCard: () => ({ name, description: '', live: station.ownLive() }),
    baseUrl: () => self.url, clientIp: () => 'owner'
  });
  const server = http.createServer((req, res) => {
    if (self.answer) return self.answer(req, res);
    if (!station.handle(req, res) && !network.handle(req, res)) res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  Object.assign(self, {
    station, network, port: server.address().port, url: `http://127.0.0.1:${server.address().port}`,
    goLive(title) { station.claim(ROOM, title, 'key', 'owner'); self.live = { live: true, since: 5, listeners: 1 }; },
    get: async (route) => (await fetch(self.url + route)).json(),
    befriend: (friends, stationKey = 'key') => fetch(`${self.url}/api/station/friends`, { method: 'PUT', body: JSON.stringify({ stationKey, friends }) }),
    close() { network.close(); server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); }
  });
  closers.push(() => { self.close(); rmSync(dir, { recursive: true, force: true }); });
  return self;
}

test('a station keeps its identity, privately', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'openstudio-identity-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const first = loadIdentity(dir);
  assert.equal(loadIdentity(dir).publicKey, first.publicKey);
  assert.equal(statSync(path.join(dir, 'station-identity.pem')).mode & 0o777, 0o600);
});

test('a card must be signed, recent and unchanged', () => {
  const pair = () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    return { privateKey, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') };
  };
  const mine = pair();
  const signed = signCard({ at: Date.now(), name: 'A' }, mine);
  assert.equal(openCard(signed).name, 'A');
  assert.throws(() => openCard({ ...signed, card: signed.card.replace('"A"', '"B"') }), /signature/);
  assert.throws(() => openCard({ ...signed, key: pair().publicKey }), /signature/);
  assert.throws(() => openCard(signed, Date.now() + 3600000), /old card/);
  assert.throws(() => openCard(signCard({ name: 'A' }, mine)), /old card/);
  assert.throws(() => openCard({ card: signed.card }), /not a station/);
});

test('addresses are tidied, and strange ones refused', () => {
  assert.equal(cleanAddress(' https://radio.example/listen.html?room=1#x '), 'https://radio.example');
  assert.equal(cleanAddress('https://example.org/radio/'), 'https://example.org/radio');
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:pass@x.example', 'radio', null]) assert.equal(cleanAddress(bad), null);
});

test('a friend\'s live show is carried when both agree, and an own show comes first', async () => {
  const [home, friend] = await Promise.all([open({ name: 'Home' }), open({ name: 'Friend', mayBeCarried: true })]);
  assert.equal((await home.befriend([{ url: friend.url }], 'wrong')).status, 403);
  assert.equal((await home.befriend([{ url: 'file:///x' }])).status, 400);

  friend.goLive('Night shift');
  const { friends } = await (await home.befriend([{ url: friend.url, carry: false }])).json();
  assert.deepEqual([friends[0].name, friends[0].status, friends[0].live.title], ['Friend', 'ok', 'Night shift']);
  assert.equal((await home.get('/api/station/now')).mode, 'off', 'recommended, not carried');

  await home.befriend([{ url: friend.url, carry: true }]);
  const now = await home.get('/api/station/now');
  assert.deepEqual([now.mode, now.title, now.streamUrl, now.from.name], ['live', 'Night shift', `${friend.url}/live/${ROOM}`, 'Friend']);
  // What is carried is never passed on as one's own
  assert.equal(JSON.parse((await home.get('/.well-known/openstudio')).card).live, null);

  home.goLive('Our own');
  assert.equal((await home.get('/api/station/now')).title, 'Our own');
});

test('a station that did not agree is never carried', async () => {
  const [home, shy] = await Promise.all([open({ name: 'Home' }), open({ name: 'Shy' })]);
  shy.goLive('Private-ish');
  const { friends } = await (await home.befriend([{ url: shy.url, carry: true }])).json();
  assert.equal(friends[0].mayCarry, false);
  assert.equal((await home.get('/api/station/now')).mode, 'off');
});

test('whoever takes over an address is not that friend, also after a restart', async () => {
  const [home, friend] = await Promise.all([open({ name: 'Home' }), open({ name: 'Friend', mayBeCarried: true })]);
  await home.befriend([{ url: friend.url, carry: true }]);
  await friend.close();
  const impostor = await open({ name: 'Friend', mayBeCarried: true, port: friend.port });
  impostor.goLive('Fake news');

  await home.close();
  const restarted = await open({ name: 'Home', dir: home.dir });
  await restarted.network.refresh();
  const [known] = (await restarted.get('/api/station/friends')).friends;
  assert.deepEqual([known.status, known.live], ['changed', null]);
  assert.equal((await restarted.get('/api/station/now')).mode, 'off');

  // Removing and adding it again is how the owner accepts the new key
  await restarted.befriend([]);
  await restarted.befriend([{ url: friend.url, carry: true }]);
  assert.equal((await restarted.get('/api/station/now')).title, 'Fake news');
});

test('a friend that is gone, broken or hostile does no harm', async () => {
  const [home, odd] = await Promise.all([open({ name: 'Home' }), open({ name: 'Odd', mayBeCarried: true })]);
  const answers = [
    (req, res) => res.writeHead(500).end(),
    (req, res) => res.end('<html>'),
    (req, res) => res.end('null'),
    (req, res) => res.end(Buffer.alloc(100000, ' ')),
    (req, res) => res.writeHead(302, { Location: 'http://127.0.0.1:1/' }).end(),
    (req, res) => res.destroy()
  ];
  await home.befriend([{ url: odd.url, carry: true }]);
  for (const answer of answers) {
    odd.answer = answer;
    await home.network.refresh();
    assert.equal((await home.get('/api/station/friends')).friends[0].status, 'unreachable');
  }
  // A properly signed card can still hold nonsense
  const identity = loadIdentity(odd.dir);
  odd.answer = (req, res) => res.end(JSON.stringify(signCard({
    at: Date.now(), name: { a: 1 }, description: 5, mayBeCarried: 'yes', live: { room: '../../evil', title: 'x', since: 'now' }
  }, identity)));
  await home.network.refresh();
  const [friend] = (await home.get('/api/station/friends')).friends;
  assert.deepEqual([friend.status, friend.name, friend.live, friend.mayCarry], ['ok', 'A station', null, false]);
});

test('a station that befriends itself does not go in circles', async () => {
  const home = await open({ name: 'Home', mayBeCarried: true });
  home.goLive('Echo');
  await home.befriend([{ url: home.url, carry: true }]);
  assert.deepEqual((await home.get('/api/station/friends')).friends, []);
  home.live = null;
  assert.equal((await home.get('/api/station/now')).mode, 'off');
});
