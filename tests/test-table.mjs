/**
 * The browser side of the Table: who sits where, and how an AI voice is played.
 *
 *   node --test tests/test-table.mjs
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEATS, Seating } from '../web/js/seating.js';
import { TableVoice } from '../web/js/table-voice.js';

const people = (...ids) => [{ peerId: 'me', isSelf: true }, ...ids.map((peerId) => ({ peerId, isSelf: false }))];
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('people keep their seat when somebody leaves, and the free seat is used again', () => {
  const seating = new Seating();
  seating.update(people('a', 'b', 'c'));
  assert.deepEqual(['a', 'b', 'c'].map((id) => seating.seatOf(id)), [0, 1, 2]);
  assert.equal(seating.seatOf('me'), null);
  seating.update(people('b', 'c'));
  assert.deepEqual(['b', 'c'].map((id) => seating.seatOf(id)), [1, 2]);
  seating.update(people('b', 'c', 'd'));
  assert.equal(seating.seatOf('d'), 0);
});

test('whoever finds the table full gets the next free seat', () => {
  const seating = new Seating();
  const ids = SEATS.map((_, i) => `p${i}`);
  seating.update(people(...ids, 'late'));
  assert.equal(seating.seatOf('late'), null);
  assert.equal(seating.panOf('late'), 0);
  seating.update(people(...ids.slice(1), 'late'));
  assert.equal(seating.seatOf('late'), 0);
});

test('left in the picture is left in the headphones, and right is right', () => {
  for (const { pan, wide, tall } of SEATS) {
    for (const { x } of [wide, tall]) {
      assert.ok(Math.abs(pan) < 0.01 ? Math.abs(x - 0.5) < 0.01 : Math.sign(x - 0.5) === Math.sign(pan), `x ${x}, pan ${pan}`);
    }
  }
});

function player({ fail = [], slow = {} } = {}) {
  const played = [];
  const changes = [];
  const voice = new TableVoice({
    fetchClip: async (url) => { await slow[url]; if (fail.includes(url)) throw new Error('gone'); return url; },
    decode: async (bytes) => bytes,
    play: (peerId, buffer) => {
      const source = new EventTarget();
      source.stop = () => { source.stopped = true; source.dispatchEvent(new Event('ended')); };
      played.push(Object.assign(source, { buffer }));
      return source;
    },
    onChange: (change) => changes.push(change)
  });
  const clip = (index, last = false, id = 'one') => voice.add({ peerId: 'ai', id, index, last, text: `s${index}`, url: `${id}/${index}` });
  return { voice, played, changes, clip, heard: () => played.map(({ buffer }) => buffer) };
}

test('sentences are played one after another, also when the first loads slowly', async () => {
  let load;
  const { played, changes, clip, heard, voice } = player({ slow: { 'one/0': new Promise((resolve) => { load = resolve; }) } });
  const first = clip(0);
  await clip(1, true);
  assert.deepEqual(heard(), []);
  load();
  await first;
  assert.deepEqual(heard(), ['one/0']);
  played[0].dispatchEvent(new Event('ended'));
  assert.deepEqual(heard(), ['one/0', 'one/1']);
  played[1].dispatchEvent(new Event('ended'));
  assert.equal(voice.speaking, false);
  assert.deepEqual(changes.map(({ status }) => status), ['speaking', 'speaking', 'listening']);
});

test('whoever comes in late hears the sentence of that moment, and nothing twice', async () => {
  const { played, clip, heard } = player();
  await clip(1, true);
  assert.deepEqual(heard(), ['one/1'], 'without waiting for the one before it');
  played[0].dispatchEvent(new Event('ended'));
  await clip(1, true);
  assert.deepEqual(heard(), ['one/1'], 'sent again after a reconnect');
});

test('a sentence that cannot be fetched is skipped', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { clip, heard } = player({ fail: ['one/0'] });
  await clip(0);
  await clip(1, true);
  assert.deepEqual(heard(), ['one/1']);
});

test('after a hush nothing more of that answer is played, but the next answer is', async () => {
  const { voice, played, clip, heard, changes } = player();
  await clip(0);
  voice.stop('one');
  assert.equal(played[0].stopped, true);
  assert.equal(changes.at(-1).status, 'listening');
  await clip(1, true);
  await settle();
  assert.deepEqual(heard(), ['one/0']);
  await clip(0, true, 'two');
  assert.deepEqual(heard(), ['one/0', 'two/0']);
});

test('someone talking over the AI for a moment takes the floor, a short laugh does not', async () => {
  const { voice, clip } = player();
  assert.equal(voice.talkedOver([0.2], 0), false, 'nothing to talk over');
  await clip(0);
  const hear = (from, pattern) => [...pattern].map((c, i) => voice.talkedOver([c === '#' ? 0.1 : 0.001], from + i * 50)).lastIndexOf(true);
  assert.equal(hear(1000, '######..............'), -1, 'a laugh');
  assert.ok(hear(3000, '####..####.####') > 0, 'words, with the gaps between them');
});
