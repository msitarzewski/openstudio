/**
 * Unit tests for video clips: which words are on screen together, and when.
 * Usage: node --test tests/test-clip.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { phraseAt, phrases } from '../web/js/ui/clip.js';

const say = (speaker, start, text) => text.split(' ').map((word, i) => ({ speaker, start: start + i * 0.3, end: start + i * 0.3 + 0.25, text: ` ${word}` }));
const read = (list) => list.map(({ speaker, words }) => `${speaker}: ${words.map(({ text }) => text.trim()).join(' ')}`);

test('a phrase never mixes speakers, and ends with the sentence', () => {
  const list = phrases([...say('a', 0, 'They had a boat. We should'), ...say('b', 2, 'No.')]);
  assert.deepEqual(read(list), ['a: They had a boat.', 'a: We should', 'b: No.']);
});

test('a phrase fits on the screen', () => {
  const list = phrases(say('a', 0, 'one two three four five six seven eight nine'));
  assert.deepEqual(list.map(({ words }) => words.length), [7, 2]);
  for (const { words } of phrases(say('a', 0, 'extraordinarily uncharacteristically telecommunications station'))) {
    assert.ok(words.map(({ text }) => text.trim()).join(' ').length <= 38);
  }
});

test('words after a pause wait until they are said', () => {
  const list = phrases([...say('a', 0, 'Well then'), ...say('a', 5, 'goodnight')]);
  assert.equal(list.length, 2);
  assert.equal(phraseAt(list, 0.1), list[0]);
  assert.equal(phraseAt(list, 3), null, 'nothing is shown through a long silence');
  assert.equal(phraseAt(list, 5), list[1]);
  assert.equal(phraseAt([], 1), null);
});
