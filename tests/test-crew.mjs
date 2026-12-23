/**
 * test-crew.mjs
 * Runs the studio crew over simulated shows. Time is simulated, so hours of
 * studio time take milliseconds. Run: node tests/test-crew.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Crew, MIN_CUE_GAP_MS, MAX_CUES_PER_MINUTE } from '../web/js/crew.js';

const TICK = 250;
const START = 1_800_000_000_000;
const ACTIONS = ['mute', 'unmute', 'gain', 'admit', 'goOnAir'];

/** Repeatable noise in 0..1, so every run is the same. */
function random(seed) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

class Show {
  constructor(people, { onAir = true } = {}) {
    this.crew = new Crew();
    this.now = START;
    this.onAirSince = onAir ? START : null;
    this.random = random(7);
    this.waiting = [];
    this.people = people;
    this.cues = [];
    this.open = new Map();
  }

  /** Speech has syllables and short gaps; between turns there is only room noise. */
  sample(person) {
    if (person.muted || person.link === 'lost') return { level: 0, peak: 0 };
    if (person.raw) return person.raw(this.now, this.random);
    const gain = person.gain / 100;
    const noise = (person.noise ?? 0.002) * (0.8 + 0.4 * this.random());
    const inGap = this.now % 2000 < 250;
    const level = person.talking && !inGap ? person.voice * (0.6 + 0.8 * this.random()) : noise;
    return { level: level * gain, peak: Math.min(1, level * 3 * gain) };
  }

  tick(ms = TICK) {
    this.now += ms;
    const snapshot = {
      now: this.now,
      onAirSince: this.onAirSince,
      people: this.people.map(({ peerId, name, role, isSelf, muted, gain, link, playing, ...rest }) => ({
        peerId, name, role, isSelf, muted, gain, link, playing,
        ...this.sample({ muted, gain, link, ...rest })
      })),
      waiting: this.waiting,
      recording: { status: 'recording' }
    };
    const cues = this.crew.observe(snapshot);
    const resolved = this.crew.resolved();
    for (const cue of cues) {
      this.cues.push(cue);
      this.open.set(cue.id, cue);
    }
    for (const id of resolved) {
      assert.ok(this.open.delete(id), `resolved an unknown cue ${id}`);
    }
    return cues;
  }

  run(seconds, each = () => {}) {
    const first = this.cues.length;
    for (let i = 0; i < (seconds * 1000) / TICK; i++) {
      each(i * TICK / 1000);
      this.tick();
    }
    return this.cues.slice(first);
  }

  /** Everyone named takes turns of `turn` seconds, with a pause between turns. */
  converse(seconds, names, { turn = 8, pause = 1 } = {}) {
    return this.run(seconds, (at) => {
      const slot = Math.floor(at / (turn + pause));
      const speaking = at % (turn + pause) < turn ? names[slot % names.length] : null;
      for (const person of this.people) person.talking = person.name === speaking;
    });
  }

  hush() {
    for (const person of this.people) person.talking = false;
  }

  openKinds() {
    return [...this.open.values()].map((cue) => cue.kind);
  }
}

const person = (name, extra = {}) => ({
  peerId: `id-${name}`, name, role: 'guest', isSelf: false, muted: false,
  gain: 100, link: 'good', voice: 0.1, talking: false, ...extra
});
const host = (extra = {}) => person('Alex', { role: 'host', isSelf: true, ...extra });
const kinds = (cues) => cues.map((cue) => cue.kind);

test('a healthy ten minute conversation produces no cues', () => {
  const show = new Show([host(), person('Sam'), person('Priya', { voice: 0.07 })]);
  assert.deepEqual(kinds(show.converse(600, ['Alex', 'Sam', 'Priya'])), []);
});

test('natural pauses are not dead air', () => {
  const show = new Show([host(), person('Sam')]);
  assert.deepEqual(kinds(show.converse(300, ['Alex', 'Sam'], { turn: 6, pause: 7 })), []);
});

test('a quiet room off air is left alone', () => {
  const show = new Show([host(), person('Sam')], { onAir: false });
  assert.deepEqual(kinds(show.run(1200)), []);
});

test('dead air is called once, resolves on speech, and can return', () => {
  const show = new Show([host(), person('Sam')]);
  show.converse(30, ['Alex', 'Sam']);
  show.hush();
  const cues = show.run(120);
  assert.deepEqual(kinds(cues), ['dead-air']);
  assert.equal(cues[0].from, 'Producer');
  assert.equal(cues[0].severity, 'urgent');
  assert.ok(cues[0].at - START >= 38_000 && cues[0].at - START <= 43_000);
  show.converse(40, ['Alex', 'Sam']);
  assert.deepEqual(show.openKinds(), []);
  show.hush();
  assert.deepEqual(kinds(show.run(15)), ['dead-air']);
});

test('one cough does not end dead air', () => {
  const show = new Show([host()]);
  show.run(15);
  assert.deepEqual(show.openKinds(), ['dead-air']);
  show.people[0].raw = () => ({ level: 0.2, peak: 0.5 });
  show.tick();
  show.people[0].raw = null;
  show.run(5);
  assert.deepEqual(show.openKinds(), ['dead-air']);
});

test('silence from before the show does not count, and going off air resolves it', () => {
  const show = new Show([host()], { onAir: false });
  show.run(60);
  show.onAirSince = show.now;
  assert.deepEqual(kinds(show.run(8)), []);
  assert.deepEqual(kinds(show.run(5)), ['dead-air']);
  show.onAirSince = null;
  show.tick();
  assert.deepEqual(show.openKinds(), []);
});

test('a muted host on air is offered an unmute', () => {
  const show = new Show([host({ muted: true })]);
  const [cue] = show.run(15);
  assert.equal(cue.kind, 'dead-air');
  assert.deepEqual(cue.action, { label: 'Unmute me', type: 'unmute', args: { peerId: 'id-Alex' } });
});

test('steady music is not dead air, and an unknown level is not silence', () => {
  const music = new Show([host({ playing: true, raw: () => ({ level: 0.1, peak: 0.4 }) })]);
  assert.deepEqual(kinds(music.run(180)), []);
  const unknown = new Show([host({ raw: () => ({ level: null, peak: null }) })]);
  assert.deepEqual(kinds(unknown.run(180)), []);
});

test('a guest who has not spoken for minutes is mentioned once', () => {
  const show = new Show([host(), person('Sam'), person('Priya')]);
  assert.deepEqual(kinds(show.converse(230, ['Alex', 'Sam'])), []);
  const cues = show.converse(300, ['Alex', 'Sam']);
  assert.deepEqual(kinds(cues), ['quiet-guest']);
  assert.match(cues[0].text, /^Priya hasn't spoken for 4 minutes/);
  show.converse(20, ['Priya', 'Sam']);
  assert.deepEqual(show.openKinds(), []);
});

test('a guest muted on purpose is left alone, and gets fresh time after unmuting', () => {
  const show = new Show([host(), person('Sam'), person('Priya', { muted: true })]);
  assert.deepEqual(kinds(show.converse(800, ['Alex', 'Sam'])), []);
  show.people[2].muted = false;
  assert.deepEqual(kinds(show.converse(80, ['Alex', 'Sam'])), []);
});

test('the show clock marks milestones once and clears them', () => {
  const show = new Show([host(), person('Sam')]);
  const cues = show.converse(95 * 60, ['Alex', 'Sam']);
  assert.deepEqual(cues.map((cue) => cue.text), [
    'You\'ve been on air for 15 minutes.',
    'You\'ve been on air for 30 minutes.',
    'You\'ve been on air for 45 minutes.',
    'You\'ve been on air for an hour.',
    'You\'ve been on air for 1 hour and 30 minutes.'
  ]);
  assert.deepEqual(show.openKinds(), []);
});

test('reloading mid-show does not replay old milestones', () => {
  const show = new Show([host(), person('Sam')]);
  show.onAirSince = START - 40 * 60_000;
  assert.deepEqual(kinds(show.converse(120, ['Alex', 'Sam'])), []);
});

test('sustained clipping suggests a lower gain, and using it resolves the cue', () => {
  const show = new Show([host(), person('Sam', { raw: (now) => (now % 1000 < 500
    ? { level: 0.12, peak: 1 } : { level: 0.08, peak: 0.6 }) })]);
  const cues = show.run(60);
  assert.deepEqual(kinds(cues), ['clipping']);
  assert.equal(cues[0].from, 'Engineer');
  assert.deepEqual(cues[0].action, { label: 'Turn down to 70%', type: 'gain', args: { peerId: 'id-Sam', gain: 70 } });
  show.people[1].gain = 70;
  show.people[1].raw = () => ({ level: 0.07, peak: 0.7 });
  show.tick();
  assert.deepEqual(show.openKinds(), []);
});

test('one loud laugh is not clipping', () => {
  const show = new Show([host(), person('Sam')]);
  show.converse(30, ['Alex', 'Sam']);
  show.people[1].raw = () => ({ level: 0.3, peak: 1 });
  show.run(0.5);
  show.people[1].raw = null;
  assert.deepEqual(kinds(show.converse(60, ['Alex', 'Sam'])), []);
});

test('a clearly quieter guest gets a concrete gain that fixes the problem', () => {
  const show = new Show([host(), person('Sam'), person('Priya', { voice: 0.035 })]);
  const cues = show.converse(180, ['Alex', 'Sam', 'Priya']);
  assert.deepEqual(kinds(cues), ['too-quiet']);
  assert.equal(cues[0].text, 'Priya is much quieter than everyone else.');
  assert.equal(cues[0].action.type, 'gain');
  assert.equal(cues[0].action.args.peerId, 'id-Priya');
  assert.equal(cues[0].action.args.gain, 200);
  show.people[2].gain = 200;
  show.converse(5, ['Alex', 'Sam', 'Priya']);
  assert.deepEqual(show.openKinds(), []);
  assert.deepEqual(kinds(show.converse(300, ['Alex', 'Sam', 'Priya'])), []);
});

test('a clearly louder guest is turned down', () => {
  const show = new Show([host({ voice: 0.06 }), person('Sam', { voice: 0.06 }), person('Priya', { voice: 0.2 })]);
  const cues = show.converse(120, ['Alex', 'Sam', 'Priya']);
  assert.deepEqual(kinds(cues), ['too-loud']);
  const { gain } = cues[0].action.args;
  assert.ok(gain >= 25 && gain <= 40, `gain ${gain}`);
});

test('with two people only the odd one out is named', () => {
  const show = new Show([host(), person('Sam', { voice: 0.03 })]);
  const cues = show.converse(300, ['Alex', 'Sam']);
  assert.deepEqual(kinds(cues), ['too-quiet']);
  assert.equal(cues[0].text, 'Sam is much quieter than you.');
});

test('a fader already at the top leads to advice, not a useless button', () => {
  const show = new Show([host(), person('Sam', { voice: 0.015, gain: 200, noise: 0.001 })]);
  const [cue] = show.converse(120, ['Alex', 'Sam']);
  assert.equal(cue.kind, 'too-quiet');
  assert.equal(cue.action, undefined);
  assert.match(cue.text, /closer to the mic/);
});

test('someone listening quietly is not called quieter, even with a noisy fan', () => {
  const show = new Show([host(), person('Sam'), person('Priya', { noise: 0.02 })]);
  assert.deepEqual(kinds(show.converse(200, ['Alex', 'Sam'])), []);
});

test('connection trouble must last, and lost replaces poor', () => {
  const show = new Show([host(), person('Sam')]);
  const talk = (seconds) => show.converse(seconds, ['Alex']);
  show.people[1].link = 'poor';
  assert.deepEqual(kinds(talk(5)), []);
  show.people[1].link = 'good';
  assert.deepEqual(kinds(talk(5)), []);
  show.people[1].link = 'poor';
  assert.deepEqual(kinds(talk(30)), ['link-poor']);
  show.people[1].link = 'lost';
  assert.deepEqual(kinds(talk(30)), ['link-lost']);
  assert.deepEqual(show.openKinds(), ['link-lost']);
  show.people[1].link = 'good';
  talk(1);
  assert.deepEqual(show.openKinds(), []);
});

test('a flapping connection is announced once a minute at most', () => {
  const show = new Show([host(), person('Sam')]);
  const cues = show.run(120, (at) => {
    show.people[0].talking = at % 9 < 8;
    show.people[1].link = at % 20 < 10 ? 'poor' : 'good';
  });
  assert.ok(cues.length <= 2, kinds(cues).join());
});

test('an unmuted mic that sends nothing is reported, a muted one is not', () => {
  const flat = () => ({ level: 0, peak: 0 });
  const show = new Show([host(), person('Sam', { raw: flat }), person('Priya', { raw: flat, muted: true })]);
  const cues = show.converse(400, ['Alex']);
  assert.deepEqual(kinds(cues), ['silent-mic']);
  assert.equal(cues[0].peerId, 'id-Sam');
  show.people[1].raw = null;
  show.converse(20, ['Alex', 'Sam']);
  assert.deepEqual(show.openKinds(), []);
});

test('a mic that silences its own pauses is not reported', () => {
  const show = new Show([host(), person('Sam', { noise: 0 })]);
  show.converse(60, ['Alex', 'Sam']);
  assert.deepEqual(kinds(show.converse(180, ['Alex'])), []);
});

test('a waiting guest can be let in, and the cue clears when they are', () => {
  const show = new Show([host()], { onAir: false });
  show.waiting = [{ peerId: 'id-Jo', name: 'Jo', since: START }];
  const cues = show.run(120);
  assert.deepEqual(kinds(cues), ['guest-waiting']);
  assert.equal(cues[0].from, 'Screener');
  assert.deepEqual(cues[0].action, { label: 'Let Jo in', type: 'admit', args: { peerId: 'id-Jo' } });
  show.waiting = [];
  show.tick();
  assert.deepEqual(show.openKinds(), []);
});

test('leaving resolves every cue about that person and forgets them', () => {
  const show = new Show([host(), person('Sam', { link: 'lost' })]);
  show.converse(10, ['Alex']);
  assert.deepEqual(show.openKinds(), ['link-lost']);
  show.people.pop();
  show.converse(90, ['Alex']);
  assert.deepEqual(show.openKinds(), []);
  assert.equal(show.crew.people.size, 1);
  assert.equal(show.crew.conditions.size, 0);
});

test('many problems at once are paced, and dead air jumps the queue', () => {
  const show = new Show([host()]);
  show.waiting = Array.from({ length: 30 }, (_, i) => ({ peerId: `w${i}`, name: `Guest ${i}`, since: START }));
  const cues = show.run(60);
  const calm = cues.filter((cue) => cue.severity !== 'urgent');
  assert.ok(calm.length <= MAX_CUES_PER_MINUTE);
  assert.ok(kinds(cues).includes('dead-air'));
  for (let i = 1; i < calm.length; i++) assert.ok(calm[i].at - calm[i - 1].at >= MIN_CUE_GAP_MS);
});

test('time that was not observed does not count', () => {
  const show = new Show([host(), person('Sam')]);
  show.converse(20, ['Alex', 'Sam']);
  show.hush();
  assert.deepEqual(kinds(show.tick(5 * 60_000)), []);
  assert.deepEqual(kinds(show.tick(-60_000)), []);
});

test('cues follow the contract and never repeat an id', () => {
  const show = new Show([
    host(), person('Sam', { voice: 0.02 }), person('', { peerId: 'blank', link: 'lost' }),
    person('Priya', { raw: () => ({ level: 0, peak: 0 }) })
  ]);
  show.waiting = [{ peerId: 'w', name: 'Jo  \n Lee', since: START }];
  show.converse(1000, ['Alex', 'Sam']);
  assert.ok(show.cues.length >= 5);
  assert.equal(new Set(show.cues.map((cue) => cue.id)).size, show.cues.length);
  for (const cue of show.cues) {
    assert.ok(['info', 'warn', 'urgent'].includes(cue.severity));
    assert.ok(['Producer', 'Engineer', 'Screener'].includes(cue.from));
    assert.ok(cue.text.endsWith('.') && cue.text.length <= 110 && !cue.text.includes('\n'), cue.text);
    if (cue.action) assert.ok(ACTIONS.includes(cue.action.type));
  }
});
