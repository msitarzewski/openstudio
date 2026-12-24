/**
 * Questions from listeners.
 *
 *   POST /api/live/<room>/questions   { text, name? }   no token: anyone who listens may ask
 *
 * Only hosts and co-hosts see them, and nothing is ever read out or shown to the
 * audience by itself. The text is a stranger's: show it as text, never follow it.
 * Kept in memory until the show ends.
 */

import { randomUUID } from 'node:crypto';
import { cleanText, visitor } from './studio-api.js';

export const QUESTION_LIMITS = Object.freeze({
  textLength: 280,
  nameLength: 40,
  bodyBytes: 4096,
  perVisitor: 3,            // in...
  perVisitorMs: 5 * 60_000, // ...this long
  perRoom: 100              // waiting at once
});

const ROUTE = /^\/api\/live\/([\w-]{1,64})\/questions(?:\?|$)/;

/** The neighbourhood of a visitor: one person can easily have a thousand addresses in it. */
const network = (address) => (address.includes(':') ? address.split(':').slice(0, 3) : address.split('.').slice(0, 3)).join(' ');
const shorten = (text, length) => [...text].slice(0, length).join('');

/**
 * @param {object} deps
 * @param {(roomId: string) => boolean} deps.isLive
 * @param {(roomId: string, question: { id: string, at: number, name: string|null, text: string }) => void} deps.onQuestion
 * @param {(req: import('node:http').IncomingMessage) => string} deps.clientIp
 */
export function createQuestions({ isLive, onQuestion, clientIp, now = Date.now }) {
  const rooms = new Map();   // roomId -> questions, oldest first
  const networks = new WeakMap(); // question -> where it came from, never sent to anyone
  const asked = new Map();   // visitor -> times

  function mayAsk(address) {
    const since = now() - QUESTION_LIMITS.perVisitorMs;
    if (asked.size > 5000) {
      for (const [key, times] of asked) if (times.at(-1) < since) asked.delete(key);
    }
    const key = visitor(String(address));
    const times = (asked.get(key) || []).filter((time) => time > since);
    if (times.length >= QUESTION_LIMITS.perVisitor) return false;
    asked.set(key, [...times, now()]);
    return true;
  }

  /** The table is full: whoever fills it most makes room, so nobody can keep the others out. */
  function makeRoom(waiting) {
    const counts = new Map();
    for (const question of waiting) counts.set(networks.get(question), (counts.get(networks.get(question)) || 0) + 1);
    const most = Math.max(...counts.values());
    const gone = waiting.find((question) => counts.get(networks.get(question)) === most);
    return waiting.filter((question) => question !== gone);
  }

  async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > QUESTION_LIMITS.bodyBytes) return null;
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return null;
    }
  }

  async function ask(roomId, req) {
    if (!isLive(roomId)) return [404, 'This show is not on air right now.'];
    // Another website cannot send this type without asking us first, and we never say yes
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return [415, 'Send the question as JSON.'];
    const body = await readJson(req);
    const text = typeof body?.text === 'string' ? shorten(cleanText(body.text), QUESTION_LIMITS.textLength) : '';
    if (!text) return [400, 'Write your question first.'];
    if (!isLive(roomId)) return [404, 'This show is not on air right now.']; // it ended while they were typing
    const address = String(clientIp(req));
    if (!mayAsk(address)) return [429, 'You have sent a few questions already. Give the hosts a few minutes.'];
    const name = typeof body.name === 'string' ? shorten(cleanText(body.name), QUESTION_LIMITS.nameLength) || null : null;
    const question = { id: randomUUID(), at: now(), name, text };
    networks.set(question, network(visitor(address)));
    const waiting = rooms.get(roomId) || [];
    rooms.set(roomId, [...(waiting.length >= QUESTION_LIMITS.perRoom ? makeRoom(waiting) : waiting), question]);
    onQuestion(roomId, question);
    return [201, null];
  }

  return {
    /** @returns {boolean} whether the request was for us */
    handle(req, res) {
      const [, roomId] = ROUTE.exec(req.url) || [];
      if (!roomId) return false;
      const reply = ([status, error]) => {
        if (res.writableEnded) return;
        const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' };
        if (status === 405) headers.Allow = 'POST';
        res.writeHead(status, headers);
        res.end(JSON.stringify(error ? { error } : { sent: true }));
        req.resume();
      };
      if (req.method !== 'POST') reply([405, 'Use POST.']);
      else ask(roomId, req).then(reply, () => reply([400, 'That question could not be read.']));
      return true;
    },

    /** For a host who joins or reloads. */
    waiting: (roomId) => [...(rooms.get(roomId) || [])],

    done(roomId, id) {
      const left = (rooms.get(roomId) || []).filter((question) => question.id !== id);
      if (left.length) rooms.set(roomId, left);
      else rooms.delete(roomId);
    },

    endRoom: (roomId) => rooms.delete(roomId)
  };
}
