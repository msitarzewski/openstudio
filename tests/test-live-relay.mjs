import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { LiveRelay } from '../server/lib/live-relay.js';

const CLUSTER_ID = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
const SEGMENT_ID = Buffer.from([0x18, 0x53, 0x80, 0x67]);
const MEBIBYTE = 1024 * 1024;

function concat(...buffers) {
  return Buffer.concat(buffers);
}

function encodeVint(value) {
  for (let width = 1; width <= 8; width += 1) {
    const max = (1n << BigInt(7 * width)) - 2n;
    if (BigInt(value) <= max) {
      const encoded = Buffer.alloc(width);
      let remaining = BigInt(value);
      for (let index = width - 1; index >= 0; index -= 1) {
        encoded[index] = Number(remaining & 0xffn);
        remaining >>= 8n;
      }
      encoded[0] |= 1 << (8 - width);
      return encoded;
    }
  }
  throw new Error('Value is too large for an EBML VINT');
}

function element(id, payload, unknownSize = false) {
  const size = unknownSize ? Buffer.from([0xff]) : encodeVint(payload.length);
  return concat(Buffer.from(id, 'hex'), size, payload);
}

function simpleBlock(payload) {
  return element('a3', payload);
}

function buildWebm() {
  const ebml = element(
    '1a45dfa3',
    concat(
      element('4286', Buffer.from([1])),
      element('4287', Buffer.from([1])),
    ),
  );
  const info = element('1549a966', Buffer.from('test-info'));
  const tracks = element('1654ae6b', Buffer.from('test-tracks'));
  const firstCluster = element(
    CLUSTER_ID.toString('hex'),
    concat(
      element('e7', Buffer.from([1])),
      simpleBlock(concat(
        Buffer.from([0x81, 0x00, 0x00, 0x00]),
        CLUSTER_ID,
        Buffer.from('inside audio one'),
      )),
    ),
    true,
  );
  const secondCluster = element(
    CLUSTER_ID.toString('hex'),
    concat(
      element('e7', Buffer.from([2])),
      simpleBlock(concat(
        Buffer.from([0x81, 0x00, 0x02, 0x80]),
        Buffer.from('inside audio two'),
      )),
    ),
    true,
  );
  const init = concat(
    ebml,
    SEGMENT_ID,
    Buffer.from([0xff]),
    info,
    tracks,
  );
  return {
    init,
    firstCluster,
    secondCluster,
    stream: concat(init, firstCluster, secondCluster),
  };
}

function mp4Box(type, payload, extended = false) {
  const typeBytes = Buffer.from(type, 'ascii');
  if (extended) {
    const header = Buffer.alloc(16);
    header.writeUInt32BE(1, 0);
    typeBytes.copy(header, 4);
    header.writeBigUInt64BE(BigInt(header.length + payload.length), 8);
    return concat(header, payload);
  }

  const header = Buffer.alloc(8);
  header.writeUInt32BE(header.length + payload.length, 0);
  typeBytes.copy(header, 4);
  return concat(header, payload);
}

function buildMp4() {
  const ftyp = mp4Box('ftyp', Buffer.from('iso8mp41'));
  const moov = mp4Box(
    'moov',
    mp4Box('trak', Buffer.from('audio-track'), true),
  );
  const firstMoof = mp4Box('moof', Buffer.from('fragment-one'));
  const firstMdat = mp4Box('mdat', Buffer.from('audio-one'));
  const secondMoof = mp4Box('moof', Buffer.from('fragment-two'), true);
  const secondMdat = mp4Box('mdat', Buffer.from('audio-two'));
  const init = concat(ftyp, moov);
  return {
    init,
    firstFragment: concat(firstMoof, firstMdat),
    secondFragment: concat(secondMoof, secondMdat),
    stream: concat(init, firstMoof, firstMdat, secondMoof, secondMdat),
  };
}

function randomChunks(buffer, seed = 123456789) {
  const chunks = [];
  let position = 0;
  let state = seed;
  while (position < buffer.length) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const length = Math.min(1 + (state % 23), buffer.length - position);
    chunks.push(buffer.subarray(position, position + length));
    position += length;
  }
  return chunks;
}

function oneByteChunks(buffer) {
  return [...buffer].map((byte) => Buffer.from([byte]));
}

class TestResponse extends EventEmitter {
  constructor() {
    super();
    this.headers = null;
    this.statusCode = null;
    this.body = [];
    this.writableLength = 0;
    this.writableEnded = false;
    this.destroyed = false;
  }

  writeHead(statusCode, headers) {
    this.statusCode = statusCode;
    this.headers = headers;
  }

  write(chunk) {
    const copy = Buffer.from(chunk);
    this.body.push(copy);
    this.writableLength += copy.length;
    return true;
  }

  end(chunk) {
    if (chunk) {
      this.write(chunk);
    }
    this.writableEnded = true;
  }

  destroy() {
    this.destroyed = true;
  }

  bytes() {
    return concat(...this.body);
  }
}

function addTestListener(relay, roomId = 'room', method = 'GET') {
  const req = new EventEmitter();
  req.method = method;
  const res = new TestResponse();
  relay.addListener_(roomId, req, res);
  return { req, res };
}

function relayChunks(stream, chunks, mimeType) {
  const relay = new LiveRelay();
  relay.start('room', { mimeType });
  const { res } = addTestListener(relay);
  for (const chunk of chunks) {
    relay.push('room', chunk);
  }
  relay.stop('room');
  return res.bytes();
}

function forEachSplit(stream, mimeType, assertion) {
  const variants = [
    [stream],
    randomChunks(stream),
    oneByteChunks(stream),
  ];
  const outputs = variants.map((chunks) => relayChunks(stream, chunks, mimeType));
  for (const output of outputs) {
    assert.deepEqual(output, stream);
  }
  assertion(outputs);
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

function httpRequest(port, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/listen/room',
      ...options,
    });
    req.once('error', reject);
    req.once('response', (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        body: concat(...chunks),
      }));
    });
    req.end();
  });
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      assert.fail(message);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('WebM parsing is identical for whole, random, and one-byte pushes', () => {
  const { stream } = buildWebm();
  forEachSplit(stream, 'audio/webm;codecs=opus', (outputs) => {
    assert.deepEqual(outputs[0], outputs[1]);
    assert.deepEqual(outputs[1], outputs[2]);
  });
});

test('fMP4 parsing is identical for whole, random, and one-byte pushes', () => {
  const { stream } = buildMp4();
  forEachSplit(stream, 'audio/mp4;codecs=mp4a.40.2', (outputs) => {
    assert.deepEqual(outputs[0], outputs[1]);
    assert.deepEqual(outputs[1], outputs[2]);
  });
});

test('late WebM listeners receive init and the latest buffered Cluster', () => {
  const relay = new LiveRelay();
  const webm = buildWebm();
  relay.start('room', { mimeType: 'audio/webm;codecs=opus' });
  relay.push('room', concat(webm.init, webm.firstCluster));
  relay.push('room', webm.secondCluster);

  const { res } = addTestListener(relay);
  assert.deepEqual(res.bytes(), concat(webm.init, webm.secondCluster));
});

test('late fMP4 listeners receive init and the latest buffered moof', () => {
  const relay = new LiveRelay();
  const mp4 = buildMp4();
  relay.start('room', { mimeType: 'audio/mp4;codecs=mp4a.40.2' });
  relay.push('room', concat(mp4.init, mp4.firstFragment));
  relay.push('room', mp4.secondFragment);

  const { res } = addTestListener(relay);
  assert.deepEqual(res.bytes(), concat(mp4.init, mp4.secondFragment));
});

test('slow listeners are dropped after more than 1 MiB is buffered', () => {
  const relay = new LiveRelay();
  const webm = buildWebm();
  relay.start('room', { mimeType: 'audio/webm;codecs=opus' });
  relay.push('room', concat(webm.init, webm.firstCluster));

  const { res } = addTestListener(relay);
  assert.equal(relay.info('room').listeners, 1);
  relay.push(
    'room',
    simpleBlock(Buffer.alloc(MEBIBYTE + 32, 0x42)),
  );

  assert.equal(res.destroyed, true);
  assert.equal(relay.info('room').listeners, 0);
});

test('listener close, error, abort, stop, and restart clean up responses', async () => {
  const relay = new LiveRelay();
  relay.start('room', { mimeType: 'audio/webm;codecs=opus' });
  const first = addTestListener(relay);
  assert.equal(relay.info('room').listeners, 1);
  first.res.emit('close');
  assert.equal(relay.info('room').listeners, 0);

  const second = addTestListener(relay);
  second.res.emit('error', new Error('test error'));
  assert.equal(relay.info('room').listeners, 0);

  const third = addTestListener(relay);
  third.req.emit('aborted');
  assert.equal(relay.info('room').listeners, 0);

  const fourth = addTestListener(relay);
  relay.start('room', { mimeType: 'audio/webm;codecs=opus' });
  assert.equal(fourth.res.writableEnded, true);
  assert.equal(relay.info('room').listeners, 0);

  const fifth = addTestListener(relay);
  relay.stop('room');
  assert.equal(fifth.res.writableEnded, true);
  assert.equal(relay.info('room'), null);

  await Promise.resolve();
});

test('an endless or malformed WebM cannot make the parser grow', () => {
  const { init, firstCluster, secondCluster } = buildWebm();
  const attack = (name, start, bytes, { fails }) => {
    const relay = new LiveRelay();
    relay.start('room', { mimeType: 'audio/webm' });
    relay.push('room', start);
    const chunk = Buffer.alloc(MEBIBYTE - MEBIBYTE % bytes.length, bytes);
    for (let i = 0; i < 8; i += 1) {
      relay.push('room', chunk);
    }
    const state = relay.rooms.get('room');
    assert.equal(state.parser.failed, fails, name);
    assert.ok(state.parser.frames.length <= 2, name);
    assert.ok(state.parser.buffer.length < 16, name);
    assert.ok(state.initPrefix.length <= MEBIBYTE / 4, name);
    assert.ok(state.replay.length <= MEBIBYTE / 2, name);
  };
  const started = concat(init, firstCluster);
  attack('unknown sizes in a cluster', started, Buffer.from([0x81, 0xff]), { fails: true });
  attack('unknown sizes before any cluster', init, Buffer.from([0x81, 0xff]), { fails: true });
  attack('segments in segments', init, concat(SEGMENT_ID, Buffer.from([0xff])), { fails: true });
  attack('segments in clusters', started, concat(SEGMENT_ID, Buffer.from([0xff])), { fails: true });
  attack('endless tiny clusters', started, concat(CLUSTER_ID, Buffer.from([0x80])), { fails: false });
  attack('endless empty elements', started, Buffer.from([0xec, 0x80]), { fails: false });
  attack('endless header', init, Buffer.from([0xec, 0x80]), { fails: true });
  attack('a huge element', started, Buffer.from('ec011fffffffffffff', 'hex'), { fails: false });
  attack('a size beyond exact numbers', started, Buffer.from('ec0120000000000000', 'hex'), { fails: true });

  // The cluster of unknown size in the fixture still works, also after another one.
  const relay = new LiveRelay();
  relay.start('room', { mimeType: 'audio/webm' });
  relay.push('room', concat(started, secondCluster, secondCluster));
  assert.equal(relay.rooms.get('room').parser.failed, false);
});

test('an endless or malformed MP4 cannot make the parser grow', () => {
  const { init, firstFragment } = buildMp4();
  for (const [name, bytes, fails] of [
    ['tiny fragments', mp4Box('moof', Buffer.alloc(0)), false],
    ['empty boxes', mp4Box('free', Buffer.alloc(0)), false],
    ['a huge box', Buffer.from('000000016d646174001fffffffffffff', 'hex'), false],
    ['a size beyond exact numbers', Buffer.from('000000016d6461747fffffffffffffff', 'hex'), true],
    ['a size smaller than its header', Buffer.from('000000046d646174', 'hex'), true],
    ['a box without an end', Buffer.from('000000006d646174', 'hex'), false],
  ]) {
    const relay = new LiveRelay();
    relay.start('room', { mimeType: 'audio/mp4' });
    relay.push('room', concat(init, firstFragment));
    for (let i = 0; i < 8; i += 1) {
      relay.push('room', Buffer.alloc(MEBIBYTE - MEBIBYTE % bytes.length, bytes));
    }
    const state = relay.rooms.get('room');
    assert.equal(state.parser.failed, fails, name);
    assert.ok(state.parser.buffer.length < 16, name);
    assert.ok(state.replay.length <= MEBIBYTE / 2, name);
  }
});

test('a tap gets the bytes of a listener without being counted as one', async () => {
  const relay = new LiveRelay();
  const fixture = buildWebm();
  const open = () => {
    const sink = new PassThrough();
    sink.on('error', () => {});
    return sink;
  };
  assert.equal(relay.tap('room', open), false);

  relay.start('room', { mimeType: 'audio/webm;codecs=opus' });
  relay.push('room', concat(fixture.init, fixture.firstCluster));
  const sinks = [];
  const received = [];
  const add = (mimeType) => {
    assert.equal(mimeType, 'audio/webm;codecs=opus');
    sinks.push(open());
    return sinks.at(-1);
  };
  assert.equal(relay.tap('room', add), true);
  assert.equal(relay.tap('room', add), true);
  assert.equal(relay.info('room').listeners, 0);
  sinks[0].on('data', (chunk) => received.push(chunk));
  relay.push('room', fixture.secondCluster);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(concat(...received), fixture.stream);

  sinks[0].destroy();
  await new Promise((resolve) => sinks[0].once('close', resolve));
  assert.equal(relay.rooms.get('room').listeners.size, 1);

  relay.push('room', Buffer.alloc(MEBIBYTE + 1));
  assert.equal(sinks[1].destroyed, true);

  relay.tap('room', add);
  relay.stop('room');
  assert.equal(sinks[2].writableEnded, true);
});

test('HTTP 404, HEAD, waiting, streaming, and cleanup use the expected contract', async () => {
  const relay = new LiveRelay();
  const webm = buildWebm();
  const server = http.createServer((req, res) => {
    relay.addListener_('room', req, res);
  });
  const port = await listen(server);

  try {
    const missing = await httpRequest(port);
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(JSON.parse(missing.body), { error: 'No broadcast' });

    relay.start('room', { mimeType: 'audio/webm;codecs=opus' });
    const head = await httpRequest(port, { method: 'HEAD' });
    assert.equal(head.statusCode, 200);
    assert.equal(head.headers['content-type'], 'audio/webm;codecs=opus');
    assert.equal(head.headers['cache-control'], 'no-store');
    assert.equal(head.headers['content-length'], undefined);

    let releaseBody;
    let receivedBody = Buffer.alloc(0);
    const bodyReady = new Promise((resolve) => {
      releaseBody = resolve;
    });
    const client = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/listen/room',
      },
      (res) => {
        res.on('data', (chunk) => {
          receivedBody = concat(receivedBody, chunk);
          releaseBody();
        });
        res.on('end', () => releaseBody());
      },
    );

    await waitFor(
      () => relay.info('room')?.listeners === 1,
      'waiting listener was not registered',
    );
    relay.push('room', webm.stream);
    await bodyReady;
    assert.deepEqual(receivedBody, webm.stream);

    client.destroy();
    await waitFor(
      () => relay.info('room')?.listeners === 0,
      'closed HTTP listener was not removed',
    );
  } finally {
    relay.stop('room');
    await closeServer(server);
  }
});

const ffmpegAvailable =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

test(
  'real ffmpeg WebM remains readable after a late relay join',
  {
    skip: ffmpegAvailable
      ? false
      : 'ffmpeg/ffprobe is not on PATH',
  },
  async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'live-relay-'));
    const sourcePath = path.join(directory, 'source.webm');
    const relayedPath = path.join(directory, 'relayed.webm');
    const relay = new LiveRelay();
    const server = http.createServer((req, res) => {
      relay.addListener_('media', req, res);
    });
    const port = await listen(server);

    try {
      execFileSync('ffmpeg', [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', 'sine=frequency=440:sample_rate=48000',
        '-t', '0.6',
        '-c:a', 'libopus',
        '-cluster_time_limit', '100',
        '-f', 'webm',
        '-y',
        sourcePath,
      ]);
      const source = fs.readFileSync(sourcePath);
      relay.start('media', { mimeType: 'audio/webm;codecs=opus' });
      relay.push('media', source);

      const result = await new Promise((resolve, reject) => {
        const chunks = [];
        const req = http.get(
          {
            host: '127.0.0.1',
            port,
            path: '/listen/media',
          },
          (res) => {
            let stopTimer;
            res.on('data', (chunk) => {
              chunks.push(chunk);
              clearTimeout(stopTimer);
              stopTimer = setTimeout(() => relay.stop('media'), 30);
            });
            res.once('error', reject);
            res.once('end', () => resolve(concat(...chunks)));
          },
        );
        req.once('error', reject);
        setTimeout(() => reject(new Error('timed out waiting for relayed WebM')), 1000)
          .unref();
      });

      fs.writeFileSync(relayedPath, result);
      assert.ok(result.length > 0);
      const probe = execFileSync('ffprobe', [
        '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=codec_name',
        '-of', 'default=noprint_wrappers=1',
        relayedPath,
      ], { encoding: 'utf8' });
      assert.match(probe, /codec_name=opus/);
    } finally {
      relay.stop('media');
      await closeServer(server);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);
