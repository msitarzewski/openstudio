/**
 * Episodes: edit a recorded show by editing its text, then publish it.
 *
 *   POST   /api/episodes              host's room token -> 201 { id, token }
 *   GET    /api/episodes/:id          the episode, with words, waveform and edits
 *   PATCH  /api/episodes/:id          { title, description, author, cuts, chapters, source }
 *   GET    /api/episodes/:id/audio    the uncut show as MP3, for the editor (Range)
 *   POST   /api/episodes/:id/render   make the finished MP3; after a failure, try again
 *   GET    /api/episodes/:id/file     the finished MP3 (Range)
 *   POST   /api/episodes/:id/publish  { stationKey }  needs the episode token too
 *   DELETE /api/episodes/:id/publish  { stationKey }  the station key is enough
 *   POST   /api/episodes/:id/notes    { title, description, chapters } suggested by the local
 *                                     language model; nothing is saved
 *   DELETE /api/episodes/:id          delete it for good; not while it is published
 *   GET    /podcast.xml               public
 *   GET    /episodes/:id.mp3          public, published episodes only (Range)
 *   GET    /episodes/:id.voices.json  public: which voices are people's and which are AI, signed
 *
 * How an episode is made
 *   1. The takes are hard-linked into the episode's own folder, because the
 *      originals are deleted after a week. Late uploads are waited for.
 *   2. Every take is decoded and laid on one timeline that starts with the
 *      earliest take. That gives two versions of the show with the same length:
 *      'mix' (as broadcast) and 'originals' (the voices mixed again). Cuts,
 *      words and chapters therefore fit both.
 *   3. Each voice is transcribed by itself, so every word has a sure speaker.
 *   4. What the producer noted while the show was on air comes along: `moments`
 *      are worth a clip, and its running order gives the first chapters.
 *   5. To render, the audio streams through this process, which leaves out the
 *      cuts and crossfades each joint. The number of cuts makes no difference to
 *      ffmpeg. The loudness of the finished MP3 is measured, not assumed.
 *
 * A published episode is a copy of what was rendered at that moment. Later edits
 * change nothing in public until someone publishes again.
 *
 * With it goes a statement about its voices, signed with the station's key:
 *   { card, key, signature }, the envelope of signCard() in network.js. `card` is the text of
 *   { version: 1, episode, title, station, publishedAt, sha256, voices: [{ name, ai }] }
 * sha256 is that of the published MP3. The statement says only what the station
 * knows: which seats its own software gave to an AI voice, among those that spoke
 * during the show, also when the AI's own track was lost.
 * Whoever plays a synthetic voice into a microphone is in it as a
 * person, and names are what people called themselves. It proves no more than
 * that this station said so about this file.
 *
 * An episode that is not published is deleted when nobody has opened or changed
 * it for EPISODES_KEEP_DAYS (90; 0 keeps everything). `deletesAt` says when.
 *
 * On disk, in <dir>/<id>/: episode.json (the record and the edits), words.json,
 * analysis.json, take-N.webm|m4a|wav, mix.* and originals.*, final-N.mp3. Heavy work
 * happens in a work folder and is moved into place when it is complete, so a
 * restart at any moment finds either the old state or the new one, and carries on.
 */

import { spawn } from 'child_process';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { createReadStream, createWriteStream } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';
import * as logger from './logger.js';
import { diskHasRoom, folderSize } from './takes.js';
import { createMind } from './mind.js';
import * as showNotes from './show-notes-generator.js';
import { makeScratch, removeDeadScratch } from './whisper-transcriber.js';

const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const TAKE_TYPES = {
  'audio/webm': { extension: 'webm', demuxer: 'matroska' },
  'audio/mp4': { extension: 'm4a', demuxer: 'mov' },
  'audio/wav': { extension: 'wav', demuxer: 'wav' } // an AI voice
};
const GB = 1024 ** 3;

const RATE = 48000; // samples per second in the show
const FRAME = 8; // bytes per moment: two channels of 32-bit float
const FADE = 240; // 5 ms on each side of a joint, so 10 ms in all
const SHORTEST_CUT = (2 * FADE) / RATE;
const SHORTEST_KEEP = 0.05; // scraps between two cuts would only be heard as clicks

const SPEECH_RATE = 16000; // what whisper.cpp needs, and plenty for a waveform
const WINDOW = 160; // 10 ms
const WINDOW_SECONDS = WINDOW / SPEECH_RATE;
const PAUSE_SECONDS = 1.2;
const LATE = 0.015; // whisper.cpp marks the end of a word this much too late on average
const ROOM = 0.25; // seconds kept around speech, so that words are not clipped
const PEAKS = 2000;

const CLIP_SECONDS = { least: 15, most: 75 };
const CAPTION_LATE = 1.5; // seconds; what was noted live can seem to start this much too late

const LOUDNESS = -16; // LUFS
const TRUE_PEAK = -1; // dBTP
const LIMITER = 'attack=5:release=50:level=false';
const MIX_LIMITER_DELAY = 239; // samples by which a 5 ms limiter is late at 48 kHz
const OVERSAMPLED = 192000;
const FINAL_LIMITER_DELAY = 959; // and at 192 kHz

// The FLAC encoder refuses a first frame of a few samples, which cutting can leave
const EVEN_FRAMES = 'asetnsamples=n=1024:p=0';
const EARLY_TAKE_MS = 10 * 60 * 1000;
const UPLOAD_SLACK_MS = 60 * 1000;
const CLOCK_SLACK_MS = 10 * 60 * 1000;
const NOTABLE = 1; // seconds; what is left out beyond this is mentioned
// Part of the space is kept for the show on the station's own address, as in takes.js
const SHARED = 0.75;
const PER_ADDRESS = 0.25;
const MP3_BYTES = 16000; // per second
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const KEEP_DAYS = Number(process.env.EPISODES_KEEP_DAYS || 90);
const MAX_ATTEMPTS = 10;

export const LIMITS = {
  bodyBytes: 1024 * 1024,
  title: 200,
  description: 10000,
  author: 100,
  cuts: 5000,
  chapters: 200,
  episodesPerRoom: 20,
  queue: 20, // jobs in line for the whole station
  queuePerAddress: 5, // unfinished episodes, those waiting for uploads included
  notesQueue: 5, // people waiting for the language model
  notesPerAddress: 2,
  keepMs: KEEP_DAYS > 0 ? KEEP_DAYS * DAY_MS : Infinity,
  totalBytes: Number(process.env.EPISODES_MAX_GB || 50) * GB,
  showSeconds: 12 * 60 * 60,
  quietMs: 45 * 1000, // an upload that adds nothing for this long has stopped
  waitMs: 10 * 60 * 1000, // and nobody waits longer than this
  pollMs: 1000,
  ffmpegMs: 3 * 60 * 60 * 1000,
  whisperMs: 24 * 60 * 60 * 1000,
  keyTries: 10,
  keyWindowMs: 15 * 60 * 1000
};

const PUBLIC_FILE = /^\/episodes\/([^/]+)\.(mp3|voices\.json)$/;

class Refusal extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

/** Something went wrong and the message is ready to be shown to a person. */
class Plain extends Error {}

/**
 * @param {object} deps
 * @param {string} deps.dir - where episodes are kept
 * @param {{ list: (roomId: string) => Promise<object[]>, notes: (roomId: string) => Promise<object>, voices: (roomId: string) => Promise<object[]> }} deps.takes - takes.js
 * @param {string} deps.takesDir - holds <roomId>/<takeId>.<webm|m4a|wav>
 * @param {(token: string) => { valid: boolean, payload?: object }} deps.verifyToken
 * @param {(episodeId: string) => string} deps.signEpisodeToken - JWT { episodeId, type: 'episode' }
 * @param {{ isReady: Function, transcribeWords: Function }} deps.transcriber - whisper-transcriber.js
 * @param {{ buildFeed: Function, buildMetadata: Function }} deps.podcast - podcast.js
 * @param {{ name: string, description: string, url?: string, imageUrl?: string, author?: string, language?: string }} deps.station
 * @param {(statement: object) => { card: string, key: string, signature: string }} deps.sign - with the station's identity
 * @param {string} deps.stationKey - without one, nothing can be published
 * @param {string | ((req: import('http').IncomingMessage) => string)} deps.baseUrl - public address, no trailing slash needed
 * @param {(req: import('http').IncomingMessage) => string} [deps.clientIp] - for the limits per person; needed behind a proxy
 * @param {{ suggestNotes: Function }} [deps.notesWriter] - show-notes-generator.js
 * @param {{ ask: Function }} [deps.mind] - the station's one language model, from mind.js
 * @param {(own: boolean) => boolean} [deps.aiIsFor] - whether the model may be used for the station's own show, or for another
 * @param {object} [deps.limits]
 */
export function createEpisodes({
  dir, takes, takesDir, verifyToken, signEpisodeToken, transcriber, podcast, station, sign, stationKey, baseUrl,
  clientIp = req => req.socket.remoteAddress, notesWriter = showNotes, mind = createMind(), aiIsFor = () => true, limits: changed = {}
}) {
  const limits = { ...LIMITS, ...changed };
  const episodes = new Map(); // id -> record
  const saving = new Map(); // id -> promise; one write at a time per episode
  const progress = new Map(); // id -> 0..1
  const wrongKeys = new Map(); // address -> { count, since }
  const savedAt = new Map(); // id -> when its record was last written
  const places = new Map(); // id -> address of whoever asked, for all unfinished work
  const line = new Set(); // ids whose work is running or next, not those waiting for uploads
  const notesLine = []; // one entry for each person who wants notes; the first is being served
  const children = new Set();
  const stopping = new AbortController();
  const waitingJobs = []; // { episode, start }
  let queue = Promise.resolve();
  let running = null; // { id, stop, done } of the job under way
  let closed = null;

  const folder = (episode, ...rest) => path.join(dir, episode.id, ...rest);
  const base = (req) => String(typeof baseUrl === 'function' ? baseUrl(req) : baseUrl).replace(/\/+$/, '');

  // ----------------------------------------------------------------- storage

  function save(episode) {
    const write = (saving.get(episode.id) || Promise.resolve()).catch(() => {}).then(
      () => episodes.has(episode.id) && writeJson(folder(episode, 'episode.json'), episode)
    );
    saving.set(episode.id, write);
    savedAt.set(episode.id, Date.now());
    return write;
  }

  /** Its editor is here, so the time until it is deleted starts again. */
  async function visit(episode) {
    episode.seenAt = Date.now();
    if (episode.seenAt - (savedAt.get(episode.id) || 0) > HOUR_MS) await save(episode);
  }

  const deletesAt = ({ published, seenAt }) => (published || limits.keepMs === Infinity ? null : seenAt + limits.keepMs);

  /** Delete an episode with everything in it, and stop any work on it. */
  async function remove(episode) {
    const { id } = episode;
    episodes.delete(id); // from here on nothing writes to it or starts work on it
    places.delete(id);
    if (running?.id === id) {
      const { stop, done } = running;
      stop.abort();
      killChildren();
      await done;
    }
    await saving.get(id)?.catch(() => {});
    for (const map of [saving, savedAt, progress]) map.delete(id);
    await fs.rm(folder(episode), { recursive: true, force: true });
  }

  const ofShow = (roomId) => [...episodes.values()].filter((episode) => episode.roomId === roomId);

  /** Delete what nobody has opened for a long time. */
  async function sweep() {
    const now = Date.now();
    for (const episode of [...episodes.values()]) {
      const due = deletesAt(episode);
      if (due === null || due > now || places.has(episode.id)) continue;
      logger.info(`Episode ${episode.id} was not opened for a long time and is deleted.`);
      await remove(episode);
    }
    await writeJson(path.join(dir, 'awake.json'), now);
  }

  const tidy = () => sweep().catch(error => logger.warn('Could not tidy old episodes:', error.message));
  const tidying = setInterval(tidy, HOUR_MS);
  tidying.unref();

  /** Read every episode, and pick up the work that a restart interrupted. */
  async function load() {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await removeDeadScratch(os.tmpdir(), ['openstudio-transcribe', 'openstudio-audio']);
    // Nobody could open anything while the station was off, so that time does not count
    const now = Date.now();
    const asleep = Math.max(0, now - (await readJson(path.join(dir, 'awake.json')).catch(() => null) ?? now));
    for (const id of await fs.readdir(dir)) {
      if (!ID.test(id)) continue;
      const episode = await readJson(path.join(dir, id, 'episode.json')).catch((error) => {
        logger.error(`Episode ${id} could not be read:`, error.message);
        return null;
      });
      if (!episode) continue;
      episodes.set(id, episode);
      await removeDeadScratch(folder(episode), ['work']);
      const seenAt = episode.seenAt === undefined ? now : episode.seenAt + (asleep > DAY_MS ? asleep : 0);
      if (seenAt !== episode.seenAt) {
        episode.seenAt = seenAt;
        await save(episode);
      }
    }
    await sweep();
    const interrupted = [...episodes.values()]
      .filter(({ status }) => status === 'preparing' || status === 'rendering')
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const episode of interrupted) {
      if (episode.attempts >= MAX_ATTEMPTS) {
        episode.problem = 'The station stopped several times while working on this. Try again.';
        episode.status = 'failed';
        await save(episode);
      } else if (episode.status === 'preparing') {
        startPreparing(episode);
      } else {
        startRendering(episode);
      }
    }
  }

  /**
   * Refuse what would use too much space. The station's own show may use all of
   * it, others share a part, and nobody but the owner can take all of that.
   */
  async function checkSpace(episode, more) {
    let all = more;
    let own = more;
    for (const other of [...episodes.values()]) {
      for (const name of await fs.readdir(folder(other)).catch(() => [])) {
        const stat = await fs.stat(folder(other, name)).catch(() => null);
        if (!stat?.isFile()) continue;
        all += stat.size;
        // What is published was allowed by the owner
        if (episode.from && other.from === episode.from && !other.priority && !other.published) own += stat.size;
      }
    }
    if (!await diskHasRoom(dir, more)) throw new Refusal(507, 'This station has no room for more episodes. Try again later.');
    if (all > limits.totalBytes * (episode.priority ? 1 : SHARED)) throw new Refusal(507, 'This station has no room for more episodes. The recordings are kept for some days, so try again later.');
    if (!episode.priority && own > limits.totalBytes * PER_ADDRESS) throw new Refusal(507, 'Your episodes use all the room you can have on this station. Delete one that you no longer need, and try again.');
  }

  /** Enough to tell addresses apart, without keeping the addresses themselves. */
  const addressOf = req => createHash('sha256').update(`episodes ${clientIp(req)}`).digest('base64url').slice(0, 16);

  // -------------------------------------------------------------- heavy work

  /** One heavy job at a time, whatever it is and whoever asked. */
  function enqueue(episode, work) {
    const { id } = episode;
    line.add(id);
    const run = async () => {
      if (stopping.signal.aborted || !episodes.has(id)) return;
      const stop = new AbortController();
      const done = (async () => {
        episode.attempts = (episode.attempts || 0) + 1;
        await save(episode);
        await work();
        episode.attempts = 0;
        progress.delete(id);
        await save(episode);
      })().catch(error => fail(episode, error));
      running = { id, stop, done };
      await done;
      running = null;
    };
    return new Promise((resolve, reject) => {
      waitingJobs.push({ episode, start: () => run().finally(() => {
        line.delete(id);
        places.delete(id);
      }).then(resolve, reject) });
      // The station's own show does not wait for the shows of visitors
      queue = queue.then(() => {
        const own = waitingJobs.findIndex(({ episode }) => episode.priority);
        return waitingJobs.splice(Math.max(own, 0), 1)[0].start();
      });
    });
  }

  /** Whether the job under way has to end now. */
  const halted = () => stopping.signal.aborted || Boolean(running?.stop.signal.aborted);

  function killChildren() {
    for (const child of children) child.kill('SIGKILL');
  }

  async function fail(episode, error) {
    // Stopping the station is no failure: the work goes on after the restart.
    if (stopping.signal.aborted || !episodes.has(episode.id)) return;
    logger.error(`Episode ${episode.id} failed:`, error.message);
    progress.delete(episode.id);
    episode.problem = error instanceof Plain || error instanceof Refusal ? error.message : 'Something went wrong while working on this episode. Try again.';
    episode.status = 'failed';
    await save(episode).catch(e => logger.error('Could not save an episode:', e.message));
  }

  function report(episode, value) {
    progress.set(episode.id, Math.max(progress.get(episode.id) || 0, Math.min(1, value)));
  }

  /** Start a program. `done` resolves with the end of its error output. */
  function launch(command, args, { input = false, output = false } = {}) {
    if (halted()) throw new Error('stopped');
    const child = spawn(command, args, {
      stdio: [input ? 'pipe' : 'ignore', output ? 'pipe' : 'ignore', 'pipe']
    });
    children.add(child);
    const tooLong = setTimeout(() => child.kill('SIGKILL'), limits.ffmpegMs);
    const ended = () => {
      clearTimeout(tooLong);
      children.delete(child);
    };
    try {
      os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW); // a show may be on air
    } catch { /* not allowed here, or it has already ended */ }
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (text) => { errors = (errors + text).slice(-8000); });
    const done = new Promise((resolve, reject) => {
      child.on('error', (error) => {
        ended(); // a program that never started does not close either
        reject(error.code === 'ENOENT' ? new Plain('This station needs ffmpeg to make episodes.') : error);
      });
      child.on('close', (code, signal) => {
        ended();
        if (code === 0) resolve(errors);
        else reject(new Error(`${command} ended with ${code ?? signal}: ${errors.slice(-1000)}`));
      });
    });
    done.catch(() => {}); // whoever awaits it later still sees the error
    return { child, done };
  }

  const ffmpeg = (args, options) => launch('ffmpeg', ['-hide_banner', '-nostats', '-y', ...args], options);

  /** Run `work` with a scratch folder inside the episode's own. */
  async function withWorkFolder(episode, work) {
    const place = await makeScratch(folder(episode), 'work');
    try {
      return await work(place);
    } finally {
      await fs.rm(place, { recursive: true, force: true });
    }
  }

  // ----------------------------------------------------------------- prepare

  function startPreparing(episode) {
    episode.status = 'preparing';
    // Waiting for uploads must not hold up other people's episodes
    const waited = episode.duration ? Promise.resolve() : waitForUploads(episode);
    waited.then(() => enqueue(episode, () => prepare(episode))).catch((error) => {
      places.delete(episode.id);
      return fail(episode, error);
    });
  }

  /** Copy or link every take that the show has and the episode has not. */
  async function collect(episode) {
    const found = (await takes.list(episode.roomId)).filter(take => ID.test(take.takeId) && TAKE_TYPES[take.mimeType]);
    for (const take of found) {
      if (!take.size) continue;
      const { extension } = TAKE_TYPES[take.mimeType];
      let mine = episode.takes.find(t => t.takeId === take.takeId);
      if (!mine) {
        mine = { takeId: take.takeId, file: `take-${episode.takes.length + 1}.${extension}` };
        episode.takes.push(mine);
      }
      const target = folder(episode, mine.file);
      const have = await fs.stat(target).then(s => s.size, () => 0);
      const source = path.join(takesDir, episode.roomId, `${take.takeId}.${extension}`);
      // When the station received the first and the last of it, by its own clock
      const { birthtimeMs, mtimeMs } = await fs.stat(source);
      if (have < take.size) {
        await fs.rm(target, { force: true });
        await fs.link(source, target).catch(() => fs.copyFile(source, target)); // another disk cannot be linked
      }
      const { peerId, name, kind, role, mimeType, startedAt, complete } = take;
      // Some disks do not know when a file was made, and a restored copy is newer than its content
      const firstAt = birthtimeMs > 0 && birthtimeMs <= mtimeMs + 1 ? birthtimeMs : null;
      Object.assign(mine, { peerId, name, kind, role, mimeType, startedAt, complete, firstAt, lastAt: mtimeMs });
    }
    // The takes may be deleted by now. What came along before is still true then.
    const live = await takes.notes(episode.roomId);
    if (live.segments.length || live.moments.length) episode.live = live;
    const spoke = await takes.voices(episode.roomId);
    if (spoke.length) episode.spoke = spoke;
    return found;
  }

  /** People's browsers may still be sending the last minutes of the show. */
  async function waitForUploads(episode) {
    const giveUp = Date.now() + limits.waitMs;
    let before = '';
    let quietSince = Date.now();
    while (!stopping.signal.aborted && episodes.has(episode.id)) {
      const found = await takes.list(episode.roomId);
      const now = Date.now();
      const state = found.map(t => `${t.takeId}:${t.size}:${t.complete}`).join();
      if (state !== before) {
        before = state;
        quietSince = now;
      }
      if (found.every(t => t.complete) || now - quietSince >= limits.quietMs || now >= giveUp) break;
      await new Promise(resolve => setTimeout(resolve, limits.pollMs).unref());
    }
  }

  async function prepare(episode) {
    if (!episode.duration) await makeAudio(episode);
    if (episode.transcript === 'preparing') await makeTranscript(episode);
    episode.status = 'ready';
  }

  async function makeAudio(episode) {
    await collect(episode);
    if (!episode.takes.length) throw new Plain('There are no recordings for this show.');
    const notes = [];

    await withWorkFolder(episode, async (work) => {
      const { parts, broken, shortened, tooLate } = await decodeAll(episode, work);
      if (!parts.length) throw new Plain('The recordings of this show could not be read.');
      const { origin, chosen, strangers, duration, tooLong } = layOut(parts, broken, episode.hostPeerId, limits.showSeconds);
      const mixes = withoutOverlap(chosen.filter(({ take }) => take.kind === 'mix')).map(part => within(part, 0, duration)).filter(Boolean);
      const voices = chosen.filter(({ take }) => take.kind !== 'mix');

      // Where the full show was not recorded, the separate voices are all there is
      const gaps = mixes.length ? gapsBetween(mixes, duration) : [];
      const fills = gaps.map(({ start, end }) => voices.map(part => within(part, start, end)).filter(Boolean));

      // Whatever is missing from the episode, its host has to know
      const say = (about, list) => { if (list.length) notes.push(`${about}: ${names(list)}.`); };
      say('Left out because the clock was wrong, or because it is from another day', strangers.map(({ take }) => take));
      say('Left out because the recording could not be read', broken);
      say('Shortened because the times in the recording make no sense', shortened);
      say('The end may be missing from', chosen.filter(({ take }) => !take.complete).map(({ take }) => take));
      say(`The show starts when ${mixes.length ? 'the recording of the full show' : 'the recording of its hosts'} starts. Left out before that`, voices
        .filter(({ at, spoken }) => spoken.some(({ start, end }) => Math.min(end, -at) - start > NOTABLE))
        .map(({ take }) => take));
      say(`An episode can be ${clockTime(limits.showSeconds)} long. Left out after that`, tooLong.map(({ take }) => take));
      say('The show ends when the recordings of its hosts end. Left out after that', [
        ...tooLate,
        ...chosen.filter(part => !tooLong.includes(part) && (part.goesOn || part.at + (part.spoken.at(-1)?.end ?? 0) > duration + NOTABLE)).map(({ take }) => take)
      ]);
      for (const [index, { start, end }] of gaps.entries()) {
        if (end - start <= NOTABLE) continue;
        const when = `from ${clockTime(start)} to ${clockTime(end)}`;
        notes.push(fills[index].length
          ? `The full show was not recorded ${when}, so the separate voices are used there.`
          : `Nothing was recorded ${when}.`);
      }

      const sizes = await Promise.all(chosen.map(({ full }) => fs.stat(full)));
      await checkSpace(episode, sizes.reduce((sum, { size }) => sum + size, 0) + 3 * MP3_BYTES * duration);

      const analysis = {};
      const versions = {
        mix: mixes.length ? [...mixes, ...fills.flat()] : [],
        originals: voices.map(part => within(part, 0, duration)).filter(Boolean)
      };
      const sources = Object.keys(versions).filter(source => versions[source].length);
      for (const [index, source] of sources.entries()) {
        const envelope = await mixDown(versions[source], path.join(work, source), duration, (fraction) => {
          report(episode, 0.15 + 0.15 * (index + fraction) / sources.length);
        });
        analysis[source] = { peaks: envelope.peaks(PEAKS), silences: envelope.silences(PAUSE_SECONDS, duration) };
      }

      // Everything is made. Move it into place; the record comes last.
      for (const source of sources) {
        for (const type of ['flac', 'mp3']) await fs.rename(path.join(work, `${source}.${type}`), folder(episode, `${source}.${type}`));
      }
      await writeJson(folder(episode, 'analysis.json'), analysis);

      const speakers = [];
      const speech = [];
      for (const part of versions.originals) {
        const { peerId, name, role } = part.take;
        let speaker = speakers.find(s => s.peerId === peerId);
        if (!speaker) speakers.push(speaker = { id: `s${speakers.length + 1}`, name, peerId, ai: role === 'ai' });
        const file = `speech-${speech.length + 1}.wav`;
        await fs.rename(part.speech, folder(episode, file));
        speech.push({ file, at: part.at, speaker: speaker.id });
      }
      // An AI voice whose own track was lost can still be heard in the full show
      for (const { peerId, name, start, end } of sources.includes('mix') ? episode.spoke ?? [] : []) {
        const during = end / 1000 > origin && start / 1000 < origin + duration;
        if (during && !speakers.some(s => s.peerId === peerId)) speakers.push({ id: `s${speakers.length + 1}`, name, peerId, ai: true });
      }
      Object.assign(episode, {
        sources,
        source: sources.includes(episode.source) ? episode.source : sources[0],
        speakers: speakers.map(({ id, name, ai }) => ({ id, name, ...(ai && { ai }) })), // listeners and editors must be able to tell
        speech,
        notes,
        duration
      });
      if (episode.live) {
        episode.origin = origin;
        episode.moments = placeMoments(episode.live.moments, origin, duration, chosen);
        episode.chapters = placeChapters(episode.live.segments, origin, duration); // nobody can have made any yet
      }
      await save(episode);
    });
  }

  /**
   * Decode the recordings. Those of the people who run the show come first and
   * are believed: they say how long the show is. What a guest sends is bounded by
   * that, and by the time that really passed.
   */
  async function decodeAll(episode, work) {
    // A small upload can unpack to something enormous, so look while it grows
    let refused = null;
    let looking = false;
    const guard = setInterval(async () => {
      if (looking || refused) return;
      looking = true;
      await checkSpace(episode, await folderSize(work)).catch((error) => {
        refused = error;
        killChildren();
      });
      looking = false;
    }, limits.pollMs);
    try {
      return await decodeTakes(episode, work, () => refused);
    } finally {
      clearInterval(guard);
    }
  }

  async function decodeTakes(episode, work, refused) {
    const found = { parts: [], broken: [], shortened: [], tooLate: [] };
    const ours = episode.takes.filter(take => isProducer(take, episode.hostPeerId));
    const guests = episode.takes.filter(take => !ours.includes(take));
    let done = 0;

    /** Read one take. `passed` is the most it can be by the clock, `room` the most that is of use. */
    const read = async (take, passed, room) => {
      const full = path.join(work, `${episode.takes.indexOf(take)}.flac`);
      const speech = path.join(work, `${episode.takes.indexOf(take)}.wav`);
      try {
        // Only silence can be made up. A take with more sound than time passed was sent late.
        const sound = await soundSeconds(folder(episode, take.file), take);
        const believed = Math.max(passed, 2 * sound + UPLOAD_SLACK_MS / 1000);
        const most = Math.min(believed, room, limits.showSeconds);
        if (refused()) throw refused();
        await decode(folder(episode, take.file), take, most, full, speech);
        const envelope = await readEnvelope(speech);
        if (!envelope.length) throw new Error('no audio in it');
        const { seconds } = envelope;
        const filled = seconds > most - 0.5; // it may go on after this
        if (filled ? most === believed : sound > seconds + NOTABLE / 2) found.shortened.push(take);
        found.parts.push({ take, full, speech, seconds, spoken: envelope.spoken(), goesOn: filled && most < believed });
      } catch (error) {
        if (refused()) throw refused();
        if (error instanceof Plain || halted()) throw error;
        logger.warn(`Episode ${episode.id}: ${take.file} could not be read:`, error.message);
        found.broken.push(take);
      }
    };
    const count = () => report(episode, 0.15 * ++done / episode.takes.length);

    for (const take of ours) {
      await read(take, (Date.now() - take.startedAt + CLOCK_SLACK_MS) / 1000, Infinity);
      count();
    }
    const show = found.parts.length ? layOut(found.parts, found.broken, episode.hostPeerId, limits.showSeconds) : null;
    for (const take of guests) {
      // A minute more than fits, to see whether someone is still talking
      const room = show ? show.origin + show.duration - take.startedAt / 1000 + UPLOAD_SLACK_MS / 1000 : Infinity;
      if (room > UPLOAD_SLACK_MS / 1000) await read(take, longestTake(take, episode.takes, episode.hostPeerId), room);
      else found.tooLate.push(take);
      count();
    }
    return found;
  }

  /** How much sound a recording has, without the gaps that its times claim. */
  async function soundSeconds(file, take) {
    const { child, done } = ffmpeg([
      '-v', 'error', '-protocol_whitelist', 'file', '-f', TAKE_TYPES[take.mimeType].demuxer, '-i', file,
      '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'
    ], { output: true });
    let bytes = 0;
    await Promise.allSettled([done, (async () => {
      for await (const piece of child.stdout) bytes += piece.length;
    })()]);
    return bytes / 16000;
  }

  /** WebM or MP4 in; the full sound and a small copy for speech recognition out. */
  async function decode(file, take, mostSeconds, full, speech) {
    // Times inside a recording can jump ahead by hours, and each gap is filled with silence
    const longest = ['-t', mostSeconds.toFixed(3)];
    await ffmpeg([
      '-v', 'error', '-protocol_whitelist', 'file', ...longest, '-f', TAKE_TYPES[take.mimeType].demuxer, '-i', file,
      // Browsers leave gaps when a tab sleeps; fill them so that nothing slides
      '-filter_complex', `[0:a:0]aresample=${RATE}:async=1:first_pts=0,asplit=2[a][b];`
        + `[a]${EVEN_FRAMES},aformat=sample_fmts=s16:channel_layouts=stereo[full];[b]aresample=${SPEECH_RATE},aformat=sample_fmts=s16:channel_layouts=mono[speech]`,
      '-map', '[full]', ...longest, '-c:a', 'flac', full,
      '-map', '[speech]', ...longest, '-c:a', 'pcm_s16le', '-f', 'wav', speech
    ]).done;
  }

  /**
   * Lay the parts on one timeline. Writes <target>.flac (for rendering) and
   * <target>.mp3 (constant bitrate, so browsers can jump to an exact time).
   */
  async function mixDown(parts, target, duration, onProgress) {
    const length = Math.round(duration * RATE);
    const graph = parts.map(({ at, seconds, skip = 0, stop }, i) => {
      const from = Math.round(skip * RATE);
      const to = stop ? `:end_sample=${Math.round(seconds * RATE)}` : '';
      // People stop talking in the middle of a wave: soften both ends
      const ends = `afade=t=in:d=0.005,afade=t=out:st=${Math.max(0, seconds - skip - 0.005).toFixed(4)}:d=0.005`;
      return `[${i}:a]atrim=start_sample=${from}${to},asetpts=PTS-STARTPTS,${ends},adelay=${Math.round((at + skip) * RATE)}S:all=1[p${i}]`;
    });
    graph.push(`${parts.map((_, i) => `[p${i}]`).join('')}amix=inputs=${parts.length}:normalize=0:duration=longest,`
      + `apad=pad_len=${MIX_LIMITER_DELAY},alimiter=limit=0.95:${LIMITER},atrim=start_sample=${MIX_LIMITER_DELAY},asetpts=PTS-STARTPTS,`
      + `apad=whole_len=${length},atrim=end_sample=${length},asplit=3[a][b][c]`);
    graph.push(`[a]${EVEN_FRAMES},aformat=sample_fmts=s16[full]`);
    graph.push(`[c]aresample=${SPEECH_RATE},aformat=sample_fmts=s16:channel_layouts=mono[small]`);
    const { child, done } = ffmpeg([
      '-v', 'error', ...parts.flatMap(({ full }) => ['-i', full]),
      '-filter_complex', graph.join(';'),
      '-map', '[full]', '-c:a', 'flac', `${target}.flac`,
      '-map', '[b]', '-c:a', 'libmp3lame', '-b:a', '128k', `${target}.mp3`,
      '-map', '[small]', '-f', 's16le', 'pipe:1'
    ], { output: true });
    const envelope = new Envelope();
    await Promise.all([done, (async () => {
      for await (const piece of child.stdout) {
        envelope.add(piece);
        onProgress(envelope.seconds / duration);
      }
    })()]);
    return envelope;
  }

  async function makeTranscript(episode) {
    const cleanUp = async () => {
      for (const [index, { file }] of episode.speech.entries()) {
        await fs.rm(folder(episode, file), { force: true });
        await fs.rm(folder(episode, `words-${index + 1}.json`), { force: true });
      }
      episode.speech = [];
    };
    const without = async (note) => {
      episode.notes.push(`${note} You can still edit with the waveform.`);
      episode.transcript = 'unavailable';
      await cleanUp();
    };
    if (!episode.speech.length) return without('There is no text, because the voices were not recorded separately.');
    if (!await transcriber.isReady()) return without('There is no text, because this station has no speech recognition installed.');

    let words = [];
    try {
      for (const [index, { file, at, speaker }] of episode.speech.entries()) {
        // Finished voices are kept, so a restart does not begin all over again
        const kept = folder(episode, `words-${index + 1}.json`);
        let heard = await readJson(kept);
        if (!heard) {
          heard = await transcribe(episode, folder(episode, file), -at, episode.duration - at, (fraction) => {
            report(episode, 0.3 + 0.7 * (index + fraction) / episode.speech.length);
          });
          await writeJson(kept, heard);
        }
        for (const { start, end, text } of heard) {
          const word = { start: round(Math.max(0, start + at)), end: round(Math.min(end + at, episode.duration)), text, speaker };
          if (word.start < word.end) words.push(word);
        }
        report(episode, 0.3 + 0.7 * (index + 1) / episode.speech.length);
      }
    } catch (error) {
      if (halted()) throw error;
      logger.error(`Episode ${episode.id}: no transcript:`, error.message);
      return without('The text could not be made.');
    }
    words = words.sort((a, b) => a.start - b.start || a.end - b.end).map((word, i) => ({ id: `w${i + 1}`, ...word }));
    await writeJson(folder(episode, 'words.json'), words);
    if (episode.live) {
      const { live: { segments }, origin, duration } = episode;
      episode.moments = fitMoments(episode.moments, words, duration);
      // Somebody may have been at work on the chapters since; then they are theirs
      if (JSON.stringify(episode.chapters) === JSON.stringify(placeChapters(segments, origin, duration))) {
        episode.chapters = placeChapters(segments, origin, duration, words);
      }
    }
    episode.transcript = 'ready';
    await save(episode);
    await cleanUp();
  }

  /**
   * Words of one voice. Most of a voice's recording is silence while others
   * talk. Speech recognition spreads words over such pauses and invents text for
   * them, so it only gets the parts with sound, and the times are put back after.
   */
  async function transcribe(episode, file, since, until, onProgress) {
    const envelope = await readEnvelope(file);
    const parts = envelope.spoken().filter(({ start, end }) => start < until && end > since);
    if (!parts.length) return [];
    return withWorkFolder(episode, async (work) => {
      const spoken = path.join(work, 'spoken.wav');
      await copySpeech(file, envelope.dataStart, parts, spoken);
      const { words } = await transcriber.transcribeWords(spoken, {
        language: 'auto', names: episode.speakers.map(({ name }) => name).filter(Boolean), signal: running.stop.signal, timeoutMs: limits.whisperMs, onProgress
      });
      return cleanWords(words.map(word => ({
        ...word,
        start: originalTime(parts, word.start, false),
        end: originalTime(parts, word.end, true)
      })), envelope);
    });
  }

  // ------------------------------------------------------------------ render

  function startRendering(episode) {
    episode.status = 'rendering';
    enqueue(episode, () => render(episode));
  }

  async function render(episode) {
    const { revision, source } = episode;
    const length = Math.round(episode.duration * RATE);
    const keeps = keptParts(episode.cuts, episode.duration).map(k => ({
      start: Math.round(k.start * RATE),
      end: Math.min(length, Math.round(k.end * RATE))
    }));
    if (!keeps.length) throw new Plain('Everything has been cut, so there is nothing left to hear.');
    const duration = keeps.reduce((sum, k) => sum + k.end - k.start, 0) / RATE;
    const chapters = shiftChapters(episode.chapters, episode.cuts, episode.duration);
    const version = (episode.final?.version || 0) + 1;
    const file = `final-${version}.mp3`;

    await withWorkFolder(episode, async (work) => {
      const meta = path.join(work, 'meta.txt');
      await fs.writeFile(meta, podcast.buildMetadata({
        title: episode.title,
        author: episode.author,
        album: station.name,
        date: new Date(episode.createdAt).toISOString().slice(0, 10),
        description: episode.description,
        chapters,
        duration
      }));
      const target = path.join(work, 'final.mp3');

      /** Send the edited show to ffmpeg. */
      const play = async (args, from, to) => {
        const decoder = ffmpeg(['-v', 'error', '-i', folder(episode, `${source}.flac`), '-f', 'f32le', '-ar', String(RATE), '-ac', '2', 'pipe:1'], { output: true });
        const encoder = ffmpeg(['-f', 'f32le', '-ar', String(RATE), '-ac', '2', '-i', 'pipe:0', ...args], { input: true });
        const flow = pipeline(
          decoder.child.stdout,
          pieces => leaveOut(pieces, keeps, done => report(episode, from + (to - from) * done)),
          encoder.child.stdin
        );
        const results = await Promise.allSettled([encoder.done, decoder.done, flow]);
        const failed = results.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
        return results[0].value;
      };

      const before = readLoudness(await play(['-af', 'ebur128=framelog=verbose', '-f', 'null', '-'], 0, 0.2));
      const silent = before.loudness <= -70;
      let gain = silent ? 0 : clamp(LOUDNESS - before.loudness, -60, 60);
      let ceiling = TRUE_PEAK - 1; // MP3 overshoots a little
      for (let attempt = 0; ; attempt++) {
        await play([
          '-v', 'error', '-i', meta, '-map', '0:a', '-map_metadata', '1', '-map_chapters', '1',
          '-af', `volume=${gain.toFixed(2)}dB,apad=pad_len=${FADE},aresample=${OVERSAMPLED},`
            + `alimiter=limit=${(10 ** (ceiling / 20)).toFixed(5)}:${LIMITER},atrim=start_sample=${FINAL_LIMITER_DELAY},`
            + `asetpts=PTS-STARTPTS,aresample=${RATE},atrim=end_sample=${Math.round(duration * RATE)}`,
          '-c:a', 'libmp3lame', '-b:a', '128k', '-id3v2_version', '3', target
        ], 0.2 + 0.2 * attempt, 0.4 + 0.2 * attempt);
        const { loudness, peak } = readLoudness(await ffmpeg([
          '-i', target, '-map', '0:a', '-af', 'ebur128=peak=true:framelog=verbose', '-f', 'null', '-'
        ]).done);
        const tooLoud = peak > TRUE_PEAK - 0.05;
        if (silent || (!tooLoud && Math.abs(loudness - LOUDNESS) <= 0.3)) break;
        if (attempt === 3) {
          if (tooLoud) throw new Error(`the peak stays at ${peak} dBTP`);
          logger.warn(`Episode ${episode.id} came out at ${loudness} LUFS`);
          break;
        }
        if (tooLoud) ceiling -= peak - TRUE_PEAK + 0.3;
        gain = clamp(gain + LOUDNESS - loudness, -60, 60);
      }
      await fs.rename(target, folder(episode, file));
    });

    const { size } = await fs.stat(folder(episode, file));
    const { title, description, author } = episode;
    episode.final = { version, file, bytes: size, duration: round(duration), chapters, title, description, author };
    const current = episode.revision === revision;
    episode.problem = current ? null : 'You made changes while the MP3 was being made. Make it again to include them.';
    episode.status = current ? 'rendered' : 'ready';
    await save(episode);
    await dropOldFiles(episode);
  }

  async function dropOldFiles(episode) {
    const wanted = [episode.final?.file, episode.published?.file];
    for (const name of await fs.readdir(folder(episode))) {
      if (/^final-\d+\.mp3$/.test(name) && !wanted.includes(name)) await fs.rm(folder(episode, name), { force: true });
    }
  }

  // ------------------------------------------------------------------- edits

  function edit(episode, changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Refusal(400, 'Send the changes as an object.');
    const next = {};
    for (const field of ['title', 'description', 'author']) {
      if (changes[field] !== undefined) next[field] = cleanText(changes[field], field, limits[field]);
    }
    for (const field of ['cuts', 'chapters', 'source']) {
      if (changes[field] !== undefined && !episode.duration) throw new Refusal(409, 'This episode is still being prepared.');
    }
    if (changes.cuts !== undefined) next.cuts = mergeCuts(list(changes.cuts, 'cuts'), episode.duration);
    if (changes.chapters !== undefined) {
      const at = new Map(); // two chapters cannot start at the same moment
      for (const chapter of list(changes.chapters, 'chapters')) {
        if (!Number.isFinite(chapter?.at)) throw new Refusal(400, 'Every chapter needs a time.');
        at.set(round(clamp(chapter.at, 0, episode.duration)), cleanText(chapter.title, 'chapter title', limits.title));
      }
      next.chapters = [...at].map(([time, title]) => ({ at: time, title })).sort((a, b) => a.at - b.at);
    }
    if (changes.source !== undefined) {
      if (changes.source !== 'mix' && changes.source !== 'originals') throw new Refusal(400, 'The source is either mix or originals.');
      if (!episode.sources.includes(changes.source)) throw new Refusal(409, 'This show has no such recording.');
      next.source = changes.source;
    }

    const changed = Object.keys(next).some(field => JSON.stringify(next[field]) !== JSON.stringify(episode[field]));
    if (!changed) return;
    Object.assign(episode, next);
    episode.revision++;
    // The finished MP3 no longer matches
    if (episode.status === 'rendered' || (episode.status === 'failed' && episode.duration)) {
      episode.status = 'ready';
      episode.problem = null;
    }
  }

  /** Ideas for the title, description and chapters. The person decides what to use. */
  async function suggest(episode, req, res) {
    if (!aiIsFor(episode.priority)) throw new Refusal(403, 'On this station only the station\'s own shows get suggestions. You can write the notes yourself.');
    if (episode.status === 'preparing') throw new Refusal(409, 'This episode is still being prepared.');
    const words = (episode.transcript === 'ready' && await readJson(folder(episode, 'words.json'))) || [];
    const kept = words.filter(({ start, end }) => !episode.cuts.some(cut => cut.start < (start + end) / 2 && cut.end > (start + end) / 2));
    if (!kept.length) throw new Refusal(409, 'There is no text to write notes from.');
    const address = clientIp(req) || '';
    if (notesLine.filter(entry => entry.address === address).length >= limits.notesPerAddress) {
      throw new Refusal(429, 'The language model is still working on your last request.');
    }
    if (notesLine.length > limits.notesQueue) throw new Refusal(503, 'The language model is busy with other episodes. Try again later.');

    // The model does one thing at a time. Whoever leaves gives up the place, also at the front.
    const gone = new AbortController();
    const leave = () => gone.abort();
    const mine = { address };
    const turn = new Promise((resolve) => { mine.start = resolve; });
    gone.signal.addEventListener('abort', mine.start);
    res.once('close', leave);
    stopping.signal.addEventListener('abort', leave);
    notesLine.push(mine);
    try {
      if (notesLine[0] !== mine) await turn;
      if (gone.signal.aborted || res.destroyed) throw new Refusal(503, 'Stopped.');
      const lines = asLines(kept, episode.speakers);
      const notes = await notesWriter.suggestNotes(lines, { signal: gone.signal, mind });
      const tidy = (value, longest) => cleanText(String(value ?? '').slice(0, longest), 'description', longest);
      const chapters = [];
      for (const { line, title } of [...notes.chapters].sort((a, b) => a.line - b.line)) {
        const at = lines[line]?.start; // always the start of a word that was really said
        const name = tidy(title, 100).replace(/\n/g, ' ');
        if (at === undefined || !name || chapters.some(c => c.at === at) || chapters.length >= limits.chapters) continue;
        chapters.push({ at, title: name });
      }
      return { title: tidy(notes.title, limits.title).replace(/\n/g, ' '), description: tidy(notes.description, limits.description), chapters };
    } catch (error) {
      if (!(error instanceof showNotes.NotesError)) throw error;
      logger.warn(`Episode ${episode.id}: no notes:`, error.message);
      throw new Refusal(503, error.message);
    } finally {
      res.off('close', leave);
      stopping.signal.removeEventListener('abort', leave);
      notesLine.splice(notesLine.indexOf(mine), 1);
      notesLine[0]?.start();
    }
  }

  function list(value, field) {
    if (!Array.isArray(value)) throw new Refusal(400, `Send ${field} as a list.`);
    if (value.length > limits[field]) throw new Refusal(400, `An episode can have at most ${limits[field]} ${field}.`);
    return value;
  }

  async function view(episode, req) {
    const analysis = episode.duration ? (await readJson(folder(episode, 'analysis.json')))?.[episode.source] : null;
    const { published } = episode;
    const working = episode.status === 'preparing' || episode.status === 'rendering';
    return {
      id: episode.id,
      show: episode.roomId,
      title: episode.title,
      description: episode.description,
      author: episode.author,
      createdAt: episode.createdAt,
      status: episode.status,
      progress: working ? round(progress.get(episode.id) || 0) : null,
      message: [episode.problem, ...episode.notes].filter(Boolean).join(' ') || null,
      duration: episode.duration,
      source: episode.source,
      sources: episode.sources,
      transcript: episode.transcript,
      words: (episode.transcript === 'ready' && await readJson(folder(episode, 'words.json'))) || [],
      speakers: episode.speakers,
      peaks: analysis?.peaks || [],
      silences: analysis?.silences || [],
      cuts: episode.cuts,
      chapters: episode.chapters,
      moments: episode.moments ?? [], // older episodes have none
      editedDuration: episode.duration && editedLength(episode.cuts, episode.duration),
      published: published && {
        at: published.at,
        url: publicUrl(episode, req),
        voicesUrl: voicesUrl(episode, req),
        outdated: episode.status !== 'rendered' || published.file !== episode.final.file
      },
      deletesAt: deletesAt(episode),
      feedUrl: `${base(req)}/podcast.xml`
    };
  }

  const publicUrl = (episode, req) => `${base(req)}/episodes/${episode.id}.mp3`;
  /** Null for what was published before there were statements. */
  const voicesUrl = (episode, req) => (episode.published.voices ? `${base(req)}/episodes/${episode.id}.voices.json` : null);

  /** Put the finished MP3 in public, with a signed statement about its voices. */
  async function publish(episode) {
    const { final } = episode;
    if (episode.status !== 'rendered') throw new Refusal(409, 'Make the finished MP3 first.');
    if (!final.title) throw new Refusal(409, 'Give the episode a title first.');
    const hash = createHash('sha256');
    await pipeline(createReadStream(folder(episode, final.file)), hash);
    // Reading a long show takes a moment, in which somebody may have changed or deleted it
    if (episodes.get(episode.id) !== episode || episode.status !== 'rendered' || episode.final !== final) {
      throw new Refusal(409, 'The episode was changed just now. Make the finished MP3 again first.');
    }
    // Publishing again replaces the audio but keeps its place in the feed
    const at = episode.published?.at || Date.now();
    const voices = sign({
      version: 1,
      episode: episode.id,
      title: final.title,
      station: station.name,
      publishedAt: at,
      sha256: hash.digest('hex'),
      voices: episode.speakers.map(({ name, ai }) => ({ name, ai: Boolean(ai) }))
    });
    episode.published = { ...final, id: episode.id, at, voices };
    await save(episode);
    await dropOldFiles(episode);
  }

  // ---------------------------------------------------------------- requests

  async function create(req) {
    const { payload } = authenticate(req, 'room');
    if (payload.role !== 'host') throw new Refusal(403, 'Only the host can do that.');
    const { roomId } = payload;
    if (!ID.test(roomId)) throw new Refusal(403, 'That token is for another show.');

    const mine = [...episodes.values()].filter(episode => episode.roomId === roomId);
    const underWay = mine.find(({ status }) => status === 'preparing');
    if (underWay) return { id: underWay.id, token: signEpisodeToken(underWay.id) }; // a double click
    if (mine.length >= limits.episodesPerRoom) throw new Refusal(429, 'This show already has many episodes.');
    const address = checkQueue(req);

    const episode = {
      id: randomUUID(),
      roomId,
      hostPeerId: payload.peerId,
      from: addressOf(req), // whose share of the space this uses
      priority: false, // whether this was the station's own show
      createdAt: Date.now(),
      seenAt: Date.now(),
      status: 'preparing',
      problem: null,
      notes: [],
      attempts: 0,
      revision: 0,
      title: `Show of ${new Intl.DateTimeFormat('en-GB', { dateStyle: 'long' }).format(new Date())}`,
      description: '',
      author: '',
      source: 'mix',
      sources: [],
      takes: [],
      speech: [],
      speakers: [],
      transcript: 'preparing',
      duration: null,
      cuts: [],
      chapters: [],
      moments: [],
      final: null,
      published: null
    };
    episodes.set(episode.id, episode); // before the first pause, so a double click finds it
    places.set(episode.id, address);
    try {
      const present = await takes.list(roomId);
      episode.priority = present.some(take => take.priority === true);
      await checkSpace(episode, present.reduce((sum, take) => sum + take.size, 0));
      await fs.mkdir(folder(episode), { mode: 0o700 });
      // From here on the episode no longer needs the takes folder
      await collect(episode);
      if (!episode.takes.length) throw new Refusal(404, 'There are no recordings for this show.');
      episode.author = episode.takes.find(take => take.peerId === payload.peerId)?.name || '';
      await save(episode);
      if (!episodes.has(episode.id)) throw new Refusal(404, 'There are no recordings for this show.'); // deleted meanwhile
    } catch (error) {
      await remove(episode);
      throw error;
    }
    startPreparing(episode);
    return { id: episode.id, token: signEpisodeToken(episode.id) };
  }

  /** @returns {string} the address, to be noted in `places` */
  function checkQueue(req) {
    const address = clientIp(req) || '';
    if ([...places.values()].filter(other => other === address).length >= limits.queuePerAddress) {
      throw new Refusal(429, 'Your other episodes are still being worked on. Try again when one is finished.');
    }
    if (line.size >= limits.queue) throw new Refusal(503, 'The station is busy with other episodes. Try again later.');
    return address;
  }

  function authenticate(req, type, fromQuery) {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1] || fromQuery;
    const { valid, payload } = token ? verifyToken(token) : { valid: false };
    if (!valid || payload?.type !== type) throw new Refusal(401, type === 'room' ? 'A room token is needed.' : 'An episode token is needed.');
    return { payload };
  }

  function checkStationKey(req, given) {
    if (!stationKey) throw new Refusal(503, 'Publishing is not set up on this station.');
    const now = Date.now();
    const address = clientIp(req) || '';
    for (const [key, { since }] of wrongKeys) {
      if (now - since > limits.keyWindowMs) wrongKeys.delete(key);
    }
    const wrong = wrongKeys.get(address) || { count: 0, since: now };
    if (wrong.count >= limits.keyTries) {
      throw new Refusal(429, 'Too many wrong station keys. Try again later.', {
        'Retry-After': Math.ceil((wrong.since + limits.keyWindowMs - now) / 1000)
      });
    }
    const digest = value => createHash('sha256').update(value).digest();
    const right = timingSafeEqual(digest(typeof given === 'string' ? given : ''), digest(stationKey));
    if (right) return;
    wrong.count++;
    wrongKeys.set(address, wrong);
    if (wrongKeys.size > 10000) wrongKeys.delete(wrongKeys.keys().next().value);
    throw new Refusal(403, 'That is not the station key.');
  }

  async function readBody(req) {
    const pieces = [];
    let size = 0;
    for await (const piece of req) {
      size += piece.length;
      if (size <= limits.bodyBytes) pieces.push(piece); // keep reading, so that the answer arrives
      else if (size > 20 * limits.bodyBytes) break;
    }
    if (size > limits.bodyBytes) throw new Refusal(413, 'That is too large.');
    try {
      return JSON.parse(Buffer.concat(pieces).toString('utf8'));
    } catch {
      throw new Refusal(400, 'That is not valid JSON.');
    }
  }

  async function answer(req, res, pathname, query) {
    await ready;
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const reading = req.method === 'GET' || req.method === 'HEAD';

    if (pathname === '/podcast.xml') {
      if (!reading) throw new Refusal(405, 'Not allowed.');
      return sendFeed(req, res);
    }
    if (pathname.startsWith('/episodes/')) {
      if (!reading) throw new Refusal(405, 'Not allowed.');
      const [, id, kind] = PUBLIC_FILE.exec(pathname);
      const { published } = episodes.get(id) || {};
      if (!published || (kind === 'voices.json' && !published.voices)) throw new Refusal(404, 'Not found.');
      if (kind === 'voices.json') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, no-cache', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify(published.voices));
      }
      return sendFile(req, res, path.join(dir, published.id, published.file), {
        etag: `"${published.id}-${published.version}"`, 'Cache-Control': 'public, no-cache', 'Access-Control-Allow-Origin': '*'
      });
    }

    const [id, action = '', ...rest] = pathname.slice('/api/episodes'.length).replace(/^\//, '').split('/');
    if (!id) {
      if (req.method !== 'POST') throw new Refusal(405, 'Not allowed.');
      req.resume();
      return reply(201, await create(req));
    }
    if (!ID.test(id) || rest.length) throw new Refusal(404, 'Not found.');

    // The station's owner can always take an episode down, even without its token
    if (action === 'publish' && req.method === 'DELETE') {
      checkStationKey(req, (await readBody(req))?.stationKey);
      const episode = episodes.get(id);
      if (!episode) throw new Refusal(404, 'Not found.');
      episode.published = null;
      episode.seenAt = Date.now(); // it can be deleted again, but not at once
      await save(episode);
      await dropOldFiles(episode);
      return reply(200, await view(episode, req));
    }

    const media = action === 'audio' || action === 'file';
    const { payload } = authenticate(req, 'episode', media && reading ? query.get('token') : null);
    if (payload.episodeId !== id) throw new Refusal(403, 'That token is for another episode.');
    const episode = episodes.get(id);
    if (!episode) throw new Refusal(404, 'Not found.');
    await visit(episode);

    switch (`${reading ? 'GET' : req.method} ${action}`) {
      case 'GET ':
        return reply(200, await view(episode, req));

      case 'PATCH ':
        edit(episode, await readBody(req));
        await save(episode);
        return reply(200, await view(episode, req));

      case 'DELETE ':
        if (episode.published) throw new Refusal(409, 'This episode is published. Take it out of the feed first.');
        await remove(episode);
        return reply(200, { deleted: true });

      case 'GET audio':
        if (!episode.duration) throw new Refusal(409, 'This episode is still being prepared.');
        return sendFile(req, res, folder(episode, `${episode.source}.mp3`), {
          etag: `"${id}-${episode.source}"`, 'Cache-Control': 'private, no-cache'
        });

      case 'GET file':
        if (episode.status !== 'rendered') throw new Refusal(409, 'Make the finished MP3 first.');
        return sendFile(req, res, folder(episode, episode.final.file), {
          etag: `"${id}-${episode.final.version}"`, 'Cache-Control': 'private, no-cache'
        });

      case 'POST render':
        req.resume();
        if (episode.status === 'preparing') throw new Refusal(409, 'This episode is still being prepared.');
        if (episode.status !== 'rendering' && episode.status !== 'rendered') {
          const prepared = episode.duration && episode.transcript !== 'preparing';
          if (prepared && !keptParts(episode.cuts, episode.duration).length) {
            throw new Refusal(409, 'Everything has been cut, so there is nothing left to hear.');
          }
          places.set(id, checkQueue(req));
          episode.problem = null;
          episode.attempts = 0;
          if (prepared) startRendering(episode);
          else startPreparing(episode);
          await save(episode);
        }
        return reply(202, await view(episode, req));

      case 'POST notes':
        req.resume();
        return reply(200, await suggest(episode, req, res));

      case 'POST publish':
        checkStationKey(req, (await readBody(req))?.stationKey);
        await publish(episode);
        return reply(200, await view(episode, req));

      default:
        throw new Refusal(['', 'audio', 'file', 'render', 'notes', 'publish'].includes(action) ? 405 : 404, 'Not found.');
    }
  }

  /** What the public can hear, newest first. */
  function published(req) {
    return [...episodes.values()]
      .filter(episode => episode.published)
      .sort((a, b) => b.published.at - a.published.at)
      .map((episode) => {
        const { title, description, author, at, duration, bytes, chapters } = episode.published;
        return {
          id: episode.id, title, author, publishedAt: at, duration, bytes, chapters,
          description: [description, aboutVoices(episode.speakers)].filter(Boolean).join('\n\n'),
          audioUrl: publicUrl(episode, req),
          voicesUrl: voicesUrl(episode, req)
        };
      });
  }

  function sendFeed(req, res) {
    const body = Buffer.from(podcast.buildFeed({
      station: { ...station, url: station.url || base(req) },
      episodes: published(req)
    }));
    const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
    const headers = { ETag: etag, 'Cache-Control': 'public, max-age=60', 'Access-Control-Allow-Origin': '*' };
    if (req.headers['if-none-match'] === etag) return void res.writeHead(304, headers).end();
    res.writeHead(200, { ...headers, 'Content-Type': 'application/rss+xml; charset=utf-8', 'Content-Length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  const ready = load();
  ready.catch(error => logger.error('Episodes could not be loaded:', error.message));

  return {
    /** Resolves when saved episodes are loaded and interrupted work is queued again. */
    ready,

    published,

    /** @returns {Promise<boolean>} whether the public can hear an episode of this show */
    async isPublished(roomId) {
      await ready;
      return ofShow(roomId).some((episode) => episode.published);
    },

    /** Delete every episode of a show that the public cannot hear. */
    async removeShow(roomId) {
      await ready;
      for (const episode of ofShow(roomId)) if (!episode.published) await remove(episode);
    },

    /**
     * Stop the work under way. It carries on when the station starts again.
     * @returns {Promise<void>} when nothing is running and the scratch files are gone
     */
    close() {
      closed ||= (async () => {
        clearInterval(tidying);
        stopping.abort();
        running?.stop.abort();
        killChildren();
        await ready.catch(() => {});
        await queue;
        await Promise.allSettled(saving.values());
      })();
      return closed;
    },

    /** @returns {boolean} whether this request was ours */
    handle(req, res) {
      const [pathname, search = ''] = req.url.split('?');
      const ours = pathname === '/api/episodes' || pathname.startsWith('/api/episodes/') || pathname === '/podcast.xml'
        || PUBLIC_FILE.test(pathname);
      if (!ours) return false;
      answer(req, res, pathname, new URLSearchParams(search)).catch((error) => {
        if (!(error instanceof Refusal)) logger.error('Episode request failed:', error.message);
        if (res.headersSent) return res.destroy();
        res.writeHead(error.status || 500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...error.headers });
        res.end(JSON.stringify({ error: error instanceof Refusal ? error.message : 'The episode could not be handled.' }));
      });
      return true;
    }
  };
}

// ------------------------------------------------------------ cuts and times

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const round = (seconds) => Math.round(seconds * 1000) / 1000;
const names = (takes) => [...new Set(takes.map(take => (take.kind === 'mix' ? 'the full show' : take.name)))].join(', ');

/** Sorted, joined and inside the show. Scraps too short to hear go with their neighbours. */
export function mergeCuts(cuts, duration) {
  const inside = cuts.map((cut) => {
    if (!Number.isFinite(cut?.start) || !Number.isFinite(cut?.end)) throw new Refusal(400, 'Every cut needs a start and an end.');
    return { start: round(clamp(cut.start, 0, duration)), end: round(clamp(cut.end, 0, duration)) };
  }).filter(({ start, end }) => end - start >= SHORTEST_CUT).sort((a, b) => a.start - b.start);

  const merged = [];
  for (const cut of inside) {
    const last = merged[merged.length - 1];
    if (cut.start - (last?.end ?? 0) < SHORTEST_KEEP) {
      if (last) last.end = Math.max(last.end, cut.end);
      else merged.push({ start: 0, end: cut.end });
    } else {
      merged.push(cut);
    }
  }
  const last = merged[merged.length - 1];
  if (last && duration - last.end < SHORTEST_KEEP) last.end = duration;
  return merged;
}

function keptParts(cuts, duration) {
  const kept = [];
  let from = 0;
  for (const { start, end } of cuts) {
    if (start > from) kept.push({ start: from, end: start });
    from = end;
  }
  if (from < duration) kept.push({ start: from, end: duration });
  return kept;
}

const editedLength = (cuts, duration) => round(keptParts(cuts, duration).reduce((sum, k) => sum + k.end - k.start, 0));

/**
 * Chapter times in the edited show. A chapter inside a cut moves to where the
 * cut ends. When several land on the same moment, the last one says what
 * follows, so that one stays.
 */
export function shiftChapters(chapters, cuts, duration) {
  const length = editedLength(cuts, duration);
  const moved = new Map();
  for (const { at, title } of chapters) {
    let removed = 0;
    for (const { start, end } of cuts) {
      if (start < at) removed += Math.min(at, end) - start;
    }
    const time = round(at - removed);
    if (time < length) moved.set(time, title);
  }
  return [...moved].map(([at, title]) => ({ at, title }));
}

/** 'Juno is an AI voice.' for listeners, or nothing when everybody is a person. */
function aboutVoices(speakers) {
  // One that left and came back is there twice
  const ais = [...new Set(speakers.filter(({ ai }) => ai).map(({ name }) => name))];
  if (ais.length < 2) return ais.length ? `${ais[0]} is an AI voice.` : '';
  return `${ais.slice(0, -1).join(', ')} and ${ais.at(-1)} are AI voices.`;
}

// ------------------------------------------------ what was noted during the show

/** Moments on the clock of the show, without those that were not recorded. */
export function placeMoments(moments, origin, duration, parts) {
  const recorded = [];
  for (const { at, seconds } of [...parts].sort((a, b) => a.at - b.at)) {
    const last = recorded.at(-1);
    if (last && at <= last.end) last.end = Math.max(last.end, at + seconds);
    else recorded.push({ start: at, end: at + seconds });
  }
  return moments.flatMap(({ id, start, end, title, quote }) => {
    const from = start / 1000 - origin;
    const to = end / 1000 - origin;
    const inside = { start: clamp(from, 0, duration), end: clamp(to, 0, duration) };
    const heard = recorded.reduce((sum, part) => sum + Math.max(0, Math.min(inside.end, part.end) - Math.max(inside.start, part.start)), 0);
    // With half of it missing it is not the moment that somebody noted
    if (!heard || heard < (to - from) / 2) return [];
    return [{ id, start: round(inside.start), end: round(inside.end), title, quote }];
  });
}

/** The running order as chapters. With words, they start where a sentence does. */
export function placeChapters(segments, origin, duration, words = []) {
  const sentences = asSentences(words);
  const at = new Map(); // of all subjects before the recording, the last one was still going on
  for (const segment of segments) {
    const time = Math.max(0, segment.at / 1000 - origin);
    if (time < duration) at.set(round(sentenceStart(time, sentences)), segment.title);
  }
  return [...at].map(([time, title]) => ({ at: time, title })).sort((a, b) => a.at - b.at).slice(0, LIMITS.chapters);
}

/** Moments that begin and end between words, and are long enough to make sense alone. */
export function fitMoments(moments, words, duration) {
  const sentences = asSentences(words);
  return moments.map((moment) => {
    let start = sentenceStart(moment.start, sentences);
    let { end } = moment;
    if (end - start < CLIP_SECONDS.least) {
      // Finish the sentences at both ends, unless one goes on and on
      const whole = sentences.filter(s => s.end > start && s.start < end);
      const wider = { start: Math.min(start, ...whole.map(s => s.start)), end: Math.max(end, ...whole.map(s => s.end)) };
      if (wider.end - wider.start <= CLIP_SECONDS.most) ({ start, end } = wider);
    }
    while (end - start < CLIP_SECONDS.least) {
      // Then add the sentence before or after, whichever takes less time
      const before = Math.max(...sentences.filter(s => s.start < start).map(s => s.start));
      const after = Math.min(...sentences.filter(s => s.end > end).map(s => s.end));
      const [nearest] = [{ start: before, end }, { start, end: after }]
        .filter(wider => wider.end - wider.start <= CLIP_SECONDS.most)
        .sort((a, b) => (a.end - a.start) - (b.end - b.start));
      if (!nearest) break;
      ({ start, end } = nearest);
    }
    // Others may talk at the same time, so one step can lead into another word
    for (let word; (word = words.find(w => (w.start < start && w.end > start) || (w.start < end && w.end > end)));) {
      if (word.start < start && word.end > start) start = word.start;
      else end = word.end;
    }
    return { ...moment, start: round(start), end: round(Math.min(end, duration)) };
  });
}

/** The start of the sentence that has only just begun at this time, else the time itself. */
function sentenceStart(time, sentences) {
  const begun = sentences.filter(({ start, end }) => start < time && end > time && time - start <= CAPTION_LATE);
  return Math.min(time, ...begun.map(({ start }) => start));
}

/** Where each person's sentences start and end; a long pause ends one too. */
function asSentences(words) {
  const sentences = [];
  const open = new Map(); // speaker -> the sentence they are in
  for (const { start, end, text, speaker } of words) {
    let sentence = open.get(speaker);
    if (!sentence || start - sentence.end > PAUSE_SECONDS) {
      sentence = { start, end };
      sentences.push(sentence);
      open.set(speaker, sentence);
    }
    sentence.end = Math.max(sentence.end, end);
    if (/[.!?\u2026\u3002\uFF01\uFF1F\u061F]["'\u201D\u2019)]*$/.test(text)) open.delete(speaker);
  }
  return sentences;
}

/** Words as lines of a script: a new one for each speaker, pause or long sentence. */
function asLines(words, speakers) {
  const lines = [];
  let line = null;
  let count = 0;
  for (const { start, end, text, speaker } of words) {
    const full = count >= 60 || (count >= 25 && /[.!?\u3002]$/.test(line.text));
    if (!line || line.by !== speaker || start - line.end > PAUSE_SECONDS || full) {
      const who = speakers.find(s => s.id === speaker);
      line = { by: speaker, speaker: `${who?.name || 'Guest'}${who?.ai ? ' (AI voice)' : ''}`, start, end, text: '' };
      count = 0;
      lines.push(line);
    }
    line.text += `${line.text && ' '}${text}`;
    line.end = Math.max(line.end, end);
    count++;
  }
  return lines;
}

/**
 * The people who run the show are believed about when they recorded. Takes from
 * before roles were kept count as theirs: what is too much can be cut in the
 * editor, what is missing cannot be brought back. An AI voice runs nothing.
 */
const isProducer = (take, hostPeerId) => take.kind === 'mix' || !['guest', 'ai'].includes(take.role) || take.peerId === hostPeerId;

/** When the show can have begun at the earliest: what its hosts say, or shortly before the first upload. */
function earliestStart(takes, hostPeerId) {
  const known = takes.map(take => take.firstAt).filter(Boolean).map(at => at - EARLY_TAKE_MS);
  const said = takes.filter(take => isProducer(take, hostPeerId)).map(take => take.startedAt);
  return known.length || said.length ? Math.min(...known, ...said) : -Infinity;
}

/** The longest a guest's take can be, in seconds, by the time that passed until its last upload. */
function longestTake({ startedAt, firstAt, lastAt }, takes, hostPeerId) {
  const began = Math.min(Math.max(startedAt, earliestStart(takes, hostPeerId)), firstAt ?? Infinity);
  return Math.max(0, lastAt - began + UPLOAD_SLACK_MS) / 1000;
}

/**
 * Decide when the show starts and ends, and what belongs to it.
 * With a mix, it starts at the first one. It ends at the last end of a mix or
 * of a take by someone who runs the show. Without any of those, the guests count.
 * Every chosen part gets `at`, its start in seconds on the clock of the show.
 */
function layOut(parts, broken, hostPeerId, most) {
  const from = ({ take }) => take.startedAt / 1000;
  const to = part => from(part) + part.seconds;
  const longest = list => list.reduce((best, part) => (part.seconds > best.seconds ? part : best));
  const mixes = parts.filter(({ take }) => take.kind === 'mix');
  let ours = parts.filter(({ take }) => isProducer(take, hostPeerId));
  if (!ours.length) {
    // A guest who claims to be from long before anything arrived is not believed
    const earliest = earliestStart([...parts.map(({ take }) => take), ...broken], hostPeerId) / 1000;
    const believable = parts.filter(part => to(part) >= earliest);
    ours = believable.length ? believable : parts;
  }

  // Begin with the longest recording and add what is near, up to the longest show
  const base = mixes.length ? mixes : ours;
  const main = longest(base);
  let origin = from(main);
  let end = to(main);
  const byDistance = [...base].sort((a, b) => Math.abs(from(a) - from(main)) - Math.abs(from(b) - from(main)));
  for (const part of byDistance) {
    const start = Math.min(origin, from(part));
    if (end - start > most || from(part) - start >= most) continue;
    origin = start;
    end = Math.min(Math.max(end, to(part)), origin + most);
  }
  // A mix that cannot be read still says when the show began, if a voice was recorded then
  for (const take of broken.filter(({ kind }) => kind === 'mix')) {
    const start = Math.max(take.startedAt / 1000, Math.min(...parts.map(from)));
    if (start < origin && end - start <= most) origin = start;
  }
  for (const part of ours) {
    if (to(part) > origin && from(part) < origin + most) end = Math.min(Math.max(end, to(part)), origin + most);
  }

  const duration = round(end - origin);
  const placed = parts.map(part => ({ ...part, at: from(part) - origin }));
  // A voice from shortly before the mix is mentioned as such; anything else outside is a stranger
  const near = ({ take, at, seconds }) => at < most
    && at + seconds > (mixes.length && take.kind !== 'mix' ? -most : 0);
  const chosen = placed.filter(near);
  return {
    origin,
    duration,
    chosen,
    strangers: placed.filter(part => !near(part)),
    tooLong: chosen.filter(part => ours.some(({ take }) => take === part.take) && (part.goesOn || part.at + part.seconds > duration + 0.5))
  };
}

/** The piece of a part between two times of the show, or null. */
function within(part, start, end) {
  const skip = Math.max(part.skip || 0, start - part.at);
  const seconds = Math.min(part.seconds, end - part.at);
  if (seconds - skip < SHORTEST_CUT) return null;
  return { ...part, skip, seconds, stop: seconds < part.seconds };
}

/** Where none of the parts has sound; they are sorted and do not overlap. */
function gapsBetween(parts, duration) {
  const gaps = [];
  let from = 0;
  for (const { at, skip, seconds } of [...parts, { at: duration, skip: 0, seconds: 0 }]) {
    if (at + skip - from >= SHORTEST_CUT) gaps.push({ start: from, end: at + skip });
    from = at + seconds;
  }
  return gaps;
}

/** 1:05, or 1:02:05 */
function clockTime(seconds) {
  const whole = Math.floor(seconds);
  const [h, m, sec] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(sec).padStart(2, '0')}`;
}

/** Two recordings of the same mix would play twice as loud where they overlap. */
function withoutOverlap(parts) {
  const result = [];
  let covered = 0;
  for (const part of [...parts].sort((a, b) => a.at - b.at)) {
    const skip = Math.max(0, covered - part.at);
    if (skip >= part.seconds) continue;
    result.push({ ...part, skip });
    covered = part.at + part.seconds;
  }
  return result;
}

function cleanText(value, field, longest) {
  if (typeof value !== 'string') throw new Refusal(400, `The ${field} must be text.`);
  const allowed = field === 'description' ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g;
  const text = value.replace(/\r\n?/g, '\n').replace(allowed, ' ').trim();
  if (text.length > longest) throw new Refusal(400, `The ${field} can have at most ${longest} characters.`);
  return text;
}

// --------------------------------------------------------------------- audio

/**
 * Pass on the kept parts of a stream of samples, with a crossfade at each joint.
 * The crossfade is centred on the joint and borrows 5 ms from each side of the
 * cut, so the result is exactly as long as the kept parts together.
 * @param {AsyncIterable<Buffer>} pieces - stereo, 32-bit float
 * @param {Array<{ start: number, end: number }>} keeps - in samples
 */
async function* leaveOut(pieces, keeps, onProgress) {
  const ranges = keeps.map(({ start, end }, i) => ({
    // The first beginning and the last end have no neighbour, so they only fade
    from: i > 0 ? start - FADE : start,
    to: i < keeps.length - 1 ? end + FADE : end,
    // Every other tail is held back to be mixed with the head of the next part
    joinsNext: i < keeps.length - 1
  }));
  const length = 2 * FADE;
  const rise = Float32Array.from({ length }, (_, i) => Math.sin(((i + 0.5) / length) * Math.PI / 2));
  const tail = new Float32Array(2 * length);
  let current = 0;
  let position = 0; // in samples, at the start of the piece
  let rest = Buffer.alloc(0);

  for await (const piece of pieces) {
    const bytes = rest.length ? Buffer.concat([rest, piece]) : piece;
    const count = Math.floor(bytes.length / FRAME);
    rest = bytes.subarray(count * FRAME);
    const samples = new Float32Array(new Uint8Array(bytes.subarray(0, count * FRAME)).buffer);

    while (current < ranges.length && ranges[current].from < position + count) {
      const range = ranges[current];
      const begin = Math.max(range.from, position);
      const end = Math.min(range.to, position + count);
      const out = samples.slice((begin - position) * 2, (end - position) * 2);
      let ready = end - begin;
      for (let n = begin; n < end; n++) {
        const i = (n - begin) * 2;
        const sinceStart = n - range.from;
        const untilEnd = range.to - 1 - n;
        if (sinceStart < length) {
          out[i] = out[i] * rise[sinceStart] + tail[sinceStart * 2];
          out[i + 1] = out[i + 1] * rise[sinceStart] + tail[sinceStart * 2 + 1];
        }
        if (untilEnd < length) {
          out[i] *= rise[untilEnd];
          out[i + 1] *= rise[untilEnd];
          if (range.joinsNext) {
            tail.set([out[i], out[i + 1]], (length - 1 - untilEnd) * 2);
            ready = Math.min(ready, n - begin);
          }
        }
      }
      if (ready) yield Buffer.from(out.buffer, 0, ready * FRAME);
      if (end < range.to) break;
      current++;
    }
    position += count;
    onProgress(position / keeps[keeps.length - 1].end);
  }
}

/** How loud the audio is, in steps of 10 ms. */
class Envelope {
  constructor() {
    this.length = 0; // windows
    this.samples = 0;
    this._level = new Float32Array(6000);
    this._peak = new Float32Array(6000);
    this._sum = 0;
    this._top = 0;
    this._half = null; // a sample cut in two by a piece boundary
  }

  get seconds() {
    return this.samples / SPEECH_RATE;
  }

  /** @param {Buffer} piece - mono, 16-bit */
  add(piece) {
    if (this._half) piece = Buffer.concat([this._half, piece]);
    const even = piece.length - (piece.length % 2);
    this._half = even < piece.length ? Buffer.from(piece.subarray(even)) : null;
    for (let i = 0; i < even; i += 2) {
      const value = piece.readInt16LE(i) / 32768;
      this._sum += value * value;
      this._top = Math.max(this._top, Math.abs(value));
      if (++this.samples % WINDOW === 0) this._close();
    }
  }

  _close() {
    if (this.length === this._level.length) {
      for (const name of ['_level', '_peak']) {
        const larger = new Float32Array(this.length * 2);
        larger.set(this[name]);
        this[name] = larger;
      }
    }
    this._level[this.length] = Math.sqrt(this._sum / WINDOW);
    this._peak[this.length] = this._top;
    this.length++;
    this._sum = 0;
    this._top = 0;
  }

  /** What counts as quiet depends on the room: a little above its background noise. */
  get threshold() {
    if (this._threshold === undefined) {
      const sorted = this._level.slice(0, this.length).sort();
      const background = sorted[Math.floor(this.length / 10)] || 0;
      this._threshold = clamp(background * 2, 10 ** (-55 / 20), 10 ** (-35 / 20));
    }
    return this._threshold;
  }

  /** Stretches of sound between two times; gaps shorter than `gap` seconds are bridged. */
  sounds(start, end, gap) {
    const found = [];
    const last = Math.min(this.length, Math.ceil(end / WINDOW_SECONDS));
    for (let i = Math.max(0, Math.floor(start / WINDOW_SECONDS)); i < last; i++) {
      if (this._level[i] <= this.threshold) continue;
      const at = i * WINDOW_SECONDS;
      const previous = found[found.length - 1];
      if (previous && at - previous.end <= gap) {
        previous.end = at + WINDOW_SECONDS;
        previous.loud++;
      } else {
        found.push({ start: at, end: at + WINDOW_SECONDS, loud: 1 });
      }
    }
    return found;
  }

  /** The parts worth transcribing, with a little room before and after each. */
  spoken() {
    const parts = [];
    for (const { start, end, loud } of this.sounds(0, this.seconds, 0.03)) {
      if (loud < 3) continue; // a click
      const last = parts[parts.length - 1];
      const from = Math.max(0, start - ROOM);
      const to = Math.min(this.seconds, end + ROOM);
      if (last && from <= last.end) last.end = to;
      else parts.push({ start: from, end: to });
    }
    return parts;
  }

  /** The middle of the pause nearest to `about`, if there is one between two times. */
  pauseNear(from, to, about) {
    let best = null;
    for (let i = Math.max(0, Math.ceil(from / WINDOW_SECONDS)); i < Math.min(this.length, Math.floor(to / WINDOW_SECONDS)); i++) {
      const at = (i + 0.5) * WINDOW_SECONDS;
      if (this._level[i] <= this.threshold && (best === null || Math.abs(at - about) < Math.abs(best - about))) best = at;
    }
    return best;
  }

  /** Take the silence off both ends, but 20 ms: soft consonants hide there. */
  trim(start, end, middle) {
    const quiet = time => this._level[Math.floor(time / WINDOW_SECONDS)] <= this.threshold;
    let from = start;
    while (from < middle && quiet(from)) from += WINDOW_SECONDS;
    let to = end;
    while (to > middle && quiet(to - WINDOW_SECONDS / 2)) to -= WINDOW_SECONDS;
    return { start: from > start ? Math.max(start, from - 0.02) : start, end: to < end ? Math.min(end, to + 0.02) : end };
  }

  /** Pauses longer than `shortest` seconds. A click of up to 20 ms does not end a pause. */
  silences(shortest, duration) {
    const found = [];
    let from = 0;
    const until = (end) => {
      if (end - from > shortest) found.push({ start: round(from), end: round(end) });
    };
    for (const { start, end, loud } of this.sounds(0, this.seconds, 0.03)) {
      if (loud < 3) continue;
      until(start);
      from = end;
    }
    until(duration);
    return found;
  }

  peaks(most) {
    const count = Math.min(most, this.length);
    return Array.from({ length: count }, (_, i) => {
      let top = 0;
      const end = Math.floor((i + 1) * this.length / count);
      for (let w = Math.floor(i * this.length / count); w < end; w++) top = Math.max(top, this._peak[w]);
      return round(Math.min(1, top));
    });
  }
}

/** Measure a 16 kHz mono WAV file. */
async function readEnvelope(file) {
  const handle = await fs.open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
    const data = buffer.subarray(0, bytesRead).indexOf('data');
    if (data < 0) throw new Error('not a WAV file');
    const envelope = new Envelope();
    envelope.dataStart = data + 8;
    for await (const piece of handle.createReadStream({ start: data + 8, highWaterMark: 1024 * 1024, autoClose: false })) {
      envelope.add(piece);
    }
    return envelope;
  } finally {
    await handle.close();
  }
}

/** Write some parts of a 16 kHz mono WAV file, one after the other, as a new one. */
async function copySpeech(file, dataStart, parts, target) {
  const offset = seconds => Math.round(seconds * SPEECH_RATE) * 2;
  const size = parts.reduce((sum, { start, end }) => sum + offset(end) - offset(start), 0);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + size, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SPEECH_RATE, 24);
  header.writeUInt32LE(SPEECH_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(size, 40);
  const handle = await fs.open(file);
  try {
    await pipeline(async function* () {
      yield header;
      for (const { start, end } of parts) {
        for (let at = offset(start); at < offset(end);) {
          const length = Math.min(1024 * 1024, offset(end) - at);
          const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, dataStart + at);
          if (!bytesRead) return;
          yield buffer.subarray(0, bytesRead);
          at += bytesRead;
        }
      }
    }, createWriteStream(target, { mode: 0o600 }));
  } finally {
    await handle.close();
  }
}

/** From a time in the copied speech back to the time in the recording. */
function originalTime(parts, time, isEnd) {
  let before = 0;
  for (const { start, end } of parts) {
    const length = end - start;
    // At a seam, a word that ends belongs to the part before and one that starts to the part after
    if (time < before + length || (isEnd && time <= before + length)) return start + Math.max(0, time - before);
    before += length;
  }
  return parts[parts.length - 1].end;
}

/**
 * Give every word the sound that belongs to it. A word whose time falls in
 * silence is only dropped if there is no sound nearby that other words have not
 * claimed: a real word that was timed badly has such a sound, an invented one has not.
 */
function cleanWords(words, envelope) {
  const placed = [];
  const homeless = [];
  let bracket = null;
  let inBracket = 0;
  for (const [order, { start, end, text }] of words.entries()) {
    if (typeof text !== 'string' || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    // Notes such as [BLANK_AUDIO] or (soft music) are not words anyone said
    if (!bracket) {
      bracket = { '[': ']', '(': ')' }[text.trim()[0]];
      inBracket = 0;
    }
    if (bracket) {
      // A bracket that never closes must not swallow the rest of the show
      if (text.includes(bracket) || ++inBracket >= 8) bracket = null;
      continue;
    }
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    const word = { order, start, end, text: text.trim() };
    // The times can be off by a tenth of a second, so look a little further
    const sounds = envelope.sounds(start - 0.1, end + 0.1, 0.3).filter(({ loud }) => loud >= 3);
    if (!sounds.length) {
      homeless.push(word);
      continue;
    }
    const sound = sounds.reduce((best, s) => (s.loud > best.loud ? s : best));
    const from = Math.max(0, clamp(start, sound.start - 0.03, sound.end));
    placed.push({ ...word, start: from, end: Math.max(clamp(end, from, sound.end + 0.03), from + 0.02) });
  }

  for (const word of homeless) {
    const free = envelope.sounds(word.start - 0.4, word.end + 0.4, 0.03)
      .flatMap(sound => placed.filter(p => p.end > sound.start && p.start < sound.end)
        .reduce((left, p) => left.flatMap(({ start, end }) => [{ start, end: Math.min(end, p.start) }, { start: Math.max(start, p.end), end }]
          .filter(part => part.end > part.start)), [sound]))
      .filter(({ start, end }) => end - start >= 0.08)
      .sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
    if (free) placed.push({ ...word, start: free.start, end: free.end });
  }
  placed.sort((a, b) => a.start - b.start || a.order - b.order);
  snapEdges(placed, envelope);
  return placed.map(({ start, end, text }) => ({ start, end, text }));
}

/**
 * Where there is a pause between two words, end the first before it and start the
 * second after it, so that a cut takes all of a word and nothing of its neighbours.
 * In running speech there is no better place than the time that was measured:
 * the quietest moment is as often in the middle of a word (tried against speech
 * with known word times).
 */
function snapEdges(words, envelope) {
  const middles = words.map(({ start, end }) => (start + end) / 2);
  for (let i = 0; i + 1 < words.length; i++) {
    const [a, b] = [words[i], words[i + 1]];
    if (b.start - a.end > 0.05) continue; // already apart
    const about = (a.end + b.start) / 2 - LATE;
    const most = word => Math.min(0.12, (word.end - word.start) * 0.3); // short words must not vanish
    a.end = b.start = envelope.pauseNear(about - most(a), about + most(b), about) ?? Math.max(about, middles[i]);
  }
  for (const [i, word] of words.entries()) {
    const { start, end } = envelope.trim(word.start, word.end, middles[i]);
    if (end - start >= 0.02) Object.assign(word, { start, end });
  }
}

/** Read the summary that ffmpeg's ebur128 filter prints. */
function readLoudness(output) {
  const summary = output.slice(output.lastIndexOf('Summary:'));
  const loudness = Number(/I:\s+(-?[\d.]+) LUFS/.exec(summary)?.[1] ?? NaN);
  if (Number.isNaN(loudness)) throw new Error('ffmpeg did not report the loudness');
  const peak = /Peak:\s+(-?(?:[\d.]+|inf)) dBFS/.exec(summary)?.[1];
  return { loudness, peak: peak === undefined || peak === '-inf' ? -Infinity : Number(peak) };
}

// --------------------------------------------------------------------- files

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeJson(file, value) {
  await fs.writeFile(`${file}.new`, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(`${file}.new`, file); // never leaves a half-written file
}

/** Send an MP3, or the part of it that was asked for. */
async function sendFile(req, res, file, { etag, ...headers }) {
  const handle = await fs.open(file);
  try {
    const { size } = await handle.stat();
    Object.assign(headers, { ETag: etag, 'Accept-Ranges': 'bytes', 'Content-Type': 'audio/mpeg' });
    if (req.headers['if-none-match'] === etag) return void res.writeHead(304, headers).end();

    // Several ranges at once are rare; answering with the whole file is allowed
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    const fresh = !req.headers['if-range'] || req.headers['if-range'] === etag;
    let start = 0;
    let end = size - 1;
    let status = 200;
    if (range && fresh && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else {
        start = Math.max(0, size - Number(range[2]));
      }
      if (start > end) return void res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` }).end();
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    res.writeHead(status, { ...headers, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return void res.end();
    // A listener who leaves early is normal, not an error
    await pipeline(handle.createReadStream({ start, end, autoClose: false }), res).catch(() => {});
  } finally {
    await handle.close();
  }
}
