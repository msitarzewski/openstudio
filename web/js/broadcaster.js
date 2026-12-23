/**
 * broadcaster.js
 * Encodes the on-air mix and sends it to the station, which feeds listeners.
 */

const FORMATS = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4'];
const CHUNK_MS = 500; // shorter means less delay for listeners
const BITRATE = 128000;

export class Broadcaster {
  /** @param {import('./signaling-client.js').SignalingClient} signaling */
  constructor(signaling) {
    this.signaling = signaling;
    this.recorder = null;
    this.stream = null;
  }

  get active() {
    return this.recorder !== null;
  }

  /**
   * @param {MediaStream} stream - the program mix
   * @throws {Error} with a message fit to show the host
   */
  async start(stream) {
    this._halt();
    const mimeType = FORMATS.find(type => window.MediaRecorder?.isTypeSupported(type));
    if (!mimeType) throw new Error('This browser cannot broadcast. Try Chrome, Edge, Firefox or Safari.');
    if (!this.signaling.send({ type: 'start-stream', mimeType })) {
      throw new Error('You are not connected to your studio, so nobody would hear you. Try again in a moment.');
    }

    this.stream = stream;
    const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: BITRATE });
    this.recorder = recorder;

    // Encoding a chunk is asynchronous; chaining keeps them in order.
    let queue = Promise.resolve();
    recorder.addEventListener('dataavailable', ({ data }) => {
      if (!data.size) return;
      queue = queue.then(async () => {
        const chunk = await toBase64(data);
        if (this.recorder === recorder) this.signaling.send({ type: 'stream-chunk', chunk });
      });
    });
    recorder.start(CHUNK_MS);
  }

  /** After a lost connection: begin a fresh stream, since listeners lost the old one. */
  restart() {
    if (this.stream) this.start(this.stream);
  }

  stop() {
    if (!this.active) return;
    this._halt();
    this.stream = null;
    this.signaling.send({ type: 'stop-stream' });
  }

  _halt() {
    const { recorder } = this;
    this.recorder = null;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  }
}

function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
