/**
 * OpenStudio Signaling Server
 *
 * Provides WebSocket signaling for WebRTC peer coordination
 * and HTTP health check endpoint.
 */

import './lib/env.js'; // first: the others read their settings while loading
import http from 'http';
import path from 'node:path';
import * as logger from './lib/logger.js';
import { aiIsFor, captions, createWebSocketServer, getClientIp, isLive, mind, nameIn, producer, questions, relay, setIceConfig, setStation, setTakes, studioApi, tableVoice } from './lib/websocket-server.js';
import { loadConfig } from './lib/config-loader.js';
import { serveStatic } from './lib/static-server.js';
import { proxyIcecastListener } from './lib/icecast-listener-proxy.js';
import { DATA_DIR, loadStationKey, signEpisodeToken, verifyToken } from './lib/auth.js';
import { createTakes } from './lib/takes.js';
import { createEpisodes } from './lib/episodes.js';
import { createNetwork, loadIdentity, signCard } from './lib/network.js';
import { createStation } from './lib/station.js';
import * as transcriber from './lib/whisper-transcriber.js';
import * as podcast from './lib/podcast.js';

const TAKES_DIR = path.join(DATA_DIR, 'takes');
const takes = createTakes({
  dir: TAKES_DIR,
  verifyToken,
  clientIp: getClientIp,
  isPriority: (roomId) => station.isOnStation(roomId),
  nameIn,
  isLive,
  episodes: { // made further down, from these takes
    isPublished: (roomId) => episodes.isPublished(roomId),
    removeShow: (roomId) => episodes.removeShow(roomId)
  }
});
setTakes(takes);

// Load and validate station manifest (fail fast if invalid)
let config;
try {
  config = loadConfig();
} catch (error) {
  logger.error('Failed to load station manifest:', error.message);
  process.exit(1);
}

// Configuration
const PORT = process.env.PORT || 6736;

/** This station's address as visitors see it. PUBLIC_URL settles it. */
function publicUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL;
  const secure = process.env.TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https';
  const host = /^[\w.:[\]-]+$/.test(req.headers.host || '') ? req.headers.host : `localhost:${PORT}`;
  return `${secure ? 'https' : 'http'}://${host}`;
}

const stationKey = loadStationKey();
const identity = loadIdentity(DATA_DIR);
const episodes = createEpisodes({
  dir: path.join(DATA_DIR, 'episodes'),
  takes,
  takesDir: TAKES_DIR,
  verifyToken,
  signEpisodeToken,
  transcriber,
  podcast,
  station: { description: `Shows from ${config.name}`, ...config.podcast, name: config.name },
  sign: (statement) => signCard(statement, identity),
  stationKey: stationKey.key,
  baseUrl: publicUrl,
  clientIp: getClientIp,
  mind,
  aiIsFor
});
const station = createStation({
  dir: DATA_DIR,
  name: config.name,
  description: config.podcast?.description,
  stationKey: stationKey.key,
  relay,
  listEpisodes: (req) => episodes.published(req),
  baseUrl: publicUrl,
  clientIp: getClientIp,
  carried: () => network.carried()
});
setStation(station);
const network = createNetwork({
  dir: DATA_DIR,
  identity,
  mayBeCarried: process.env.STATION_MAY_BE_CARRIED === '1',
  checkKey: station.checkKey,
  ownCard: () => ({ name: config.name, description: config.podcast?.description || '', live: station.ownLive() }),
  baseUrl: publicUrl,
  clientIp: getClientIp
});
const startTime = Date.now();

/**
 * Set security headers on every HTTP response.
 * Defence-in-depth: these apply regardless of route.
 */
function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

/**
 * Origin allowlist for CORS.
 * When ALLOWED_ORIGINS env var is unset/empty every origin is permitted
 * (open development mode). In production set a comma-separated list, e.g.
 *   ALLOWED_ORIGINS=https://studio.example.com,https://app.example.com
 */
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);

/**
 * Return the validated CORS origin header value for the given request,
 * or null if the origin is not on the allowlist.
 */
function getCorsOrigin(req) {
  const origin = req.headers.origin;
  if (allowedOrigins.length === 0) {
    // No allowlist configured — allow all (development mode)
    return origin || '*';
  }
  if (origin && allowedOrigins.includes(origin)) {
    return origin;
  }
  return null;
}

// Create HTTP server
const httpServer = http.createServer((req, res) => {
  try {
    route(req, res);
  } catch (error) {
    // One strange request must never take the whole station down.
    logger.error('Request failed:', error.message);
    if (res.headersSent) return res.destroy();
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'That request could not be understood.' }));
  }
});

function route(req, res) {
  setSecurityHeaders(res);

  // Health check endpoint
  if (req.method === 'GET' && req.url === '/health') {
    const uptime = Math.floor((Date.now() - startTime) / 1000);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', uptime }));
    return;
  }

  // Station info endpoint
  if (req.method === 'GET' && req.url === '/api/station') {
    const corsHeaders = { 'Content-Type': 'application/json', 'Access-Control-Allow-Methods': 'GET' };
    const corsOrigin = getCorsOrigin(req);
    if (corsOrigin) {
      corsHeaders['Access-Control-Allow-Origin'] = corsOrigin;
    }
    res.writeHead(200, corsHeaders);
    res.end(JSON.stringify({
      stationId: config.stationId,
      name: config.name,
      signaling: config.signaling
      // ICE credentials are now delivered via WebSocket on room-created/room-joined
    }));
    return;
  }

  // Recordings made in people's own browsers (/api/takes/*)
  if (takes.handle(req, res)) return;

  // Editing and publishing shows (/api/episodes/*, /episodes/*, /podcast.xml)
  if (episodes.handle(req, res)) return;

  // What is on this station, and what is next
  if (station.handle(req, res)) return;

  // Who we are and which stations we recommend
  if (network.handle(req, res)) return;

  // Outside agents watching a room (/api/crew/*)
  if (studioApi.handle(req, res)) return;

  // What the AI voice at a table says (/api/voice/*)
  if (tableVoice.handle(req, res)) return;

  // Listeners who ask something (/api/live/<room>/questions)
  if (questions.handle(req, res)) return;

  // What is being said on a live show
  if (captions.handle(req, res)) return;

  // The show itself, for listeners: /live/<room>, and its status: /api/live/<room>
  const live = req.url.match(/^\/(api\/)?live\/([\w-]{1,64})(?:\?|$)/);
  if (live && (req.method === 'GET' || req.method === 'HEAD')) {
    const [, isStatus, roomId] = live;
    const corsOrigin = getCorsOrigin(req);
    if (corsOrigin) res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    if (isStatus) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(relay.info(roomId) || { live: false, since: null, listeners: 0 }));
    } else {
      relay.addListener_(roomId, req, res);
    }
    return;
  }

  // Icecast listener proxy (/stream/*)
  if (proxyIcecastListener(req, res)) {
    return;
  }

  // Static file serving (web/ directory)
  if (serveStatic(req, res)) {
    return;
  }

  // 404 for all other routes
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not found' }));
}

// Pass ICE config to WebSocket server for room responses
if (config.ice) {
  setIceConfig(config.ice);
}

// Create WebSocket server attached to HTTP server
const wss = createWebSocketServer(httpServer);

// Start server
httpServer.listen(PORT, process.env.BIND_ADDRESS || undefined, () => {
  logger.info(`OpenStudio listening on http://localhost:${PORT}`);
  logger.info(`WebSocket: ws://localhost:${PORT}`);
  if (stationKey.created) logger.info(`Station key, needed to publish episodes: ${stationKey.key} (also in ${path.join(DATA_DIR, 'station-key')})`);
});

// Graceful shutdown handler
async function gracefulShutdown(signal) {
  logger.info(`Received ${signal}, shutting down gracefully...`);

  // Close WebSocket server (stop accepting new connections)
  wss.close(() => {
    logger.info('WebSocket server closed');
  });

  // Studios reconnect by themselves once the station is back
  for (const client of wss.clients) client.close(1012);

  httpServer.close();

  // Force exit after 10 seconds if graceful shutdown fails
  setTimeout(() => {
    logger.error('Graceful shutdown timeout, forcing exit');
    process.exit(1);
  }, 10000).unref();

  network.close();
  await tableVoice.close(); // before the takes, which get its last answer
  await Promise.all([producer.close(), captions.close(), episodes.close(), takes.close()]);
  // Listeners' streams never end on their own
  httpServer.closeAllConnections();
  logger.info('Station closed');
  process.exit(0);
}

// Register shutdown handlers
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Handle uncaught errors
process.on('uncaughtException', (error) => {
  logger.error('Uncaught exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled rejection at:', promise, 'reason:', reason);
  process.exit(1);
});
