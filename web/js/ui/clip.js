/**
 * clip.js
 * A passage of a show as a tall video: the table, lit by whoever speaks, with
 * the words. Made in this browser from the episode's own sound, at the speed of
 * playing it. An AI voice is named as one for as long as it speaks.
 */

import { el, icon } from './dom.js';
import { computeEditedDuration, findNextPlayableTime, formatShortSeconds, isWordCut, normalizeCuts } from './editor-model.js';
import { SEATS } from '../seating.js';
import { createTableScene } from './table-scene.js';

const WIDTH = 1080;
const HEIGHT = 1920;
const FORMATS = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'];
export const LONGEST_CLIP = 180;
const PHRASE_WORDS = 7;
const PHRASE_LETTERS = 38;

/**
 * Words as they appear on screen: a few at a time, never two speakers together.
 * @param {Array<{ start: number, end: number, text: string, speaker: string }>} words
 */
export function phrases(words) {
  const list = [];
  let current = null;
  for (const word of words) {
    const letters = current ? current.words.reduce((sum, { text }) => sum + text.trim().length + 1, 0) : 0;
    const previous = current?.words.at(-1);
    if (!current || current.speaker !== word.speaker || current.words.length >= PHRASE_WORDS
      || letters + word.text.trim().length > PHRASE_LETTERS || word.start - previous.end > 0.8 || /[.!?…]$/.test(previous.text.trim())) {
      current = { speaker: word.speaker, start: word.start, end: word.end, words: [] };
      list.push(current);
    }
    current.words.push(word);
    current.end = word.end;
  }
  return list;
}

/** What is on screen at this moment: a phrase stays until the next one, but not through a long pause. */
export function phraseAt(list, time) {
  const phrase = list.findLast(({ start }) => start <= time + 0.05);
  return phrase && time < phrase.end + 1 ? phrase : null;
}

/**
 * @param {object} options
 * @param {string} options.audioUrl
 * @param {object} options.episode - as the station gives it to the editor
 * @param {number} options.start @param {number} options.end - seconds in the uncut show
 * @param {HTMLCanvasElement} options.canvas - drawn on, so that people can watch
 * @param {(part: number) => void} options.onProgress
 * @param {AbortSignal} options.signal
 * @returns {Promise<Blob>}
 */
export async function filmClip({ audioUrl, episode, start, end, title, canvas, onProgress, signal }) {
  const mimeType = FORMATS.find((type) => window.MediaRecorder?.isTypeSupported(type));
  if (!mimeType || !canvas.captureStream) throw new Error('This browser cannot make videos. Try Chrome, Edge or Safari.');
  const cuts = normalizeCuts(episode.cuts || [], episode.duration);
  const words = (episode.words || []).filter((word) => word.end > start && word.start < end && !isWordCut(word, cuts));
  const lines = phrases(words);
  const speaking = [...new Set(words.map(({ speaker }) => speaker))];
  const cast = speaking.map((id) => episode.speakers?.find((speaker) => speaker.id === id) || { id, name: '' });
  const seatOf = new Map(cast.slice(0, SEATS.length).map(({ id }, i) => [id, i]));

  // The fewer people, the closer the camera
  const scene = createTableScene({ size: [WIDTH, HEIGHT], closer: seatOf.size <= 3 ? 0.62 : seatOf.size <= 5 ? 0.86 : 1 });
  const context = new AudioContext();
  const awake = context.resume(); // while this still counts as a click
  const audio = new Audio();
  const cleanUp = [];
  let recorder = null;
  try {
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    const paint = canvas.getContext('2d', { alpha: false });
    scene.update({
      live: true,
      me: { muted: true },
      people: [...seatOf].map(([id, seat]) => {
        const { name, ai } = cast.find((speaker) => speaker.id === id);
        return { seat, name: name || '', ai: Boolean(ai), muted: false };
      })
    });
    const [drawn] = await Promise.all([scene.ready(), document.fonts.load('600 64px "Space Grotesk"'), document.fonts.load('500 40px Inter')]);
    if (!drawn) throw new Error('This browser cannot draw the table, so it cannot make videos. Try another browser.');

    audio.src = audioUrl;
    const source = context.createMediaElementSource(audio);
    const analyser = new AnalyserNode(context, { fftSize: 1024 });
    const out = context.createMediaStreamDestination();
    source.connect(analyser);
    source.connect(out);
    await awake;
    const seek = (time) => new Promise((resolve, reject) => {
      audio.onseeked = resolve;
      audio.onerror = () => reject(new Error('The sound of this show could not be loaded.'));
      audio.currentTime = time;
    });
    await seek(findNextPlayableTime(start, cuts, 0) ?? start);

    const samples = new Float32Array(analyser.fftSize);
    const loudness = () => {
      analyser.getFloatTimeDomainData(samples);
      return Math.min(1, Math.sqrt(Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length)) * 1.6);
    };
    const draw = (now) => {
      const phrase = phraseAt(lines, audio.currentTime);
      const level = loudness();
      scene.levels((seat) => (seat !== 'me' && phrase && seatOf.get(phrase.speaker) === seat ? level : 0));
      scene.step(now);
      paint.drawImage(scene.element, 0, 0);
      write(paint, { title, phrase, time: audio.currentTime, speaker: cast.find(({ id }) => id === phrase?.speaker) });
    };

    // Let the lamps come up before the first word
    for (let i = 0; i < 40; i++) draw(performance.now() - 2000 + i * 50);

    const stream = new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...out.stream.getAudioTracks()]);
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 160_000 });
    const parts = [];
    cleanUp.push(() => stream.getTracks().forEach((track) => track.stop()));
    recorder.ondataavailable = ({ data }) => data.size && parts.push(data);
    const total = Math.max(0.1, computeEditedDuration(end - start, cutsWithin(cuts, start, end)));

    await new Promise((resolve, reject) => {
      let frame = 0;
      let jumping = false;
      let ending = 0;
      const stop = (error) => { cancelAnimationFrame(frame); audio.pause(); reject(error); };
      const hidden = () => document.hidden && stop(new Error('The clip stopped because this page was hidden. Keep it in view and try again.'));
      const aborted = () => stop(new DOMException('Stopped', 'AbortError'));
      document.addEventListener('visibilitychange', hidden);
      signal.addEventListener('abort', aborted);
      cleanUp.push(() => document.removeEventListener('visibilitychange', hidden), () => signal.removeEventListener('abort', aborted));
      if (signal.aborted) return aborted();
      recorder.onerror = () => stop(new Error('This browser could not make the video.'));
      recorder.onstop = resolve;
      const broken = () => stop(new Error('The sound of this show could not be loaded.'));
      audio.addEventListener('error', broken);
      cleanUp.push(() => audio.removeEventListener('error', broken));

      const tick = (now) => {
        frame = requestAnimationFrame(tick);
        const time = audio.currentTime;
        draw(now);
        if (ending) {
          if (now > ending && recorder.state !== 'inactive') { cancelAnimationFrame(frame); recorder.stop(); }
          return;
        }
        onProgress(Math.min(1, computeEditedDuration(time - start, cutsWithin(cuts, start, time)) / total));
        if (jumping) return;
        const next = findNextPlayableTime(time, cuts, 0.03);
        // Nothing is left when the rest of the passage was cut
        if (time >= end || audio.ended || (next !== null && next >= end)) {
          audio.pause();
          ending = now + 500;
          return;
        }
        if (next !== null) {
          // The film waits while the sound jumps over a cut
          jumping = true;
          recorder.pause();
          audio.pause();
          seek(next).then(() => audio.play()).then(() => { recorder.resume(); jumping = false; }).catch(stop);
        }
      };
      recorder.start(1000);
      audio.play().then(() => { frame = requestAnimationFrame(tick); }, stop);
    });
    return new Blob(parts, { type: mimeType.split(';')[0] });
  } finally {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    cleanUp.forEach((undo) => undo());
    audio.pause();
    audio.removeAttribute('src');
    scene.destroy();
    context.close();
  }
}

const cutsWithin = (cuts, start, end) => cuts
  .filter((cut) => cut.end > start && cut.start < end)
  .map((cut) => ({ start: Math.max(cut.start, start) - start, end: Math.min(cut.end, end) - start }));

/** Break words into rows that fit. */
function rows(paint, words, width) {
  const list = [[]];
  let used = 0;
  for (const word of words) {
    const size = paint.measureText(`${word.text.trim()} `).width;
    if (used + size > width && list.at(-1).length) { list.push([]); used = 0; }
    list.at(-1).push({ ...word, text: word.text.trim(), size });
    used += size;
  }
  return list;
}

function write(paint, { title, phrase, time, speaker }) {
  const shade = paint.createLinearGradient(0, HEIGHT * 0.58, 0, HEIGHT * 0.72);
  shade.addColorStop(0, 'rgba(8, 7, 10, 0)');
  shade.addColorStop(1, 'rgba(8, 7, 10, 0.82)');
  paint.fillStyle = shade;
  paint.fillRect(0, HEIGHT * 0.58, WIDTH, HEIGHT * 0.42);
  paint.textBaseline = 'alphabetic';
  paint.shadowColor = '#000';
  paint.shadowBlur = 18;

  paint.fillStyle = '#f4f1ea';
  paint.font = '600 60px "Space Grotesk", sans-serif';
  rows(paint, (title || '').split(/\s+/).filter(Boolean).map((text) => ({ text })), WIDTH - 160).slice(0, 3).forEach((row, i) => {
    paint.fillText(row.map(({ text }) => text).join(' '), 80, 210 + i * 74);
  });

  if (phrase) {
    let x = 80;
    const y = HEIGHT * 0.735;
    paint.font = '600 42px "Space Grotesk", sans-serif';
    paint.fillStyle = speaker?.ai ? '#9fdcff' : '#e3b96f';
    const mark = speaker?.ai ? ' (AI voice)' : '';
    let name = speaker?.name || '';
    while (paint.measureText(name + mark).width > WIDTH - 160) name = `${[...name].slice(0, -2).join('')}…`; // never the mark
    paint.fillText(name + mark, x, y);
    paint.font = '600 74px "Space Grotesk", sans-serif';
    rows(paint, phrase.words, WIDTH - 160).forEach((row, i) => {
      x = 80;
      for (const word of row) {
        paint.fillStyle = word.start <= time + 0.05 ? '#ffffff' : 'rgba(255, 255, 255, 0.42)';
        paint.fillText(word.text, x, y + 100 + i * 92);
        x += word.size;
      }
    });
  }
  paint.shadowBlur = 0;
}

/** The dialog around it. */
export function createClipDialog({ getEpisode, audioUrl, announce }) {
  const canvas = el('canvas', { className: 'clip-picture', width: String(WIDTH), height: String(HEIGHT), role: 'img', 'aria-label': 'Preview of the clip' });
  const title = el('input', { type: 'text', className: 'input', id: 'clip-title', maxlength: '90', autocomplete: 'off' });
  const about = el('p', { className: 'invite-section-desc' });
  const bar = el('progress', { className: 'clip-progress', max: '1', value: '0', 'aria-label': 'Making the clip', hidden: true });
  const problem = el('p', { className: 'voice-problem', role: 'alert', hidden: true });
  const make = el('button', { type: 'submit', className: 'btn btn-primary', text: 'Make the video' });
  const save = el('a', { className: 'btn btn-primary', text: 'Save the video', hidden: true });
  const closeBtn = el('button', { type: 'button', className: 'dialog-close', 'aria-label': 'Close', onclick: () => dialog.close() }, [icon('close')]);
  const form = el('form', { className: 'dialog-inner' }, [
    el('div', { className: 'dialog-header' }, [el('h2', { className: 'dialog-title', id: 'clip-heading', text: 'Make a video clip' }), closeBtn]),
    el('div', { className: 'dialog-body clip-body' }, [
      canvas,
      el('div', { className: 'clip-side' }, [
        about,
        el('div', { className: 'field' }, [el('label', { className: 'field-label', for: 'clip-title', text: 'Words at the top' }), title]),
        bar, problem,
        el('div', { className: 'clip-actions' }, [make, save]),
      ]),
    ]),
  ]);
  const dialog = el('dialog', { className: 'studio-dialog studio-dialog-wide', 'aria-labelledby': 'clip-heading' }, [form]);
  let passage = null;
  let making = null;
  let address = null;

  const offer = () => {
    make.textContent = 'Make the video';
    make.className = 'btn btn-primary';
  };
  const forget = () => {
    if (address) URL.revokeObjectURL(address);
    address = null;
    save.hidden = true;
  };
  title.addEventListener('input', () => { forget(); offer(); });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (making) return;
    const mine = new AbortController();
    making = mine;
    forget();
    problem.hidden = true;
    make.disabled = true;
    title.disabled = true;
    bar.hidden = false;
    try {
      const film = await filmClip({
        ...passage, audioUrl: audioUrl(), episode: getEpisode(), title: title.value.trim(), canvas,
        signal: mine.signal, onProgress: (part) => { bar.value = part; }
      });
      address = URL.createObjectURL(film);
      save.href = address;
      save.download = `${(title.value.trim() || 'clip').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')}.${film.type === 'video/mp4' ? 'mp4' : 'webm'}`;
      save.hidden = false;
      make.textContent = 'Make it again';
      make.className = 'btn';
      announce('The clip is ready to save.');
      save.focus();
    } catch (error) {
      if (error.name !== 'AbortError') {
        problem.textContent = error.message;
        problem.hidden = false;
      }
    } finally {
      making = null;
      make.disabled = false;
      title.disabled = false;
      bar.hidden = true;
      bar.value = 0;
    }
  });
  dialog.addEventListener('close', () => { making?.abort(); forget(); });

  return {
    element: dialog,
    /** @param {{ start: number, end: number, title?: string }} wanted */
    open({ start, end, title: words = '' }) {
      passage = { start, end };
      const seconds = computeEditedDuration(end - start, cutsWithin(normalizeCuts(getEpisode().cuts || [], getEpisode().duration), start, end));
      const tooLong = seconds > LONGEST_CLIP;
      about.textContent = tooLong
        ? `This passage lasts ${formatShortSeconds(seconds)}. A clip can last 3 minutes. Select less text.`
        : `${formatShortSeconds(seconds)} long, tall, with the words on screen. Making it takes as long as playing it, so keep this page in view.`;
      make.hidden = tooLong;
      offer();
      problem.hidden = true;
      title.value = words;
      canvas.getContext('2d').clearRect(0, 0, WIDTH, HEIGHT);
      dialog.showModal();
    }
  };
}
