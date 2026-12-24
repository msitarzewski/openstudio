/**
 * table-voice.js
 * Plays what the AI voice at the table says, sentence by sentence and in order.
 *
 * The station sends every browser the same clips, so the AI never travels through
 * anyone's microphone: it has its own seat, fader and track like everybody else.
 */

const TALK_LEVEL = 0.03;      // RMS of somebody clearly talking
const TALK_OVER_MS = 400;     // shorter is a laugh or an "mm-hm"
const MISSING_MS = 4000;      // how long to wait for a sentence that was lost

export class TableVoice {
  /**
   * @param {object} deps
   * @param {(url: string) => Promise<ArrayBuffer>} deps.fetchClip
   * @param {(bytes: ArrayBuffer) => Promise<AudioBuffer>} deps.decode
   * @param {(peerId: string, buffer: AudioBuffer) => AudioBufferSourceNode|null} deps.play
   * @param {(change: { status: string, text?: string|null }) => void} deps.onChange
   */
  constructor({ fetchClip, decode, play, onChange }) {
    Object.assign(this, { fetchClip, decode, play, onChange });
    this.answer = null;       // { id, next, clips: Map(index -> { text, last, buffer }), source, waiting }
    this.stopped = new Set(); // answers that are over, for clips still on their way
    this.talked = { ms: 0, at: null };
  }

  get speaking() {
    return Boolean(this.answer?.source);
  }

  /** The 'voice-clip' message. */
  async add({ peerId, id, index, last, text, url }) {
    if (this.stopped.has(id)) return;
    if (this.answer?.id !== id) {
      this._drop();
      // They are sent in order. Whoever comes in late gets only what is still to be heard
      this.answer = { id, peerId, next: index, clips: new Map(), source: null, waiting: null };
    }
    const { answer } = this;
    const buffer = await this.fetchClip(url).then(this.decode).catch((error) => {
      console.error('[Voice] A sentence could not be played:', error);
      return null; // go on with the next one
    });
    if (this.answer !== answer) return;
    answer.clips.set(index, { text, last, buffer });
    this._advance();
  }

  /** The 'voice-stop' message, or our own decision. */
  stop(id = this.answer?.id) {
    if (!id) return;
    this._over(id);
    if (this.answer?.id === id) {
      this._drop();
      this.onChange({ status: 'listening', text: null });
    }
  }

  /**
   * Is a person talking over the AI?
   * @param {number[]} levels - RMS of every person, without the AI
   */
  talkedOver(levels, now) {
    const { ms, at } = this.talked;
    if (!this.speaking) {
      this.talked = { ms: 0, at: null };
      return false;
    }
    // Speech is full of little gaps, so they count against it only slowly
    const since = at === null ? 0 : Math.min(200, now - at);
    const talking = levels.some((level) => level > TALK_LEVEL);
    this.talked = { ms: talking ? ms + since : Math.max(0, ms - since / 2), at: now };
    return talking && this.talked.ms >= TALK_OVER_MS;
  }

  _advance() {
    const { answer } = this;
    if (!answer || answer.source) return;
    clearTimeout(answer.waiting);
    const clip = answer.clips.get(answer.next);
    if (!clip) {
      const later = [...answer.clips.keys()].filter((index) => index > answer.next);
      if (later.length) {
        answer.waiting = setTimeout(() => {
          answer.next = Math.min(...later);
          this._advance();
        }, MISSING_MS);
      }
      return;
    }
    answer.clips.delete(answer.next);
    answer.next += 1;
    const goOn = () => {
      if (this.answer !== answer) return;
      answer.source = null;
      if (!clip.last) return this._advance();
      this._over(answer.id); // it may be sent again when the connection comes back
      this.answer = null;
      this.onChange({ status: 'listening', text: null });
    };
    const source = clip.buffer && this.play(answer.peerId, clip.buffer);
    if (!source) return goOn();
    answer.source = source;
    source.addEventListener('ended', goOn);
    this.onChange({ status: 'speaking', text: clip.text });
  }

  _over(id) {
    this.stopped.add(id);
    if (this.stopped.size > 50) this.stopped.delete(this.stopped.values().next().value);
  }

  _drop() {
    const { answer } = this;
    this.answer = null;
    this.talked = { ms: 0, at: null };
    if (!answer) return;
    clearTimeout(answer.waiting);
    answer.source?.stop();
  }
}
