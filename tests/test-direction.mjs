/**
 * Direction by voice: what the studio does when a host says "Studio, ...",
 * and above all what it leaves alone.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readDirection } from '../server/lib/direction.js';

const studio = {
  people: [{ peerId: 'r', name: 'Russell' }, { peerId: 'm', name: 'Maeve Byrne' }, { peerId: 's1', name: 'Sam Lee' }, { peerId: 's2', name: 'Sam Fox' }],
  waiting: [{ peerId: 'w', name: 'Micah' }, { peerId: 'z', name: 'Zoë' }]
};
const read = (text) => {
  const found = readDirection(text, studio);
  return found && [found.action, found.peerId];
};

test('short orders are understood', () => {
  for (const [text, wanted] of [
    ['Studio, bring Micah in.', ['admit', 'w']],
    ['Hey studio, let Micah in please.', ['admit', 'w']],
    ['Okay, studio. Bring in Micah.', ['admit', 'w']],
    ['Studio, put Zoe on the air.', ['admit', 'z']],
    ['We should hear from a caller. Studio, bring Micah on.', ['admit', 'w']],
    ['Studio, mute Russell.', ['mute', 'r']],
    ["Studio, mute Russell's mic.", ['mute', 'r']],
    ['Studio, unmute Maeve.', ['unmute', 'm']],
    ['Studio, turn Maeve up.', ['louder', 'm']],
    ['Studio, turn down Russell.', ['softer', 'r']],
    ['Studio, hush.', ['hush', null]],
    ['Studio, mute Sam Fox.', ['mute', 's2']]
  ]) assert.deepEqual(read(text), wanted, text);
});

test('a name that was misheard by one letter still counts', () => {
  assert.deepEqual(read('Studio, bring Mica in.'), ['admit', 'w']);
  assert.deepEqual(read('Studio, mute Russel.'), ['mute', 'r']);
});

test('conversation is not an order', () => {
  for (const text of [
    'Bring Micah in.',
    'The studio was cold and we could not mute Russell.',
    'Studio, what do you think about Micah?',
    'Studio, bring Sam in.',            // is not waiting
    'Studio, mute Sam.',                // which one?
    'Studio, mute everyone.',
    'Studio, end the show.',
    'Studio, go off air.',
    'Studio, bring Micah in when Russell has finished his story.',
    'I told the studio, mute Russell.',
    '', null, 'Studio'
  ]) assert.equal(read(text), null, String(text));
});
