/**
 * The station: one address for listeners that never changes.
 *
 *   GET /api/station/now        what is on, what is next (public)
 *   GET /station.ics            the schedule, for any calendar app (public)
 *   GET, PUT /api/station/schedule   { stationKey, shows: [{ title, at, weekly }] }
 *
 * Whoever runs a show and knows the station key can put it on the station. Between
 * shows the station replays its published episodes. Nothing is encoded or
 * streamed for that: the clock decides which episode is on and how far it has
 * got, so everyone who tunes in hears the same moment, as on any radio.
 */

import { createHash, timingSafeEqual } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import * as logger from './logger.js';
import { cleanName } from './show.js';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SHOWS = 100;
const MAX_BODY = 64 * 1024;
export const MAX_TITLE = 100;
const KEY_TRIES = 10;
const KEY_WINDOW_MS = 15 * 60 * 1000;
const STILL_ON_MS = 60 * 60 * 1000; // a one-off show stays listed for an hour after its start

const digest = (text) => createHash('sha256').update(String(text)).digest();

/** A request turned down, with a message for the person who made it. */
export class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** When this show is next on, or null when it is over. */
export function nextStart({ at, weekly }, now) {
  if (at > now) return at;
  if (weekly) return at + Math.ceil((now - at) / WEEK_MS) * WEEK_MS;
  return null;
}

/** Which episode the clock has reached, and how far into it. Null without episodes. */
export function replayAt(episodes, now) {
  const playable = episodes.filter(({ duration }) => duration > 0);
  const total = playable.reduce((sum, { duration }) => sum + duration, 0);
  if (!total) return null;
  let offset = (now / 1000) % total;
  for (const episode of playable) {
    if (offset < episode.duration) return { episode, offset };
    offset -= episode.duration;
  }
  return { episode: playable[0], offset: 0 };
}

/**
 * @param {object} deps
 * @param {string} deps.dir - where the schedule is kept
 * @param {string} deps.name
 * @param {string} [deps.description]
 * @param {string} deps.stationKey
 * @param {{ info: (roomId: string) => null | { live: boolean, since: number, listeners: number } }} deps.relay
 * @param {(req: import('http').IncomingMessage) => { id: string, title: string, author: string, duration: number, publishedAt: number, audioUrl: string }[]} deps.listEpisodes
 * @param {(req: import('http').IncomingMessage) => string} deps.baseUrl
 * @param {(req: import('http').IncomingMessage) => string} deps.clientIp
 * @param {() => object | null} [deps.carried] - a friend's live show to pass on, see network.js
 */
export function createStation({ dir, name, description = '', stationKey, relay, listEpisodes, baseUrl, clientIp, carried = () => null }) {
  const file = path.join(dir, 'schedule.json');
  const wrongKeys = new Map(); // address -> { count, since }
  let shows = [];
  let onStation = null; // { roomId, title }
  let writing = Promise.resolve();

  const loaded = fs.readFile(file, 'utf8').then(
    (text) => { shows = JSON.parse(text).shows; },
    (error) => { if (error.code !== 'ENOENT') logger.error('Could not read the schedule:', error.message); }
  );

  /** @throws {Refusal} unless this is the station's key; guessing is slowed down per address */
  function checkKey(key, address) {
    const now = Date.now();
    for (const [other, { since }] of wrongKeys) if (now - since > KEY_WINDOW_MS) wrongKeys.delete(other);
    const tries = wrongKeys.get(address);
    if (tries?.count >= KEY_TRIES) throw new Refusal(429, 'Too many wrong keys. Try again in a quarter of an hour.');
    if (stationKey && timingSafeEqual(digest(key), digest(stationKey))) return;
    wrongKeys.set(address, { count: (tries?.count || 0) + 1, since: tries?.since || now });
    throw new Refusal(403, 'That is not the key of this station.');
  }

  function upcoming(now) {
    return shows
      .map(show => ({ ...show, at: nextStart(show, now) }))
      .filter(({ at }) => at !== null)
      .sort((a, b) => a.at - b.at);
  }

  function ownLive() {
    const info = onStation && relay.info(onStation.roomId);
    return info?.live ? { title: onStation.title, room: onStation.roomId, since: info.since } : null;
  }

  function nowOn(req) {
    const now = Date.now();
    const common = { now, name, description, upcoming: upcoming(now).slice(0, 5) };
    const live = ownLive();
    if (live) return { ...common, mode: 'live', ...live, listeners: relay.info(live.room).listeners };
    const guest = carried();
    if (guest) return { ...common, mode: 'live', ...guest, listeners: null };
    const replay = replayAt(listEpisodes(req), now);
    if (!replay) return { ...common, mode: 'off' };
    const { id, title, author, duration, audioUrl } = replay.episode;
    return { ...common, mode: 'replay', title, episode: { id, author, duration, audioUrl }, offset: replay.offset };
  }

  async function setSchedule(req) {
    const body = await readJson(req);
    checkKey(body.stationKey, clientIp(req));
    if (!Array.isArray(body.shows) || body.shows.length > MAX_SHOWS) throw new Refusal(400, `A schedule is a list of at most ${MAX_SHOWS} shows.`);
    const wanted = body.shows.map((show) => {
      const title = cleanName(show?.title, MAX_TITLE);
      const at = Number(show?.at);
      if (!title || !Number.isSafeInteger(at) || at <= 0 || at > 8.64e15) throw new Refusal(400, 'Every show needs a title and a start time.');
      return { title, at, weekly: show.weekly === true };
    });
    await loaded;
    const now = Date.now();
    shows = wanted.filter(({ at, weekly }) => weekly || at > now - STILL_ON_MS);
    const text = JSON.stringify({ shows }, null, 2);
    writing = writing.catch(() => {}).then(async () => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(`${file}.new`, text, { mode: 0o600 });
      await fs.rename(`${file}.new`, file);
    });
    await writing;
    return { shows, upcoming: upcoming(now).slice(0, 5) };
  }

  function calendar(req) {
    const stamp = (ms) => `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
    const clean = (value) => value.replace(/[\\;,]/g, c => `\\${c}`).replace(/\s+/g, ' ');
    const link = `${baseUrl(req)}/listen.html`;
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//OpenStudio//Station//EN', `X-WR-CALNAME:${clean(name)}`];
    for (const { title, at, weekly } of shows) {
      const uid = digest(`${title}\n${at}`).toString('hex').slice(0, 32);
      lines.push('BEGIN:VEVENT', `UID:${uid}@openstudio`, `DTSTAMP:${stamp(at)}`, `DTSTART:${stamp(at)}`, 'DURATION:PT1H',
        ...(weekly ? ['RRULE:FREQ=WEEKLY'] : []), `SUMMARY:${clean(title)}`, `URL:${link}`, 'END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    return `${lines.map(fold).join('\r\n')}\r\n`;
  }

  async function answer(req, res, pathname) {
    await loaded;
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (pathname === '/api/station/now' && reading) return nowOn(req);
    if (pathname === '/api/station/schedule' && req.method === 'GET') return { shows };
    if (pathname === '/api/station/schedule' && req.method === 'PUT') return setSchedule(req);
    if (pathname === '/station.ics' && reading) {
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(calendar(req));
      return null;
    }
    throw new Refusal(405, 'Not allowed.');
  }

  return {
    checkKey,

    /** The show that is on, if it is this station's own. */
    ownLive,

    /**
     * Put a room on the station.
     * @throws {Error} with a message for the host
     */
    claim(roomId, title, key, address) {
      checkKey(key, address);
      if (onStation && onStation.roomId !== roomId && relay.info(onStation.roomId)?.live) {
        throw new Refusal(409, 'Another show is on the station right now.');
      }
      onStation = { roomId, title: cleanName(title, MAX_TITLE) || name };
    },

    /** The room has closed. */
    release(roomId) {
      if (onStation?.roomId === roomId) onStation = null;
    },

    /** Quick to ask: used for every piece of a recording. */
    isOnStation: (roomId) => onStation?.roomId === roomId,

    /** @returns {boolean} whether this request was ours */
    handle(req, res) {
      const pathname = req.url.split('?')[0];
      if (!['/api/station/now', '/api/station/schedule', '/station.ics'].includes(pathname)) return false;
      answerWith(res, () => answer(req, res, pathname));
      return true;
    }
  };
}

/** Send what `work` returns as JSON, or the reason why not. Null means that it answered itself. */
export async function answerWith(res, work) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  try {
    const body = await work();
    if (body) res.writeHead(200, headers).end(JSON.stringify(body));
  } catch (error) {
    const refused = error instanceof Refusal;
    if (!refused) logger.error('Station request failed:', error.message);
    if (res.headersSent) return void res.destroy();
    res.writeHead(refused ? error.status : 500, headers);
    res.end(JSON.stringify({ error: refused ? error.message : 'Something went wrong. Try again.' }));
  }
}

/** Calendar lines hold at most 75 bytes; longer ones continue after a space. */
function fold(line) {
  const parts = [];
  let part = '';
  for (const character of line) {
    if (Buffer.byteLength(part + character) > 74) {
      parts.push(part);
      part = '';
    }
    part += character;
  }
  return [...parts, part].join('\r\n ');
}

export async function readJson(req) {
  const pieces = [];
  let size = 0;
  for await (const piece of req) {
    size += piece.length;
    if (size > MAX_BODY) throw new Refusal(413, 'That is too long.');
    pieces.push(piece);
  }
  try {
    const body = JSON.parse(Buffer.concat(pieces).toString('utf8'));
    if (body && typeof body === 'object') return body;
  } catch { /* told below */ }
  throw new Refusal(400, 'That could not be understood.');
}
