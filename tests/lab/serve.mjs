/**
 * Audio lab server: the running studio, with the tone probe injected.
 *
 *   node tests/lab/serve.mjs            then open http://localhost:6797/?tone=440
 *
 * Proxies the studio on STUDIO_PORT (6736), adds tone-mic.js to every HTML page,
 * and adds this machine's own addresses so tabs can reach each other. /lab/bare
 * is a page with no interface: just the Studio object as window.studio. Its
 * button starts a show as ?name=, or joins the one in the #hash. (Browsers keep
 * audio silent until someone clicks, so it cannot do that by itself.)
 */
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ips = Object.values(os.networkInterfaces()).flat()
  .filter(a => a.family === 'IPv4' && !a.internal).map(a => a.address);
const probeFile = new URL('./tone-mic.js', import.meta.url);
const probe = () => `<script>window.__labIps=${JSON.stringify(ips)};\n${readFileSync(probeFile, 'utf8')}</script>`;
const bare = () => `<!DOCTYPE html><title>Lab</title>${probe()}<button id="go">go</button><script type="module">
import { Studio } from '/js/studio.js'; window.studio = new Studio();
const name = new URLSearchParams(location.search).get('name') || 'Lab';
document.getElementById('go').onclick = () => {
  (location.hash ? studio.join({ name }) : studio.start({ name })).catch(e => __lab.errors.push(e.message));
};</script>`;

export function startLab({ studioPort, labPort }) {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/lab/bare')) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(bare());
      return;
    }
    const upstream = http.request({ port: studioPort, path: req.url, method: req.method, headers: req.headers }, (reply) => {
      if (!reply.headers['content-type']?.startsWith('text/html')) {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
        return;
      }
      const chunks = [];
      reply.on('data', c => chunks.push(c)).on('end', () => {
        const html = Buffer.concat(chunks).toString().replace(/<head>/i, () => `<head>${probe()}`);
        res.writeHead(reply.statusCode, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
      });
    });
    upstream.on('error', () => res.writeHead(502).end('Start the studio first: npm start'));
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });

  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(studioPort, '127.0.0.1', () => {
      const headers = Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
      upstream.write(`GET ${req.url} HTTP/1.1\r\n${headers}\r\n\r\n`);
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    for (const s of [socket, upstream]) s.on('error', () => { socket.destroy(); upstream.destroy(); });
  });

  return new Promise(resolve => server.listen(labPort, () => resolve(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const labPort = Number(process.env.LAB_PORT || 6797);
  await startLab({ studioPort: Number(process.env.STUDIO_PORT || 6736), labPort });
  console.log(`Audio lab: http://localhost:${labPort}/?tone=440`);
}
