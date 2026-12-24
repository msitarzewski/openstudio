/**
 * Icecast listener proxy
 *
 * Proxies GET /stream/* requests to the local Icecast server
 * so listeners can access the stream on the same port as the app.
 */

import http from 'http';
import path from 'path';
import { pipeline } from 'stream';
import * as logger from './logger.js';

const ICECAST_HOST = process.env.ICECAST_HOST || 'localhost';
const ICECAST_PORT = parseInt(process.env.ICECAST_PORT || '6737');

/**
 * Attempt to proxy a /stream/* request to Icecast
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @returns {boolean} true if request was handled
 */
export function proxyIcecastListener(req, res) {
  if (req.method !== 'GET' || !req.url.startsWith('/stream/')) {
    return false;
  }

  // Strip /stream prefix to get the Icecast mount path
  const mountPath = '/' + req.url.slice('/stream/'.length).split('?')[0];

  // Sanitize mount path — block traversal and admin access
  const normalized = path.posix.normalize(mountPath);
  if (normalized !== mountPath || normalized.includes('..') || normalized.startsWith('/admin')) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Forbidden' }));
    return true;
  }

  logger.info(`Proxying listener request to Icecast: ${mountPath}`);

  const proxyReq = http.request(
    {
      hostname: ICECAST_HOST,
      port: ICECAST_PORT,
      path: mountPath,
      method: 'GET',
      headers: {
        'User-Agent': req.headers['user-agent'] || 'OpenStudio-Proxy',
        'Icy-MetaData': req.headers['icy-metadata'] || '0',
      },
    },
    (proxyRes) => {
      // Only sound: a page from Icecast would run as if it were part of the studio
      const type = proxyRes.headers['content-type'] || '';
      if (proxyRes.statusCode !== 200 || !/^(audio\/[\w.+-]+|application\/ogg)\s*(;|$)/i.test(type)) {
        proxyRes.destroy();
        res.writeHead(proxyRes.statusCode === 200 ? 502 : proxyRes.statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Stream unavailable' }));
        return;
      }
      const headers = { 'Content-Type': type };
      if (proxyRes.headers['icy-name']) {
        headers['Icy-Name'] = proxyRes.headers['icy-name'];
      }
      if (proxyRes.headers['icy-description']) {
        headers['Icy-Description'] = proxyRes.headers['icy-description'];
      }
      // CORS: respect ALLOWED_ORIGINS when configured (mirrors server.js logic)
      const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);
      const origin = req.headers.origin;
      if (allowedOrigins.length === 0) {
        headers['Access-Control-Allow-Origin'] = origin || '*';
      } else if (origin && allowedOrigins.includes(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
      }

      res.writeHead(proxyRes.statusCode, headers);
      pipeline(proxyRes, res, () => {}); // ends the listener's request too when Icecast stops
    }
  );

  proxyReq.on('error', (err) => {
    logger.warn(`Icecast proxy error: ${err.message}`);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Stream unavailable' }));
    }
  });

  // Clean up if client disconnects
  req.on('close', () => {
    proxyReq.destroy();
  });

  proxyReq.end();
  return true;
}
