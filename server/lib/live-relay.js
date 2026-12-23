import { EventEmitter } from 'node:events';

const MAX_LISTENER_BUFFER = 1024 * 1024;
const MAX_REPLAY_BUFFER = 512 * 1024;
const MAX_INIT_BUFFER = 256 * 1024; // a real one for sound is a few KB

const EBML_SEGMENT_ID = 0x18538067;
const EBML_CLUSTER_ID = 0x1f43b675;
const MP4_MOOF_TYPE = 'moof';
const SILENT_AFTER_MS = 10000;

function readEbmlHeader(buffer, start) {
  const available = buffer.length - start;
  if (available === 0) {
    return null;
  }

  let idLength = 1;
  while (idLength <= 4 && (buffer[start] & (1 << (8 - idLength))) === 0) {
    idLength += 1;
  }

  if (idLength > 4) {
    return { invalid: true };
  }
  if (available < idLength + 1) {
    return null;
  }

  const id = buffer.readUIntBE(start, idLength);
  const sizeByte = buffer[start + idLength];
  let sizeLength = 1;
  while (sizeLength <= 8 && (sizeByte & (1 << (8 - sizeLength))) === 0) {
    sizeLength += 1;
  }

  if (sizeLength > 8) {
    return { invalid: true };
  }
  if (available < idLength + sizeLength) {
    return null;
  }

  // "Unknown" is written as all ones. It is told from the bytes, because the
  // longest sizes do not fit in a number exactly.
  const mask = (1 << (8 - sizeLength)) - 1;
  let size = sizeByte & mask;
  let unknown = size === mask;
  for (let index = 1; index < sizeLength; index += 1) {
    const byte = buffer[start + idLength + index];
    size = size * 256 + byte;
    unknown = unknown && byte === 0xff;
  }
  if (!unknown && size > Number.MAX_SAFE_INTEGER) {
    return { invalid: true };
  }

  return {
    id,
    size: unknown ? null : size,
    length: idLength + sizeLength,
  };
}

class WebmParser {
  constructor(onBoundary) {
    this.onBoundary = onBoundary;
    this.buffer = Buffer.alloc(0);
    this.frames = [];
    this.position = 0;
    this.skipRemaining = 0;
    this.failed = false;
  }

  feed(chunk) {
    if (this.failed || chunk.length === 0) {
      return;
    }

    let remaining = chunk;
    if (this.skipRemaining > 0) {
      const skipped = Math.min(this.skipRemaining, remaining.length);
      this.skipRemaining -= skipped;
      this.position += skipped;
      remaining = remaining.subarray(skipped);
    }

    if (remaining.length > 0) {
      this.buffer = this.buffer.length === 0
        ? Buffer.from(remaining)
        : Buffer.concat([this.buffer, remaining]);
    }

    this.parse_();
  }

  /**
   * Only a Segment, and the Clusters directly in it, are looked into, so there
   * are never more than two open elements. Everything else is skipped by its size.
   */
  parse_() {
    let offset = 0;
    while (!this.failed && this.skipRemaining === 0) {
      while (
        this.frames.length > 0 &&
        this.frames[this.frames.length - 1].end !== null &&
        this.position >= this.frames[this.frames.length - 1].end
      ) {
        this.frames.pop();
      }

      const header = readEbmlHeader(this.buffer, offset);
      if (!header) {
        break;
      }
      if (header.invalid) {
        this.failed = true;
        break;
      }

      const parent = this.frames[this.frames.length - 1];
      if (parent?.role === 'cluster' && header.id === EBML_CLUSTER_ID) {
        this.frames.pop();
        continue;
      }

      const isSegment = header.id === EBML_SEGMENT_ID;
      const isCluster = header.id === EBML_CLUSTER_ID && parent?.role === 'segment';
      const isContainer = isSegment || isCluster;
      if ((isSegment && parent) || (header.size === null && !isContainer)) {
        this.failed = true;
        break;
      }

      if (isCluster) {
        this.onBoundary(this.position);
      }

      offset += header.length;
      this.position += header.length;

      if (isContainer) {
        this.frames.push({
          role: isSegment ? 'segment' : 'cluster',
          end: header.size === null ? null : this.position + header.size,
        });
      } else {
        const available = Math.min(header.size, this.buffer.length - offset);
        offset += available;
        this.position += available;
        this.skipRemaining = header.size - available;
      }
    }

    if (this.failed) {
      this.frames = [];
      this.buffer = Buffer.alloc(0);
    } else {
      // At most part of a header is left. Copy it, so that the chunk can be freed.
      this.buffer = Buffer.from(this.buffer.subarray(offset));
    }
  }
}

class Mp4Parser {
  constructor(onBoundary) {
    this.onBoundary = onBoundary;
    this.buffer = Buffer.alloc(0);
    this.position = 0;
    this.skipRemaining = 0;
    this.failed = false;
    this.endOfStream = false;
  }

  feed(chunk) {
    if (this.failed || this.endOfStream || chunk.length === 0) {
      return;
    }

    let remaining = chunk;
    if (this.skipRemaining > 0) {
      const skipped = Math.min(this.skipRemaining, remaining.length);
      this.skipRemaining -= skipped;
      this.position += skipped;
      remaining = remaining.subarray(skipped);
    }

    if (remaining.length > 0) {
      this.buffer = this.buffer.length === 0
        ? Buffer.from(remaining)
        : Buffer.concat([this.buffer, remaining]);
    }

    this.parse_();
  }

  parse_() {
    let offset = 0;
    while (!this.failed && !this.endOfStream && this.skipRemaining === 0) {
      const available = this.buffer.length - offset;
      if (available < 8) {
        break;
      }

      let size = this.buffer.readUInt32BE(offset);
      let headerLength = 8;

      if (size === 1) {
        if (available < 16) {
          break;
        }
        size = Number(this.buffer.readBigUInt64BE(offset + 8));
        headerLength = 16;
      }

      if (size > Number.MAX_SAFE_INTEGER || (size !== 0 && size < headerLength)) {
        this.failed = true;
        break;
      }

      const type = this.buffer.toString('latin1', offset + 4, offset + 8);
      if (type === MP4_MOOF_TYPE) {
        this.onBoundary(this.position);
      }

      offset += headerLength;
      this.position += headerLength;

      if (size === 0) {
        this.endOfStream = true;
        break;
      }

      const body = size - headerLength;
      const skipped = Math.min(body, this.buffer.length - offset);
      offset += skipped;
      this.position += skipped;
      this.skipRemaining = body - skipped;
    }

    this.buffer = this.failed || this.endOfStream
      ? Buffer.alloc(0)
      : Buffer.from(this.buffer.subarray(offset));
  }
}

export class LiveRelay extends EventEmitter {
  constructor() {
    super();
    this.rooms = new Map();
  }

  start(roomId, { mimeType }) {
    const mode = this.modeFor_(mimeType);
    if (!mode) {
      throw new TypeError(`Unsupported live relay MIME type: ${mimeType}`);
    }

    const oldState = this.rooms.get(roomId);
    if (oldState) {
      this.closeState_(oldState);
      this.rooms.delete(roomId);
    }

    const state = {
      roomId,
      mimeType,
      mode,
      live: true,
      since: Date.now(),
      lastChunkAt: Date.now(),
      listeners: new Set(),
      parser: null,
      received: 0,
      init: null,
      initPrefix: Buffer.alloc(0),
      initComplete: false,
      initialBoundary: null,
      boundary: null, // the latest place where a listener can start
      replay: Buffer.alloc(0),
      replayStart: 0,
    };
    state.parser = mode === 'webm'
      ? new WebmParser((position) => this.boundary_(state, position))
      : new Mp4Parser((position) => this.boundary_(state, position));
    this.rooms.set(roomId, state);
    this.emitListeners_(state);
  }

  push(roomId, buffer) {
    const state = this.rooms.get(roomId);
    if (!state || !state.live || (state.parser.failed && !state.initComplete)) {
      return;
    }
    state.lastChunkAt = Date.now();

    let chunk;
    try {
      chunk = Buffer.isBuffer(buffer) ? Buffer.from(buffer) : Buffer.from(buffer);
      if (chunk.length === 0) {
        return;
      }
    } catch {
      return;
    }

    try {
      const readyListeners = new Set(
        [...state.listeners].filter((listener) => listener.ready)
      );

      state.received += chunk.length;
      state.replay = state.replay.length === 0
        ? chunk
        : Buffer.concat([state.replay, chunk]);

      if (!state.initComplete) {
        state.initPrefix = state.initPrefix.length === 0
          ? Buffer.from(chunk)
          : Buffer.concat([state.initPrefix, chunk]);
        if (state.initPrefix.length > MAX_INIT_BUFFER) {
          state.initPrefix = state.initPrefix.subarray(0, MAX_INIT_BUFFER);
          state.parser.failed = true;
        }
      }

      state.parser.feed(chunk);

      for (const listener of state.listeners) {
        if (listener.ready && readyListeners.has(listener)) {
          this.write_(state, listener, chunk);
        } else if (!listener.ready && state.initComplete) {
          this.activate_(state, listener, true);
        }
      }
      this.trimReplay_(state);
    } catch {
      // A malformed source or listener must not be able to escape push().
    }
  }

  stop(roomId) {
    const state = this.rooms.get(roomId);
    if (!state) {
      return;
    }

    this.closeState_(state);
    this.rooms.delete(roomId);
  }

  addListener_(roomId, req, res) {
    const state = this.rooms.get(roomId);
    if (!state || !state.live) {
      const body = JSON.stringify({ error: 'No broadcast' });
      res.writeHead(404, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    res.writeHead(200, {
      'Content-Type': state.mimeType,
      'Cache-Control': 'no-store',
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const listener = {
      req,
      res,
      ready: false,
      closed: false,
      onClose: null,
      onError: null,
      onAborted: null,
    };
    listener.onClose = () => this.removeListener_(state, listener, false);
    listener.onError = () => this.removeListener_(state, listener, false);
    listener.onAborted = () => this.removeListener_(state, listener, false);
    res.once('close', listener.onClose);
    res.once('error', listener.onError);
    req.once('aborted', listener.onAborted);
    state.listeners.add(listener);
    this.emitListeners_(state);

    if (state.initComplete) {
      this.activate_(state, listener);
    }
  }

  /**
   * Give a program on this server the same bytes a listener gets. It is not
   * counted as a listener. `open` gets the MIME type and returns a Writable, which
   * is ended when the broadcast stops, and destroyed when it reads too slowly.
   * Destroy it to stop. The caller handles its 'error' events.
   * @returns {boolean} false when nothing is on air
   */
  tap(roomId, open) {
    const state = this.rooms.get(roomId);
    if (!state || !state.live) {
      return false;
    }

    const res = open(state.mimeType);
    const listener = { req: new EventEmitter(), res, ready: false, closed: false, tap: true };
    listener.onClose = () => this.removeListener_(state, listener, false);
    listener.onError = listener.onClose;
    listener.onAborted = listener.onClose;
    res.once('close', listener.onClose);
    res.once('error', listener.onError);
    state.listeners.add(listener);
    if (state.initComplete) {
      this.activate_(state, listener);
    }
    return true;
  }

  info(roomId) {
    const state = this.rooms.get(roomId);
    if (!state || !state.live) {
      return null;
    }

    return {
      // "Live" is a promise that pressing play gives sound, so wait for audio.
      live: state.initComplete && Date.now() - state.lastChunkAt < SILENT_AFTER_MS,
      since: state.since,
      listeners: this.countListeners_(state),
    };
  }

  modeFor_(mimeType) {
    if (typeof mimeType !== 'string') {
      return null;
    }
    const lower = mimeType.toLowerCase();
    if (lower.includes('webm')) {
      return 'webm';
    }
    if (lower.includes('mp4')) {
      return 'mp4';
    }
    return null;
  }

  boundary_(state, position) {
    if (!state.initComplete) {
      state.init = Buffer.from(state.initPrefix.subarray(0, position));
      state.initComplete = true;
      state.initPrefix = Buffer.alloc(0);
      state.initialBoundary = position;
    }
    state.boundary = position;
  }

  trimReplay_(state) {
    if (state.replay.length > MAX_REPLAY_BUFFER) {
      const excess = state.replay.length - MAX_REPLAY_BUFFER;
      state.replay = state.replay.subarray(excess);
      state.replayStart += excess;
    }
    if (state.boundary < state.replayStart) {
      state.boundary = null;
    }
  }

  activate_(state, listener, fromInitialBoundary = false) {
    if (listener.closed || !state.listeners.has(listener) || !state.initComplete) {
      return;
    }

    const boundary = fromInitialBoundary
      ? state.initialBoundary
      : state.boundary;
    let media = Buffer.alloc(0);
    if (boundary !== null && boundary < state.received) {
      const replayOffset = Math.max(0, boundary - state.replayStart);
      media = state.replay.subarray(replayOffset);
    }

    listener.ready = true;
    this.write_(state, listener, state.init, media);
  }

  write_(state, listener, ...chunks) {
    if (listener.closed || !state.listeners.has(listener)) {
      return;
    }

    try {
      for (const chunk of chunks) {
        if (chunk.length > 0) {
          listener.res.write(chunk);
        }
      }
      if (this.bufferedBytes_(listener.res) > MAX_LISTENER_BUFFER) {
        this.dropListener_(state, listener);
      }
    } catch {
      this.removeListener_(state, listener, false);
    }
  }

  bufferedBytes_(res) {
    const writableLength = Number(res.writableLength);
    if (Number.isFinite(writableLength)) {
      return writableLength;
    }
    return Number(res._writableState?.length) || 0;
  }

  dropListener_(state, listener) {
    this.removeListener_(state, listener, false);
    try {
      listener.res.destroy();
    } catch {
      // The response may already have closed.
    }
  }

  removeListener_(state, listener, endResponse) {
    if (listener.closed) {
      return;
    }
    listener.closed = true;
    state.listeners.delete(listener);
    listener.res.removeListener('close', listener.onClose);
    listener.res.removeListener('error', listener.onError);
    listener.req.removeListener('aborted', listener.onAborted);
    if (endResponse) {
      try {
        listener.res.end();
      } catch {
        // The response may already have closed.
      }
    }
    this.emitListeners_(state);
  }

  closeState_(state) {
    state.live = false;
    for (const listener of [...state.listeners]) {
      this.removeListener_(state, listener, true);
    }
  }

  countListeners_(state) {
    let count = 0;
    for (const listener of state.listeners) {
      if (!listener.tap) {
        count += 1;
      }
    }
    return count;
  }

  emitListeners_(state) {
    try {
      this.emit('listeners', {
        roomId: state.roomId,
        listeners: this.countListeners_(state),
      });
    } catch {
      // Listener-count observers cannot interrupt relay operation.
    }
  }
}
