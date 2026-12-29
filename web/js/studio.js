/**
 * studio.js
 * The studio, without any interface.
 *
 * Holds the state the interface draws and the actions its buttons call. See
 * docs/STUDIO-CONTRACT.md for both. Nothing outside this file (and the audio and
 * network modules it uses) touches WebRTC, Web Audio or the WebSocket.
 */

import { audioContextManager } from './audio-context-manager.js';
import { AudioGraph } from './audio-graph.js';
import { Broadcaster } from './broadcaster.js';
import { ConnectionManager } from './connection-manager.js';
import { Crew } from './crew.js';
import { RecordingManager } from './recording-manager.js';
import { RTCManager } from './rtc-manager.js';
import { Seating } from './seating.js';
import { deleteShow, loadShows, saveShow } from './shows.js';
import { SignalingClient } from './signaling-client.js';
import { TableVoice } from './table-voice.js';
import { TakeRecorder } from './take-recorder.js';

const LEVEL_INTERVAL_MS = 50;
const CREW_INTERVAL_MS = 250;
const SNAPSHOT_INTERVAL_MS = 1000;
const LINK_INTERVAL_MS = 2000;
const TAKES_POLL_MS = 3000;
const JOIN_RETRY_MS = 4000;
const REPLY_TIMEOUT_MS = 10000;
const POOR_ROUND_TRIP_S = 0.4;
const POOR_LOSS = 0.05;
const MAX_CLIP_BYTES = 25 * 1024 * 1024;
const MAX_CUES = 20;
const HANDOVER_MS = 1500;
const HOST_RETURN_MS = 60000;
const SESSION_KEY = 'openstudio-session';

const MIC_ERRORS = {
  NotAllowedError: 'Your browser is blocking the microphone. Allow it from the address bar, then try again.',
  NotFoundError: 'No microphone found. Plug one in, then try again.',
  NotReadableError: 'Another app is using your microphone. Close it, then try again.',
  OverconstrainedError: 'That microphone is no longer available. Choose another one.'
};

export class Studio extends EventTarget {
  constructor() {
    super();
    const link = parseRoomLink(location.hash);
    const session = loadSession(link.roomId);

    this.state = {
      server: 'connecting',
      phase: 'lobby',
      joiningExisting: Boolean(link.roomId),
      returningAs: session?.role || null,
      error: null,
      me: { peerId: session?.peerId || crypto.randomUUID(), name: session?.name || '', role: 'guest', muted: false },
      room: null,
      people: [],
      waiting: [],
      onAir: { status: 'off', since: null, listeners: null, message: null },
      recording: { status: 'off', since: null, tracks: [] },
      onStation: false, // this show is on the station's own address
      upload: null, // { sent, total, done } bytes of my own recordings
      carts: [],
      cues: [],
      voice: null, // the AI voice at the table: { peerId, name, status, asked, text }
      producer: null, // what the producer noted, for hosts and co-hosts
      questions: [], // from listeners: { id, at, name, text }
      direction: null, // what I just told the studio to do: { id, text, undo }
      mics: [],
      micId: null,
      pastShows: pastShows()
    };

    this._link = link;
    this._changeQueued = false;
    this._micStream = null;
    this._clips = new Map(); // id -> { buffer, source }
    this._linkStats = new Map(); // peerId -> { lost, received }
    this._timers = [];
    this._lastSnapshotAt = 0;
    this._blobs = null;
    this._retryJoin = null;
    this._show = null; // { roomId, token } of the latest show, for its recordings
    // What I had running, so that a reload brings back that and nothing more
    this._running = { onAir: session?.onAir === true, recording: session?.recording === true };
    this._unannounced = false; // I expect a green room and have not been in one

    this.signaling = new SignalingClient(this.state.me.peerId);
    this.signaling.roomToken = session?.token || null;
    this.rtc = new RTCManager(this.state.me.peerId);
    this.audio = new AudioGraph();
    this.seating = new Seating();
    this.voice = new TableVoice({
      fetchClip: (url) => this._fetchClip(url),
      decode: (bytes) => audioContextManager.getContext().decodeAudioData(bytes),
      play: (peerId, buffer) => this.audio.playVoice(peerId, buffer),
      onChange: (change) => this.state.voice && this._update({ voice: { ...this.state.voice, ...change } })
    });
    this.recorder = new RecordingManager();
    this.takes = new TakeRecorder();
    this.takes.addEventListener('progress', () => this._update({ upload: this.takes.summary() }));
    this.takes.resume().catch(error => console.error('[Takes] Could not look for unsent recordings:', error));
    this.crew = new Crew();
    this.broadcaster = new Broadcaster(this.signaling);

    // These run before ConnectionManager's own listeners, so the relay servers
    // are known before it opens the first connection.
    this._listenToServer();
    this.connections = new ConnectionManager(this.state.me.peerId, this.signaling, this.rtc);
    this._listenToPeople();

    navigator.mediaDevices?.addEventListener('devicechange', () => this._refreshMics());
    this._refreshMics();
    // A duplicated tab gets a copy of our session. Only one of them can be us.
    (session ? holdIdentity(session.peerId) : Promise.resolve(true)).then((mine) => {
      if (mine) return this.signaling.connect();
      clearSession();
      location.reload();
    });
  }

  // ---------------------------------------------------------------- actions
  // All async, so the interface handles every failure the same way.

  /** Host: open the microphone, make a room, go on air and start recording. */
  async start({ name }) {
    await this._enter(name, () => this.signaling.enterRoom({ roomId: null, role: 'host', name: this.state.me.name }));
    // The studio is open even if one of these fails; each reports its own trouble.
    await Promise.allSettled([this.goOnAir(), this.startRecording()]);
  }

  /** Guest: open the microphone and ask to join the room in the address. */
  async join({ name }) {
    const wasHost = this.state.returningAs === 'host';
    const { onAir, recording } = this._running;
    this._unannounced = !this.state.returningAs;
    await this._enter(name, () => this._askToJoin());
    if (wasHost && this.state.me.role === 'host') {
      await Promise.allSettled([onAir && this.goOnAir(), recording && this.startRecording()]);
    }
  }

  async leave() {
    if (this.state.phase === 'lobby' || this.state.phase === 'ended') return;
    const wasHost = this.state.me.role === 'host';
    const { since } = this.state.recording;
    await this.stopRecording();
    await this.takes.stop();
    this.broadcaster.stop();
    this.signaling.send({ type: wasHost ? 'end-show' : 'leave' });
    this._close(since);
  }

  async toggleMute() {
    const { me } = this.state;
    const self = this._person(me.peerId);
    if (self?.mutedBy === 'producer') {
      if (me.staysMuted) throw new Error('The host has muted you. Ask them to unmute you.');
      // The host may open this microphone again. Its owner can still say no.
      me.staysMuted = true;
      this.signaling.sendMute(me.peerId, true, 'self');
      this._changed();
      return;
    }
    this._applyMute(me.peerId, !me.muted, 'self');
    // In the green room nobody hears us yet; _entered() tells the station later.
    if (this.state.phase === 'studio') this.signaling.sendMute(me.peerId, me.muted, 'self');
  }

  async setPersonMuted(peerId, muted) {
    if (peerId === this.state.me.peerId) {
      if (muted !== this.state.me.muted) await this.toggleMute();
      return;
    }
    this._requireProducer();
    if (!muted && this._person(peerId)?.mutedBy === 'self') {
      throw new Error('They muted themselves, so only they can turn their microphone back on.');
    }
    this._applyMute(peerId, muted, 'producer');
    this.signaling.sendMute(peerId, muted, 'producer');
  }

  async setPersonGain(peerId, percent) {
    this._requireProducer();
    const gain = Math.round(Math.max(0, Math.min(200, percent)));
    this._applyGain(peerId, gain);
    this.signaling.send({ type: 'set-gain', peerId, gain });
  }

  async admit(peerId) {
    this.signaling.send({ type: 'admit-guest', peerId });
  }

  async decline(peerId) {
    this.signaling.send({ type: 'decline-guest', peerId });
  }

  async removePerson(peerId) {
    this._requireProducer();
    this.signaling.send({ type: 'remove-person', peerId });
  }

  async goOnAir() {
    this._requireProducer();
    this._remember({ onAir: true });
    this._update({ onAir: { ...this.state.onAir, status: 'starting', message: null } });
    try {
      await this.broadcaster.start(this.audio.getProgramBus().getMediaStream());
    } catch (error) {
      this._update({ onAir: { status: 'error', since: null, listeners: null, message: error.message } });
      throw error;
    }
  }

  async goOffAir() {
    this._requireProducer();
    this._remember({ onAir: false });
    this.broadcaster.stop();
    this._update({ onAir: { status: 'off', since: null, listeners: null, message: null } });
  }

  async startRecording() {
    this._requireProducer();
    if (this.recorder.isRecording) return;
    const streams = new Map();
    for (const { peerId } of this.state.people) {
      const stream = this.audio.getRecordingStream(peerId);
      if (stream) streams.set(peerId, stream);
    }
    this._trackNames = new Map(this.state.people.map(p => [p.peerId, p.name]));
    this.recorder.startAll(streams, this.audio.getProgramBus().getMediaStream());
    this._update({ recording: { status: 'recording', since: Date.now(), tracks: [] } });
    this._recordTake('mix');
    this._announceRecording();
    this._remember({ recording: true });
  }

  async stopRecording() {
    if (!this.recorder.isRecording) return;
    this._remember({ recording: false });
    const { program, tracks } = await this.recorder.stopAll();
    this._blobs = new Map();
    const list = [];
    if (program?.size) {
      this._blobs.set('mix', program);
      list.push({ id: 'mix', name: 'Full show', size: program.size, quality: 'mix' });
    }
    for (const [peerId, blob] of tracks) {
      if (!blob.size) continue;
      this._blobs.set(peerId, blob);
      const ai = peerId.startsWith('ai-'); // made by the station, so nothing better will come
      const quality = ai || peerId === this.state.me.peerId ? 'original' : 'network';
      list.push({ id: peerId, ai, name: this._trackNames.get(peerId) || 'Guest', size: blob.size, quality });
    }
    this._update({ recording: { status: list.length ? 'ready' : 'off', since: null, tracks: list } });
    this.signaling.send({ type: 'recording-state', recording: false });
    await this.takes.stop();
    this._collectOriginals();
  }

  async downloadRecording(trackId) {
    if (!this._blobs) throw new Error('There is no recording to download yet.');
    const stamp = new Date().toISOString().slice(0, 10);
    if (trackId === 'all') {
      // Even a recording cut short by a crash beats what came over the network.
      if (this._onStation && this.state.recording.tracks.every(track => track.id === 'mix' || this._onStation.has(track.id))) {
        const zip = await this._fetchTake('tracks.zip').catch(() => null);
        if (zip) {
          this.recorder.downloadTrack(zip, `openstudio-${stamp}.zip`);
          return;
        }
      }
      if (!this._blobs.size) throw new Error('The recordings could not be fetched. Try again in a moment.');
      const tracks = new Map(this._blobs);
      tracks.delete('mix');
      this.recorder.downloadAll({ program: this._blobs.get('mix'), tracks }, this._trackNames);
      return;
    }
    const track = this.state.recording.tracks.find(t => t.id === trackId);
    if (!track) throw new Error('That recording is no longer available.');
    const fileName = track.name.replace(/[^\p{L}\p{N}_-]+/gu, '-');
    const original = this._originals?.get(trackId);
    if (original && (track.quality === 'original' || !this._blobs.has(trackId)) && !this._isMine(trackId)) {
      const extension = original.mimeType === 'audio/mp4' ? 'm4a' : 'webm';
      this.recorder.downloadTrack(await this._fetchTake(original.takeId), `${fileName}.${extension}`);
      return;
    }
    if (!this._blobs.has(trackId)) throw new Error('This one was recorded in several parts. They are all in “Download everything”.');
    this.recorder.downloadTrack(this._blobs.get(trackId), `${fileName}.${this.recorder.getFileExtension()}`);
  }

  /** Host, in the lobby: back to the recordings of an earlier show. */
  async openPastShow(id) {
    if (this.state.phase !== 'lobby' && this.state.phase !== 'ended') throw new Error('End this show first.');
    const show = loadShows().find(({ roomId }) => roomId === id);
    if (!show) throw new Error('The recordings of that show are no longer kept.');
    const response = await fetch(`/api/takes/${show.roomId}`, { headers: { Authorization: `Bearer ${show.token}` } });
    if (!response.ok) throw new Error('The recordings of that show could not be fetched. Try again in a moment.');
    const { takes } = await response.json();
    const people = new Map();
    for (const take of takes.filter(({ size }) => size)) {
      const trackId = take.kind === 'mix' ? 'mix' : take.peerId;
      people.set(trackId, [...(people.get(trackId) || []), take]);
    }
    if (!people.size) throw new Error('That show has no recordings.');

    this._show = show;
    this._blobs = new Map();
    this._onStation = new Set(people.keys());
    this._originals = new Map([...people].filter(([, list]) => list.length === 1).map(([trackId, [take]]) => [trackId, take]));
    this._update({
      phase: 'ended',
      error: null,
      endedAfterMs: null,
      me: { ...this.state.me, role: 'host' },
      recording: {
        status: 'ready',
        since: null,
        tracks: [...people].map(([trackId, list]) => ({
          id: trackId,
          ai: list[0].role === 'ai' || trackId.startsWith('ai-'),
          name: trackId === 'mix' ? 'Full show' : list[0].name,
          size: list.reduce((sum, { size }) => sum + size, 0),
          quality: list.length > 1 ? 'zip' : trackId === 'mix' ? 'mix' : 'original'
        })).sort((a, b) => (b.id === 'mix') - (a.id === 'mix'))
      }
    });
  }

  /** Host, after the show: turn it into an episode and open the editor. */
  async editEpisode() {
    if (!this._show) throw new Error('There is no show to edit yet.');
    if (this.state.upload && !this.state.upload.done) {
      throw new Error('Your recording is still being saved. Try again in a moment.');
    }
    const response = await fetch('/api/episodes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${this._show.token}` }
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'The episode could not be made. Try again in a moment.');
    location.assign(`/edit.html?id=${body.id}#token=${body.token}`);
  }

  /** Host, after the show: delete its recordings and its unpublished episodes, for everyone. */
  async deleteShow() {
    const show = this._show;
    if (!show || this.state.phase !== 'ended' || this.state.me.role !== 'host') throw new Error('There is no show to delete.');
    await deleteShow(show);
    clearTimeout(this._collecting);
    this._show = null;
    this._blobs = null;
    this._originals = null;
    this._onStation = null;
    this._update({ recording: { status: 'off', since: null, tracks: [] }, pastShows: pastShows() });
  }

  /** Host, in the lobby: the same for a show in the list, also when it has no recordings to open. */
  async deletePastShow(id) {
    const show = loadShows().find(({ roomId }) => roomId === id);
    if (show) await deleteShow(show); // otherwise another tab has done it
    this._update({ pastShows: pastShows() });
  }

  /** Record in this browser: my own microphone, or as host the finished mix. */
  async _recordTake(kind) {
    const stream = kind === 'mix'
      ? this.audio.getProgramBus().getMediaStream()
      : this.audio.getRecordingStream(this.state.me.peerId);
    if (!stream || !this._show) return;
    await this.takes.start(stream, { ...this._show, name: this.state.me.name, kind });
  }

  /** Recorded in this tab, so there is nothing to fetch. */
  _isMine(trackId) {
    return trackId === this._show.peerId && this._blobs.has(trackId);
  }

  async _fetchTake(item) {
    const { roomId, token } = this._show;
    const response = await fetch(`/api/takes/${roomId}/${item}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error('That recording could not be fetched. Try again in a moment.');
    return response.blob();
  }

  /**
   * What I recorded of my guests went through the network. As their own
   * recordings arrive at the station, swap those in.
   */
  async _collectOriginals() {
    const show = this._show;
    clearTimeout(this._collecting);
    try {
      const response = await fetch(`/api/takes/${show.roomId}`, { headers: { Authorization: `Bearer ${show.token}` } });
      if (response.ok) {
        const { takes } = await response.json();
        // Someone who reloaded has several takes: the zip has them all, lined
        // up. A single download only replaces a track it covers completely.
        const voices = new Map();
        for (const take of takes) {
          if (take.kind === 'voice' && (take.size || !take.complete)) voices.set(take.peerId, [...(voices.get(take.peerId) || []), take]);
        }
        this._onStation = new Set(voices.keys());
        this._originals = new Map([...voices]
          .filter(([, list]) => list.length === 1 && list[0].complete)
          .map(([peerId, [take]]) => [peerId, take]));
        const tracks = this.state.recording.tracks.map((track) => {
          const own = voices.get(track.id);
          if (track.quality !== 'network' || !own?.every(take => take.complete)) return track;
          const [single] = own;
          return own.length === 1 ? { ...track, quality: 'original', size: single.size } : { ...track, quality: 'zip' };
        });
        if (this._show === show && this.state.recording.status === 'ready') {
          this._update({ recording: { ...this.state.recording, tracks } });
        }
      }
    } catch { /* offline: try again below */ }
    if (this._show === show && this.state.recording.tracks.some(track => track.quality === 'network')) {
      this._collecting = setTimeout(() => this._collectOriginals(), TAKES_POLL_MS);
    }
  }

  /** @returns {Promise<string>} a link that opens the studio as 'guest' or 'ops' */
  async inviteLink(role) {
    if (!this.state.room) throw new Error('Open the studio first.');
    const base = `${location.origin}${location.pathname}#${this.state.room.id}`;
    if (role === 'guest') return base;
    const reply = this._reply('invite-token');
    this.signaling.requestInviteToken(role);
    const { inviteToken } = await reply;
    return `${base}?token=${inviteToken}`;
  }

  /**
   * Host: put this show on the station's permanent address, listen.html without
   * a room, where the regular audience is. Needs the station key once.
   */
  async claimStation({ title, stationKey = loadStationKey() }) {
    this._requireProducer();
    if (!stationKey) throw Object.assign(new Error('Enter your station key.'), { code: 'station' });
    const reply = this._reply('station-claimed', 'station');
    this.signaling.send({ type: 'claim-station', title, stationKey });
    await reply;
    saveStationKey(stationKey);
    this._stationTitle = title;
    this._update({ onStation: true });
  }

  // ------------------------------------------------- the AI voice and producer

  /** Give an AI voice a seat. It hears the show and answers when someone says its name. */
  async seatVoice({ name, voice, about = '' }) {
    this._requireProducer();
    const seated = this._reply('voice-state', 'voice');
    this.signaling.send({ type: 'seat-voice', name, voice, about });
    await seated;
  }

  /** The message was read. */
  clearError() {
    this._update({ error: null });
  }

  async unseatVoice() {
    this._requireProducer();
    this.signaling.send({ type: 'unseat-voice' });
  }

  /** Let it speak now: about what was just said, or to answer a typed question. */
  async askVoice(text = '') {
    this._requireProducer();
    this.signaling.send({ type: 'ask-voice', ...(text.trim() && { text: text.trim() }) });
  }

  async hushVoice() {
    this._requireProducer();
    this.voice.stop();
    this.signaling.send({ type: 'hush-voice' });
  }

  /** Take a thread or a question off the producer's list. */
  async producerDone(id) {
    this._requireProducer();
    const { producer } = this.state;
    if (!producer) return;
    this._update({
      producer: {
        ...producer,
        threads: producer.threads.filter((thread) => thread.id !== id),
        question: producer.question?.id === id ? null : producer.question
      }
    });
    this.signaling.send({ type: 'producer-done', id });
  }

  /** A listener's question was answered, or is not wanted. */
  async questionDone(id) {
    this._requireProducer();
    this._update({ questions: this.state.questions.filter((question) => question.id !== id) });
    this.signaling.send({ type: 'question-done', id });
  }

  /** I said "Studio, ..." on air. Do it, say so, and offer the way back. */
  async _direct({ action, peerId, name }) {
    const person = this.state.people.find((p) => p.peerId === peerId);
    const gain = person?.gain ?? 100;
    const change = (by) => this.setPersonGain(peerId, gain + by);
    const back = () => this.setPersonGain(peerId, gain);
    const [text, act, undo] = {
      admit: [`Bringing ${name} in`, () => this.admit(peerId), null],
      mute: [`Muted ${name}`, () => this.setPersonMuted(peerId, true), () => this.setPersonMuted(peerId, false)],
      unmute: [`${name} is on`, () => this.setPersonMuted(peerId, false), () => this.setPersonMuted(peerId, true)],
      louder: [`Turned ${name} up`, () => change(20), back],
      softer: [`Turned ${name} down`, () => change(-20), back],
      hush: ['Hushed', () => this.hushVoice(), null]
    }[action] || [];
    if (!act) return;
    try {
      await act();
    } catch (error) {
      this._update({ direction: { id: crypto.randomUUID(), text: error.message, undo: null } });
      return;
    }
    this._update({ direction: { id: crypto.randomUUID(), text, undo } });
  }

  async _fetchClip(url) {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${this._show.token}` } });
    if (!response.ok) throw new Error(`the station answered ${response.status}`);
    return response.arrayBuffer();
  }

  /** The AI voice comes, goes, or is already here when we enter. */
  _seatVoices(people) {
    const ai = people.find(({ role }) => role === 'ai');
    if (!ai) {
      if (!this.state.voice) return;
      this.voice.stop();
      this.state.voice = null;
      return;
    }
    this.audio.addVoice(ai.peerId);
    if (this.state.voice?.peerId !== ai.peerId) {
      this.state.voice = { peerId: ai.peerId, name: ai.name, status: 'listening', asked: null, text: null };
    }
  }

  /** @returns {Promise<{ url: string, token: string }>} access for an outside agent */
  async crewAccess() {
    this._requireProducer();
    const reply = this._reply('crew-token');
    this.signaling.send({ type: 'request-crew-token' });
    const { crewToken, roomId } = await reply;
    return { url: `${location.origin}/api/crew/${roomId}`, token: crewToken };
  }

  async addCart(file) {
    if (file.size > MAX_CLIP_BYTES) throw new Error('That sound is too big. Keep clips under 25 MB.');
    let buffer;
    try {
      buffer = await audioContextManager.getContext().decodeAudioData(await file.arrayBuffer());
    } catch {
      throw new Error('That file is not a sound this browser can play. Try an MP3 or WAV.');
    }
    const id = crypto.randomUUID();
    this._clips.set(id, { buffer, source: null });
    const name = file.name.replace(/\.[^.]+$/, '');
    this._update({ carts: [...this.state.carts, { id, name, duration: buffer.duration, playing: false }] });
  }

  async playCart(id) {
    const clip = this._clips.get(id);
    if (!clip) return;
    this.stopCart(id);
    const source = this.audio.playClip(clip.buffer);
    clip.source = source;
    source.addEventListener('ended', () => {
      if (clip.source !== source) return;
      clip.source = null;
      this._setCart(id, false);
    });
    this._setCart(id, true);
  }

  async stopCart(id) {
    const clip = this._clips.get(id);
    if (!clip?.source) return;
    const { source } = clip;
    clip.source = null;
    source.stop();
    this._setCart(id, false);
  }

  async dismissCue(id) {
    this._finishCue(id, 'dismissed');
  }

  /** Take a cue away and let the agent who sent it know what became of it. */
  _finishCue(id, result) {
    if (!this.state.cues.some(cue => cue.id === id)) return;
    this._update({ cues: this.state.cues.filter(cue => cue.id !== id) });
    this.signaling.send({ type: 'crew-cue-result', id, result });
  }

  async actOnCue(id) {
    const action = this.state.cues.find(cue => cue.id === id)?.action;
    if (!action) return;
    const { peerId, gain } = action.args || {};
    switch (action.type) {
      case 'mute': await this.setPersonMuted(peerId, true); break;
      case 'unmute': await this.setPersonMuted(peerId, false); break;
      case 'gain': await this.setPersonGain(peerId, gain); break;
      case 'admit': await this.admit(peerId); break;
      case 'goOnAir': await this.goOnAir(); break;
    }
    this._finishCue(id, 'done');
  }

  async setMic(deviceId) {
    this.state.micId = deviceId;
    if (this._micStream) await this._openMic();
    this._changed();
  }

  // ------------------------------------------------------ entering and leaving

  async _enter(name, enterRoom) {
    if (this.state.phase !== 'lobby' && this.state.phase !== 'ended') return;
    if (this.state.server !== 'ready') throw new Error('Still connecting to your studio. Try again in a moment.');
    this.state.me.name = name.trim().slice(0, 40) || (this.state.joiningExisting ? 'Guest' : 'Host');
    this._blobs = null;
    this._update({ phase: 'joining', error: null, cues: [], recording: { status: 'off', since: null, tracks: [] } });

    try {
      audioContextManager.initialize();
      await audioContextManager.resume();
      if (!this.audio.programBus) this.audio.initialize();
      await this._openMic();
      await audioContextManager.resume(); // Safari suspends audio during the permission prompt
      this.rtc.localStream = this.audio.getSendStream();
      const entered = this._enteredRoom();
      enterRoom();
      await entered;
    } catch (error) {
      this._timers.forEach(clearInterval);
      this._timers = [];
      this._closeMic();
      this._update({ phase: 'lobby', error: { code: error.code || error.name, message: error.message } });
      throw error;
    }
  }

  /** Settles once we are in the studio, or are told we cannot be. */
  _enteredRoom() {
    return new Promise((resolve, reject) => {
      this._entering = {
        resolve: () => { this._entering = null; clearTimeout(this._retryJoin); resolve(); },
        reject: (code, message) => {
          this._entering = null;
          clearTimeout(this._retryJoin);
          reject(Object.assign(new Error(message), { code }));
        }
      };
    });
  }

  _askToJoin() {
    this.signaling.enterRoom({
      roomId: this._link.roomId,
      role: 'guest',
      name: this.state.me.name,
      inviteToken: this._link.inviteToken
    });
  }

  async _openMic() {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(this.state.micId && { deviceId: { exact: this.state.micId } })
        }
      });
    } catch (error) {
      const message = MIC_ERRORS[error.name] || 'Your microphone could not be opened. Try again.';
      throw Object.assign(new Error(message), { code: error.name });
    }
    const previous = this._micStream;
    this._micStream = stream;
    this.audio.setLocalMic(this.state.me.peerId, stream);
    previous?.getTracks().forEach(track => track.stop());

    const [track] = stream.getAudioTracks();
    this.state.micId = track.getSettings().deviceId || this.state.micId;
    track.addEventListener('ended', () => {
      if (this._micStream !== stream) return;
      this._update({ error: { code: 'mic-lost', message: 'Your microphone was unplugged. Choose another one.' } });
    });
    if (!this._timers.length) this._startTimers(); // the mic meter works while you wait
    await this._refreshMics(); // names are only available once permission is given
  }

  _closeMic() {
    this._micStream?.getTracks().forEach(track => track.stop());
    this._micStream = null;
  }

  async _refreshMics() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices
      .filter(d => d.kind === 'audioinput' && d.deviceId)
      .map((d, i) => ({ deviceId: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
    this._update({ mics });
  }

  _entered({ roomId, role, participants, waiting = [], onAir, recordingSince, onStation = false, token, resumed }) {
    const { me } = this.state;
    me.role = role;
    // The AI voice may have our name already, and then the station gave us another
    me.name = participants.find((p) => p.peerId === me.peerId)?.name || me.name;
    this._link.roomId = roomId;
    if (this.state.phase === 'studio' && !resumed) {
      // We were away for too long, or the station restarted, and everyone has
      // dropped their side of the connection to us. Build them all again.
      this.connections.closeAll();
    }
    this._show = { roomId, token, peerId: me.peerId };
    this._session = { roomId, peerId: me.peerId, token, name: me.name, role };
    this._remember();
    holdIdentity(me.peerId);
    if (role === 'host') saveShow({ roomId, token, peerId: me.peerId, startedAt: Date.now() });
    history.replaceState(null, '', `#${roomId}`);

    const known = new Map(this.state.people.map(p => [p.peerId, p]));
    const people = participants.map(p => ({
      ...this._newPerson(p),
      link: p.peerId === me.peerId || p.role === 'ai' ? 'good' : known.get(p.peerId)?.link || 'connecting'
    }));
    // The station may not know we are muted: we did it in the green room, or it
    // restarted. Never open a microphone its owner believes is closed.
    const self = people.find(p => p.isSelf);
    const letBackIn = resumed && known.get(me.peerId)?.mutedBy === 'producer' && !me.staysMuted;
    // The page promised a green room. Nobody goes straight from there to being heard.
    const surprised = this._unannounced && this.state.phase === 'joining';
    this._unannounced = false;
    if (surprised) me.muted = true;
    const stayMuted = Boolean(self && me.muted && !self.muted && !letBackIn);
    if (stayMuted) Object.assign(self, { muted: true, mutedBy: 'self' });
    for (const peerId of known.keys()) {
      if (!people.some(p => p.peerId === peerId)) this._forget(peerId);
    }
    this._update({
      phase: 'studio',
      joiningExisting: true,
      returningAs: null,
      error: null,
      onStation,
      room: { id: roomId, listenUrl: `${location.origin}/listen.html?room=${roomId}` },
      people,
      waiting: waiting.map(({ peerId, name, since }) => ({ peerId, name: name || 'Guest', since }))
    });
    this._seatVoices(people);
    const { voice } = this.state;
    if (voice) this.audio.setSeat(voice.peerId, this.seating.panOf(voice.peerId));
    for (const person of people) {
      this._applyMute(person.peerId, person.muted, person.mutedBy);
      this._applyGain(person.peerId, person.gain);
    }
    if (stayMuted) this.signaling.sendMute(me.peerId, true, 'self');
    if (!onStation && this._stationTitle !== undefined) { // the station restarted
      this.claimStation({ title: this._stationTitle }).catch(error => this._update({ error: { code: 'station', message: error.message } }));
    }
    if (this.broadcaster.active) this.broadcaster.restart();
    else this._setOnAir(onAir);
    if (this.recorder.isRecording) this._announceRecording();
    else if (recordingSince || !this.takes.active.size) this._followRecording(recordingSince);
    // else: the station restarted while the show was being recorded. Keep going,
    // and stop only if the host does not come back to it.
    else this._recordingLost = setTimeout(() => this._followRecording(null), HOST_RETURN_MS);
    this._entering?.resolve();
  }

  /** Keep what is running for a reload. Only this tab sees it. */
  _remember(change = {}) {
    Object.assign(this._running, change);
    if (this._session) saveSession({ ...this._session, ...this._running });
  }

  _announceRecording() {
    this.signaling.send({ type: 'recording-state', recording: true, since: this.state.recording.since });
  }

  /**
   * Someone running the show started or stopped recording. Every browser then
   * records its own microphone, which is what makes the final tracks clean.
   */
  _followRecording(since) {
    clearTimeout(this._recordingLost);
    const recordingMe = [...this.takes.active.values()].some(({ take }) => take.kind === 'voice');
    if (since && !recordingMe) {
      this._recordTake('voice').catch(error => console.error('[Takes] Could not record:', error));
    } else if (!since && recordingMe) {
      this.takes.stop();
    }
    if (this.recorder.isRecording) return; // I run the recording, so I know best
    if (since) {
      this._update({ recording: { status: 'recording', since, tracks: [] } });
    } else if (this.state.recording.status === 'recording') {
      this._update({ recording: { status: 'off', since: null, tracks: [] } });
    }
  }

  /** Go back to a quiet, disconnected page. Recordings stay downloadable. */
  _close(recordingSince = null, error = null) {
    this._timers.forEach(clearInterval);
    this._timers = [];
    clearTimeout(this._retryJoin);
    clearTimeout(this._recordingLost);
    for (const id of this._clips.keys()) this.stopCart(id);
    this.voice.stop();
    this.connections.closeAll();
    this.audio.clearAll();
    this._closeMic();
    this._linkStats.clear();
    this.crew = new Crew();
    this._session = null;
    clearSession();
    this._stationTitle = undefined;
    this.signaling.roomToken = null;
    if (this.state.me.role === 'host') {
      this._link = { roomId: null, inviteToken: null };
      history.replaceState(null, '', location.pathname + location.search);
    }
    const startedAt = recordingSince || this.state.onAir.since;
    this._update({
      phase: 'ended',
      onStation: false,
      joiningExisting: Boolean(this._link.roomId),
      error,
      endedAfterMs: startedAt ? Date.now() - startedAt : null,
      room: null,
      people: [],
      waiting: [],
      cues: [],
      voice: null,
      producer: null,
      questions: [],
      direction: null,
      recording: this.state.recording.status === 'ready'
        ? this.state.recording
        : { status: 'off', since: null, tracks: [] },
      me: { ...this.state.me, muted: false },
      onAir: { status: 'off', since: null, listeners: null, message: null }
    });
  }

  async _endedByServer(error) {
    if (this._entering) {
      this._entering.reject(error.code, error.message);
      return;
    }
    if (this.state.phase !== 'studio') return;
    const { since } = this.state.recording;
    await this.stopRecording();
    await this.takes.stop();
    this.broadcaster.stop();
    this._close(since, error);
  }

  // ------------------------------------------------------------------ server

  _listenToServer() {
    const on = (type, handler) => this.signaling.addEventListener(type, (event) => handler(event.detail || {}));

    on('registered', () => {
      this._update({ server: 'ready' });
      // The connection dropped mid-show: pick up where we left off.
      if (this.state.phase === 'studio') {
        this.signaling.enterRoom({ roomId: this.state.room.id, role: this.state.me.role, name: this.state.me.name });
      } else if (this.state.phase === 'waiting') {
        this._askToJoin();
      }
    });
    on('disconnected', () => this._update({ server: 'offline' }));

    const entered = (detail) => {
      if (detail.ice) this.rtc.setIceServers(detail.ice);
      this._entered(detail);
    };
    on('room-created', entered);
    on('room-joined', entered);
    on('waiting', () => this._update({ phase: 'waiting' }));
    on('declined', () => this._endedByServer({ code: 'declined', message: 'The host cannot bring you in right now.' }));
    on('removed', () => this._endedByServer({ code: 'removed', message: 'The host ended your time on the show.' }));
    on('show-ended', () => this._endedByServer({ code: 'show-ended', message: 'The host ended the show.' }));
    on('room-expired', () => this._endedByServer({ code: 'room-expired', message: 'This studio reached its time limit.' }));

    on('station-claimed', () => this._update({ onStation: true }));
    on('error', ({ code, message }) => {
      if (code === 'station' || (code === 'voice' && !this.state.voice)) return; // claimStation() and seatVoice() report these
      if (code === 'no-room' && this._entering) {
        // Early guests simply wait for the host to arrive.
        this._update({ phase: 'waiting' });
        this._retryJoin = setTimeout(() => this._askToJoin(), JOIN_RETRY_MS);
      } else if (code && this._entering) {
        this._entering.reject(code, message);
      } else if (code) {
        this._update({ error: { code, message } });
      }
    });

    on('peer-joined', (person) => {
      if (this._person(person.peerId)) return;
      const people = [...this.state.people, this._newPerson(person)];
      this._seatVoices(people);
      this._update({ people });
      this._applyMute(person.peerId, Boolean(person.muted), person.mutedBy || null);
      this._applyGain(person.peerId, person.gain ?? 100);
    });
    on('peer-left', ({ peerId }) => {
      this._forget(peerId);
      const people = this.state.people.filter(p => p.peerId !== peerId);
      this._seatVoices(people);
      this._update({ people });
    });

    on('guest-waiting', ({ peerId, name, since }) => {
      const others = this.state.waiting.filter(g => g.peerId !== peerId);
      this._update({ waiting: [...others, { peerId, name: name || 'Guest', since }] });
    });
    on('guest-gone', ({ peerId }) => this._update({
      waiting: this.state.waiting.filter(g => g.peerId !== peerId),
      cues: this.state.cues.filter(({ action }) => action?.type !== 'admit' || action.args?.peerId !== peerId)
    }));

    on('mute', ({ peerId, muted, authority, from }) => {
      if (from !== this.state.me.peerId) this._applyMute(peerId, muted, authority);
    });
    on('mix', ({ peerId, gain, from }) => {
      if (from !== this.state.me.peerId) this._applyGain(peerId, gain);
    });
    on('on-air', (onAir) => this._setOnAir(onAir));
    on('recording-state', ({ since }) => this._followRecording(since));
    on('crew-cue', ({ cue }) => this._addCues([cue]));

    on('voice-state', ({ peerId, status, asked = null }) => {
      const { voice } = this.state;
      if (voice?.peerId !== peerId) return;
      // It has finished sending, but we may still be playing.
      if (status === 'listening' && this.voice.answer) return;
      if (status !== 'speaking') this._update({ voice: { ...voice, status, asked } });
    });
    on('voice-clip', (clip) => {
      if (this.state.error?.code === 'voice') this.clearError(); // it works again
      this.voice.add(clip);
    });
    on('voice-stop', ({ id }) => this.voice.stop(id));
    on('questions', ({ questions }) => this._update({ questions }));
    on('direction', (direction) => this._direct(direction));
    on('producer-notes', ({ type, ...notes }) => this._update({ producer: notes }));
  }

  _setOnAir({ status, since, listeners }) {
    // Our own failure message outranks the server's "nothing is playing".
    if (status === 'off' && this.state.onAir.status === 'error') return;
    this._update({ onAir: { status, since, listeners, message: null } });
  }

  /** Wait for one reply from the server, or for an error with this code. */
  _reply(type, errorCode = null) {
    return new Promise((resolve, reject) => {
      const settle = (finish) => {
        clearTimeout(timer);
        this.signaling.removeEventListener(type, done);
        this.signaling.removeEventListener('error', failed);
        finish();
      };
      const done = ({ detail }) => settle(() => resolve(detail));
      const failed = ({ detail }) => {
        if (errorCode && detail?.code === errorCode) settle(() => reject(Object.assign(new Error(detail.message), { code: errorCode })));
      };
      const timer = setTimeout(() => settle(() => {
        reject(new Error('Your studio did not answer. Check your connection and try again.'));
      }), REPLY_TIMEOUT_MS);
      this.signaling.addEventListener(type, done);
      this.signaling.addEventListener('error', failed);
    });
  }

  // ------------------------------------------------------------------ people

  _listenToPeople() {
    this.connections.addEventListener('remote-stream', ({ detail: { remotePeerId, stream } }) => {
      this.audio.addParticipant(remotePeerId, stream);
      this.audio.setSeat(remotePeerId, this.seating.panOf(remotePeerId));
      const person = this._person(remotePeerId);
      if (person) {
        this._applyMute(remotePeerId, person.muted, person.mutedBy);
        this._applyGain(remotePeerId, person.gain);
      }
      if (this.recorder.isRecording && !this.recorder.recorders.has(remotePeerId)) {
        this._trackNames.set(remotePeerId, person?.name || 'Guest');
        this.recorder.startParticipantRecording(remotePeerId, this.audio.getRecordingStream(remotePeerId));
      }
    });

    this.connections.addEventListener('connection-state-changed', ({ detail: { remotePeerId, state } }) => {
      const person = this._person(remotePeerId);
      if (!person) return;
      const link = {
        connected: person.link === 'poor' ? 'poor' : 'good',
        disconnected: 'lost',
        failed: 'lost',
        'failed-permanent': 'lost'
      }[state.status] || 'connecting';
      if (link === person.link) return;
      person.link = link;
      this._changed();
    });
  }

  _newPerson({ peerId, name, role, muted = false, mutedBy = null, gain = 100 }) {
    const fallback = { host: 'Host', ops: 'Co-host', ai: 'AI' }[role] || 'Guest';
    return {
      peerId, name: name || fallback, role, isSelf: peerId === this.state.me.peerId,
      muted, mutedBy, gain, link: role === 'ai' ? 'good' : 'connecting'
    };
  }

  _person(peerId) {
    return this.state.people.find(p => p.peerId === peerId);
  }

  _forget(peerId) {
    this.audio.removeParticipant(peerId);
    this._linkStats.delete(peerId);
  }

  _requireProducer() {
    const { role } = this.state.me;
    if (role !== 'host' && role !== 'ops') throw new Error('Only the host can do that.');
  }

  _applyMute(peerId, muted, by) {
    this.audio.setMuted(peerId, muted);
    const person = this._person(peerId);
    if (person) {
      person.muted = muted;
      person.mutedBy = muted ? by : null;
    }
    const { me } = this.state;
    if (peerId === me.peerId) {
      me.muted = muted;
      me.staysMuted = muted && (by === 'self' || me.staysMuted);
    }
    this._changed();
  }

  _applyGain(peerId, gain) {
    this.audio.setParticipantGain(peerId, gain / 100);
    const person = this._person(peerId);
    if (person) person.gain = gain;
    this._changed();
  }

  // ------------------------------------------------- levels, links and the crew

  _startTimers() {
    this._timers = [
      setInterval(() => this._readLevels(), LEVEL_INTERVAL_MS),
      setInterval(() => this._askCrew(), CREW_INTERVAL_MS),
      setInterval(() => this._checkLinks(), LINK_INTERVAL_MS)
    ];
  }

  _readLevels() {
    this._levels = this.audio.readLevels();
    // Hold peaks between crew observations, so a short clip is not missed.
    this._peaks = this._peaks || new Map();
    // How loud each person was since the last report: agents tell from it who spoke.
    this._loudness = this._loudness || new Map();
    const levels = new Map();
    for (const [id, { level, peak }] of this._levels) {
      this._peaks.set(id, Math.max(peak, this._peaks.get(id) || 0));
      const sum = this._loudness.get(id) || { power: 0, count: 0 };
      sum.power += level * level;
      sum.count++;
      this._loudness.set(id, sum);
      levels.set(id, Math.min(1, Math.sqrt(level) * 1.6)); // closer to how loud it seems
    }
    this.dispatchEvent(new CustomEvent('levels', { detail: levels }));

    // Whoever talks over the AI has the floor.
    const { voice, people } = this.state;
    if (!voice || !this._inCharge()) return;
    const talking = people.filter(({ role }) => role !== 'ai').map(({ peerId }) => this._levels.get(peerId)?.level || 0);
    if (this.voice.talkedOver(talking, performance.now())) this.hushVoice();
  }

  /** One browser watches the desk: the host's, or a co-host's once the host has left. */
  _inCharge() {
    const { me, people } = this.state;
    return me.role === 'host' || (me.role === 'ops' && !people.some(({ role }) => role === 'host'));
  }

  _askCrew() {
    const { onAir, people, waiting, recording } = this.state;
    if (this.state.phase !== 'studio' || !this._inCharge() || !this._levels) return;
    const snapshot = {
      now: Date.now(),
      onAirSince: onAir.status === 'live' ? onAir.since : null,
      people: people.map(({ peerId, name, role, isSelf, muted, gain, link }) => ({
        peerId, name, role, isSelf, muted, gain, link,
        level: this._levels.get(peerId)?.level || 0,
        peak: this._peaks.get(peerId) || 0
      })),
      waiting,
      recording: recording.status === 'recording',
      cues: this.state.cues.map(({ id, from, text, severity, kind, peerId }) => ({ id, from, text, severity, kind, peerId }))
    };
    this._peaks.clear();

    this._addCues(this.crew.observe({ ...snapshot, people: snapshot.people.filter(({ role }) => role !== 'ai') }));
    const resolved = new Set(this.crew.resolved());
    if (resolved.size) this._update({ cues: this.state.cues.filter(cue => !resolved.has(cue.id)) });

    if (snapshot.now - this._lastSnapshotAt >= SNAPSHOT_INTERVAL_MS) {
      this._lastSnapshotAt = snapshot.now;
      const average = ({ peerId, level }) => {
        const sum = this._loudness.get(peerId);
        return sum ? Math.sqrt(sum.power / sum.count) : level;
      };
      const people = snapshot.people.map(person => ({ ...person, level: average(person) }));
      this._loudness.clear();
      this.signaling.send({ type: 'crew-snapshot', snapshot: { ...snapshot, people } });
    }
  }

  _addCues(cues) {
    if (cues.length) this._update({ cues: [...cues, ...this.state.cues].slice(0, MAX_CUES) });
  }

  async _checkLinks() {
    for (const [peerId, pc] of this.rtc.peerConnections) {
      const person = this._person(peerId);
      if (!person || pc.connectionState !== 'connected') continue;
      let roundTrip = 0;
      let lost = 0;
      let received = 0;
      for (const stat of (await pc.getStats()).values()) {
        if (stat.type === 'candidate-pair' && stat.nominated) roundTrip = stat.currentRoundTripTime || 0;
        if (stat.type === 'inbound-rtp') {
          lost += stat.packetsLost;
          received += stat.packetsReceived;
        }
      }
      const before = this._linkStats.get(peerId) || { lost, received };
      this._linkStats.set(peerId, { lost, received });
      const newlyLost = Math.max(0, lost - before.lost);
      const total = newlyLost + received - before.received;
      const link = roundTrip > POOR_ROUND_TRIP_S || (total > 0 && newlyLost / total > POOR_LOSS) ? 'poor' : 'good';
      if (person.link !== link) {
        person.link = link;
        this._changed();
      }
    }
  }

  // ------------------------------------------------------------------- state

  _setCart(id, playing) {
    this._update({ carts: this.state.carts.map(cart => (cart.id === id ? { ...cart, playing } : cart)) });
  }

  _update(patch) {
    Object.assign(this.state, patch);
    if (patch.people) {
      this.seating.update(patch.people);
      for (const { peerId } of patch.people) this.audio.setSeat(peerId, this.seating.panOf(peerId));
    }
    this._changed();
  }

  _changed() {
    if (this._changeQueued) return;
    this._changeQueued = true;
    // Not requestAnimationFrame: that stops when the tab is in the background,
    // which is exactly where a busy host's studio often is.
    setTimeout(() => {
      this._changeQueued = false;
      this.dispatchEvent(new CustomEvent('change', { detail: this.state }));
    }, 16);
  }
}

/** Reads #<room>?token=<invite> */
function parseRoomLink(hash) {
  const [roomId, query = ''] = hash.slice(1).split('?');
  return { roomId: roomId || null, inviteToken: new URLSearchParams(query).get('token') };
}

/** Lets a reloaded tab come back as the same person. Ends with the tab. */
function loadSession(roomId) {
  try {
    const session = JSON.parse(sessionStorage.getItem(SESSION_KEY));
    return session && session.roomId === roomId ? session : null;
  } catch {
    return null;
  }
}

function saveSession(session) {
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch { /* private mode: a reload simply starts fresh */ }
}

function clearSession() {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch { /* nothing was saved */ }
}

/**
 * Be the only tab in this browser that is this person.
 * @returns {Promise<boolean>} false when another open tab already is
 */
const held = new Map();
function holdIdentity(peerId) {
  if (!navigator.locks) return Promise.resolve(true);
  if (!held.has(peerId)) {
    held.set(peerId, new Promise((resolve) => {
      // After a reload, the page before this one may need a moment to let go.
      navigator.locks.request(`openstudio-person-${peerId}`, { signal: AbortSignal.timeout(HANDOVER_MS) }, () => {
        resolve(true);
        return new Promise(() => {}); // until this tab closes
      }).catch(() => resolve(false));
    }));
  }
  return held.get(peerId);
}

/** What the interface may know about my shows. The tokens stay here. */
const pastShows = () => loadShows().map(({ roomId, startedAt }) => ({ id: roomId, startedAt }));

/** Shared with the episode editor, so that it is asked for once per browser. */
const STATION_KEY = 'openstudio.stationKey';

function loadStationKey() {
  try {
    return localStorage.getItem(STATION_KEY) || '';
  } catch {
    return '';
  }
}

function saveStationKey(key) {
  try {
    localStorage.setItem(STATION_KEY, key);
  } catch { /* private mode: it will be asked for again */ }
}
