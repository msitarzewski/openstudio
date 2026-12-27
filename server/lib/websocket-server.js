/**
 * WebSocket server wrapper for signaling server
 */

import { WebSocketServer } from 'ws';
import * as logger from './logger.js';
import { deliver, PeerRegistry, relayMessage } from './signaling-protocol.js';
import { validateSignalingMessage } from './message-validator.js';
import { RoomManager } from './room-manager.js';
import { muteState } from './room.js';
import { IcecastProxy } from './icecast-proxy.js';
import { generateRoomToken, generateInviteToken, verifyToken } from './auth.js';
import { LiveRelay } from './live-relay.js';
import { readDirection } from './direction.js';
import { LiveCaptions } from './live-captions.js';
import { createMind } from './mind.js';
import { Producer } from './producer.js';
import { createQuestions } from './questions.js';
import { createStudioApi, visitor } from './studio-api.js';
import { cleanName, createShow } from './show.js';
import { createSpeech } from './speech.js';
import { createTableVoice, freeName } from './table-voice.js';

// Global peer registry
const peerRegistry = new PeerRegistry();

// Global room manager
const roomManager = new RoomManager();

// Listeners are served straight from this process. Icecast is an optional
// second output, for stations that already run one.
export const relay = new LiveRelay();
const icecast = process.env.ICECAST_ENABLED === '1' ? new IcecastProxy({
  host: process.env.ICECAST_HOST || 'localhost',
  port: parseInt(process.env.ICECAST_PORT || '6737'),
  mountPoint: process.env.ICECAST_MOUNT || '/live.opus',
  username: process.env.ICECAST_USER || 'source',
  password: process.env.ICECAST_PASS || ''
}) : null;

export const captions = new LiveCaptions({
  relay,
  clientIp: getClientIp,
  isPriority: (roomId) => isPriority(roomId),
  namesIn: (roomId) => roomManager.getRoom(roomId)?.getParticipants().map(({ name }) => name).filter(Boolean) ?? [],
  aiIn: (...args) => tableVoice.aiIn(...args)
});

const isPriority = (roomId) => station?.isOnStation(roomId) ?? false;

/**
 * Anyone can start a show. The owner can keep the AI for their own (AI_OWN_SHOW_ONLY=1),
 * and with a key it is always so, because then every answer costs them money.
 * @param {boolean} own - whether this is, or was, the station's own show
 */
export const aiIsFor = (own) => own || !(process.env.AI_OWN_SHOW_ONLY === '1' || process.env.LLM_API_KEY || process.env.TTS_API_KEY);
const mayUse = (roomId) => aiIsFor(isPriority(roomId));

/** What somebody is called at the table, for their recordings. */
export const nameIn = (roomId, peerId) => roomManager.getRoom(roomId)?.getParticipant(peerId)?.name;

/** Whether people are in this show now. */
export const isLive = (roomId) => Boolean(roomManager.getRoom(roomId));

// One for the whole station, so that background work can step aside for an answer on air
export const mind = createMind();

export const studioApi = createStudioApi({
  captions,
  clientIp: getClientIp,
  getRoom: (roomId) => roomManager.getRoom(roomId),
  verifyToken,
  onCue: (roomId, cue) => roomManager.getRoom(roomId)?.sendToProducers({ type: 'crew-cue', cue })
});

let takes = null;

/** Called once from server.js, which knows where recordings are kept. */
export function setTakes(value) {
  takes = value;
}

export const tableVoice = createTableVoice({
  getRoom: (roomId) => roomManager.getRoom(roomId),
  captions,
  mind,
  speech: createSpeech(),
  verifyToken,
  keepTake: async (roomId, take) => takes?.keepVoice(roomId, take),
  isPriority,
  mayUse
});

export const producer = new Producer({
  captions,
  mind,
  send: (roomId, message) => roomManager.getRoom(roomId)?.sendToProducers(message),
  keep: async (roomId, notes) => takes?.keepNotes(roomId, notes) ?? false,
  isPriority,
  mayUse
});

/** Listeners of a show can ask its hosts something. */
export const questions = createQuestions({
  isLive: (roomId) => Boolean(relay.info(roomId)?.live),
  clientIp: getClientIp,
  onQuestion: tellQuestions
});

function tellQuestions(roomId) {
  roomManager.getRoom(roomId)?.sendToProducers({ type: 'questions', questions: questions.waiting(roomId) });
}

// "Studio, bring Micah in": the browser of whoever said it does it, with the rights they have
captions.on('caption', ({ roomId, caption, alone }) => {
  if (!alone) return; // a guest who speaks right after the host is not the host
  const room = roomManager.getRoom(roomId);
  const speaker = caption.speakerId && room?.getParticipant(caption.speakerId);
  if (!speaker?.connection || !['host', 'ops'].includes(speaker.role)) return;
  const direction = readDirection(caption.text, {
    people: room.getParticipants().filter(({ peerId }) => peerId !== caption.speakerId),
    waiting: room.getWaiting()
  });
  if (direction && speaker.connection.readyState === 1) {
    speaker.connection.send(JSON.stringify({ type: 'direction', ...direction }));
  }
});

let station = null;

/** Called once from server.js: the station needs the relay above, and the show needs the station. */
export function setStation(value) {
  station = value;
}

const show = createShow({
  roomManager,
  relay,
  icecast,
  studioApi,
  tableVoice,
  producer,
  questions,
  station: () => station,
  admit: (room, peerId, ws, role, name) => enterRoom(ws, peerId, room.roomId, role, { name }),
  dropPeer: (peerId) => leaveRoom(peerId)
});
roomManager.onRoomClosed = (roomId) => show.roomClosed(roomId);

// Per-connection rate limiting
const RATE_LIMIT_WINDOW_MS = 10000; // 10 seconds
// A 15-person room means 14 offers, 14 answers and a burst of ICE candidates
// for each. Dropping one of those leaves two people unable to hear each other.
const RATE_LIMIT_MAX_SIGNALING = 1000; // signaling messages per window
const RATE_LIMIT_MAX_STREAM = 500; // stream-chunk messages per window
const MAX_CONNECTIONS_PER_IP = parseInt(process.env.MAX_CONNECTIONS_PER_IP || '40');
const MAX_WAITING = 50;
const MAX_SHOW_MS = 24 * 60 * 60 * 1000;
const REJOIN_GRACE_MS = 12000; // how long a dropped connection keeps its place
const connectionsByIp = new Map(); // ip -> count
const HEARTBEAT_MS = 10000; // a frozen or unplugged browser is noticed within two of these
const MAX_ROOMS_PER_HOUR = parseInt(process.env.MAX_SHOWS_PER_HOUR || '60'); // from one address
const roomsByIp = new Map(); // ip -> { count, since }

function mayStartRoom(ip) {
  const now = Date.now();
  for (const [key, { since }] of roomsByIp) if (now - since > 3600000) roomsByIp.delete(key);
  const entry = roomsByIp.get(ip) || { count: 0, since: now };
  roomsByIp.set(ip, entry);
  return ++entry.count <= MAX_ROOMS_PER_HOUR;
}

// ICE config for room responses (set via setIceConfig from server.js)
let iceConfig = null;

/**
 * Set ICE config (called from server.js after config is loaded)
 */
export function setIceConfig(ice) {
  iceConfig = ice;
}

/**
 * The visitor's address, for limits: a whole /64 for IPv6. Behind a reverse proxy every socket comes from the
 * proxy, so the whole audience would share one connection limit. TRUST_PROXY=1
 * reads the address that the proxy adds instead: the last one, because visitors
 * can send earlier ones themselves. TRUST_PROXY=cloudflare is for a server that
 * can be reached only through Cloudflare. Leave it off without a proxy.
 */
export function getClientIp(request) {
  const trust = process.env.TRUST_PROXY;
  const reported = trust === 'cloudflare' ? request.headers['cf-connecting-ip']
    : trust === '1' && request.headers['x-forwarded-for']?.split(',').pop().trim();
  return visitor(reported || request.socket.remoteAddress || '');
}

/**
 * Simple sliding-window rate limiter
 */
function checkRateLimit(ws, messageType) {
  if (!ws._rateLimitState) {
    ws._rateLimitState = { signaling: 0, stream: 0, windowStart: Date.now() };
  }

  const state = ws._rateLimitState;
  const now = Date.now();

  // Reset window if expired
  if (now - state.windowStart > RATE_LIMIT_WINDOW_MS) {
    state.signaling = 0;
    state.stream = 0;
    state.windowStart = now;
  }

  if (messageType === 'stream-chunk') {
    state.stream++;
    return state.stream <= RATE_LIMIT_MAX_STREAM;
  } else {
    state.signaling++;
    return state.signaling <= RATE_LIMIT_MAX_SIGNALING;
  }
}

/**
 * Create and configure WebSocket server
 * @param {import('http').Server} httpServer - HTTP server instance
 * @returns {WebSocketServer} Configured WebSocket server
 */
export function createWebSocketServer(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, maxPayload: 256 * 1024 }); // 256KB max message

  wss.on('connection', (ws, request) => {
    const clientIp = getClientIp(request);
    ws._ip = clientIp;

    // First of all: an error that nobody listens for ends the whole process
    ws.on('error', (error) => {
      logger.error('WebSocket error:', error.message);
    });

    // Per-IP connection limiting
    const currentCount = connectionsByIp.get(clientIp) || 0;
    if (currentCount >= MAX_CONNECTIONS_PER_IP) {
      logger.warn(`Connection limit exceeded for ${clientIp}`);
      ws.close(4008, 'Too many connections');
      return;
    }
    connectionsByIp.set(clientIp, currentCount + 1);

    logger.info('WebSocket client connected:', clientIp);

    // Send welcome message (optional, for debugging)
    ws.send(JSON.stringify({ type: 'welcome', message: 'Connected to OpenStudio signaling server' }));

    // Handle incoming messages
    ws.on('message', (data) => {
      if (ws.readyState !== 1) return; // cut, with messages still in line
      try {
        const message = JSON.parse(data.toString());

        // Rate limit check
        if (!checkRateLimit(ws, message?.type)) {
          const { signaling, stream } = ws._rateLimitState;
          if (signaling > 2 * RATE_LIMIT_MAX_SIGNALING || stream > 2 * RATE_LIMIT_MAX_STREAM) {
            logger.warn(`Connection cut for ignoring the rate limit: ${clientIp}`);
            ws.terminate();
          } else if (signaling === RATE_LIMIT_MAX_SIGNALING + 1 || stream === RATE_LIMIT_MAX_STREAM + 1) {
            logger.warn(`Rate limit exceeded for ${clientIp}`);
            deliver(ws, JSON.stringify({ type: 'error', message: 'Rate limit exceeded' }));
          }
          return;
        }

        handleMessage(ws, message);
      } catch (error) {
        logger.error('Failed to parse WebSocket message:', error.message);
        const garbled = checkRateLimit(ws, 'invalid');
        if (garbled) deliver(ws, JSON.stringify({ type: 'error', message: 'Invalid JSON' }));
        else ws.terminate();
      }
    });

    // Handle client disconnection
    ws.on('close', () => {
      // Decrement per-IP connection count
      const count = connectionsByIp.get(clientIp) || 1;
      if (count <= 1) {
        connectionsByIp.delete(clientIp);
      } else {
        connectionsByIp.set(clientIp, count - 1);
      }

      handleDisconnect(ws);

      logger.info('WebSocket client disconnected:', clientIp);
    });

    ws._alive = true;
    ws.on('pong', () => { ws._alive = true; });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws._alive) {
        ws.terminate();
        continue;
      }
      ws._alive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  wss.on('close', () => clearInterval(heartbeat));

  wss.on('error', (error) => {
    logger.error('WebSocket server error:', error.message);
  });

  return wss;
}

/**
 * Handle incoming WebSocket messages
 * @param {import('ws').WebSocket} ws - WebSocket connection
 * @param {object} message - Parsed message object
 */
function handleMessage(ws, message) {
  // Get peer ID if registered
  const peerId = peerRegistry.getPeerId(ws);

  // Validate message
  const validation = validateSignalingMessage(message, peerId);
  if (!validation.valid) {
    const errorList = validation.errors.join(', ');
    logger.warn(`Invalid message from ${peerId || 'unregistered peer'}:`, errorList);
    deliver(ws, JSON.stringify({
      type: 'error',
      message: `Invalid message: ${errorList}`
    }));
    return;
  }

  if (message.type !== 'stream-chunk' && message.type !== 'crew-snapshot') {
    logger.info('Received message:', message.type, peerId ? `from ${peerId}` : '(unregistered)');
  }

  // Handle message by type
  switch (message.type) {
    case 'register':
      handleRegister(ws, message);
      break;

    case 'ping':
      // Respond with pong and current timestamp
      deliver(ws, JSON.stringify({
        type: 'pong',
        timestamp: Date.now()
      }));
      break;

    case 'create-or-join-room':
      handleCreateOrJoinRoom(ws, message, peerId);
      break;

    case 'offer':
    case 'answer':
    case 'ice-candidate':
      handleSignalingMessage(ws, message, peerId);
      break;

    case 'mute':
      handleMuteMessage(ws, message, peerId);
      break;

    case 'request-invite':
      handleRequestInvite(ws, message, peerId);
      break;

    case 'recording-state':
      handleRecordingState(ws, message, peerId);
      break;

    case 'leave':
      ws._leaving = true;
      if (peerId) {
        leaveGreenRoom(ws, peerId);
        leaveRoom(peerId);
      }
      break;

    default:
      if (Object.hasOwn(show.handlers, message.type)) {
        Promise.resolve(show.handlers[message.type](ws, message, peerId)).catch((error) => {
          logger.error(`Failed to handle ${message.type}:`, error.message);
        });
        break;
      }
      logger.warn('Unknown message type:', message.type);
      deliver(ws, JSON.stringify({
        type: 'error',
        message: `Unknown message type: ${message.type}`
      }));
  }
}

/**
 * Handle peer registration
 * @param {import('ws').WebSocket} ws - WebSocket connection
 * @param {object} message - Register message
 */
function handleRegister(ws, message) {
  // One identity per connection, or the others would stay behind when it closes
  const current = peerRegistry.getPeerId(ws);
  if (current && current !== message.peerId) {
    ws.send(JSON.stringify({ type: 'error', message: 'This connection is already registered as someone else.' }));
    return;
  }

  // While someone is away for a moment, their place in the show is theirs alone
  const room = roomManager.getRoomForPeer(message.peerId);
  if (room && !ownsPeerId(message.roomToken, message.peerId, room.roomId)) {
    ws.send(JSON.stringify({ type: 'error', message: `Peer ID "${message.peerId}" is already registered` }));
    return;
  }

  // Someone reconnecting may arrive before their old, dead socket is noticed.
  // Their room token proves the identity is theirs, so the new socket wins.
  const previous = peerRegistry.getPeer(message.peerId);
  if (previous && previous !== ws && ownsPeerId(message.roomToken, message.peerId)) {
    peerRegistry.unregisterPeer(message.peerId);
    previous.close(4001, 'Replaced by a newer connection');
    setTimeout(() => previous.terminate(), 1000).unref();
  }

  const result = peerRegistry.registerPeer(message.peerId, ws);

  if (result.success) {
    ws.send(JSON.stringify({
      type: 'registered',
      peerId: message.peerId
    }));
  } else {
    ws.send(JSON.stringify({
      type: 'error',
      message: result.error
    }));
  }
}

/**
 * Handle signaling messages (offer, answer, ice-candidate)
 * @param {import('ws').WebSocket} ws - WebSocket connection
 * @param {object} message - Signaling message
 * @param {string} peerId - Sender's peer ID
 */
function handleSignalingMessage(ws, message, peerId) {
  const result = relayMessage(peerRegistry, message, peerId, roomManager);

  if (!result.success) {
    ws.send(JSON.stringify({
      type: 'error',
      message: result.error
    }));
  }
  // Note: We don't send a success confirmation to avoid extra message traffic
  // The relay itself is the confirmation
}

/**
 * Handle create-or-join-room message (idempotent room access)
 * @param {import('ws').WebSocket} ws - WebSocket connection
 * @param {object} message - Create or join room message
 * @param {string} peerId - Peer ID
 */
function handleCreateOrJoinRoom(ws, message, peerId) {
  if (!peerId) {
    ws.send(JSON.stringify({
      type: 'error',
      message: 'Must register before creating or joining a room'
    }));
    return;
  }

  const roomId = message.roomId || null; // null = generate new UUID
  const name = cleanName(message.name);
  const existingRoom = roomId ? roomManager.getRoom(roomId) : undefined;
  const options = { name, greenRoom: message.greenRoom === true };
  // Browsers that know how to come back get to keep their place for a while
  ws._resumable = message.resumable === true;
  ws._leaving = false;
  leaveGreenRoom(ws, peerId); // nobody waits at two doors

  if (existingRoom?.removed.has(peerId)) {
    ws.send(JSON.stringify({ type: 'error', code: 'removed', message: 'The host has removed you from this show.' }));
    return;
  }

  // Coming back after a dropped connection or a page reload
  if (roomId && ownsPeerId(message.roomToken, peerId, roomId)) {
    const { role } = verifyToken(message.roomToken).payload;
    const place = existingRoom?.getParticipant(peerId);
    if (place) {
      clearTimeout(place.awayTimer);
      place.awayTimer = null;
      place.connection = ws;
      place.role = role; // somebody else may have come in under this ID meanwhile
      sendRoomState(ws, existingRoom, peerId, role, 'room-joined', { resumed: true });
      return;
    }
    // The station restarted, or everyone was away for too long: open the room
    // again, with its door as closed as it was.
    enterRoom(ws, peerId, roomId, role, { ...options, greenRoom: true });
    return;
  }

  // Everyone who listens knows the room's ID. If naming a room that is over could
  // open it again, a stranger would become its host and get its recordings.
  if (roomId && !existingRoom) {
    ws.send(JSON.stringify({ type: 'error', code: 'no-room', message: 'This show has not started yet.' }));
    return;
  }

  let role = message.role || 'guest';
  if (message.inviteToken) {
    const { valid, payload } = verifyToken(message.inviteToken);
    // An invite is only good for the room it was made in. Without this check a
    // co-host invite from any room would open every room.
    if (!valid || payload.type !== 'invite' || payload.roomId !== roomId) {
      ws.send(JSON.stringify({
        type: 'error',
        code: 'bad-invite',
        message: 'Invalid invite token: this invite link has expired or belongs to another show.'
      }));
      return;
    }
    role = payload.role; // from the signed token, never from the client
  } else if (existingRoom) {
    role = 'guest';
  }
  // Otherwise the room is new, and whoever creates it takes the role they ask for.

  if (!['host', 'ops', 'guest'].includes(role)) {
    ws.send(JSON.stringify({
      type: 'error',
      message: `Invalid role "${role}". Must be one of: host, ops, guest`
    }));
    return;
  }

  if (existingRoom?.greenRoom && role === 'guest') {
    if (existingRoom.waiting.size >= MAX_WAITING) {
      ws.send(JSON.stringify({ type: 'error', code: 'full', message: 'The green room is full. Try again in a minute.' }));
      return;
    }
    const since = Date.now();
    existingRoom.waiting.set(peerId, { name, connection: ws, since });
    ws._waitingIn = roomId;
    ws.send(JSON.stringify({ type: 'waiting', roomId }));
    existingRoom.sendToProducers({ type: 'guest-waiting', peerId, name, since });
    return;
  }

  if (!existingRoom && !mayStartRoom(ws._ip)) {
    ws.send(JSON.stringify({ type: 'error', code: 'full', message: 'Too many shows were started from your network. Try again in an hour.' }));
    return;
  }
  enterRoom(ws, peerId, roomId, role, options);
}

/** True when a room token belongs to this peer (and, if given, this room). */
function ownsPeerId(token, peerId, roomId = null) {
  if (typeof token !== 'string') return false;
  const { valid, payload } = verifyToken(token);
  return valid && payload.type === 'room' && payload.peerId === peerId &&
    (roomId === null || payload.roomId === roomId);
}

/** Put someone in a room and tell everyone already there. */
function enterRoom(ws, peerId, roomId, role, options) {
  const room = roomManager.getRoom(roomId);
  const name = room ? freeName(room, options.name) : options.name;
  const result = roomManager.createOrJoinRoom(roomId, peerId, ws, role, { ...options, name });
  if (!result.success) {
    ws.send(JSON.stringify({ type: 'error', message: result.error }));
    return;
  }
  ws._waitingIn = null;
  sendRoomState(ws, result.room, peerId, role, result.created ? 'room-created' : 'room-joined');
  if (!result.created) {
    result.room.broadcast({ type: 'peer-joined', peerId, role, name: name || '' }, peerId);
  }
}

/** Everything a browser needs on entering, or coming back to, a room. */
function sendRoomState(ws, room, peerId, role, type, extra = {}) {
  const isProducer = role === 'host' || role === 'ops';
  ws.send(JSON.stringify({
    type,
    roomId: room.roomId,
    hostId: room.hostId,
    participants: room.getParticipants(),
    waiting: isProducer ? room.getWaiting() : [],
    onAir: show.onAirMessage(room.roomId),
    recordingSince: room.recording?.since ?? null,
    onStation: station?.isOnStation(room.roomId) ?? false,
    role,
    token: generateRoomToken(peerId, room.roomId, role),
    ice: iceConfig,
    ...extra
  }));
  for (const message of tableVoice.catchUp(room)) ws.send(JSON.stringify(message));
  if (isProducer) {
    ws.send(JSON.stringify(producer.message(room.roomId)));
    ws.send(JSON.stringify({ type: 'questions', questions: questions.waiting(room.roomId) }));
  }
}

/**
 * Take someone out of their room and tell everyone else.
 * @param {boolean} [dropped] - their connection was lost. Everyone else keeps
 *   recording then, so nothing is missing when they find their way back.
 */
function leaveRoom(peerId, dropped = false) {
  const room = roomManager.getRoomForPeer(peerId);
  if (room) {
    clearTimeout(room.getParticipant(peerId)?.awayTimer);
    show.broadcasterLeft(room, peerId);
    if (room.recording?.by === peerId && !dropped) setRecording(room, null);
  }
  const result = roomManager.removePeerFromRoom(peerId);
  if (result.success && result.room && !result.wasLastParticipant) {
    result.room.broadcast({ type: 'peer-left', peerId });
  }
}

/** Someone who waited to be let in no longer does. */
function leaveGreenRoom(ws, peerId) {
  const room = ws._waitingIn && roomManager.getRoom(ws._waitingIn);
  ws._waitingIn = null;
  if (room && room.waiting.get(peerId)?.connection === ws) {
    room.waiting.delete(peerId);
    room.sendToProducers({ type: 'guest-gone', peerId });
  }
}

/**
 * A socket closed. Browsers that can rejoin keep their place for a few seconds,
 * because audio between people carries on without the server.
 */
function handleDisconnect(ws) {
  const peerId = peerRegistry.getPeerId(ws);
  if (!peerId) return;

  leaveGreenRoom(ws, peerId);

  // A newer socket may already have taken over this identity
  if (peerRegistry.getPeer(peerId) === ws) peerRegistry.unregisterPeer(peerId);

  const place = roomManager.getRoomForPeer(peerId)?.getParticipant(peerId);
  if (!place || place.connection !== ws) return;
  if (ws._resumable && !ws._leaving) {
    place.awayTimer = setTimeout(() => {
      if (place.connection === ws) leaveRoom(peerId, true);
    }, REJOIN_GRACE_MS);
  } else {
    leaveRoom(peerId);
  }
}

/**
 * Handle request-invite message — host/ops generates invite tokens
 */
function handleRequestInvite(ws, message, peerId) {
  if (!peerId) {
    ws.send(JSON.stringify({ type: 'error', message: 'Must register first' }));
    return;
  }

  const room = roomManager.getRoomForPeer(peerId);
  if (!room) {
    ws.send(JSON.stringify({ type: 'error', message: 'Not in a room' }));
    return;
  }

  // Only host/ops can generate invite tokens
  const senderRole = room.getRole(peerId);
  if (senderRole !== 'host' && senderRole !== 'ops') {
    ws.send(JSON.stringify({ type: 'error', message: 'Only hosts and ops can generate invite links' }));
    return;
  }

  const inviteRole = message.inviteRole || 'guest';
  const validRoles = ['ops', 'guest'];
  if (!validRoles.includes(inviteRole)) {
    ws.send(JSON.stringify({ type: 'error', message: `Invalid invite role "${inviteRole}"` }));
    return;
  }

  const roomId = roomManager.getRoomIdForPeer(peerId);
  const inviteToken = generateInviteToken(roomId, inviteRole);

  ws.send(JSON.stringify({
    type: 'invite-token',
    inviteToken,
    roomId,
    role: inviteRole
  }));

  logger.info(`Invite token generated by ${peerId} for room ${roomId} (role: ${inviteRole})`);
}

/**
 * Handle mute message (broadcast to all peers in room)
 * @param {import('ws').WebSocket} ws - WebSocket connection
 * @param {object} message - Mute message
 * @param {string} peerId - Sender's peer ID
 */
function handleMuteMessage(ws, message, peerId) {
  const room = peerId && roomManager.getRoomForPeer(peerId);
  if (!room) {
    ws.send(JSON.stringify({ type: 'error', message: 'Not in a room' }));
    return;
  }
  const target = room.getParticipant(message.peerId);
  if (!target) return;
  const muted = message.muted === true;

  // Who someone is decides what they may do, never what their message claims.
  if (message.peerId === peerId) {
    if (!muted && target.mutedByHost) {
      ws.send(JSON.stringify({ type: 'error', code: 'muted-by-host', message: 'The host has muted you.' }));
      return;
    }
    target.mutedBySelf = muted;
  } else {
    const role = room.getRole(peerId);
    if (role !== 'host' && role !== 'ops') {
      logger.warn(`Permission denied: ${peerId} (${role}) attempted to mute ${message.peerId}`);
      ws.send(JSON.stringify({ type: 'error', code: 'not-allowed', message: 'Only hosts and ops can mute other participants' }));
      return;
    }
    target.mutedByHost = muted;
    if (muted && target.role === 'ai') tableVoice.hush(room);
  }

  // Someone who muted themselves stays muted when the host lets them speak, and
  // then the sender needs to hear about it too.
  const result = muteState(target);
  room.broadcast({
    type: 'mute',
    from: result.muted === muted ? peerId : null,
    peerId: message.peerId,
    muted: result.muted,
    authority: result.mutedBy || (message.peerId === peerId ? 'self' : 'producer')
  });
}

/**
 * Handle recording-state message (broadcast to all peers in room)
 */
function handleRecordingState(ws, message, peerId) {
  if (!peerId) {
    ws.send(JSON.stringify({ type: 'error', message: 'Must register before sending recording state' }));
    return;
  }

  const room = roomManager.getRoomForPeer(peerId);
  if (!room) {
    ws.send(JSON.stringify({ type: 'error', message: 'Not in a room' }));
    return;
  }

  const role = room.getRole(peerId);
  if (role !== 'host' && role !== 'ops') {
    ws.send(JSON.stringify({ type: 'error', code: 'not-allowed', message: 'Only the host can record.' }));
    return;
  }

  // Everyone is told, both because it is only fair to know you are being
  // recorded and because each browser records its own microphone.
  const now = Date.now();
  const resumed = Number.isFinite(message.since) && message.since <= now && now - message.since < MAX_SHOW_MS;
  setRecording(room, message.recording === true ? { by: peerId, since: resumed ? message.since : now } : null);

  logger.info(`Recording state from ${peerId}: ${message.recording ? 'started' : 'stopped'}`);
}

function setRecording(room, recording) {
  room.recording = recording;
  room.broadcast({ type: 'recording-state', recording: recording !== null, since: recording?.since ?? null });
}

export default { createWebSocketServer };
