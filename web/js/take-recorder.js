/**
 * take-recorder.js
 * Records in this browser, before the network can damage anything, and sends
 * the recording to the station in the background.
 *
 * Every piece is written to IndexedDB first and forgotten only once the station
 * confirms it. A lost connection, a closed tab or a crash therefore costs
 * nothing: the next visit from this browser sends whatever is left.
 */

const FORMATS = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4'];
const BITRATE = 256000;
const PIECE_MS = 2000;
const MAX_SEND_BYTES = 4 * 1024 * 1024;
const RETRY_MS = 3000;
const CLOCK_SAMPLES = 5;

export class TakeRecorder extends EventTarget {
  constructor() {
    super();
    this.active = new Map(); // takeId -> { recorder, take, saved }
    this.progress = new Map(); // takeId -> { sent, total, done }
    this._clockOffset = null;
    this._db = null;
  }

  /**
   * @param {MediaStream} stream
   * @param {{ roomId: string, token: string, name: string, kind?: 'voice'|'mix' }} about
   */
  async start(stream, { roomId, token, name, kind = 'voice' }) {
    const mimeType = FORMATS.find(type => window.MediaRecorder?.isTypeSupported(type));
    if (!mimeType) return;
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: BITRATE });
    const take = { takeId: crypto.randomUUID(), roomId, token, name, kind, mimeType, startedAt: null, size: 0, final: false };
    const entry = { recorder, take, saved: Promise.resolve() };
    this.active.set(take.takeId, entry);

    entry.ready = new Promise(resolve => recorder.addEventListener('start', resolve, { once: true })).then(async () => {
      const startedLocal = Date.now();
      take.startedAt = startedLocal + await this._clock();
      await this._put('takes', take);
    });
    recorder.addEventListener('dataavailable', ({ data }) => {
      if (data.size) entry.saved = entry.saved.then(() => this._save(entry, data));
    });
    const stopped = new Promise(resolve => recorder.addEventListener('stop', resolve, { once: true }));
    entry.stopped = stopped.then(async () => {
      await entry.saved;
      take.final = true;
      await this._put('takes', take);
      this.active.delete(take.takeId);
    });
    recorder.start(PIECE_MS);

    // Other tabs must not mistake a take in progress for one left behind.
    this._withLock(take.takeId, () => this._send(take, entry));
  }

  /** Stop every take. Uploading carries on by itself. */
  async stop() {
    await Promise.all([...this.active.values()].map((entry) => {
      if (entry.recorder.state !== 'inactive') entry.recorder.stop();
      return entry.stopped;
    }));
  }

  /** Send what an earlier visit left behind. */
  async resume() {
    for (const take of await this._getAll('takes')) {
      if (!this.active.has(take.takeId)) this._withLock(take.takeId, () => this._send(take, null));
    }
  }

  /** @returns {null | { sent: number, total: number, done: boolean }} all takes together */
  summary() {
    // What the station refuses (it is full, or the show is long gone) will not
    // arrive by waiting, so do not keep anyone waiting for it.
    const takes = [...this.progress.values()].filter(({ failed }) => !failed);
    if (!takes.length) return null;
    const sum = { sent: 0, total: 0, done: true };
    for (const { sent, total, done } of takes) {
      sum.sent += sent;
      sum.total += total;
      sum.done &&= done;
    }
    return sum;
  }

  // --------------------------------------------------------------- recording

  async _save(entry, blob) {
    const { take } = entry;
    await entry.ready;
    const bytes = await blob.arrayBuffer();
    await this._put('pieces', { takeId: take.takeId, offset: take.size, bytes });
    take.size += bytes.byteLength;
    await this._put('takes', take);
    this._report(take);
  }

  /** How far this computer's clock is behind the station's, in milliseconds. */
  async _clock() {
    if (this._clockOffset !== null) return this._clockOffset;
    let best = { trip: Infinity, offset: 0 };
    for (let i = 0; i < CLOCK_SAMPLES; i++) {
      try {
        const asked = performance.now();
        const { now } = await (await fetch('/api/takes/clock', { cache: 'no-store' })).json();
        const trip = performance.now() - asked;
        if (trip < best.trip) best = { trip, offset: now + trip / 2 - Date.now() };
      } catch { /* offline for a moment; the other samples may work */ }
    }
    if (best.trip < Infinity) this._clockOffset = best.offset;
    return best.offset;
  }

  // ----------------------------------------------------------------- sending

  async _send(take, entry) {
    await entry?.ready;
    let sent = 0;
    // Announce the recording before there is any of it, so that the host knows
    // to wait for it even if the show ends a second from now.
    let announced = false;
    let lost = false; // the station lacks data that we no longer hold either
    this._report(take, { sent });
    for (;;) {
      const recording = this.active.has(take.takeId);
      const pieces = await this._pieces(take.takeId, sent);
      const body = join(pieces, sent);
      if (announced && !body.byteLength && recording) {
        await Promise.race([sleep(PIECE_MS), entry.stopped]);
        continue;
      }
      if (take.startedAt === null) break; // never really started
      const end = sent + body.byteLength;
      const final = !recording && (end >= take.size || lost);
      const result = await this._upload(take, sent, body, final);
      if (result === 'deleted') { // by the host: nothing of it stays here either
        await this._discard(take);
        return this._report(take, { sent, failed: true });
      }
      if (result === 'refused') return this._report(take, { sent, failed: true });
      if (result === null) {
        await sleep(RETRY_MS);
        continue;
      }
      announced = true;
      const finished = final && result === end;
      lost = !recording && !body.byteLength && result === sent;
      sent = result;
      await this._forget(take.takeId, sent);
      this._report(take, { sent });
      if (finished) break;
    }
    await this._forget(take.takeId, Infinity);
    await this._delete('takes', take.takeId);
    this._report(take, { sent, done: true });
  }

  /** Stop a take and drop all of it. */
  async _discard(take) {
    const entry = this.active.get(take.takeId);
    if (entry) {
      if (entry.recorder.state !== 'inactive') entry.recorder.stop();
      await entry.stopped;
    }
    await this._forget(take.takeId, Infinity);
    await this._delete('takes', take.takeId);
  }

  /** @returns {Promise<number|null|'refused'|'deleted'>} bytes the station now holds, or null to try again */
  async _upload(take, offset, body, final) {
    const query = new URLSearchParams({
      offset, type: take.mimeType, startedAt: Math.round(take.startedAt), name: take.name, kind: take.kind
    });
    if (final) query.set('final', '1');
    try {
      const response = await fetch(`/api/takes/${take.roomId}/${take.takeId}?${query}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${take.token}`, 'Content-Type': 'application/octet-stream' },
        body
      });
      if (response.ok || response.status === 409) return (await response.json()).size;
      if (response.status === 410) return 'deleted';
      return response.status >= 500 && response.status !== 507 ? null : 'refused'; // 507: no room left
    } catch {
      return null;
    }
  }

  _report(take, change = {}) {
    const current = this.progress.get(take.takeId) || { sent: 0, done: false, failed: false };
    this.progress.set(take.takeId, { ...current, total: take.size, ...change });
    this.dispatchEvent(new Event('progress'));
  }

  async _withLock(takeId, work) {
    try {
      if (!navigator.locks) return await work();
      await navigator.locks.request(`openstudio-take-${takeId}`, { ifAvailable: true }, lock => lock && work());
    } catch (error) {
      console.error('[Takes] Could not send a recording:', error);
    }
  }

  // ----------------------------------------------------------------- storage

  _open() {
    this._db ||= new Promise((resolve, reject) => {
      const request = indexedDB.open('openstudio-takes', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('takes', { keyPath: 'takeId' });
        request.result.createObjectStore('pieces', { keyPath: ['takeId', 'offset'] });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return this._db;
  }

  async _request(store, mode, makeRequest) {
    const db = await this._open();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(store, mode);
      const request = makeRequest(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = transaction.onabort = () => reject(transaction.error);
    });
  }

  _put(store, value) {
    return this._request(store, 'readwrite', s => s.put(value));
  }

  _delete(store, key) {
    return this._request(store, 'readwrite', s => s.delete(key));
  }

  _getAll(store) {
    return this._request(store, 'readonly', s => s.getAll());
  }

  /** The next pieces to send, up to about MAX_SEND_BYTES. */
  async _pieces(takeId, from) {
    const db = await this._open();
    return new Promise((resolve, reject) => {
      const found = [];
      let size = 0;
      const range = IDBKeyRange.bound([takeId, 0], [takeId, Infinity]);
      const request = db.transaction('pieces').objectStore('pieces').openCursor(range);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor || size >= MAX_SEND_BYTES) return resolve(found);
        if (cursor.value.offset + cursor.value.bytes.byteLength > from) {
          found.push(cursor.value);
          size += cursor.value.bytes.byteLength;
        }
        cursor.continue();
      };
    });
  }

  /** Drop the pieces the station has confirmed. */
  async _forget(takeId, upTo) {
    let done;
    do {
      done = (await this._pieces(takeId, 0)).filter(p => p.offset + p.bytes.byteLength <= upTo);
      for (const piece of done) await this._delete('pieces', [takeId, piece.offset]);
    } while (done.length);
  }
}

/** Contiguous bytes starting at `from`. */
function join(pieces, from) {
  const parts = [];
  let position = from;
  for (const { offset, bytes } of pieces) {
    if (offset > position) break;
    parts.push(new Uint8Array(bytes, position - offset));
    position = offset + bytes.byteLength;
  }
  const joined = new Uint8Array(position - from);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
