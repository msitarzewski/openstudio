/**
 * audio-graph.js
 * Every sound in the studio, and the two mixes made from it.
 *
 *   PROGRAM = everyone, including me  -> on air, recording, meters
 *   MONITOR = everyone except me      -> my headphones (this is the mix-minus)
 *
 * Remote person:
 *   source -> gate (mute) -> fader -> analyser -> compressor -> PROGRAM
 *                |                                    '-> seat (left to right) -> MONITOR
 *                '-> isolated recording
 * Me:
 *   mic -> gate (mute) -> SEND (what other people receive)
 *             |-> fader -> analyser -> compressor -> PROGRAM (never MONITOR)
 *             '-> isolated recording
 * An AI voice at the table:
 *   its sentences -> the same strip as a remote person. Every browser plays them itself.
 * Sound clips I play:
 *   clip -> SEND, PROGRAM and MONITOR
 *
 * Each voice therefore reaches a listener's ears by exactly one path.
 */

import { audioContextManager } from './audio-context-manager.js';
import { createLimiter, ProgramBus } from './program-bus.js';

const RAMP_SECONDS = 0.03; // long enough to avoid clicks, short enough to feel instant
const MAX_GAIN = 2;

export class AudioGraph extends EventTarget {
  constructor() {
    super();
    this.audioContext = null;
    this.programBus = null;
    this.monitor = null;
    this._ramps = new WeakMap();
    this.send = null;
    this.clipBus = null;
    this.local = null;
    this.participantNodes = new Map(); // peerId -> nodes
  }

  initialize() {
    this.audioContext = audioContextManager.getContext();
    this.programBus = new ProgramBus(this.audioContext);
    this.programBus.initialize();

    this.monitor = this.audioContext.createGain();
    createLimiter(this.audioContext, this.monitor).connect(this.audioContext.destination);

    this.send = this.audioContext.createMediaStreamDestination();
    this.send.channelCount = 1;

    this.clipBus = this.audioContext.createGain();
    this.clipBus.gain.value = 0.8;
    this.clipBus.connect(this.send);
    this.clipBus.connect(this.monitor);
    // A panner makes a voice in the middle 3 dB softer on each side. Give that back,
    // so that voices and sound clips are as loud here as on air.
    this.seats = this.audioContext.createGain();
    this.seats.gain.value = Math.SQRT2;
    this.seats.connect(this.monitor);
    this.programBus.connectParticipant(this.clipBus, 'clips');
  }

  /**
   * The one stream every other person receives from me. Its track never changes,
   * so switching microphones or muting needs no renegotiation.
   * @returns {MediaStream}
   */
  getSendStream() {
    return this.send.stream;
  }

  /**
   * Connect (or replace) my microphone.
   * @param {string} peerId
   * @param {MediaStream} micStream
   */
  setLocalMic(peerId, micStream) {
    if (this.local) {
      this._replaceSource(this.local, micStream);
      return;
    }
    const nodes = this._createStrip(micStream);
    nodes.gate.connect(this.send);
    this.programBus.connectParticipant(nodes.compressor, peerId);
    this.local = { peerId, ...nodes };
  }

  /** Connect someone, or reconnect them: their fader, mute and recording carry on. */
  addParticipant(peerId, mediaStream) {
    const existing = this.participantNodes.get(peerId);
    if (existing) {
      this._replaceSource(existing, mediaStream);
      this._keepAlive(existing);
      return;
    }

    this._keepAlive(this._seat(peerId, mediaStream));
  }

  /** An AI voice: no connection and no microphone, only clips. See playVoice(). */
  addVoice(peerId) {
    if (!this.participantNodes.has(peerId)) this._seat(peerId, null);
  }

  /**
   * Say one sentence from the AI's seat.
   * @param {string} peerId
   * @param {AudioBuffer} buffer
   * @returns {AudioBufferSourceNode|null} null when that seat is empty
   */
  playVoice(peerId, buffer) {
    const nodes = this.participantNodes.get(peerId);
    if (!nodes) return null;
    const clip = this.audioContext.createBufferSource();
    clip.buffer = buffer;
    clip.connect(nodes.source);
    clip.start();
    return clip;
  }

  /**
   * Hear someone from where they sit. Only my headphones: the show itself stays centred.
   * @param {string} peerId
   * @param {number} pan - -1 left to 1 right
   */
  setSeat(peerId, pan) {
    const seat = this.participantNodes.get(peerId)?.seat;
    if (seat) this._ramp(seat.pan, pan);
  }

  _seat(peerId, mediaStream) {
    const nodes = this._createStrip(mediaStream);
    nodes.seat = this.audioContext.createStereoPanner();
    nodes.seat.channelCount = 1; // one place at the table, whatever the microphone sends
    nodes.seat.channelCountMode = 'explicit';
    this.programBus.connectParticipant(nodes.compressor, peerId);
    nodes.compressor.connect(nodes.seat);
    nodes.seat.connect(this.seats);
    this.participantNodes.set(peerId, nodes);
    this.dispatchEvent(new CustomEvent('participant-added', { detail: { peerId } }));
    return nodes;
  }

  removeParticipant(peerId) {
    const nodes = this.participantNodes.get(peerId);
    if (!nodes) return;
    this.participantNodes.delete(peerId);
    this.programBus.disconnectParticipant(nodes.compressor, peerId);
    this._destroyStrip(nodes);
    this.dispatchEvent(new CustomEvent('participant-removed', { detail: { peerId } }));
  }

  setMuted(peerId, muted) {
    const nodes = this._nodesFor(peerId);
    if (nodes) this._ramp(nodes.gate.gain, muted ? 0 : 1);
  }

  /**
   * @param {string} peerId
   * @param {number} value - 0..2, where 1 leaves the level alone
   */
  setParticipantGain(peerId, value) {
    const nodes = this._nodesFor(peerId);
    if (nodes) this._ramp(nodes.gain.gain, Math.max(0, Math.min(MAX_GAIN, value)));
  }

  /** The isolated track: after mute, before the fader. */
  getRecordingStream(peerId) {
    return this._nodesFor(peerId)?.recording.stream || null;
  }

  getProgramBus() {
    return this.programBus;
  }

  /**
   * Play a decoded sound clip to everyone.
   * @param {AudioBuffer} buffer
   * @returns {AudioBufferSourceNode}
   */
  playClip(buffer) {
    const clip = this.audioContext.createBufferSource();
    clip.buffer = buffer;
    clip.connect(this.clipBus);
    clip.start();
    return clip;
  }

  /**
   * Current loudness of everyone.
   * @returns {Map<string, { level: number, peak: number }>} 0..1; 'program' is the mix
   */
  readLevels() {
    const levels = new Map();
    if (this.local) levels.set(this.local.peerId, this._measure(this.local.analyser));
    for (const [peerId, nodes] of this.participantNodes) {
      levels.set(peerId, this._measure(nodes.analyser));
    }
    levels.set('program', this._measure(this.programBus.getAnalyser()));
    return levels;
  }

  clearAll() {
    for (const peerId of [...this.participantNodes.keys()]) this.removeParticipant(peerId);
    if (this.local) {
      this.programBus.disconnectParticipant(this.local.compressor, this.local.peerId);
      this._destroyStrip(this.local);
      this.local = null;
    }
  }

  _nodesFor(peerId) {
    return this.local?.peerId === peerId ? this.local : this.participantNodes.get(peerId);
  }

  _createStrip(mediaStream) {
    const ctx = this.audioContext;
    const source = mediaStream ? ctx.createMediaStreamSource(mediaStream) : ctx.createGain();
    const gate = ctx.createGain();
    const gain = ctx.createGain();
    const recording = ctx.createMediaStreamDestination();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -24;
    compressor.knee.value = 30;
    compressor.ratio.value = 12;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.25;

    source.connect(gate);
    gate.connect(recording);
    gate.connect(gain);
    gain.connect(analyser);
    analyser.connect(compressor);
    return { source, gate, gain, recording, analyser, compressor, mediaStream };
  }

  _replaceSource(nodes, mediaStream) {
    nodes.source.disconnect();
    nodes.source = this.audioContext.createMediaStreamSource(mediaStream);
    nodes.source.connect(nodes.gate);
    nodes.mediaStream = mediaStream;
  }

  /**
   * Chromium only pulls audio from a remote WebRTC stream while a media element
   * is attached to it. This element is permanently muted.
   */
  _keepAlive(nodes) {
    nodes.keepAlive = nodes.keepAlive || new Audio();
    nodes.keepAlive.muted = true;
    nodes.keepAlive.srcObject = nodes.mediaStream;
    nodes.keepAlive.play().catch(() => {});
  }

  _destroyStrip(nodes) {
    for (const key of ['source', 'gate', 'gain', 'analyser', 'compressor', 'seat']) nodes[key]?.disconnect();
    if (nodes.keepAlive) {
      nodes.keepAlive.pause();
      nodes.keepAlive.srcObject = null;
    }
  }

  _ramp(param, value) {
    const now = this.audioContext.currentTime;
    // Not every browser says where a ramp is now, so work it out
    const { from, to, at } = this._ramps.get(param) || { from: param.value, to: param.value, at: -Infinity };
    const current = to + (from - to) * Math.max(0, 1 - (now - at) / RAMP_SECONDS);
    this._ramps.set(param, { from: current, to: value, at: now });
    param.cancelScheduledValues(now);
    param.setValueAtTime(current, now);
    param.linearRampToValueAtTime(value, now + RAMP_SECONDS);
  }

  _measure(analyser) {
    if (!analyser._samples) analyser._samples = new Float32Array(analyser.fftSize);
    const samples = analyser._samples;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    let peak = 0;
    for (const sample of samples) {
      sum += sample * sample;
      const size = Math.abs(sample);
      if (size > peak) peak = size;
    }
    return { level: Math.min(1, Math.sqrt(sum / samples.length)), peak: Math.min(1, peak) };
  }
}
