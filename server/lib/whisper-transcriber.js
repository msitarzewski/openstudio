/**
 * whisper-transcriber.js
 * Local Whisper.cpp transcription service
 *
 * Uses whisper.cpp to transcribe audio files locally.
 * No API calls, no cloud dependency.
 *
 * The program and its models are looked for next to the code, not in the
 * directory the server was started from:
 *   whisper.cpp/build/bin/whisper-cli   or the file named by WHISPER_BIN
 *   models/ggml-*.bin                   or the file named by WHISPER_MODEL
 * Any installed model will do; the most accurate one is preferred.
 */

import { execFile, spawn } from 'child_process';
import { createHash } from 'crypto';
import { createWriteStream, existsSync } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import * as logger from './logger.js';

const run = promisify(execFile);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const MODELS_DIR = path.join(ROOT, 'models');
const WHISPER_DIR = path.join(ROOT, 'whisper.cpp');
const WHISPER_REPO = 'https://github.com/ggerganov/whisper.cpp.git';
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';
const SIZES = ['large', 'medium', 'small', 'base', 'tiny']; // most accurate first
const MAX_BUFFER = 64 * 1024 * 1024;

const whisperBin = () => process.env.WHISPER_BIN || path.join(WHISPER_DIR, 'build', 'bin', 'whisper-cli');

// Containers can share a temp folder but not their process numbers, so say which computer it was
const COMPUTER = createHash('sha256').update(os.hostname()).digest('hex').slice(0, 8);
const STARTED_AT = Date.now() - process.uptime() * 1000;

/** Make a private scratch folder that says whose it is: <parent>/<name>-<computer>-<process>-XXXXXX */
export function makeScratch(parent, name) {
  return fs.mkdtemp(path.join(parent, `${name}-${COMPUTER}-${process.pid}-`));
}

/**
 * Delete scratch folders left by a process that was killed. Anything that might
 * belong to a program that is still running stays, whoever it belongs to.
 * @param {string} parent
 * @param {string[]} scratchNames - as given to makeScratch()
 */
export async function removeDeadScratch(parent, scratchNames) {
  for (const entry of await fs.readdir(parent).catch(() => [])) {
    const [, name, computer, pid] = /^(.+)-([0-9a-f]{8})-(\d+)-[A-Za-z0-9]{6}$/.exec(entry) || [];
    if (!scratchNames.includes(name) || computer !== COMPUTER) continue;
    const place = path.join(parent, entry);
    const stat = await fs.lstat(place).catch(() => null);
    if (!stat?.isDirectory() || (process.getuid && stat.uid !== process.getuid())) continue;
    // In a container every run has the same number: then only what is older than this run is dead
    const dead = Number(pid) === process.pid ? stat.mtimeMs < STARTED_AT - 1000 : !isRunning(Number(pid));
    if (dead) await fs.rm(place, { recursive: true, force: true }).catch(() => {});
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0); // asks, does not kill
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

/**
 * The model to use: the one asked for if it is installed, otherwise the best.
 * English-only models come after models that know every language.
 * @param {string} [wanted] - 'medium', 'small.en' and so on
 * @returns {Promise<string|null>} path, or null when none is installed
 */
async function findModel(wanted) {
  if (process.env.WHISPER_MODEL) return existsSync(process.env.WHISPER_MODEL) ? process.env.WHISPER_MODEL : null;
  const names = (await fs.readdir(MODELS_DIR).catch(() => []))
    // silero is a voice detector that lives in the same folder; it knows no words
    .filter(name => /^ggml-.+\.bin$/.test(name) && !name.includes('silero'));
  if (!names.length) return null;
  const rank = (name) => {
    if (name === `ggml-${wanted}.bin`) return -1;
    const size = SIZES.findIndex(word => name.startsWith(`ggml-${word}`));
    return (size < 0 ? SIZES.length : size) + (name.includes('.en') ? 10 : 0);
  };
  names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return path.join(MODELS_DIR, names[0]);
}

/**
 * Check if whisper.cpp is built and a model is installed
 */
export async function isReady() {
  return existsSync(whisperBin()) && await findModel() !== null;
}

/** Who may be named in the sound. Whisper takes this for what was said before, so it knows how to spell them. */
export const namesHint = (names) => `${[...new Set(names)].slice(0, 20).join(', ')}.`;

/**
 * Run whisper.cpp on a 16 kHz mono WAV file and read what it wrote.
 * @returns {Promise<{ language: string, segments: Array<{start: number, end: number, text: string, tokens?: object[]}> }>}
 */
async function runWhisper(wavPath, { model, language = 'auto', names = [], extra = [], signal, timeoutMs, onProgress }) {
  if (!/^[a-z]{2,20}$/.test(language)) throw new Error('Unknown language code');
  const work = await makeScratch(os.tmpdir(), 'openstudio-transcribe');
  try {
    const output = path.join(work, 'transcript');
    await new Promise((resolve, reject) => {
      const proc = spawn(whisperBin(), [
        '-m', model, '-f', wavPath, '-l', language,
        // A show may be on air on this computer, so leave it half of the processors
        '-t', String(Math.max(1, Math.floor(os.cpus().length / 2))),
        '-oj', '-of', output, '-pp',
        ...(names.length ? ['--prompt', namesHint(names)] : []), ...extra
      ], { stdio: ['ignore', 'ignore', 'pipe'], signal, timeout: timeoutMs, killSignal: 'SIGKILL' });
      try {
        os.setPriority(proc.pid, os.constants.priority.PRIORITY_LOW);
      } catch { /* not allowed here, or it has already ended */ }
      let stderr = '';
      proc.stderr.setEncoding('utf8').on('data', (text) => {
        stderr = (stderr + text).slice(-4000);
        const percent = /progress =\s*(\d+)%/.exec(text)?.[1];
        if (percent) onProgress?.(Number(percent) / 100);
      });
      proc.on('error', (error) => {
        // When it is stopped, 'close' follows; until then it may still write files
        if (!proc.pid) reject(new Error(`Failed to start whisper.cpp: ${error.message}`));
      });
      proc.on('close', (code, killedBy) => {
        if (code === 0) resolve();
        else reject(new Error(`whisper.cpp ended with ${code ?? killedBy}: ${stderr}`));
      });
    });
    // One letter can be spread over two tokens, so the file as a whole need not be
    // valid UTF-8. Read bytes, and decode once the tokens are joined.
    const { result, transcription = [] } = JSON.parse(await fs.readFile(`${output}.json`, 'latin1'));
    return {
      language: result?.language || language,
      segments: transcription.map(({ offsets, text, tokens }) => ({
        start: offsets.from / 1000,
        end: offsets.to / 1000,
        text: decode(text),
        tokens
      }))
    };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

const decode = bytes => Buffer.from(bytes, 'latin1').toString('utf8');

/** The name whisper.cpp uses for this model's timing data, or null if it has none. */
function timingPreset(modelPath) {
  const name = path.basename(modelPath).replace(/^ggml-|(-q\d\w*)?\.bin$/g, '');
  if (/^(tiny|base|small|medium)(\.en)?$/.test(name)) return name;
  return /^large-v[123](-turbo)?$/.test(name) ? name.replaceAll('-', '.') : null;
}

// Languages written without spaces: every token is something one can cut
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]$/u;

/**
 * Join tokens into words. A token's `t_dtw` (in 10 ms) comes from what the model
 * was listening to, and marks where the token ends. The usual times are guesses
 * from the length of the text, and can be off by a whole word.
 */
function joinTokens(segments) {
  const words = [];
  let before = 0;
  for (const { tokens = [] } of segments) {
    let word = null;
    for (const { text, offsets, t_dtw: heard } of tokens) {
      if (/^(\[_|<\|)/.test(text)) continue; // a marker, not text
      const sounds = /[\p{L}\p{N}]/u.test(text); // punctuation is silent
      const end = heard >= 0 ? heard / 100 : offsets.to / 1000;
      if (!word || text.startsWith(' ') || (sounds && NO_SPACES.test(decode(word.text)))) {
        word = { start: before, end: before, text: '' };
        words.push(word);
      }
      word.text += text;
      if (sounds) before = word.end = Math.max(before, end);
    }
  }
  return words.map(word => ({ ...word, text: decode(word.text) }));
}

/**
 * Transcribe a 16 kHz mono WAV file with a time for every word.
 * Never downloads or builds anything: check isReady() first.
 * @param {string} wavPath
 * @param {object} [options]
 * @param {string} [options.language] - 'en', 'de', ... or 'auto'
 * @param {string[]} [options.names] - of the people who may be mentioned
 * @param {string} [options.model]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeoutMs]
 * @param {(fraction: number) => void} [options.onProgress]
 * @returns {Promise<{ language: string, words: Array<{start: number, end: number, text: string}> }>}
 */
export async function transcribeWords(wavPath, options = {}) {
  const model = await findModel(options.model);
  if (!model) throw new Error('No whisper.cpp model is installed');
  const preset = timingPreset(model);
  const { language, segments } = await runWhisper(wavPath, {
    ...options,
    model,
    // Without a preset, ask for one word per segment and take the usual times
    extra: preset ? ['-ojf', '-dtw', preset, '-nfa'] : ['-ml', '1', '-sow']
  });
  const words = preset ? joinTokens(segments) : segments;
  return {
    language,
    words: words.map(({ start, end, text }) => ({ start, end, text: text.trim() })).filter(({ text }) => text)
  };
}

/**
 * Transcribe an audio file using whisper.cpp
 * @param {Buffer} audioBuffer - Audio file data
 * @param {Object} options - Transcription options
 * @param {string} options.language - Language code (en, auto, etc.)
 * @param {string} options.model - Model name (medium, small, tiny)
 * @returns {Promise<{text: string, language: string, segments: Array<{start: number, end: number, text: string}>}>}
 */
export async function transcribe(audioBuffer, options = {}) {
  const { language = 'auto', model = 'medium' } = options;

  let modelPath = await findModel(model);
  if (!modelPath) {
    logger.info('Model not found, downloading whisper.cpp model...');
    modelPath = await downloadModel(model);
  }
  if (!existsSync(whisperBin())) {
    logger.info('whisper.cpp not built, building...');
    await buildWhisperCpp();
  }

  const work = await makeScratch(os.tmpdir(), 'openstudio-audio');
  try {
    const source = path.join(work, 'source');
    const wavPath = path.join(work, 'input.wav');
    await fs.writeFile(source, audioBuffer, { mode: 0o600 });

    // whisper.cpp needs 16kHz mono WAV
    try {
      await run('ffmpeg', ['-nostdin', '-v', 'error', '-i', source, '-ar', '16000', '-ac', '1', '-sample_fmt', 's16', wavPath]);
    } catch {
      // Without ffmpeg, the file may still be a WAV that whisper.cpp can read
      await fs.copyFile(source, wavPath);
    }

    logger.info(`Transcribing with whisper.cpp (model: ${path.basename(modelPath)}, language: ${language})`);
    const result = await runWhisper(wavPath, { model: modelPath, language });
    const segments = result.segments.map(({ start, end, text }) => ({ start, end, text: text.trim() })).filter(s => s.text);
    const text = segments.map(s => s.text).join('\n');
    logger.info(`Transcription complete: ${text.length} chars, ${segments.length} segments`);
    return { text, language: result.language, segments };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

/**
 * Download whisper.cpp model
 */
async function downloadModel(model = 'medium') {
  const known = ['tiny', 'tiny.en', 'base', 'base.en', 'small', 'small.en', 'medium', 'medium.en'];
  const modelName = `ggml-${known.includes(model) ? model : 'medium'}.bin`;
  const outputPath = path.join(MODELS_DIR, modelName);
  const partial = `${outputPath}.${process.pid}.part`;

  logger.info(`Downloading whisper.cpp model: ${modelName}`);
  await fs.mkdir(MODELS_DIR, { recursive: true });
  try {
    const response = await fetch(`${MODEL_URL}/${modelName}`);
    if (!response.ok) throw new Error(`The model could not be downloaded (${response.status})`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    await fs.rename(partial, outputPath); // a cut-off download never looks like a model
  } finally {
    await fs.rm(partial, { force: true });
  }

  logger.info(`Model downloaded: ${outputPath}`);
  return outputPath;
}

/**
 * Build whisper.cpp from source
 */
async function buildWhisperCpp() {
  const jobs = `-j${os.cpus().length}`;
  const has = name => existsSync(path.join(WHISPER_DIR, name));
  const clone = () => run('git', ['clone', '--depth', '1', '--recursive', WHISPER_REPO, WHISPER_DIR], { maxBuffer: MAX_BUFFER });

  if (!existsSync(WHISPER_DIR)) {
    logger.info('Cloning whisper.cpp...');
    await clone();
  } else if (!has('CMakeLists.txt') && !has('Makefile')) {
    if ((await fs.readdir(WHISPER_DIR)).length) {
      throw new Error('whisper.cpp checkout exists but has no supported build files');
    }
    logger.warn('Found empty whisper.cpp directory, cloning into it...');
    await clone();
  }

  logger.info('Building whisper.cpp...');
  if (has('CMakeLists.txt')) {
    const build = path.join(WHISPER_DIR, 'build');
    await run('cmake', [
      '-S', WHISPER_DIR, '-B', build,
      '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_EXAMPLES=ON', '-DWHISPER_BUILD_SERVER=OFF'
    ], { maxBuffer: MAX_BUFFER });
    await run('cmake', ['--build', build, '--config', 'Release', '--target', 'whisper-cli', jobs], { maxBuffer: MAX_BUFFER });
  } else if (has('Makefile')) {
    await run('make', ['-C', WHISPER_DIR, jobs], { maxBuffer: MAX_BUFFER });
  } else {
    throw new Error('whisper.cpp checkout does not contain a supported build system');
  }

  logger.info('whisper.cpp built successfully');
}

/**
 * Transcribe an audio buffer (wrapper for server.js endpoint)
 * @param {Buffer} audioBuffer
 * @param {string} filename
 * @param {Object} options
 * @returns {Promise<{duration: number, language: string, text: string, segments: Array}>}
 */
export async function transcribeBuffer(audioBuffer, filename, options = {}) {
  const result = await transcribe(audioBuffer, options);
  
  // Estimate duration from segments
  let duration = 0;
  if (result.segments?.length > 0) {
    const last = result.segments[result.segments.length - 1];
    duration = (last.end || 0) * 1000; // convert to ms
  }
  
  return {
    duration,
    language: result.language,
    text: result.text,
    segments: result.segments,
  };
}

/**
 * Get available models
 */
export function getAvailableModels() {
  return [
    { name: 'tiny', size: '~75MB', accuracy: 'Low' },
    { name: 'base', size: '~140MB', accuracy: 'Medium' },
    { name: 'small', size: '~490MB', accuracy: 'High' },
    { name: 'medium', size: '~1.5GB', accuracy: 'Best' },
  ];
}
