/**
 * Text to speech for the AI voice, one sentence at a time.
 *
 * Either of these will do. The second is used when it is set:
 *   TTS_COMMAND    the Phonon program `ptts`, which runs on this computer. Without
 *                  it, `ptts` is looked for on the PATH. It downloads its voices
 *                  the first time and needs no network after that.
 *   TTS_BASE_URL   a server with the OpenAI speech API, with /v1, such as Ollama.
 *   TTS_MODEL      the model it should use
 *   TTS_VOICES     the voices it has, separated by commas (default: "default")
 *   TTS_API_KEY    only for servers that want one
 *
 * Whatever goes wrong becomes a SpeechError with a message to show as it is.
 */

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as logger from './logger.js';
import { cleanText } from './studio-api.js';
import { makeScratch, removeDeadScratch } from './whisper-transcriber.js';

const run = promisify(execFile);

/** Nothing can be spoken. The message can be shown to a person. */
export class SpeechError extends Error {
  constructor(message, { stopped = false } = {}) {
    super(message);
    this.stopped = stopped;
  }
}

/** The voices to choose from. Names of the Phonon voice catalog. */
export const VOICES = Object.freeze(['Delia', 'Russell', 'Maeve', 'Micah']);

export const SPEECH_LIMITS = Object.freeze({
  textLength: 400,
  waiting: 12,
  waitingPerRoom: 3,         // so that one show cannot fill the line
  speakMs: 20_000,
  lookMs: 3000,              // to see whether a speech server is there
  downloadMs: 10 * 60_000,   // the first time, `ptts` fetches about 100 MB
  bytes: 16 * 1024 * 1024
});

const SCRATCH = 'openstudio-speech';
const MISSING = 'An AI voice needs a speech program. Install Phonon (ptts) on this station, or set TTS_COMMAND or TTS_BASE_URL in its settings.';
const NOT_FOUND = 'The speech program was not found. Check TTS_COMMAND in the settings of this station.';
const NO_MODEL_SET = 'Set TTS_MODEL in the settings of this station, so that the AI voice can speak.';
const FAILED = 'The speech program did not work. The log of this station says more.';
const UNREACHABLE = 'The speech server cannot be reached. Check TTS_BASE_URL in the settings of this station.';
const TOO_LONG = 'The speech program took too long.';
const BUSY = 'The speech program has too much to do right now. Try again in a moment.';

/** This voice is not on this computer yet, as far as anyone can tell. */
class VoiceMissing extends Error {}

/**
 * Read a WAV file with 16-bit sound. Programs that write to a pipe do not know
 * the length beforehand and leave a wrong one, so the sizes are not believed.
 * @param {Buffer} file
 * @returns {{ pcm: Buffer, rate: number, channels: number }}
 */
export function readWav(file) {
  if (file.toString('latin1', 0, 4) !== 'RIFF' || file.toString('latin1', 8, 12) !== 'WAVE') throw new Error('not a WAV file');
  let format = null;
  for (let at = 12; at + 8 <= file.length;) {
    const name = file.toString('latin1', at, at + 4);
    const size = file.readUInt32LE(at + 4);
    const start = at + 8;
    if (name === 'fmt ' && start + 16 <= file.length) {
      format = { kind: file.readUInt16LE(start), channels: file.readUInt16LE(start + 2), rate: file.readUInt32LE(start + 4), bits: file.readUInt16LE(start + 14) };
    } else if (name === 'data') {
      if (![1, 0xfffe].includes(format?.kind) || format.bits !== 16 || !format.channels || !format.rate) throw new Error('not 16-bit sound');
      const frame = format.channels * 2;
      const length = Math.min(size, file.length - start);
      return { pcm: file.subarray(start, start + length - (length % frame)), rate: format.rate, channels: format.channels };
    }
    at = start + size + (size % 2);
  }
  throw new Error('a WAV file without sound');
}

/** @param {{ pcm: Buffer, rate: number, channels: number }} sound */
export function writeWav({ pcm, rate, channels }) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * @param {object} [options]
 * @param {object} [options.env] - where the TTS_ settings are
 * @param {typeof globalThis.fetch} [options.fetch]
 * @param {object} [options.limits] - changes to SPEECH_LIMITS
 */
export function createSpeech({ env = process.env, fetch = globalThis.fetch, limits: changed = {} } = {}) {
  const limits = { ...SPEECH_LIMITS, ...changed };
  const line = [];             // sentences waiting to be spoken, in order
  const offline = new Set();   // voices that are known to be on this computer
  const fetching = new Map();  // voice -> { done, stop, wanted }: being downloaded, for `wanted` sentences
  const downloads = new Set(); // all that still run, also those nobody wants any more
  let working = null;
  const tidy = removeDeadScratch(os.tmpdir(), [SCRATCH]); // left by a process that was killed

  /** The full path of the program, or null. */
  async function program() {
    const wanted = env.TTS_COMMAND || 'ptts';
    const places = wanted.includes(path.sep) ? [path.resolve(wanted)]
      : (env.PATH || '').split(path.delimiter).filter(Boolean).map((folder) => path.join(folder, wanted));
    for (const place of places) {
      const usable = await fs.access(place, constants.X_OK).then(() => fs.stat(place)).then((stat) => stat.isFile(), () => false);
      if (usable) return place;
    }
    return null;
  }

  /** Whether the speech server is there. Not every one has a list of models, so any answer will do. */
  async function serverAnswers() {
    try {
      const response = await fetch(`${serverBase()}/models`, { headers: serverKey(), signal: AbortSignal.timeout(limits.lookMs) });
      await response.body?.cancel();
      return true;
    } catch {
      return false;
    }
  }

  const serverBase = () => env.TTS_BASE_URL.replace(/\/+$/, '');
  const serverKey = () => (env.TTS_API_KEY ? { Authorization: `Bearer ${env.TTS_API_KEY}` } : {});

  /** @returns {Promise<{ ready: boolean, message: string|null }>} */
  async function status() {
    let message = null;
    if (env.TTS_BASE_URL) message = !env.TTS_MODEL ? NO_MODEL_SET : await serverAnswers() ? null : UNREACHABLE;
    else if (!await program()) message = env.TTS_COMMAND ? NOT_FOUND : MISSING;
    return { ready: !message, message };
  }

  /** Without `online` it does not ask the internet for news first: that is faster, and nobody's business. */
  async function runProgram(text, voice, signal, online = false) {
    const file = await program();
    if (!file) throw new SpeechError(env.TTS_COMMAND ? NOT_FOUND : MISSING);
    await tidy;
    const work = await makeScratch(os.tmpdir(), SCRATCH);
    try {
      const output = path.join(work, 'speech.wav');
      await run(file, [
        '--lang', 'en', '--quant', 'q8', '--device', 'cpu', '--threads', '4', '-v', voice, '-o', output,
        '--', text // whatever the text looks like, it is not an option
      ], {
        cwd: work, env: { ...process.env, ...(!online && { HF_HUB_OFFLINE: '1' }) }, signal,
        timeout: online ? limits.downloadMs : limits.speakMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024
      });
      offline.add(voice);
      if ((await fs.stat(output)).size > limits.bytes) throw new Error('the sound is too long');
      return await fs.readFile(output);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error.killed) throw new SpeechError(TOO_LONG);
      if (!online && !offline.has(voice)) throw new VoiceMissing();
      logger.error('The speech program failed:', String(error.stderr || error.message).trim().slice(-500));
      throw new SpeechError(FAILED);
    } finally {
      await fs.rm(work, { recursive: true, force: true });
    }
  }

  /**
   * Download a voice. That can take minutes, so it happens beside the line: other
   * shows go on speaking. It stops when nobody waits for it any more.
   */
  async function fetchVoice(voice, signal) {
    let job = fetching.get(voice);
    if (!job) {
      logger.info(`Fetching the voice "${voice}" for the first time`);
      job = { stop: new AbortController(), wanted: 0, done: null };
      fetching.set(voice, job);
      const forget = () => {
        downloads.delete(job.done);
        if (fetching.get(voice) === job) fetching.delete(voice);
      };
      job.done = runProgram('Hello.', voice, job.stop.signal, true).finally(forget);
      job.done.catch(() => {}); // whoever still waits hears of it below
      downloads.add(job.done);
    }
    job.wanted += 1;
    let leave;
    try {
      await Promise.race([job.done, new Promise((resolve, reject) => {
        leave = () => reject(new Error('stopped'));
        signal.addEventListener('abort', leave);
        if (signal.aborted) leave();
      })]);
    } finally {
      signal.removeEventListener('abort', leave);
      job.wanted -= 1;
      if (!job.wanted && fetching.get(voice) === job) {
        fetching.delete(voice);
        job.stop.abort();
      }
    }
  }

  async function askServer(text, voice, signal) {
    if (!env.TTS_MODEL) throw new SpeechError(NO_MODEL_SET);
    const has = (env.TTS_VOICES || 'default').split(',').map((name) => name.trim()).filter(Boolean);
    const tooLong = AbortSignal.timeout(limits.speakMs);
    const stop = new AbortController();
    const end = () => stop.abort();
    signal.addEventListener('abort', end);
    tooLong.addEventListener('abort', end);
    let response;
    try {
      response = await fetch(`${serverBase()}/audio/speech`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...serverKey() },
        body: JSON.stringify({ model: env.TTS_MODEL, voice: has.includes(voice) ? voice : has[0], input: text, response_format: 'wav' }),
        signal: stop.signal
      });
      const pieces = [];
      let size = 0;
      if (response.ok) {
        for await (const piece of response.body) {
          size += piece.length;
          if (size > limits.bytes) throw new SpeechError(TOO_LONG);
          pieces.push(piece);
        }
        return Buffer.concat(pieces);
      }
      logger.error(`The speech server answered ${response.status}:`, (await response.text()).slice(0, 500));
    } catch (error) {
      if (signal.aborted || error instanceof SpeechError) throw error;
      throw new SpeechError(tooLong.aborted ? TOO_LONG : UNREACHABLE);
    } finally {
      signal.removeEventListener('abort', end);
      end();
    }
    throw new SpeechError(`The speech server answered with an error (${response.status}). Check TTS_MODEL and TTS_VOICES in the settings of this station.`);
  }

  async function make({ text, voice, signal }) {
    const file = await (env.TTS_BASE_URL ? askServer : runProgram)(text, voice, signal);
    let sound;
    try {
      sound = readWav(file);
    } catch (error) {
      logger.error('The speech program gave no usable sound:', error.message);
      throw new SpeechError(FAILED);
    }
    const duration = sound.pcm.length / (sound.rate * sound.channels * 2);
    if (!duration) throw new SpeechError(FAILED);
    return { ...sound, wav: writeWav(sound), duration };
  }

  async function next() {
    if (working || !line.length) return;
    const [job] = line.splice(Math.max(0, line.findIndex(({ first }) => first)), 1);
    working = make(job).then(job.resolve, job.reject);
    await working;
    working = null;
    next();
  }

  /**
   * Speak one sentence.
   * @param {string} text
   * @param {object} options
   * @param {string} options.voice
   * @param {AbortSignal} [options.signal]
   * @param {string} [options.room] - the show it is for; each has only a part of the line
   * @param {boolean} [options.first] - before all others, however long the line is
   * @returns {Promise<{ wav: Buffer, pcm: Buffer, rate: number, channels: number, duration: number }>} duration in seconds
   */
  async function speak(text, { voice, signal = new AbortController().signal, room = '', first = false }) {
    const stopped = () => new SpeechError('Stopped.', { stopped: true });
    if (!VOICES.includes(voice)) throw new SpeechError(`That voice does not exist. Choose ${VOICES.slice(0, -1).join(', ')} or ${VOICES.at(-1)}.`);
    const plain = [...cleanText(text)].slice(0, limits.textLength).join('');
    if (!/[\p{L}\p{N}]/u.test(plain)) throw new SpeechError('There is nothing to say.');
    const request = { text: plain, voice, signal, room, first };
    try {
      try {
        return await inLine(request);
      } catch (error) {
        if (!(error instanceof VoiceMissing)) throw error;
        await fetchVoice(voice, signal);
        return await inLine(request);
      }
    } catch (error) {
      throw signal.aborted ? stopped() : error;
    }
  }

  /** Wait for the turn of one sentence, and speak it. */
  async function inLine(request) {
    const { signal, room, first } = request;
    signal.throwIfAborted();
    if ((line.length >= limits.waiting && !first) || line.filter((job) => job.room === room).length >= limits.waitingPerRoom) {
      throw new SpeechError(BUSY);
    }
    let job;
    const leave = () => {
      const place = line.indexOf(job);
      if (place < 0) return; // at work: its program is being stopped, and cleans up first
      line.splice(place, 1);
      job.reject(new Error('stopped'));
    };
    try {
      return await new Promise((resolve, reject) => {
        job = { ...request, resolve, reject };
        signal.addEventListener('abort', leave);
        line.push(job);
        next();
      });
    } finally {
      signal.removeEventListener('abort', leave);
    }
  }

  return {
    status,
    speak,
    /** Resolves when no program is running and no file is left. Stop the work by its signals first. */
    async idle() {
      while (working || downloads.size) await Promise.allSettled([working, ...downloads]);
    }
  };
}

export default { createSpeech, SpeechError, VOICES, readWav, writeWav };
