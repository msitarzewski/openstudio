/**
 * demo.js
 * A recorded show at the studio's own table. Every voice is a separate recording,
 * so taking somebody's chair really takes their voice out of what you hear.
 */

import { SEATS } from './studio/js/seating.js';
import { createTableScene } from './studio/js/ui/table-scene.js';

const $ = (id) => document.getElementById(id);
const [stage, names, you, caption, big, play, seek, note] = ['stage', 'names', 'you', 'caption', 'big-play', 'play', 'seek', 'chair-note'].map($);
const PLAY = 'M8 5v14l11-7z';
const PAUSE = 'M6 5h4v14H6zM14 5h4v14h-4z';
const clockOf = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

const show = await (await fetch('demo/show.json')).json();
let chair = '';
let context = null;
let voices = null;        // name -> { buffer, gain, pan, analyser, source }
let playing = false;
let place = 0;            // seconds into the show, when nothing plays
let startedAt = 0;
let present = '';
let loading = false;

const scene = createTableScene({ onLayout: () => label() });
stage.prepend(scene.element);

const now = () => Math.min(show.duration, playing ? Math.max(0, context.currentTime - startedAt) : place);
const others = () => show.people.filter(({ name, from = 0 }) => name !== chair && now() >= from);
const seatOf = (name) => show.people.filter((person) => person.name !== chair).findIndex((person) => person.name === name);

function seatPeople() {
  const key = `${chair}/${others().map(({ name }) => name)}`;
  if (key === present) return;
  present = key;
  scene.update({
    live: true,
    me: { muted: !chair },
    people: others().map(({ name, ai }) => ({ seat: seatOf(name), name, ai: Boolean(ai), muted: false }))
  });
  names.replaceChildren(...others().map(({ name, ai }) => {
    const tag = document.createElement('span');
    tag.textContent = name;
    tag.dataset.name = name;
    if (ai) {
      tag.className = 'ai';
      tag.append(' ', Object.assign(document.createElement('small'), { textContent: 'AI voice' }));
    }
    return tag;
  }));
  you.hidden = !chair;
  you.textContent = `You, as ${chair}`;
  label();
}

/** Names go above the heads. */
function label() {
  for (const tag of names.children) {
    const spot = scene.placeOf(seatOf(tag.dataset.name));
    if (!spot) return;
    tag.style.left = `${spot.x}px`;
    tag.style.top = `${Math.max(28, spot.y - 0.2 * spot.metre)}px`;
  }
}

/** In a chair you hear people from where they sit. The audience hears the show from the middle. */
function mix() {
  if (!voices) return;
  for (const [name, { gain, pan }] of voices) {
    gain.gain.setTargetAtTime(name === chair ? 0 : Math.SQRT2, context.currentTime, 0.02);
    pan.pan.setTargetAtTime(chair && name !== chair ? SEATS[seatOf(name)].pan : 0, context.currentTime, 0.02);
  }
}

function loudness({ analyser, samples }) {
  analyser.getFloatTimeDomainData(samples);
  return Math.min(1, Math.sqrt(Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length)) * 1.6);
}

function draw() {
  const time = now();
  seatPeople();
  if (playing) {
    const level = new Map([...voices].map(([name, voice]) => [name, loudness(voice)]));
    scene.levels((seat) => (seat === 'me' ? level.get(chair) ?? 0 : level.get(others().find(({ name }) => seatOf(name) === seat)?.name) ?? 0));
  } else {
    scene.levels(() => 0);
  }
  const line = show.lines.findLast(({ start, end }) => time >= start - 0.1 && time < end + 0.5);
  caption.hidden = !line || !voices;
  if (line) {
    const self = line.who === chair;
    const ai = show.people.find(({ name }) => name === line.who).ai;
    $('caption-name').textContent = self ? `${line.who} (you, so you don’t hear this)` : ai ? `${line.who} (AI)` : line.who;
    $('caption-text').textContent = line.text;
    caption.classList.toggle('ai', Boolean(ai));
    caption.classList.toggle('self', self);
  }
  if (document.activeElement !== seek || playing) seek.value = time;
  seek.setAttribute('aria-valuetext', `${clockOf(time)} of ${clockOf(show.duration)}`);
  $('clock').textContent = `${clockOf(time)} / ${clockOf(show.duration)}`;
  if (playing && time >= show.duration) stop(0);
  if (playing) requestAnimationFrame(draw);
}

async function load() {
  context = new AudioContext({ sampleRate: 24000 });
  const awake = context.resume(); // while this still counts as a click
  const found = await Promise.all(show.people.map(async ({ name }) => {
    const answer = await fetch(`demo/${name.toLowerCase()}.mp3`);
    if (!answer.ok) throw new Error(`${name}: ${answer.status}`);
    return [name, await context.decodeAudioData(await answer.arrayBuffer())];
  }));
  await awake;
  voices = new Map(found.map(([name, buffer]) => {
    const analyser = new AnalyserNode(context, { fftSize: 512 });
    const gain = new GainNode(context);
    const pan = new StereoPannerNode(context);
    analyser.connect(gain).connect(pan).connect(context.destination);
    return [name, { buffer, analyser, gain, pan, samples: new Float32Array(512), source: null }];
  }));
}

function start() {
  if (place >= show.duration - 0.1) place = 0;
  mix();
  const at = context.currentTime + 0.05;
  for (const voice of voices.values()) {
    voice.source = new AudioBufferSourceNode(context, { buffer: voice.buffer });
    voice.source.connect(voice.analyser);
    voice.source.start(at, place);
  }
  startedAt = at - place;
  playing = true;
  button();
  requestAnimationFrame(draw);
}

function stop(where = now()) {
  place = where;
  playing = false;
  for (const { source } of voices.values()) source.stop();
  button();
  draw();
}

function button() {
  $('play-shape').setAttribute('d', playing ? PAUSE : PLAY);
  play.setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

big.addEventListener('click', async () => {
  if (loading) return;
  loading = true;
  big.lastElementChild.textContent = 'Loading…';
  try {
    await load();
    seek.max = show.duration;
    seek.disabled = play.disabled = false;
    big.hidden = true;
    play.focus({ preventScroll: true });
    start();
  } catch (error) {
    console.error('[Demo]', error);
    voices = null;
    big.lastElementChild.textContent = 'That didn’t load. Try again';
  }
  loading = false;
});

play.addEventListener('click', async () => {
  await context.resume();
  if (playing) stop();
  else start();
});

seek.addEventListener('input', () => {
  const where = Number(seek.value);
  if (playing) { stop(where); start(); } else { place = where; draw(); }
});

document.querySelector('.chairs').addEventListener('change', ({ target }) => {
  chair = target.value;
  const [other] = show.people.filter(({ name, ai }) => name !== chair && !ai);
  note.textContent = chair
    ? `You hear everybody except ${chair}. ${other.name} sits across from you.`
    : 'You hear the show as listeners do: everybody, from the middle.';
  mix();
  draw();
});

$('transcript').append(...show.lines.reduce((list, { who, text }) => {
  if (list.at(-1)?.who === who) list.at(-1).text += ` ${text}`;
  else list.push({ who, text });
  return list;
}, []).map(({ who, text }) => {
  const line = document.createElement('p');
  const ai = show.people.find(({ name }) => name === who).ai;
  line.append(Object.assign(document.createElement('strong'), { textContent: `${who}${ai ? ' (AI voice)' : ''}: ` }), text);
  return line;
}));

seek.max = show.duration;
draw();
