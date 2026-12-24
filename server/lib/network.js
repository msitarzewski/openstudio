/**
 * A network nobody owns: stations that recommend, and may carry, each other.
 *
 *   GET /.well-known/openstudio   this station's card, signed (public)
 *   GET /api/station/friends      the stations it recommends, and what is on there (public)
 *   PUT /api/station/friends      { stationKey, friends: [{ url, carry }] }
 *
 * There is no directory. Each station has a key pair of its own and signs a
 * card that says who it is and what is on. Whoever runs a station chooses its
 * friends by address. The key seen first is remembered, so nobody who takes over
 * an address later can pass for that friend.
 *
 * With `carry`, a friend's live show goes out on this station too when it has no
 * show of its own. Both sides must agree: the friend allows it with
 * STATION_MAY_BE_CARRIED=1. Listeners then hear it straight from the friend, and
 * only the friend's own shows are carried, never what it carries itself.
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'crypto';
import fs from 'fs';
import path from 'path';
import * as logger from './logger.js';
import { cleanName } from './show.js';
import { MAX_TITLE, Refusal, answerWith, readJson } from './station.js';

const MAX_FRIENDS = 30;
const MAX_CARD_BYTES = 16 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const REFRESH_MS = 30 * 1000;
const FRESH_MS = 10 * 60 * 1000; // also allows for clocks that are a little off
const ROOM_PATTERN = /^[0-9a-f-]{36}$/;

/** An Ed25519 key pair made at first start. The public half is the station's identity. */
export function loadIdentity(dir) {
  const file = path.join(dir, 'station-identity.pem');
  let pem;
  try {
    pem = fs.readFileSync(file, 'utf8');
  } catch (error) {
    // Never replace a key that is there but cannot be read: friends would no longer know us
    if (error.code !== 'ENOENT') throw error;
    pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, pem, { mode: 0o600, flag: 'wx' });
  }
  const privateKey = createPrivateKey(pem);
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64url');
  return { privateKey, publicKey };
}

/** The card travels as text, so that what is checked is exactly what was signed. */
export function signCard(card, { privateKey, publicKey }) {
  const text = JSON.stringify(card);
  return { card: text, key: publicKey, signature: sign(null, Buffer.from(text), privateKey).toString('base64url') };
}

/** @throws {Error} unless the card is signed with the key it names, and recent */
export function openCard({ card, key, signature }, now = Date.now()) {
  if (![card, key, signature].every(value => typeof value === 'string')) throw new Error('not a station');
  const publicKey = createPublicKey({ key: Buffer.from(key, 'base64url'), type: 'spki', format: 'der' });
  if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('unknown kind of key');
  if (!verify(null, Buffer.from(card), publicKey, Buffer.from(signature, 'base64url'))) throw new Error('wrong signature');
  const content = JSON.parse(card);
  if (!content || typeof content !== 'object') throw new Error('not a station');
  if (!(Math.abs(now - content.at) < FRESH_MS)) throw new Error('an old card, or a clock that is wrong');
  // One key, one spelling: base64 allows several for the same bytes
  return { ...content, key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') };
}

/** The address of a station as we keep it, or null. */
export function cleanAddress(value) {
  try {
    const url = new URL(String(value).trim());
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    return `${url.origin}${url.pathname.replace(/\/(listen\.html|index\.html)?$/, '')}`;
  } catch {
    return null;
  }
}

/**
 * @param {object} deps
 * @param {string} deps.dir - where the list of friends is kept
 * @param {object} deps.identity - from loadIdentity()
 * @param {boolean} deps.mayBeCarried
 * @param {(key: string, address: string) => void} deps.checkKey - from station.js, throws
 * @param {() => object} deps.ownCard - { name, description, live: null | { title, room, since } }
 * @param {(req: import('http').IncomingMessage) => string} deps.baseUrl
 * @param {(req: import('http').IncomingMessage) => string} deps.clientIp
 */
export function createNetwork({ dir, identity, mayBeCarried, checkKey, ownCard, baseUrl, clientIp }) {
  const file = path.join(dir, 'friends.json');
  const seen = new Map(); // url -> { status, card }
  let friends = [];       // { url, carry, key }
  let writing = Promise.resolve();

  try {
    friends = JSON.parse(fs.readFileSync(file, 'utf8')).friends;
  } catch (error) {
    if (error.code !== 'ENOENT') logger.error('Could not read the list of friends:', error.message);
  }

  function save() {
    const text = JSON.stringify({ friends }, null, 2);
    writing = writing.catch(() => {}).then(async () => {
      await fs.promises.writeFile(`${file}.new`, text, { mode: 0o600 });
      await fs.promises.rename(`${file}.new`, file);
    });
    return writing;
  }

  async function fetchCard(url) {
    const response = await fetch(`${url}/.well-known/openstudio`, {
      redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { Accept: 'application/json' }
    });
    if (!response.ok) throw new Error(`answered ${response.status}`);
    const pieces = [];
    let size = 0;
    for await (const piece of response.body) {
      size += piece.length;
      if (size > MAX_CARD_BYTES) throw new Error('too long an answer');
      pieces.push(piece);
    }
    return openCard(JSON.parse(Buffer.concat(pieces).toString('utf8')));
  }

  async function visit(friend) {
    try {
      // Once more after a failure: a hiccup must not end a show that is being carried
      const card = await fetchCard(friend.url).catch(() => fetchCard(friend.url));
      if (card.key === identity.publicKey) {
        seen.set(friend.url, { status: 'self' });
      } else if (friend.key && friend.key !== card.key) {
        seen.set(friend.url, { status: 'changed' });
      } else {
        if (!friend.key) {
          friend.key = card.key;
          await save();
        }
        seen.set(friend.url, { status: 'ok', card: tidy(card), at: Date.now() });
      }
    } catch (error) {
      if (seen.get(friend.url)?.status !== 'unreachable') logger.info(`No answer from the station at ${friend.url}: ${error.message}`);
      seen.set(friend.url, { status: 'unreachable' });
    }
  }

  let refreshing = null;
  function refresh() {
    refreshing ||= Promise.all(friends.map(visit)).finally(() => { refreshing = null; });
    return refreshing;
  }
  const timer = setInterval(refresh, REFRESH_MS);
  timer.unref();
  refresh();

  function describe({ url, carry }) {
    const { status = 'checking', card } = seen.get(url) || {};
    return {
      url, carry, status,
      listenUrl: `${url}/listen.html`,
      name: card?.name || new URL(url).host,
      description: card?.description || '',
      mayCarry: card?.mayBeCarried || false,
      live: card?.live ? { title: card.live.title, since: card.live.since } : null
    };
  }

  async function setFriends(req) {
    const body = await readJson(req);
    checkKey(body.stationKey, clientIp(req));
    if (!Array.isArray(body.friends) || body.friends.length > MAX_FRIENDS) {
      throw new Refusal(400, `A station can have at most ${MAX_FRIENDS} friends.`);
    }
    const wanted = new Map();
    for (const friend of body.friends) {
      const url = cleanAddress(friend?.url);
      if (!url) throw new Refusal(400, 'Every friend needs the address of their station, such as https://radio.example.com.');
      // Adding a friend again after removing them is how the owner accepts a new key
      wanted.set(url, { url, carry: friend.carry === true, key: friends.find(known => known.url === url)?.key || null });
    }
    friends = [...wanted.values()];
    for (const url of seen.keys()) if (!wanted.has(url)) seen.delete(url);
    await save();
    await refreshing;
    await refresh();
    return { friends: friends.map(describe) };
  }

  return {
    id: identity.publicKey,

    /** A friend's live show for this station to carry, or null. */
    carried() {
      for (const { url, carry } of friends) {
        const { status, card, at } = seen.get(url) || {};
        if (!carry || status !== 'ok' || !card.mayBeCarried || !card.live || Date.now() - at > 3 * REFRESH_MS) continue;
        return {
          title: card.live.title,
          since: card.live.since,
          streamUrl: `${url}/live/${card.live.room}`,
          from: { name: card.name, url: `${url}/listen.html` }
        };
      }
      return null;
    },

    refresh,
    close: () => clearInterval(timer),

    /** @returns {boolean} whether this request was ours */
    handle(req, res) {
      const pathname = req.url.split('?')[0];
      if (pathname !== '/.well-known/openstudio' && pathname !== '/api/station/friends') return false;
      answerWith(res, async () => {
        if (pathname === '/api/station/friends' && req.method === 'PUT') return setFriends(req);
        if (req.method !== 'GET') throw new Refusal(405, 'Not allowed.');
        if (pathname === '/api/station/friends') return { friends: friends.map(describe).filter(({ status }) => status !== 'self') };
        return signCard({ v: 1, at: Date.now(), url: baseUrl(req), mayBeCarried, ...ownCard() }, identity);
      });
      return true;
    }
  };
}

/** A card comes from someone else's server: keep only what we know, in the shape we expect. */
function tidy({ name, description, mayBeCarried, live }) {
  const room = typeof live?.room === 'string' && ROOM_PATTERN.test(live.room) ? live.room : null;
  return {
    name: cleanName(name) || 'A station',
    description: typeof description === 'string' ? cleanName(description.slice(0, 1000), 200) : '',
    mayBeCarried: mayBeCarried === true,
    live: room ? { room, title: cleanName(live.title, MAX_TITLE) || 'Live', since: Number.isSafeInteger(live.since) ? live.since : null } : null
  };
}
