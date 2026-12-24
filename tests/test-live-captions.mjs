/**
 * test-live-captions.mjs
 * Speech cutting and text checks run on made-up sound. The pipeline tests use
 * the real relay and ffmpeg with a stand-in for whisper. The last test uses
 * macOS `say` and the real whisper.cpp when both are there.
 * Run: node tests/test-live-captions.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { LiveRelay } from '../server/lib/live-relay.js';
import { LiveCaptions, SpeechCutter, loudestPerson, onlyVoice, spokenText } from '../server/lib/live-captions.js';
import * as whisper from '../server/lib/whisper-transcriber.js';

const RATE = 16_000;
const START = 1_800_000_000_000;
const ROOM = 'room-a';
const WEBM = 'audio/webm;codecs=opus';
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const needsFfmpeg = { skip: !hasFfmpeg && 'ffmpeg is not installed' };

/** [[seconds, loudness], ...] as 16-bit sound. Loud parts wobble like syllables. */
function sound(parts) {
  const samples = [];
  for (const [seconds, loudness] of parts) {
    for (let i = 0; i < seconds * RATE; i++) {
      const t = i / RATE;
      const syllable = 0.55 + 0.45 * Math.sin(2 * Math.PI * 4 * t);
      const noise = 0.0008 * Math.sin(i * 12.9898);
      samples.push(Math.round(32767 * (noise + loudness * syllable * Math.sin(2 * Math.PI * 220 * t))));
    }
  }
  return Buffer.from(Int16Array.from(samples).buffer);
}

function cut(pcm, step = 4096) {
  const said = [];
  const cutter = new SpeechCutter((utterance) => said.push(utterance));
  for (let at = 0; at < pcm.length; at += step) cutter.feed(pcm.subarray(at, at + step));
  cutter.flush();
  return said.map(({ pcm: bytes, start, end, voiced }) => ({
    start: start / RATE, end: end / RATE, voiced, seconds: bytes.length / 2 / RATE
  }));
}

const near = (actual, expected, within = 0.15) =>
  assert.ok(Math.abs(actual - expected) <= within, `${actual} is not near ${expected}`);

/** The same container a browser sends. */
function webm(pcm) {
  return execFileSync('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', '16000', '-ac', '1', '-i', 'pipe:0',
    '-c:a', 'libopus', '-f', 'webm', '-live', '1', '-cluster_time_limit', '250', 'pipe:1'],
  { input: pcm, maxBuffer: 64 * 1024 * 1024 });
}

async function until(check, what, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const isRunning = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const tempFolders = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('openstudio-captions-'));

/** Stands in for whisper: remembers what it was asked, and answers what it is told. */
function fakeWhisper(answer = () => 'Hello there everyone.') {
  const fake = {
    calls: [],
    running: 0,
    most: 0,
    ready: true,
    isReady: async () => fake.ready,
    async transcribeWords(file, options) {
      const size = fs.statSync(file).size;
      const call = { file, language: options.language, names: options.names, seconds: (size - 44) / 2 / RATE };
      fake.calls.push(call);
      fake.running += 1;
      fake.most = Math.max(fake.most, fake.running);
      try {
        const text = await answer(call, options, fake.calls.length);
        return { language: 'en', words: text.split(' ').filter(Boolean).map((word) => ({ start: 0, end: 0, text: word })) };
      } finally {
        fake.running -= 1;
      }
    }
  };
  return fake;
}

function setup(t, transcriber = fakeWhisper(), options = {}) {
  const relay = new LiveRelay();
  const captions = new LiveCaptions({ relay, transcriber, ...options, limits: { lingerMs: 20, restartMinMs: 20, ...options.limits } });
  const heard = [];
  const statuses = [];
  captions.on('caption', ({ roomId, caption }) => heard.push({ roomId, ...caption }));
  captions.on('status', ({ status }) => statuses.push(status.status));
  t.after(() => captions.close());
  const broadcast = (bytes, roomId = ROOM) => {
    relay.start(roomId, { mimeType: WEBM });
    relay.push(roomId, bytes.subarray(0, 600));
    return () => { for (let at = 600; at < bytes.length; at += 4000) relay.push(roomId, bytes.subarray(at, at + 4000)); };
  };
  return { relay, captions, transcriber, heard, statuses, broadcast };
}

test('speech is cut at pauses, with the right times', () => {
  const said = cut(sound([[1, 0], [2, 0.2], [1, 0], [1.5, 0.1], [2, 0]]));
  assert.equal(said.length, 2);
  near(said[0].start, 1);
  near(said[0].end, 3);
  near(said[1].start, 4);
  near(said[1].end, 5.5);
  near(said[0].seconds, 2.5, 0.2);
});

test('the size of the pieces makes no difference', () => {
  const pcm = sound([[0.5, 0], [2, 0.2], [1, 0], [1, 0.1]]);
  const whole = cut(pcm, pcm.length);
  assert.equal(whole.length, 2);
  assert.deepEqual(cut(pcm, 1), whole);
  assert.deepEqual(cut(pcm, 961), whole);
});

test('short gaps between words do not cut, clicks and silence are ignored', () => {
  assert.equal(cut(sound([[1, 0.2], [0.3, 0], [1, 0.2], [0.3, 0], [1, 0.2], [1, 0]])).length, 1);
  assert.equal(cut(sound([[5, 0], [0.05, 0.5], [5, 0]])).length, 0);
  assert.equal(cut(Buffer.alloc(RATE * 20)).length, 0);
});

test('someone who never pauses is cut within 12 seconds, and nothing is lost', () => {
  const said = cut(sound([[0.5, 0], [40, 0.2], [1, 0]]));
  assert.ok(said.length >= 4);
  for (const { seconds } of said) assert.ok(seconds <= 12.01, `${seconds}`);
  near(said[0].start, 0.5);
  near(said.at(-1).end, 40.5, 0.3);
  for (let i = 1; i < said.length; i++) near(said[i].start, said[i - 1].end, 0.3);
});

test('what whisper invents is dropped, what people say is kept', () => {
  for (const [text, voiced] of [
    ['', 1], ['[Music]', 4], ['(applause) *sighs* ♪♪', 3], ['...', 1], ['you', 2], ['Thank you for watching.', 6],
    ['Thanks for watching!', 1], ['Subtitles by the Amara.org community', 5], ['ご視聴ありがとうございました', 3],
    ['Thank you.', 8], ['Oh.', 10], ['We are', 11], [`${'and the '.repeat(20)}`, 9], ['la '.repeat(30), 9],
    ['x'.repeat(200), 1]
  ]) assert.equal(spokenText(text, voiced), null, text);
  for (const [text, voiced, expected = text] of [
    ['Thank you.', 0.7], ['Yes.', 0.3], ['No, no, no, no!', 1.5],
    ['Thank you for watching over my dog while I was sailing.', 3],
    ['- Welcome back to the show.', 1.5, 'Welcome back to the show.'],
    ['[Music] Good\u0007 evening\u202E, London.', 2, 'Good evening, London.'],
    ['今日は天気がいいですね', 2]
  ]) assert.equal(spokenText(text, voiced), expected);
});

test('the speaker is the clearly loudest person, or unknown', () => {
  const at = (time, sam, jo) => ({ at: time, people: [{ peerId: 's', name: 'Sam', level: sam }, { peerId: 'j', name: 'Jo', level: jo }] });
  assert.deepEqual(loudestPerson([at(0, 0.001, 0.2), at(1000, 0.1, 0.002), at(2000, 0.001, 0.002), at(3000, 0.09, 0.01)], 900, 3000), { peerId: 's', name: 'Sam' });
  assert.equal(loudestPerson([at(1000, 0.1, 0.09)], 900, 3000), null);
  assert.equal(loudestPerson([at(1000, 0.1, 0), at(2000, 0, 0.1)], 900, 3000), null);
  assert.equal(loudestPerson([at(1000, 0.002, 0.001)], 900, 3000), null);
  assert.equal(loudestPerson([], 0, 1000), null);
  // A guest who adds an order right after the host is not taken for the host
  const hostThenGuest = [at(1000, 0.1, 0), at(2000, 0.1, 0), at(3000, 0.1, 0), at(4000, 0, 0.1)];
  assert.equal(loudestPerson(hostThenGuest, 900, 4000).peerId, 's');
  assert.equal(onlyVoice(hostThenGuest, 900, 4000, 's'), false);
  assert.equal(onlyVoice(hostThenGuest, 900, 1500, 's'), true);
  assert.equal(onlyVoice([], 0, 1000, 's'), false);
});

test('a broadcast becomes captions with a time and a speaker', needsFfmpeg, async (t) => {
  // A clock that follows the sound, as if it were sent live.
  let decoder = null;
  const now = () => START + (decoder?.samples ?? 0) / 16;
  const { captions, transcriber, heard, statuses, broadcast, relay } = setup(t, fakeWhisper(), { now });
  const push = broadcast(webm(sound([[0.5, 0], [2, 0.2], [1, 0], [5, 0.2], [1.5, 0]])));
  assert.equal(captions.status(ROOM).status, 'idle');
  const release = captions.watch(ROOM);
  await until(() => captions.decoders.size === 1, 'the decoder');
  [decoder] = captions.decoders;
  assert.equal(relay.info(ROOM).listeners, 0);
  const report = (sam, alex) => captions.observe(ROOM, { people: [
    { peerId: 'g', name: 'Sam', level: sam, muted: false }, { peerId: 'h', name: 'Alex', level: alex, muted: false },
    { peerId: 'm', name: 'Muted', level: 0.9, muted: true }, { peerId: 'u', name: 'Unknown', level: null, muted: false }
  ] });
  report(0.1, 0.001);
  captions.rooms.get(ROOM).heard[0].at = START + 1500;
  report(0.001, 0.1);
  captions.rooms.get(ROOM).heard[1].at = START + 6000;
  push();
  await until(() => heard.length === 2, 'two captions');
  const [first, second] = heard;
  assert.equal(first.text, 'Hello there everyone.');
  assert.equal(first.speaker, 'Sam');
  assert.equal(first.speakerId, 'g');
  assert.equal(second.speaker, 'Alex');
  near((first.start - START) / 1000, 0.5);
  near((first.end - START) / 1000, 2.5);
  near((second.start - START) / 1000, 3.5);
  near((second.end - START) / 1000, 8.5);
  assert.deepEqual(captions.recent(ROOM).map(({ id }) => id), [first.id, second.id]);
  assert.equal(transcriber.calls[1].language, 'auto');
  assert.equal(captions.status(ROOM).status, 'on');
  assert.ok(statuses.includes('starting') && statuses.at(-1) === 'on');

  const { pid } = [...captions.decoders][0].child;
  release();
  release();
  await until(() => captions.stats().decoders === 0, 'the decoder to stop');
  assert.equal(isRunning(pid), false);
  assert.equal(captions.status(ROOM).status, 'idle');
  assert.equal(captions.recent(ROOM).length, 2);
  assert.equal(captions.heartbeat, null);
});

test('nothing runs without a follower, and a quick reconnect keeps the decoder', needsFfmpeg, async (t) => {
  const { captions, broadcast } = setup(t, fakeWhisper(), { limits: { lingerMs: 200 } });
  broadcast(webm(sound([[3, 0.2]])))();
  captions.observe(ROOM, { people: [] });
  assert.deepEqual(captions.stats(), { rooms: 0, decoders: 0, listeners: 0, transcribing: false });
  captions.watch(ROOM)();
  const release = captions.watch(ROOM);
  await until(() => captions.decoders.size === 1, 'the decoder');
  const [decoder] = captions.decoders;
  release();
  captions.watch(ROOM);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.ok(captions.decoders.has(decoder));
});

test('a restarted broadcast and a follower who comes early both work', needsFfmpeg, async (t) => {
  const { captions, relay, heard, broadcast } = setup(t);
  const bytes = webm(sound([[0.3, 0], [2, 0.2], [1, 0]]));
  captions.watch(ROOM);
  assert.equal(captions.status(ROOM).status, 'off');
  let push = broadcast(bytes);
  await until(() => captions.decoders.size === 1, 'the first decoder');
  push();
  await until(() => heard.length === 1, 'the first caption');
  push = broadcast(bytes);
  await until(() => captions.rooms.get(ROOM).decoder?.child.stdin.writableEnded === false, 'the second decoder');
  push();
  await until(() => heard.length === 2, 'the second caption');
  relay.stop(ROOM);
  await until(() => captions.stats().decoders === 0, 'the decoders to stop');
  assert.equal(captions.status(ROOM).status, 'off');
});

test('a malformed broadcast is retried without a rush, and a good one recovers', needsFfmpeg, async (t) => {
  const { captions, relay, heard, broadcast } = setup(t, fakeWhisper(), { limits: { restartMinMs: 40 } });
  let started = 0;
  const { tap } = relay;
  relay.tap = function (...args) { started += 1; return tap.apply(this, args); };
  const good = webm(sound([[0.3, 0], [2, 0.2], [1, 0]]));
  const bad = Buffer.from(good);
  bad.fill(0xff, 60, 250); // the description of the sound
  relay.start(ROOM, { mimeType: WEBM });
  relay.push(ROOM, bad);
  // The relay may refuse it too, so hand it over as a stream that looks fine.
  const state = relay.rooms.get(ROOM);
  state.init = Buffer.from('not a webm file at all'.repeat(50));
  state.initComplete = true;
  captions.watch(ROOM);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(started >= 1 && started <= 5, `${started} starts`);
  assert.equal(heard.length, 0);
  const push = broadcast(good);
  await until(() => relay.rooms.get(ROOM).listeners.size === 1, 'the good decoder');
  push();
  await until(() => heard.length === 1, 'a caption');
});

test('whisper knows who is at the table, and its hint is never a caption', needsFfmpeg, async (t) => {
  const names = ['Juno', 'Delia', 'Micah'];
  const asked = fakeWhisper((call, options, count) => (count === 1 ? whisper.namesHint(names) : 'Juno, why a ship?'));
  const { captions, heard, broadcast } = setup(t, asked, { namesIn: (roomId) => (roomId === ROOM ? names : []) });
  const push = broadcast(webm(sound([[0.5, 0], [1.5, 0.2], [1.5, 0], [1.5, 0.2], [1.5, 0]])));
  captions.watch(ROOM);
  await until(() => captions.decoders.size === 1, 'the decoder');
  push();
  await until(() => heard.length, 'the caption');
  assert.deepEqual(asked.calls[0].names, names);
  assert.deepEqual(heard.map(({ text }) => text), ['Juno, why a ship?']);
});

test('the hint is never a caption, also with the same name twice, one name, or many', needsFfmpeg, async (t) => {
  for (const names of [['Sam', 'Sam', 'Juno'], ['Juno'], Array.from({ length: 25 }, (_, i) => `Guest${i}`)]) {
    const asked = fakeWhisper((call, options, count) => (count === 1 ? whisper.namesHint(names) : 'Hello there everyone.'));
    const { captions, heard, broadcast } = setup(t, asked, { namesIn: () => names });
    const push = broadcast(webm(sound([[0.5, 0], [1.5, 0.2], [1.5, 0], [1.5, 0.2], [1.5, 0]])));
    captions.watch(ROOM);
    await until(() => captions.decoders.size === 1, 'the decoder');
    push();
    await until(() => heard.length, 'the caption');
    assert.deepEqual(heard.map(({ text }) => text), ['Hello there everyone.']);
  }
});

test('what the AI said is marked, whatever the browser of the host reports', needsFfmpeg, async (t) => {
  const juno = { peerId: 'ai-1', name: 'Juno' };
  for (const reported of [null, 'Harry']) {
    const asked = [];
    const aiIn = (roomId, time, known) => { asked.push({ roomId, ...time, known }); return juno; };
    const { captions, heard, broadcast } = setup(t, fakeWhisper(), { aiIn });
    const push = broadcast(webm(sound([[0.5, 0], [1.5, 0.2], [1.5, 0]])));
    const listener = { text: '', writableLength: 0, writeHead() {}, on() {}, end() {}, destroy() {}, write(text) { this.text += text; } };
    captions.handle({ method: 'GET', url: `/api/live/${ROOM}/captions`, headers: {}, socket: { remoteAddress: '1' } }, listener);
    await until(() => captions.decoders.size === 1, 'the decoder');
    if (reported) {
      const people = [{ peerId: 'h', name: reported, level: 0.2, muted: false }];
      for (let at = Date.now() - 4000; at < Date.now() + 4000; at += 200) captions.rooms.get(ROOM).heard.push({ at, people });
    }
    push();
    await until(() => heard.length, 'the caption');
    assert.deepEqual([heard[0].speaker, heard[0].speakerId], ['Juno', 'ai-1']);
    const told = JSON.parse(/event: caption\ndata: (.*)/.exec(listener.text)[1]);
    assert.deepEqual([told.speaker, told.ai], ['Juno', true]);
    assert.deepEqual(asked.at(-1), { roomId: ROOM, start: heard[0].start, end: heard[0].end, known: Boolean(reported) });
  }
});

test('one whisper at a time for all rooms, and rooms take turns', needsFfmpeg, async (t) => {
  const queued = (roomId) => captions.rooms.get(roomId)?.waiting.length > 0;
  const fake = fakeWhisper(async (call, options, count) => {
    // Rooms can only take turns once both have something to say
    if (count === 1) await until(() => queued('a') && queued('b'), 'speech from both rooms');
    await new Promise((resolve) => setTimeout(resolve, 30));
    return 'Hello there everyone.';
  });
  const { captions, heard, broadcast } = setup(t, fake);
  const bytes = webm(sound([[0.2, 0], [5, 0.2], [0.8, 0], [5, 0.2], [0.8, 0], [5, 0.2], [0.8, 0]]));
  const pushes = [broadcast(bytes, 'a'), broadcast(bytes, 'b')];
  captions.watch('a');
  captions.watch('b');
  await until(() => captions.decoders.size === 2, 'both decoders');
  for (const push of pushes) push();
  await until(() => heard.length >= 4 && !captions.job, 'the captions');
  assert.equal(fake.most, 1);
  assert.equal(new Set(heard.slice(0, 3).map(({ roomId }) => roomId)).size, 2);
});

test('speech that waited too long is skipped, and the status says so', needsFfmpeg, async (t) => {
  let release;
  const fake = fakeWhisper((call, options) => (release ? 'A later one.' : new Promise((resolve) => {
    release = () => resolve('The first one.');
    options.signal.addEventListener('abort', release);
  })));
  let now = START;
  const { captions, heard, broadcast } = setup(t, fake, { now: () => now });
  captions.watch(ROOM);
  const bytes = webm(sound([[0.3, 0], [2, 0.2], [1, 0], [5, 0.2], [1, 0]]));
  let push = broadcast(bytes);
  await until(() => captions.decoders.size === 1, 'the decoder');
  push();
  await until(() => captions.rooms.get(ROOM).waiting.length === 1, 'speech to wait');
  now += 30_000;
  release();
  await until(() => captions.status(ROOM).status === 'behind', 'the status');
  await until(() => !captions.job, 'whisper to finish');
  assert.match(captions.status(ROOM).message, /cannot keep up/);
  assert.deepEqual(heard.map(({ text }) => text), ['The first one.']);

  push = broadcast(bytes);
  await until(() => captions.rooms.get(ROOM).decoder?.child.stdin.writableEnded === false, 'the next decoder');
  push();
  await until(() => heard.length > 1 && !captions.job, 'later captions');
  now += 61_000;
  assert.notEqual(captions.status(ROOM).status, 'behind');
});

test('short remarks that pile up are transcribed together', needsFfmpeg, async (t) => {
  let release;
  const fake = fakeWhisper(() => (release ? 'And three more.' : new Promise((resolve) => {
    release = () => resolve('The first one.');
  })));
  const { captions, heard, broadcast } = setup(t, fake);
  captions.watch(ROOM);
  const push = broadcast(webm(sound([[0.3, 0], [1, 0.2], [1, 0], [1, 0.2], [1, 0], [1, 0.2], [1, 0], [1, 0.2], [1, 0]])));
  await until(() => captions.decoders.size === 1, 'the decoder');
  push();
  await until(() => captions.rooms.get(ROOM).waiting.length === 3, 'speech to wait');
  release();
  await until(() => heard.length === 2, 'both captions');
  assert.equal(fake.calls.length, 2);
  near(fake.calls[1].seconds, 3 * 1.5 + 0.6, 0.3); // with margins
});

test('a whisper that keeps failing is reported as unavailable', needsFfmpeg, async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fake = fakeWhisper(() => { throw new Error('broken'); });
  const { captions, heard, broadcast } = setup(t, fake);
  captions.watch(ROOM);
  const push = broadcast(webm(sound([[0.3, 0], [7, 0.2], [1, 0], [7, 0.2], [1, 0], [7, 0.2], [1, 0]])));
  await until(() => captions.decoders.size === 1, 'the decoder');
  push();
  await until(() => captions.status(ROOM).status === 'unavailable', 'the status');
  assert.match(captions.status(ROOM).message, /stopped working/);
  assert.equal(heard.length, 0);
  await until(() => captions.stats().decoders === 0, 'the decoder to stop');
});

test('few shows are captioned at once, and the show on the station comes first', needsFfmpeg, async (t) => {
  let own = null;
  const { captions, relay, broadcast } = setup(t, fakeWhisper(), {
    isPriority: (roomId) => roomId === own, limits: { decoders: 2, heartbeatMs: 40 }
  });
  let most = 0;
  const { add } = captions.decoders;
  captions.decoders.add = function (decoder) { add.call(this, decoder); most = Math.max(most, this.size); return this; };
  const bytes = webm(sound([[1, 0.2]]));
  const release = {};
  const captioned = () => [...captions.rooms.values()].filter(({ decoder }) => decoder).map(({ roomId }) => roomId).sort().join('');
  for (const roomId of ['a', 'b', 'c', 'd']) {
    broadcast(bytes, roomId);
    release[roomId] = captions.watch(roomId);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  await until(() => captioned() === 'ab', 'the first two');
  assert.equal(captions.status('c').status, 'unavailable');
  assert.match(captions.status('c').message, /as many shows as it can/);

  own = 'd'; // put on the station while others are being captioned
  await until(() => captioned() === 'ad', 'the station\'s own show');
  assert.equal(captions.status('b').status, 'unavailable');
  release.a();
  await until(() => captioned() === 'bd', 'the next in line');
  relay.stop('d');
  await until(() => captioned() === 'bc', 'the last one');
  assert.equal(captions.status('d').status, 'off');
  assert.equal(most, 2);
});

test('the decoder runs at low priority', needsFfmpeg, async (t) => {
  const { captions, broadcast } = setup(t);
  broadcast(webm(sound([[1, 0.2]])));
  captions.watch(ROOM);
  await until(() => captions.decoders.size === 1, 'the decoder');
  assert.equal(os.getPriority([...captions.decoders][0].child.pid), os.constants.priority.PRIORITY_LOW);
});

test('a broadcast far ahead of the clock is not captioned, also after a restart', needsFfmpeg, async (t) => {
  const { captions, broadcast } = setup(t, fakeWhisper(), { limits: { aheadMs: 10_000 } });
  const bytes = webm(sound([[8, 0.2]]));
  captions.watch(ROOM);
  let push = broadcast(bytes);
  await until(() => captions.decoders.size === 1, 'the decoder');
  push();
  await until(() => captions.rooms.get(ROOM).decoder?.samples > 7 * RATE, 'the first 8 seconds');
  assert.notEqual(captions.status(ROOM).status, 'unavailable');
  push = broadcast(bytes);
  await until(() => captions.rooms.get(ROOM).decoder?.child.stdin.writableEnded === false, 'the next decoder');
  push();
  await until(() => captions.status(ROOM).status === 'unavailable', 'the status');
  assert.match(captions.status(ROOM).message, /faster than real time/);
  await until(() => captions.stats().decoders === 0, 'the decoder to stop');
});

test('one address cannot take every place for captions', async (t) => {
  let address = '192.0.2.1';
  const { captions, relay } = setup(t, fakeWhisper(), { clientIp: () => address, limits: { listenersPerAddress: 2 } });
  relay.start(ROOM, { mimeType: WEBM });
  const server = http.createServer((req, res) => captions.handle(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); kept.length = 0; });
  const kept = [];
  const open = async () => {
    const stop = new AbortController();
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/live/${ROOM}/captions`, { signal: stop.signal });
    kept.push(res); // a response that nobody holds is closed when memory is tidied
    return { status: res.status, close: () => stop.abort() };
  };
  const first = await open();
  assert.equal(first.status, 200);
  assert.equal((await open()).status, 200);
  assert.equal((await open()).status, 429);
  address = '192.0.2.2';
  assert.equal((await open()).status, 200);
  address = '192.0.2.1';
  first.close();
  await until(() => captions.stats().listeners === 2, 'a listener to go');
  assert.equal((await open()).status, 200);
});

test('no speech recognition is said plainly, and found again later', needsFfmpeg, async (t) => {
  const fake = fakeWhisper();
  fake.ready = false;
  const { captions, broadcast } = setup(t, fake, { limits: { retryMs: 30 } });
  broadcast(webm(sound([[1, 0.2]])));
  captions.watch(ROOM);
  await until(() => captions.status(ROOM).status === 'unavailable', 'the status');
  assert.match(captions.status(ROOM).message, /no speech recognition installed/);
  assert.equal(captions.stats().decoders, 0);
  fake.ready = true;
  await until(() => captions.decoders.size === 1, 'the decoder');
  assert.notEqual(captions.status(ROOM).status, 'unavailable');
});

test('a missing ffmpeg is said plainly', async (t) => {
  const { captions, relay } = setup(t, fakeWhisper(), { ffmpeg: '/nonexistent/ffmpeg' });
  relay.start(ROOM, { mimeType: WEBM });
  captions.watch(ROOM);
  await until(() => captions.status(ROOM).status === 'unavailable', 'the status');
  assert.equal(captions.stats().decoders, 0);
});

test('listeners read captions over HTTP, within limits', needsFfmpeg, async (t) => {
  const { captions, relay, heard, broadcast } = setup(t, fakeWhisper(), { limits: { listenersPerRoom: 2 } });
  const server = http.createServer((req, res) => { if (!captions.handle(req, res)) { res.writeHead(418); res.end(); } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = `${base}/api/live/${ROOM}/captions`;
  assert.equal((await fetch(`${base}/api/live/${ROOM}`)).status, 418);
  assert.equal((await fetch(url)).status, 404);
  assert.deepEqual(captions.stats().rooms, 0);

  const listen = async (headers = {}) => {
    const stop = new AbortController();
    const res = await fetch(url, { headers, signal: stop.signal });
    const stream = { status: res.status, type: res.headers.get('content-type'), raw: '', ended: false, close: () => stop.abort() };
    (async () => {
      const decoder = new TextDecoder();
      for await (const bytes of res.body) stream.raw += decoder.decode(bytes, { stream: true });
      stream.ended = true;
    })().catch(() => {});
    return stream;
  };
  const push = broadcast(webm(sound([[0.3, 0], [2, 0.2], [1, 0]])));
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  const one = await listen();
  assert.equal(one.status, 200);
  assert.match(one.type, /^text\/event-stream/);
  await until(() => captions.decoders.size === 1, 'the decoder');
  push();
  await until(() => one.raw.includes('event: caption\n'), 'the caption');
  assert.ok(one.raw.includes('event: caption-status'));
  assert.ok(one.raw.includes('"speaker":null') && !one.raw.includes('speakerId'));

  const two = await listen();
  await until(() => two.raw.includes('Hello there'), 'the recent caption');
  assert.equal((await fetch(url)).status, 503);
  assert.equal(captions.stats().listeners, 2);
  two.close();
  await until(() => captions.stats().listeners === 1, 'a listener to go');
  const again = await listen({ 'Last-Event-ID': heard[0].id });
  await until(() => again.raw.includes('caption-status'), 'the status');
  assert.ok(!again.raw.includes('Hello there'));

  relay.stop(ROOM);
  captions.closeRoom(ROOM);
  await until(() => one.ended && again.ended, 'the streams to end');
  assert.ok(one.raw.endsWith('event: end\ndata: {"reason":"show-ended"}\n\n'));
  assert.deepEqual({ ...captions.stats(), decoders: 0 }, { rooms: 0, decoders: 0, listeners: 0, transcribing: false });
  await until(() => captions.stats().decoders === 0, 'the decoder to stop');
});

test('closing stops whisper and ffmpeg and leaves no files', needsFfmpeg, async (t) => {
  const before = tempFolders();
  let aborted = false;
  const fake = fakeWhisper((call, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error('stopped')); });
  }));
  const { captions, relay, broadcast, heard } = setup(t, fake);
  const push = broadcast(webm(sound([[0.3, 0], [2, 0.2], [1, 0]])));
  captions.watch(ROOM);
  await until(() => captions.decoders.size === 1, 'the decoder');
  const { pid } = [...captions.decoders][0].child;
  push();
  await until(() => fake.calls.length === 1, 'whisper');
  assert.ok(fs.existsSync(fake.calls[0].file));
  await captions.close();
  assert.equal(aborted, true);
  assert.equal(isRunning(pid), false);
  assert.deepEqual(tempFolders(), before);
  assert.equal(relay.listenerCount('listeners'), 0);
  assert.equal(heard.length, 0);
});

const canSpeak = hasFfmpeg && process.platform === 'darwin' && await whisper.isReady();
test('real speech, real whisper', { skip: !canSpeak && 'needs macOS and whisper.cpp' }, async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'openstudio-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const spoken = path.join(folder, 'speech.aiff');
  execFileSync('say', ['-o', spoken, 'Welcome back. [[slnc 1500]] Today we are sailing around the world with two people on board.']);
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', spoken, '-f', 's16le', '-ar', '16000', '-ac', '1', 'pipe:1'], { maxBuffer: 1 << 26 });
  const { captions, heard, broadcast } = setup(t, whisper);
  const push = broadcast(webm(Buffer.concat([Buffer.alloc(RATE), pcm, Buffer.alloc(RATE * 3)])));
  captions.watch(ROOM);
  await until(() => captions.decoders.size === 1, 'the decoder');
  push();
  await until(() => heard.length > 0 && /board/i.test(heard.at(-1).text), 'the captions', 25_000);
  t.diagnostic(heard.map(({ text }) => text).join(' | '));
  assert.match(heard.map(({ text }) => text).join(' '), /welcome back.*sailing around the world/i);
});
