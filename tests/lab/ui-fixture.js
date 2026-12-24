/**
 * Development-only Studio UI Fixture.
 * Implements the Studio contract from docs/STUDIO-CONTRACT.md with 1, 3, 5, and 15 people
 * and every UI phase/state so the interface can be designed and verified visually.
 *
 * The shipped app NEVER imports or loads this file.
 */

const SAMPLE_NAMES = [
  'Mina Solis',
  'Devon Park',
  'Sasha Novak',
  'Tariq Hassan',
  'Jules Reyes',
  'Nadia Okafor',
  'Samir Patel',
  'Cleo Bennett',
  'Hector Vega',
  'Wren Holloway',
  'Kofi Mensah',
  'Rory Gallagher',
  'Yuki Tanaka',
  'Priya Nair',
  'Bram Lindqvist',
];

const SAMPLE_MICS = [
  { deviceId: 'mic-shure', label: 'Shure SM7B (USB Audio)' },
  { deviceId: 'mic-builtin', label: 'MacBook Pro Microphone' },
  { deviceId: 'mic-airpods', label: 'Studio Headphones Mic' },
];

const SAMPLE_CARTS = [
  { id: 'cart-1', name: 'Intro Stinger', duration: 6, playing: false },
  { id: 'cart-2', name: 'Station ID', duration: 4, playing: false },
  { id: 'cart-3', name: 'Vinyl Crackle Bed', duration: 18, playing: true },
  { id: 'cart-4', name: 'Airhorn (Quiet)', duration: 2, playing: false },
  { id: 'cart-5', name: 'Outro Theme', duration: 12, playing: false },
];

function makePeople(count, { viewerRole = 'host' } = {}) {
  const people = [];
  for (let i = 0; i < count; i += 1) {
    const isSelf = i === 0;
    const role = isSelf
      ? viewerRole
      : i === 1 && count >= 3
        ? 'ops'
        : i === 0
          ? 'host'
          : 'guest';
    const actualRole = viewerRole === 'guest' && i === 1 ? 'host' : role;
    const muted = !isSelf && (i === 2 || i === 4 || (count >= 10 && i % 4 === 0));
    const mutedBy = muted ? (i === 4 ? 'producer' : 'self') : null;
    const link = i === 3 ? 'poor' : i === 7 ? 'connecting' : i === 11 ? 'lost' : 'good';
    people.push({
      peerId: `peer-${i + 1}`,
      name: SAMPLE_NAMES[i % SAMPLE_NAMES.length],
      role: actualRole,
      isSelf,
      muted,
      mutedBy,
      gain: i === 1 ? 115 : i === 2 ? 85 : 100,
      link,
    });
  }
  return people;
}

export function createScenarioState(scenario = 'studio-3') {
  const now = Date.now();
  const base = {
    server: 'ready',
    phase: 'studio',
    joiningExisting: false,
    error: null,
    me: { peerId: 'peer-1', name: 'Mina Solis', role: 'host', muted: false },
    room: { id: 'midnight-fm', listenUrl: '/listen.html?room=midnight-fm' },
    onStation: false,
    people: makePeople(3),
    waiting: [],
    onAir: { status: 'live', since: now - 14 * 60 * 1000 - 22000, listeners: 18, message: null },
    recording: { status: 'recording', since: now - 14 * 60 * 1000 - 22000, tracks: [] },
    upload: null,
    carts: SAMPLE_CARTS.map((c) => ({ ...c })),
    cues: [],
    mics: SAMPLE_MICS.map((m) => ({ ...m })),
    micId: 'mic-shure',
    pastShows: [
      { id: 'past-1', startedAt: now - 3 * 3600 * 1000 },
      { id: 'past-2', startedAt: now - 26 * 3600 * 1000 },
      { id: 'past-3', startedAt: now - 52 * 3600 * 1000 },
      { id: 'past-4', startedAt: now - 96 * 3600 * 1000 },
      { id: 'past-5', startedAt: now - 140 * 3600 * 1000 },
    ],
  };

  switch (scenario) {
    case 'lobby':
      return {
        ...base,
        phase: 'lobby',
        joiningExisting: false,
        room: null,
        people: [],
        onAir: { status: 'off', since: null, listeners: null, message: null },
        recording: { status: 'off', since: null, tracks: [] },
      };

    case 'lobby-uploading':
      return {
        ...base,
        phase: 'lobby',
        joiningExisting: false,
        room: null,
        people: [],
        onAir: { status: 'off', since: null, listeners: null, message: null },
        recording: { status: 'off', since: null, tracks: [] },
        upload: { sent: 12_800_000, total: 20_000_000, done: false },
      };

    case 'lobby-guest':
      return {
        ...base,
        phase: 'lobby',
        joiningExisting: true,
        me: { peerId: 'peer-1', name: 'Devon Park', role: 'guest', muted: false },
        people: [],
        onAir: { status: 'off', since: null, listeners: null, message: null },
        recording: { status: 'off', since: null, tracks: [] },
      };

    case 'waiting':
      return {
        ...base,
        phase: 'waiting',
        joiningExisting: true,
        me: { peerId: 'peer-1', name: 'Devon Park', role: 'guest', muted: false },
        people: [],
        onAir: { status: 'live', since: now - 600000, listeners: 12, message: null },
        recording: { status: 'off', since: null, tracks: [] },
      };

    case 'studio-standby':
      return {
        ...base,
        people: makePeople(2),
        onAir: { status: 'off', since: null, listeners: null, message: null },
        recording: { status: 'off', since: null, tracks: [] },
        cues: [],
      };

    case 'studio-1':
      return {
        ...base,
        people: makePeople(1),
        onAir: { status: 'live', since: now - 5 * 60 * 1000, listeners: 7, message: null },
        cues: [],
      };

    case 'studio-3':
      return {
        ...base,
        people: makePeople(3),
        waiting: [{ peerId: 'wait-1', name: 'Maya Chen' }],
        cues: [
          {
            id: 'cue-1',
            at: now - 18000,
            kind: 'gain-hot',
            severity: 'warn',
            text: 'Devon Park is running a little loud when they laugh.',
            from: 'Sound Check',
            peerId: 'peer-2',
            action: { label: 'Turn Devon down to 85%', type: 'gain', args: { peerId: 'peer-2', gain: 85 } },
          },
          {
            id: 'cue-2',
            at: now - 65000,
            kind: 'waiting',
            severity: 'info',
            text: 'Maya Chen has been waiting in the green room for a minute.',
            from: 'Producer',
            peerId: 'wait-1',
            action: { label: 'Bring Maya in', type: 'admit', args: { peerId: 'wait-1' } },
          },
        ],
      };

    case 'studio-5':
      return {
        ...base,
        people: makePeople(5),
        waiting: [
          { peerId: 'wait-1', name: 'Maya Chen' },
          { peerId: 'wait-2', name: 'Leo Ortiz' },
        ],
        onAir: { status: 'live', since: now - 42 * 60 * 1000, listeners: 47, message: null },
        cues: [
          {
            id: 'cue-urgent',
            at: now - 6000,
            kind: 'muted-speaking',
            severity: 'urgent',
            text: 'Jules Reyes is trying to talk while you have them muted.',
            from: 'Booth Watch',
            peerId: 'peer-5',
            action: { label: 'Unmute Jules', type: 'unmute', args: { peerId: 'peer-5' } },
          },
          {
            id: 'cue-warn',
            at: now - 45000,
            kind: 'link-poor',
            severity: 'warn',
            text: 'Tariq Hassan has a weak connection. You may want to pause before handing them the mic.',
            from: 'Line Monitor',
            peerId: 'peer-4',
          },
        ],
      };

    case 'studio-15':
      return {
        ...base,
        people: makePeople(15),
        onAir: { status: 'live', since: now - 78 * 60 * 1000, listeners: 134, message: null },
        cues: [
          {
            id: 'cue-15',
            at: now - 12000,
            kind: 'info',
            severity: 'info',
            text: 'Room is full with 15 voices. All levels look steady.',
            from: 'Sound Check',
          },
        ],
      };

    case 'studio-guest':
      return {
        ...base,
        joiningExisting: true,
        me: { peerId: 'peer-1', name: 'Mina Solis', role: 'guest', muted: false },
        people: makePeople(3, { viewerRole: 'guest' }),
        waiting: [{ peerId: 'wait-1', name: 'Should Not Appear' }],
        onAir: { status: 'live', since: now - 20 * 60 * 1000, listeners: null, message: null },
        recording: { status: 'recording', since: null, tracks: [] },
        cues: [
          { id: 'hidden-cue', at: now, kind: 'info', severity: 'urgent', text: 'Guests must never see this', from: 'Crew' },
        ],
      };

    case 'ended':
      return {
        ...base,
        phase: 'ended',
        endedAfterMs: 38 * 60 * 1000 + 15000,
        onAir: { status: 'off', since: null, listeners: null, message: null },
        upload: { sent: 16_400_000, total: 20_000_000, done: false },
        recording: {
          status: 'ready',
          since: now - 38 * 60 * 1000 - 15000,
          tracks: [
            { id: 'mix', name: 'Full show', size: 42_800_000, quality: 'mix' },
            { id: 'peer-1', name: 'Mina Solis', size: 18_420_000, quality: 'original' },
            { id: 'peer-2', name: 'Devon Park', size: 17_910_000, quality: 'network' },
            { id: 'peer-3', name: 'Sasha Novak', size: 15_110_000, quality: 'zip' },
          ],
        },
      };

    case 'ended-guest-done':
      return {
        ...base,
        phase: 'ended',
        me: { peerId: 'peer-2', name: 'Devon Park', role: 'guest', muted: false },
        endedAfterMs: 38 * 60 * 1000 + 15000,
        onAir: { status: 'off', since: null, listeners: null, message: null },
        upload: { sent: 17_910_000, total: 17_910_000, done: true },
        recording: { status: 'off', since: null, tracks: [] },
      };

    default:
      return base;
  }
}

export const SCENARIOS = [
  'lobby',
  'lobby-guest',
  'waiting',
  'studio-standby',
  'studio-1',
  'studio-3',
  'studio-5',
  'studio-15',
  'studio-guest',
  'ended',
];

export class FakeStudio extends EventTarget {
  constructor(initialScenario = 'studio-3') {
    super();
    this.state = createScenarioState(initialScenario);
    this._tick = 0;
    this._timer = setInterval(() => this._emitLevels(), 50);
  }

  _notify() {
    this.dispatchEvent(new CustomEvent('change', { detail: this.state }));
  }

  _emitLevels() {
    this._tick += 1;
    const map = new Map();
    const t = this._tick * 0.14;
    let peak = 0;

    if (this.state.phase === 'lobby' || this.state.phase === 'waiting') {
      const level = this.state.me?.muted ? 0 : Math.max(0, 0.25 + 0.35 * Math.sin(t) * Math.sin(t * 0.43));
      map.set(this.state.me.peerId, level);
      map.set('program', level);
    } else if (this.state.phase === 'studio') {
      this.state.people.forEach((p, idx) => {
        if (p.muted) {
          map.set(p.peerId, 0);
          return;
        }
        const active = (Math.floor(this._tick / 35) + idx) % Math.max(2, Math.min(4, this.state.people.length)) === 0;
        const level = active
          ? Math.max(0, Math.min(1, 0.22 + 0.52 * Math.abs(Math.sin(t * (1 + idx * 0.17)))))
          : 0.02;
        map.set(p.peerId, level);
        if (level > peak) peak = level;
      });
      map.set('program', peak);
    }

    this.dispatchEvent(new CustomEvent('levels', { detail: map }));
  }

  setScenario(name) {
    this.state = createScenarioState(name);
    this._notify();
  }

  async start({ name }) {
    this.state = createScenarioState('studio-1');
    this.state.me.name = name || 'Host';
    this.state.people[0].name = this.state.me.name;
    this._notify();
  }

  async join({ name }) {
    this.state = createScenarioState('waiting');
    this.state.me.name = name || 'Guest';
    this._notify();
  }

  async leave() {
    this.state = createScenarioState('ended');
    this._notify();
  }

  reset() {
    this.state = createScenarioState('lobby');
    this._notify();
  }

  async toggleMute() {
    this.state.me.muted = !this.state.me.muted;
    const self = this.state.people.find((p) => p.isSelf);
    if (self) {
      self.muted = this.state.me.muted;
      self.mutedBy = self.muted ? 'self' : null;
    }
    this._notify();
  }

  async setPersonMuted(peerId, muted) {
    const p = this.state.people.find((x) => x.peerId === peerId);
    if (!p) return;
    if (!muted && !p.isSelf && p.mutedBy === 'self') {
      throw new Error('They muted themselves, so only they can turn their microphone back on.');
    }
    p.muted = Boolean(muted);
    p.mutedBy = p.muted ? (p.isSelf ? 'self' : 'producer') : null;
    if (p.isSelf) this.state.me.muted = p.muted;
    this._notify();
  }

  async openPastShow(id) {
    const now = Date.now();
    this.state = {
      ...createScenarioState('ended'),
      endedAfterMs: null,
      upload: null,
      room: { id, listenUrl: `/listen.html?room=${id}` },
      recording: {
        status: 'ready',
        since: null,
        tracks: [
          { id: 'mix', name: 'Full show', size: 39_100_000, quality: 'mix' },
          { id: 'peer-1', name: 'Mina Solis', size: 16_200_000, quality: 'original' },
          { id: 'peer-2', name: 'Devon Park', size: 15_800_000, quality: 'zip' },
        ],
      },
      pastShows: this.state.pastShows || [{ id, startedAt: now - 3600_000 }],
    };
    this._notify();
  }

  async setPersonGain(peerId, percent) {
    const p = this.state.people.find((x) => x.peerId === peerId);
    if (!p) return;
    p.gain = Math.max(0, Math.min(200, Number(percent)));
    this._notify();
  }

  async admit(peerId) {
    const idx = this.state.waiting.findIndex((w) => w.peerId === peerId);
    if (idx === -1) return;
    const [guest] = this.state.waiting.splice(idx, 1);
    this.state.people.push({
      peerId: guest.peerId,
      name: guest.name,
      role: 'guest',
      isSelf: false,
      muted: false,
      mutedBy: null,
      gain: 100,
      link: 'good',
    });
    this._notify();
  }

  async decline(peerId) {
    this.state.waiting = this.state.waiting.filter((w) => w.peerId !== peerId);
    this._notify();
  }

  async removePerson(peerId) {
    this.state.people = this.state.people.filter((p) => p.peerId !== peerId);
    this._notify();
  }

  async goOnAir() {
    this.state.onAir = { status: 'live', since: Date.now(), listeners: 1, message: null };
    this._notify();
  }

  async goOffAir() {
    this.state.onAir = { status: 'off', since: null, listeners: null, message: null };
    this._notify();
  }

  async startRecording() {
    this.state.recording = { status: 'recording', since: Date.now(), tracks: [] };
    this._notify();
  }

  async stopRecording() {
    this.state.recording = {
      status: 'ready',
      since: this.state.recording.since,
      tracks: [
        { id: 'trk-mix', name: 'Full Show Mix (WAV)', size: 12_400_000 },
      ],
    };
    this._notify();
  }

  async downloadRecording() {
    // No-op in fixture
  }

  async inviteLink(role) {
    const id = this.state.room?.id || 'midnight-fm';
    return role === 'ops'
      ? `${location.origin}/?room=${id}&token=cohost-demo-token`
      : `${location.origin}/?room=${id}&token=guest-demo-token`;
  }

  async claimStation({ title, stationKey }) {
    const saved = localStorage.getItem('openstudio.stationKey') || '';
    const key = stationKey || saved;
    if (!key) {
      throw Object.assign(new Error('Enter your station key.'), { code: 'station' });
    }
    if (key.length < 4) {
      throw Object.assign(new Error('That station key did not match.'), { code: 'station' });
    }
    localStorage.setItem('openstudio.stationKey', key);
    this.state.onStation = true;
    this._stationTitle = title;
    this._notify();
  }

  async crewAccess() {
    const id = this.state.room?.id || 'midnight-fm';
    return {
      url: `${location.origin}/api/crew/${id}`,
      token: 'crew_demo_token_9f2a4c7e1b',
    };
  }

  async editEpisode() {
    location.assign('/editor-fixture?s=ready');
  }

  async addCart(file) {
    const id = `cart-${Date.now()}`;
    this.state.carts.push({ id, name: file.name.replace(/\.[^.]+$/, ''), duration: 5, playing: false });
    this._notify();
  }

  async playCart(id) {
    const cart = this.state.carts.find((c) => c.id === id);
    if (cart) {
      cart.playing = true;
      this._notify();
    }
  }

  async stopCart(id) {
    const cart = this.state.carts.find((c) => c.id === id);
    if (cart) {
      cart.playing = false;
      this._notify();
    }
  }

  async dismissCue(id) {
    this.state.cues = this.state.cues.filter((c) => c.id !== id);
    this._notify();
  }

  async actOnCue(id) {
    const cue = this.state.cues.find((c) => c.id === id);
    if (!cue || !cue.action) return;
    const { type, args } = cue.action;
    if (type === 'mute') await this.setPersonMuted(args.peerId, true);
    if (type === 'unmute') await this.setPersonMuted(args.peerId, false);
    if (type === 'gain') await this.setPersonGain(args.peerId, args.gain ?? args.percent);
    if (type === 'admit') await this.admit(args.peerId);
    if (type === 'goOnAir') await this.goOnAir();
    await this.dismissCue(id);
  }

  async setMic(deviceId) {
    this.state.micId = deviceId;
    this._notify();
  }

  destroy() {
    clearInterval(this._timer);
  }
}
