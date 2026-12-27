/**
 * Takes: recordings made in each person's own browser, before the network
 * touches them, sent here in pieces while the show runs.
 *
 *   GET  /api/takes/clock                     { now }  so browsers can agree on the time
 *   PUT  /api/takes/:room/:take?offset=N&...  append bytes; 409 { size } says where to resume
 *   GET  /api/takes/:room                     list (host and co-hosts)
 *   GET  /api/takes/:room/:take               one take, exactly as recorded
 *   GET  /api/takes/:room/tracks.zip          every take as FLAC, all starting together
 *   DELETE /api/takes/:room                   the whole show, with its episodes (host only)
 *
 * Every request carries the sender's room token. People can add only to their
 * own takes. Files are deleted after TAKES_KEEP_DAYS. A show that its host deleted
 * leaves an empty mark for as long, so that late uploads do not bring it back.
 *
 * Each answer of an AI voice is a take too: role 'ai', added with keepVoice().
 *
 * notes.json, next to the takes, has what the producer noted during the show, one
 * entry for each time it was on air. It is deleted together with them.
 */

import { execFile } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import { ZipArchive } from 'archiver';
import * as logger from './logger.js';
import { cleanName } from './show.js';
import { AddressLimit } from './studio-api.js';

const run = promisify(execFile);
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const UPLOADS = { 'audio/webm': 'webm', 'audio/mp4': 'm4a' };
const DEMUXERS = { 'audio/webm': 'matroska', 'audio/mp4': 'mov', 'audio/wav': 'wav' };
const EXTENSIONS = { ...UPLOADS, 'audio/wav': 'wav' }; // the AI voice, which is made here
const MB = 1024 * 1024;
const WAV_HEADER = 44;
const SWEEP_MS = 60 * 60 * 1000;
const CLOCK_SLACK_MS = 5 * 60 * 1000;
const CONVERT_MS = 10 * 60 * 1000;
const MAX_SHOW_MS = 24 * 60 * 60 * 1000;

export const LIMITS = {
  pieceBytes: 8 * MB,
  takeBytes: 1024 * MB,
  takesPerRoom: 200,
  guestTakes: 20,             // for each guest
  guestBytes: 1024 * MB,
  roomBytes: Number(process.env.TAKES_MAX_GB || 20) * 256 * MB, // a quarter of the station's space
  noteParts: 50,              // times on air whose notes are kept
  voices: 100,                // AI voices that are remembered for a show
  zips: 2,                    // converted at the same time
  downloads: 10,              // of all tracks, at the same time
  uploads: 40,                // pieces held in memory at the same time
  uploadsPerAddress: 12,
  zipBytes: Number(process.env.TAKES_MAX_GB || 20) * 1024 * MB, // of converted tracks, for one download
  watchMs: 500,               // how often the size of converted tracks is checked
  stalledMs: 60 * 1000,       // a download that does not move for this long is over
  totalBytes: Number(process.env.TAKES_MAX_GB || 20) * 1024 * MB,
  keepMs: Number(process.env.TAKES_KEEP_DAYS || 7) * 24 * 60 * 60 * 1000
};

// Part of the space is kept for those who matter most: the hosts within a show,
// and the show on the station's own address among all shows.
const SHARED = 0.75;
const PER_ADDRESS = 0.25;

class Refusal extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.body = { error: message, ...extra };
  }
}

// The station is rarely the only thing on its disk
const KEEP_FREE = 5 * 1024 * MB;

/** @returns {Promise<boolean>} whether this many bytes fit, with some room left for everybody else */
export async function diskHasRoom(folder, bytes = 0) {
  try {
    const { bavail, bsize } = await fs.statfs(folder);
    return bavail * bsize - bytes > KEEP_FREE;
  } catch {
    return true; // not known here
  }
}

/** Bytes in the files directly inside a folder. */
export async function folderSize(folder) {
  let bytes = 0;
  for (const name of await fs.readdir(folder).catch(() => [])) {
    bytes += (await fs.stat(path.join(folder, name)).catch(() => null))?.size ?? 0;
  }
  return bytes;
}

/**
 * @param {object} deps
 * @param {string} deps.dir - where recordings are kept
 * @param {(token: string) => { valid: boolean, payload?: object }} deps.verifyToken
 * @param {(req: import('http').IncomingMessage) => string} deps.clientIp
 * @param {(roomId: string) => boolean} [deps.isPriority] - this show is on the station's own address
 * @param {(roomId: string, peerId: string) => string|undefined} [deps.nameIn] - what somebody is called at the table.
 *   It can differ from what their browser says, because nobody gets the name of an AI voice.
 * @param {(roomId: string) => boolean} [deps.isLive] - people are in this show now
 * @param {{ isPublished: (roomId: string) => Promise<boolean>, removeShow: (roomId: string) => Promise<void> }} [deps.episodes] - made from these recordings
 * @param {object} [deps.limits]
 */
export function createTakes({ dir, verifyToken, clientIp, isPriority = () => false, nameIn = () => undefined, isLive = () => false, episodes = null, limits = LIMITS }) {
  let writing = Promise.resolve(); // one write at a time, so that what was counted is still true
  const uploads = new AddressLimit(limits.uploadsPerAddress ?? LIMITS.uploadsPerAddress);
  let uploading = 0;
  const zips = new Map(); // room -> { stop, done, from, converting }
  const workDir = path.join(dir, '.work');
  const ready = fs.rm(workDir, { recursive: true, force: true }); // left by a process that was killed
  let total = null;       // { bytes, byAddress: Map }

  const metaPath = (roomId, takeId) => path.join(dir, roomId, `${takeId}.json`);
  const audioPath = (roomId, meta) => path.join(dir, roomId, `${meta.takeId}.${EXTENSIONS[meta.mimeType]}`);

  async function readMeta(roomId, takeId) {
    try {
      return JSON.parse(await fs.readFile(metaPath(roomId, takeId), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  const writeMeta = (roomId, meta) => writeWhole(metaPath(roomId, meta.takeId), meta);

  async function writeWhole(target, value) {
    await fs.writeFile(`${target}.new`, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(`${target}.new`, target); // never leaves a half-written file
  }

  async function list(roomId) {
    let names;
    try {
      names = await fs.readdir(path.join(dir, roomId));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const takes = [];
    for (const name of names) {
      if (!name.endsWith('.json') || !ID.test(name.slice(0, -5))) continue;
      const meta = await readMeta(roomId, name.slice(0, -5));
      if (meta) takes.push({ ...meta, size: await sizeOf(audioPath(roomId, meta)) });
    }
    return takes.sort((a, b) => a.startedAt - b.startedAt);
  }

  async function sizeOf(file) {
    try {
      return (await fs.stat(file)).size;
    } catch (error) {
      if (error.code === 'ENOENT') return 0;
      throw error;
    }
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const pieces = [];
      let size = 0;
      req.on('data', (piece) => {
        size += piece.length;
        if (size > limits.pieceBytes) {
          reject(new Refusal(413, 'That piece is too large.'));
          req.removeAllListeners('data');
          req.resume();
          return;
        }
        pieces.push(piece);
      });
      req.on('end', () => resolve(Buffer.concat(pieces)));
      req.on('error', reject);
      req.on('close', () => reject(new Refusal(400, 'The upload was cut off.')));
    });
  }

  const markPath = (roomId) => path.join(dir, roomId, 'deleted');
  const isDeleted = (roomId) => fs.access(markPath(roomId)).then(() => true, () => false);

  /** Delete everything that was recorded. Only the mark stays, until sweep() takes it. */
  async function removeShow(roomId) {
    const folder = path.join(dir, roomId);
    await fs.mkdir(folder, { recursive: true, mode: 0o700 });
    await fs.writeFile(markPath(roomId), '', { mode: 0o600 }); // first: from here on nothing is added
    total = null;
    for (const name of await fs.readdir(folder)) {
      if (name !== 'deleted') await fs.rm(path.join(folder, name), { recursive: true, force: true });
    }
  }

  async function deleteShow(roomId) {
    if (isLive(roomId)) throw new Refusal(409, 'This show is still running. End it first.');
    if (await episodes?.isPublished(roomId)) {
      throw new Refusal(409, 'An episode of this show is published. Take it out of the feed in the editor, and try again.');
    }
    const download = zips.get(roomId);
    download?.stop.abort();
    await download?.done.catch(() => {});
    await inTurn(() => removeShow(roomId));
    await episodes?.removeShow(roomId);
  }

  async function append(roomId, takeId, query, person, body, from) {
    if (await isDeleted(roomId)) throw new Refusal(410, 'The host has deleted this show.');
    const producer = person.role === 'host' || person.role === 'ops';
    let meta = await readMeta(roomId, takeId);
    if (!meta) {
      const mimeType = String(query.get('type')).split(';')[0];
      const startedAt = Number(query.get('startedAt'));
      if (!UPLOADS[mimeType] || !Number.isFinite(startedAt) || startedAt < Date.now() - limits.keepMs || startedAt > Date.now() + CLOCK_SLACK_MS) {
        throw new Refusal(400, 'A new take needs an audio type and a start time.');
      }
      const present = (await list(roomId)).filter(take => take.role !== 'ai'); // its answers take nobody's place
      const own = present.filter(take => take.peerId === person.peerId).length;
      if (!producer && (own >= limits.guestTakes || present.length >= limits.takesPerRoom * SHARED)) throw new Refusal(429, 'You have sent too many takes for this show.');
      if (present.length >= limits.takesPerRoom) throw new Refusal(429, 'This show has too many takes.');
      meta = {
        takeId,
        peerId: person.peerId,
        name: cleanName(nameIn(roomId, person.peerId) || query.get('name')) || 'Guest',
        // Only the people running the show hold the finished mix
        kind: query.get('kind') === 'mix' && producer ? 'mix' : 'voice',
        mimeType,
        startedAt,
        role: person.role,
        from, // whose share of the station's space this uses
        complete: false
      };
      await fs.mkdir(path.join(dir, roomId), { recursive: true, mode: 0o700 });
      await writeMeta(roomId, meta);
    }
    if (meta.peerId !== person.peerId) throw new Refusal(403, 'That take belongs to someone else.');
    if (!meta.priority && isPriority(roomId)) {
      meta.priority = true; // still true for the last pieces, which arrive after the show
      await writeMeta(roomId, meta);
    }

    const file = audioPath(roomId, meta);
    const size = await sizeOf(file);
    if (Number(query.get('offset')) !== size) throw new Refusal(409, 'Resume from the size given.', { size });
    if (size + body.length > limits.takeBytes) throw new Refusal(413, 'This take has reached its size limit.');
    const present = await list(roomId);
    const sum = (list) => list.reduce((bytes, take) => bytes + take.size, body.length);
    if (sum(present) > limits.roomBytes * (producer ? 1 : SHARED) ||
      (!producer && sum(present.filter(take => take.peerId === person.peerId)) > limits.guestBytes)) {
      throw new Refusal(507, 'This show has used all its room for recordings.');
    }
    total ||= await measure();
    const used = total.byAddress.get(meta.from) || 0;
    if (!await diskHasRoom(dir, body.length)) throw new Refusal(507, 'This station has no room for more recordings.');
    if (total.bytes + body.length > limits.totalBytes ||
      (!meta.priority && (total.bytes + body.length > limits.totalBytes * SHARED || used + body.length > limits.totalBytes * PER_ADDRESS))) {
      throw new Refusal(507, 'This station has no room for more recordings.');
    }

    if (body.length) {
      await fs.appendFile(file, body, { mode: 0o600 });
      total.bytes += body.length;
      total.byAddress.set(meta.from, used + body.length);
    }
    if (query.get('final') === '1' && !meta.complete) await writeMeta(roomId, { ...meta, complete: true });
    return { size: size + body.length };
  }

  /**
   * Keep one answer of the AI voice. That it spoke is written down first and apart
   * from the sound: it can be heard in the full show, also when its own track is lost.
   */
  async function addVoice(roomId, { peerId, name, address, startedAt, wav }) {
    if (await isDeleted(roomId)) return;
    await fs.mkdir(path.join(dir, roomId), { recursive: true, mode: 0o700 });
    const others = await readKept(voicesPath(roomId));
    const before = others.find(voice => voice.peerId === peerId);
    const endedAt = startedAt + (wav.length - WAV_HEADER) / wav.readUInt32LE(28) * 1000; // 28: bytes per second
    if (before) Object.assign(before, { start: Math.min(before.start, startedAt), end: Math.max(before.end, endedAt) });
    else others.push({ peerId, name, start: startedAt, end: endedAt });
    await writeWhole(voicesPath(roomId), others.slice(-limits.voices));

    const present = await list(roomId);
    if (present.filter(take => take.role === 'ai').length >= limits.takesPerRoom) throw new Error('this show has too many of them');
    total ||= await measure();
    const from = shareOf(address); // of whoever let it sit down, like their own recordings
    const used = total.byAddress.get(from) || 0;
    const priority = isPriority(roomId);
    if (wav.length + present.reduce((sum, { size }) => sum + size, 0) > limits.roomBytes * SHARED
      || total.bytes + wav.length > limits.totalBytes * (priority ? 1 : SHARED)
      || (!priority && used + wav.length > limits.totalBytes * PER_ADDRESS)) {
      throw new Error('there is no room for more recordings');
    }
    const meta = {
      takeId: randomUUID(), peerId, name, kind: 'voice', mimeType: 'audio/wav', startedAt, role: 'ai', from, complete: true,
      ...(priority && { priority })
    };
    await fs.writeFile(audioPath(roomId, meta), wav, { mode: 0o600 });
    await writeMeta(roomId, meta); // last, so that nobody finds a take without its sound
    total.bytes += wav.length;
    total.byAddress.set(from, used + wav.length);
  }

  const notesPath = (roomId) => path.join(dir, roomId, 'notes.json');

  const voicesPath = (roomId) => path.join(dir, roomId, 'voices.json');

  /** A list that is kept beside the recordings. */
  async function readKept(file) {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      // A damaged list must not cost anyone the show itself
      if (error.code !== 'ENOENT') logger.warn('What was noted about a show could not be read:', error.message);
      return [];
    }
  }

  /** @returns {Promise<boolean>} false when the show has no recordings that they could belong to */
  async function addNotes(roomId, { id, segments, moments }) {
    if (!ID.test(roomId) || !(await list(roomId)).length) return false;
    const others = (await readKept(notesPath(roomId))).filter(part => part.id !== id);
    await writeWhole(notesPath(roomId), [...others, { id, segments, moments }].slice(-limits.noteParts));
    return true;
  }

  async function measure() {
    const result = { bytes: 0, byAddress: new Map() };
    for (const roomId of await fs.readdir(dir).catch(() => [])) {
      if (!ID.test(roomId)) continue;
      for (const { from, size } of await list(roomId)) {
        result.bytes += size;
        result.byAddress.set(from, (result.byAddress.get(from) || 0) + size);
      }
    }
    return result;
  }

  /** One at a time for each show: a second click starts over, for whoever asked last. */
  async function zipFor(roomId, res, from) {
    const previous = zips.get(roomId);
    const others = [...zips].filter(([room]) => room !== roomId).map(([, entry]) => entry);
    if (others.some(entry => entry.from === from)) throw new Refusal(429, 'Another download is still running. Wait until it has finished.');
    if (others.length >= limits.downloads || others.filter(({ converting }) => converting).length >= limits.zips) {
      throw new Refusal(503, 'The station is busy preparing other recordings. Try again in a few minutes.');
    }
    const stop = new AbortController();
    res.once('close', () => stop.abort()); // whoever asked has left: stop working
    const entry = { stop, from, converting: true };
    entry.done = (async () => {
      previous?.stop.abort();
      await previous?.done.catch(() => {});
      if (!stop.signal.aborted) await sendZip(roomId, res, entry);
      else if (!res.headersSent) throw new Refusal(503, 'This download was started again somewhere else.');
    })();
    zips.set(roomId, entry);
    try {
      await entry.done;
    } finally {
      if (zips.get(roomId) === entry) zips.delete(roomId);
    }
  }

  /** Every take, padded with silence so that they all start at the same moment. */
  async function sendZip(roomId, res, entry) {
    const { signal } = entry.stop;
    const takes = (await list(roomId)).filter(take => take.size > 0);
    if (!takes.length) throw new Refusal(404, 'There are no recordings for this show.');
    await ready;
    await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
    const work = await fs.mkdtemp(path.join(workDir, 'tracks-'));
    // A small upload can unpack to something enormous, so look while it grows
    const tooMuch = new AbortController();
    const guard = setInterval(async () => {
      if (await folderSize(work) > (limits.zipBytes ?? LIMITS.zipBytes) || !await diskHasRoom(work)) tooMuch.abort();
    }, limits.watchMs ?? LIMITS.watchMs);
    signal.addEventListener('abort', () => tooMuch.abort(), { once: true });
    try {
      // Recording starts with the host, so a take that claims to be much older
      // comes from a wrong clock. It is included, but cannot be lined up.
      const first = Math.min(...takes.filter(take => take.kind === 'mix').map(take => take.startedAt));
      const plausible = ({ startedAt }) => !Number.isFinite(first) ||
        (startedAt > first - CLOCK_SLACK_MS && startedAt < first + MAX_SHOW_MS);
      const start = Math.min(...takes.filter(plausible).map(take => take.startedAt));
      const files = [];
      for (const [index, take] of takes.entries()) {
        const label = take.kind === 'mix' ? 'Full show' : take.role === 'ai' ? `${take.name} - AI voice` : take.name;
        const name = `${String(index + 1).padStart(2, '0')} ${label.replace(/[^\p{L}\p{N} _-]+/gu, '_')}.flac`;
        const file = path.join(work, `${index}.flac`);
        const delay = plausible(take) ? Math.round(take.startedAt - start) : 0;
        try {
          await run('ffmpeg', [
            '-v', 'error', '-protocol_whitelist', 'file', '-f', DEMUXERS[take.mimeType], '-i', audioPath(roomId, take),
            '-t', String(MAX_SHOW_MS / 1000), '-af', `adelay=${delay}:all=1`,
            '-ar', '48000', '-c:a', 'flac', file
          ], { signal: tooMuch.signal, timeout: CONVERT_MS });
          files.push({ file, name });
        } catch (error) {
          if (tooMuch.signal.aborted) break;
          // One damaged take must not cost the host all the others.
          logger.warn(`Take ${take.takeId} could not be converted:`, error.message.slice(0, 300));
          files.push({ file: audioPath(roomId, take), name: `damaged/${name.replace(/flac$/, EXTENSIONS[take.mimeType])}` });
        }
      }
      clearInterval(guard);
      if (signal.aborted) throw new Refusal(503, 'This download was stopped.');
      if (tooMuch.signal.aborted) throw new Refusal(507, 'All tracks together are too large for this station. Download them one at a time.');
      if (files.every(({ name }) => name.startsWith('damaged/'))) throw new Refusal(422, 'These recordings are damaged.');
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="openstudio-tracks.zip"',
        'Cache-Control': 'no-store'
      });
      entry.converting = false;
      const zip = new ZipArchive({ store: true }); // FLAC does not compress further
      for (const { file, name } of files) zip.file(file, { name });
      zip.finalize().catch(() => {}); // pipeline reports what goes wrong
      let moved = -1;
      const watch = setInterval(() => {
        const sent = (res.socket?.bytesWritten || 0) - (res.socket?.writableLength || 0);
        if (sent === moved) entry.stop.abort();
        moved = sent;
      }, limits.stalledMs);
      try {
        await pipeline(zip, res, { signal });
      } catch (error) {
        zip.abort();
        res.destroy();
        if (!signal.aborted) throw error;
      } finally {
        clearInterval(watch);
      }
    } finally {
      clearInterval(guard);
      await fs.rm(work, { recursive: true, force: true });
    }
  }

  function inTurn(work) {
    const turn = writing.then(work);
    writing = turn.catch(() => {});
    return turn;
  }

  /** Enough to tell addresses apart, without keeping the addresses themselves. */
  const shareOf = (address) => createHash('sha256').update(`takes ${address}`).digest('base64url').slice(0, 16);
  const addressOf = (req) => shareOf(clientIp(req));

  async function answer(req, res, url) {
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const [roomId, item, ...rest] = url.pathname.slice('/api/takes/'.length).split('/');
    if (req.method === 'GET' && roomId === 'clock' && !item) return reply(200, { now: Date.now() });

    const token = /^Bearer (\S+)$/.exec(req.headers.authorization || '')?.[1];
    const { valid, payload } = token ? verifyToken(token) : { valid: false };
    if (!valid || payload.type !== 'room') throw new Refusal(401, 'A room token is needed.');
    if (!ID.test(roomId) || payload.roomId !== roomId) throw new Refusal(403, 'That token is for another show.');
    if (rest.length) throw new Refusal(404, 'Not found.');

    if (req.method === 'PUT' && ID.test(item || '')) {
      // Each piece is in memory until it is written
      const done = uploading < (limits.uploads ?? LIMITS.uploads) && uploads.take(clientIp(req));
      if (!done) {
        res.setHeader('Connection', 'close'); // without reading the rest
        throw new Refusal(503, 'Too many uploads at once. Try again in a moment.'); // browsers do, by themselves
      }
      uploading += 1;
      try {
        const body = await readBody(req);
        return reply(200, await inTurn(() => append(roomId, item, url.searchParams, payload, body, addressOf(req))));
      } finally {
        uploading -= 1;
        done();
      }
    }

    if (req.method === 'DELETE' && !item) {
      if (payload.role !== 'host') throw new Refusal(403, 'Only the host can delete a show.');
      await deleteShow(roomId);
      return reply(200, { deleted: true });
    }
    if (req.method !== 'GET') throw new Refusal(405, 'Not allowed.');
    if (payload.role !== 'host' && payload.role !== 'ops') throw new Refusal(403, 'Only the host can do that.');
    if (!item) return reply(200, { takes: await list(roomId) });
    if (item === 'tracks.zip') return zipFor(roomId, res, addressOf(req));

    const meta = ID.test(item) && await readMeta(roomId, item);
    if (!meta) throw new Refusal(404, 'Not found.');
    const file = audioPath(roomId, meta);
    res.writeHead(200, {
      'Content-Type': meta.mimeType,
      'Content-Length': await sizeOf(file),
      'Cache-Control': 'no-store'
    });
    await pipeline(createReadStream(file), res).catch(() => res.destroy());
  }

  /** Delete shows that nobody has added to for a while. */
  async function sweep(now = Date.now()) {
    for (const roomId of await fs.readdir(dir).catch(() => [])) {
      if (!ID.test(roomId)) continue;
      const folder = path.join(dir, roomId);
      const times = await Promise.all((await fs.readdir(folder)).map(async f => (await fs.stat(path.join(folder, f))).mtimeMs));
      if (now - Math.max(0, ...times) > limits.keepMs) await fs.rm(folder, { recursive: true, force: true });
    }
    total = null;
  }

  const tidy = () => inTurn(() => sweep()).catch(error => logger.warn('Could not tidy old recordings:', error.message));
  const timer = setInterval(tidy, SWEEP_MS);
  timer.unref();
  tidy();

  return {
    sweep: (now) => inTurn(() => sweep(now)),
    list,
    /**
     * @param {string} roomId
     * @param {{ peerId: string, name: string, address: string, startedAt: number, wav: Buffer }} take - wav: from writeWav()
     * @returns {Promise<void>}
     */
    keepVoice: (roomId, take) => inTurn(() => addVoice(roomId, take)),
    /**
     * Which AI voices spoke while the show was recorded, from when until when
     * (epoch milliseconds). Also those whose own recordings could not be kept.
     * @returns {Promise<Array<{ peerId: string, name: string, start: number, end: number }>>}
     */
    voices: (roomId) => inTurn(() => readKept(voicesPath(roomId))),
    /** Keep the producer's notes with the recordings; the same id replaces what was kept before. */
    keepNotes: (roomId, notes) => inTurn(() => addNotes(roomId, notes)),
    /**
     * What was noted during the whole show. Times are epoch milliseconds.
     * @returns {Promise<{ segments: Array<{ id, at, title }>, moments: Array<{ id, start, end, title, quote }> }>}
     */
    notes: (roomId) => inTurn(async () => { // after what is still being written
      const parts = await readKept(notesPath(roomId));
      return {
        segments: parts.flatMap(({ segments }) => segments).sort((a, b) => a.at - b.at),
        moments: parts.flatMap(({ moments }) => moments).sort((a, b) => a.start - b.start)
      };
    }),
    /** Stop what is running and clear up after it. */
    async close() {
      clearInterval(timer);
      for (const { stop } of zips.values()) stop.abort();
      await Promise.allSettled([...zips.values()].map(({ done }) => done));
    },
    /** @returns {boolean} whether this request was ours */
    handle(req, res) {
      if (!req.url.startsWith('/api/takes/')) return false;
      answer(req, res, new URL(req.url, 'http://studio')).catch((error) => {
        if (!(error instanceof Refusal)) logger.error('Takes request failed:', error.message);
        if (res.headersSent) return res.destroy();
        res.writeHead(error.status || 500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(error.body || { error: 'The recording could not be handled.' }));
      });
      return true;
    }
  };
}
