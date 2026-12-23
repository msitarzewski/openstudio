/**
 * Authentication module for OpenStudio
 *
 * JWT-based room tokens and invite tokens.
 * - Room token: issued on room create/join, proves peerId + role + roomId
 * - Invite token: issued by host, embedded in invite URL, proves roomId + role
 */

import jwt from 'jsonwebtoken';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as logger from './logger.js';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), '../../data'));
const SECRET_FILE = path.join(DATA_DIR, 'jwt-secret');

/**
 * The signing secret: JWT_SECRET if set, otherwise one generated on first run
 * and kept in data/ (gitignored, owner-readable only). Keeping it means a
 * restart does not lock people out of a show that is under way.
 */
function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  try {
    const saved = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (saved.length >= 64) return saved;
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn('Could not read the saved secret:', error.message);
  }
  const secret = randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 });
  } catch (error) {
    logger.warn('Could not save the signing secret, so tokens end with this process:', error.message);
  }
  return secret;
}

const JWT_SECRET = loadSecret();

const ROOM_TOKEN_EXPIRY = '7d'; // as long as recordings are kept, so hosts can still fetch them
const INVITE_TOKEN_EXPIRY = '4h';
const CREW_TOKEN_EXPIRY = '12h';

/**
 * Lets whoever holds it edit one episode. It does not expire: people come back
 * to their episodes months later.
 * @param {string} episodeId
 * @returns {string} signed JWT
 */
export function signEpisodeToken(episodeId) {
  return jwt.sign({ episodeId, type: 'episode' }, JWT_SECRET);
}

/**
 * The station key proves that someone runs this station, for the things that
 * speak in its name. It is made at first start, unless STATION_KEY sets one.
 * @returns {{ key: string, created: boolean }}
 */
export function loadStationKey() {
  if (process.env.STATION_KEY) return { key: process.env.STATION_KEY, created: false };
  const file = path.join(DATA_DIR, 'station-key');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved) return { key: saved, created: false };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const key = randomBytes(12).toString('base64url');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return { key, created: true };
}

/**
 * Generate a room token (proves identity + role in a room)
 * @param {string} peerId
 * @param {string} roomId
 * @param {string} role - 'host', 'ops', or 'guest'
 * @returns {string} signed JWT
 */
export function generateRoomToken(peerId, roomId, role) {
  return jwt.sign(
    { peerId, roomId, role, type: 'room' },
    JWT_SECRET,
    { expiresIn: ROOM_TOKEN_EXPIRY }
  );
}

/**
 * Generate an invite token (allows joining a room with a specific role)
 * @param {string} roomId
 * @param {string} role - 'host', 'ops', or 'guest'
 * @returns {string} signed JWT
 */
export function generateInviteToken(roomId, role) {
  return jwt.sign(
    { roomId, role, type: 'invite' },
    JWT_SECRET,
    { expiresIn: INVITE_TOKEN_EXPIRY }
  );
}

/**
 * Generate a crew token: lets an outside agent watch one room and suggest cues.
 * It cannot join the room, speak, or change the show.
 * @param {string} roomId
 * @param {string} peerId - who asked for it; it ends if they are removed
 * @returns {string} signed JWT
 */
export function generateCrewToken(roomId, peerId) {
  return jwt.sign({ roomId, by: peerId, type: 'crew' }, JWT_SECRET, { expiresIn: CREW_TOKEN_EXPIRY });
}

// When a host removes someone, whatever that person holds must stop working:
// `<room>:<peer>` ends their room and crew tokens, `<room>:invites` the co-host
// invites they may have copied. Kept on disk so that a restart changes nothing.
const REVOKED_FILE = path.join(DATA_DIR, 'revoked.json');
const KEEP_REVOKED_MS = 7 * 24 * 60 * 60 * 1000; // as long as any token lives
const revoked = loadRevoked();

function loadRevoked() {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(REVOKED_FILE, 'utf8'))));
  } catch (error) {
    if (error.code !== 'ENOENT') logger.warn('Could not read the list of withdrawn access:', error.message);
    return new Map();
  }
}

function isRevoked({ type, roomId, peerId, by, role, iat }) {
  if (type === 'room') return revoked.has(`${roomId}:${peerId}`);
  if (type === 'crew') return revoked.has(`${roomId}:${by}`);
  if (type === 'invite' && role === 'ops') return iat * 1000 <= (revoked.get(`${roomId}:invites`) || 0);
  return false;
}

/**
 * Withdraw everything someone can use to get back into a show.
 * @param {string} roomId
 * @param {string} peerId
 * @param {string} role - what they were
 */
export function revokeAccess(roomId, peerId, role) {
  const now = Date.now();
  for (const [key, at] of revoked) if (now - at > KEEP_REVOKED_MS) revoked.delete(key);
  revoked.set(`${roomId}:${peerId}`, now);
  if (role === 'ops') revoked.set(`${roomId}:invites`, now);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(`${REVOKED_FILE}.new`, JSON.stringify(Object.fromEntries(revoked)), { mode: 0o600 });
    fs.renameSync(`${REVOKED_FILE}.new`, REVOKED_FILE);
  } catch (error) {
    logger.warn('Could not save the list of withdrawn access:', error.message);
  }
}

/**
 * Verify and decode a token
 * @param {string} token
 * @returns {{ valid: boolean, payload?: object, error?: string }}
 */
export function verifyToken(token) {
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (isRevoked(payload)) return { valid: false, error: 'This access has been withdrawn.' };
    return { valid: true, payload };
  } catch (error) {
    return { valid: false, error: error.message };
  }
}
