/**
 * Direction by voice: "Studio, bring Micah in."
 *
 * Turns a caption of a host or co-host into something the studio can do. No
 * language model: a fixed list of short orders, each easy to undo, and only when
 * the sentence starts with "Studio" and names exactly one person. Anything else
 * is just conversation. Going on air, off air or ending the show always needs a
 * hand on the button.
 */

const fold = (text) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[’']/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const ORDERS = [
  ['admit', /^(?:bring|let|put|send)(?: in| on)? (.+?)(?: in| on)?(?: the (?:show|studio|air|table))?$/],
  ['unmute', /^(?:unmute|un mute|open) (.+?)(?:s? (?:mic|microphone))?$/],
  ['mute', /^(?:mute|silence|close) (.+?)(?:s? (?:mic|microphone))?$/],
  ['louder', /^(?:turn|bring) (?:up (.+)|(.+) up)$/],
  ['softer', /^(?:turn|bring) (?:down (.+)|(.+) down)$/],
  ['hush', /^(?:hush|quiet|stop)$/]
];
// "bring Micah up" is louder, so the more special orders come first
ORDERS.sort(([a], [b]) => (a === 'admit') - (b === 'admit'));

/** Are these the same word, give or take one letter that was misheard? */
function sounds(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  let j = 0;
  while (j < Math.min(a.length, b.length) - i && a.at(-1 - j) === b.at(-1 - j)) j++;
  return Math.max(a.length, b.length) - i - j <= 1;
}

/** The one person who is meant, or null when it could be several or nobody. */
function find(said, people) {
  const words = said.replace(/ please$/, '');
  const exact = people.filter(({ name }) => fold(name) === words);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const first = people.filter(({ name }) => fold(name).split(' ')[0] === words);
  if (first.length) return first.length === 1 ? first[0] : null;
  const close = people.filter(({ name }) => sounds(fold(name), words) || sounds(fold(name).split(' ')[0], words));
  return close.length === 1 ? close[0] : null;
}

/**
 * @param {string} text - what a host or co-host said
 * @param {{ people: Array<{ peerId: string, name: string }>, waiting: Array<{ peerId: string, name: string }> }} studio
 * @returns {{ action: string, peerId: string|null, name: string|null }|null}
 */
export function readDirection(text, { people, waiting }) {
  if (typeof text !== 'string' || text.length > 200) return null;
  // Only the last sentence counts: "...right. Studio, bring Micah in."
  const sentences = text.split(/[.!?]+\s+/);
  const start = sentences.findLastIndex((sentence) => /^(?:hey |ok |okay |and )?studio\b/.test(fold(sentence)));
  if (start < 0) return null;
  const said = fold(sentences.slice(start).join(' ')).replace(/^(?:hey |ok |okay |and )?studio ?/, '').replace(/^please /, '').replace(/ please$/, '');
  for (const [action, pattern] of ORDERS) {
    const match = pattern.exec(said);
    if (!match) continue;
    if (action === 'hush') return { action, peerId: null, name: null };
    const person = find(match[1] ?? match[2], action === 'admit' ? waiting : people);
    if (person) return { action, peerId: person.peerId, name: person.name };
  }
  return null;
}
