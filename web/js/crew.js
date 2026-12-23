/**
 * crew.js
 * The studio crew: a pure rule engine that watches the show and speaks up only
 * when something needs doing. See "Crew" in docs/STUDIO-CONTRACT.md.
 *
 * Three members, each with one job:
 *   Producer  - the show: dead air, a forgotten guest, the show clock
 *   Engineer  - the sound: clipping, uneven voices, bad connections, dead mics
 *   Screener  - the door: guests waiting to come in
 *
 * No DOM, no network, no timers. Time comes only from `snapshot.now`.
 *
 * Usage, about 4 times a second:
 *   const cues = crew.observe(snapshot);   // new cues, usually none
 *   const gone = crew.resolved();          // ids of cues that fixed themselves
 *
 * `level` and `peak` are measured after the person's fader. A person whose
 * level is not a number is treated as unknown, never as silent. The optional
 * `playing: true` on a person means a sound clip is playing on their track, so
 * that moment says nothing about how loud their voice is.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;

// Time and pacing
export const MAX_STEP_MS = 2 * SECOND;          // a longer gap was not observed, so it does not count
export const MIN_CUE_GAP_MS = 4 * SECOND;       // breathing room between cues that are not urgent
export const MAX_CUES_PER_MINUTE = 6;           // urgent cues are exempt

// Hearing people
export const SPEECH_LEVEL = 0.01;               // quietest RMS that can be a voice, before the fader
export const SPEECH_OVER_NOISE = 2.5;           // a voice is this many times louder than the background
export const NOISE_RISE_MS = 60 * SECOND;       // how slowly the background estimate drifts up
export const VOICE_CONFIRM_MS = 500;            // shorter sounds are clicks and coughs, not talking
export const VOICE_MEMORY_MS = 1 * SECOND;

// Producer
export const DEAD_AIR_LEVEL = 0.01;             // anything louder on air is not dead air
export const DEAD_AIR_MS = 10 * SECOND;
export const DEAD_AIR_COOLDOWN_MS = 20 * SECOND;
export const QUIET_GUEST_MS = 4 * MINUTE;
export const QUIET_GUEST_COOLDOWN_MS = 5 * MINUTE;
export const MILESTONE_MINUTES = [15, 30, 45, 60];
export const MILESTONE_REPEAT_MINUTES = 30;     // after the last one listed above
export const MILESTONE_SHOW_MS = 1 * MINUTE;

// Engineer
export const CLIP_PEAK = 0.985;
export const CLIP_WINDOW_MS = 6 * SECOND;
export const CLIP_HITS = 4;                     // clipped readings within the window
export const CLIP_CLEAR_MS = 10 * SECOND;
export const CLIP_COOLDOWN_MS = 45 * SECOND;
export const CLIP_GAIN_FACTOR = 0.7;            // about 3 dB down
export const BALANCE_EVIDENCE_MS = 8 * SECOND;  // speech needed before judging someone
export const BALANCE_MEMORY_MS = 15 * SECOND;   // of speech, not of clock time
export const BALANCE_CUE_DB = 8;
export const BALANCE_CLEAR_DB = 5;
export const BALANCE_HOLD_MS = 5 * SECOND;
export const BALANCE_CLEAR_MS = 3 * SECOND;
export const BALANCE_COOLDOWN_MS = 60 * SECOND;
export const TARGET_DB = -20;                   // a comfortable voice; breaks the tie between two people
export const GAIN_MIN = 10;
export const GAIN_MAX = 200;
export const GAIN_STEP = 5;
export const BOOST_PEAK_LIMIT = 0.9;            // never suggest a boost that would clip
export const POOR_LINK_MS = 8 * SECOND;
export const LOST_LINK_MS = 3 * SECOND;
export const LINK_CLEAR_MS = 5 * SECOND;
export const LINK_COOLDOWN_MS = 60 * SECOND;
export const FLAT_LEVEL = 0.0005;               // below this a mic is sending nothing at all
export const FLAT_NEW_MIC_MS = 20 * SECOND;     // someone we have never heard
export const FLAT_KNOWN_MIC_MS = 60 * SECOND;   // someone we have heard before
export const FLAT_NORMAL_MS = 3 * SECOND;       // flat this long, then talking: their mic mutes its own pauses
export const FLAT_COOLDOWN_MS = 2 * MINUTE;

// Screener
export const WAITING_HOLD_MS = 1 * SECOND;
export const WAITING_COOLDOWN_MS = 10 * SECOND;

export const CREW = Object.freeze({
  producer: 'Producer',
  engineer: 'Engineer',
  screener: 'Screener'
});

const SEVERITY_ORDER = { urgent: 0, warn: 1, info: 2 };
const MAX_NAME_LENGTH = 40;

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const toDb = (ratio) => 20 * Math.log10(ratio);
const fromDb = (db) => 10 ** (db / 20);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function roundGain(gain) {
  const stepped = Math.round(gain / GAIN_STEP) * GAIN_STEP;
  return Math.min(GAIN_MAX, Math.max(GAIN_MIN, stepped));
}

function cleanName(name) {
  const text = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
  return [...text].slice(0, MAX_NAME_LENGTH).join('') || 'A guest';
}

function minutesText(minutes) {
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  const hoursText = hours === 1 ? 'an hour' : `${hours} hours`;
  if (!rest) return hoursText;
  return `${hours === 1 ? '1 hour' : hoursText} and ${rest} minutes`;
}

export class Crew {
  constructor() {
    this.clock = 0;             // observed time only, see MAX_STEP_MS
    this.lastNow = null;
    this.nextId = 1;
    this.people = new Map();    // peerId -> what we have heard from them
    this.conditions = new Map();// key -> { since, clearSince, cueId, cueGain, coolUntil }
    this.candidates = [];
    this.resolvedIds = [];
    this.cueTimes = [];         // when recent non-urgent cues were given
    this.onAir = false;
    this.soundMs = 0;
    this.lastSoundAt = 0;
  }

  /**
   * Look at the studio once.
   * @param {object} snapshot - see docs/STUDIO-CONTRACT.md#Crew
   * @returns {Array<object>} new cues; at most one per call
   */
  observe(snapshot) {
    const now = snapshot.now;
    if (!isNumber(now)) throw new TypeError('snapshot.now must be a number');

    const step = this.lastNow === null ? 0 : Math.min(MAX_STEP_MS, Math.max(0, now - this.lastNow));
    this.lastNow = now;
    this.clock += step;
    this.candidates = [];
    this.touched = new Set();

    const onAir = isNumber(snapshot.onAirSince);
    const wentOnAir = onAir && !this.onAir;
    this.onAir = onAir;

    const people = (snapshot.people ?? []).map((person) => this.#listen(person, step));
    this.#forgetPeopleWhoLeft(people);
    if (wentOnAir) {
      this.lastSoundAt = this.clock;
      for (const { heard } of people) heard.quietSince = this.clock;
    }

    this.#watchDeadAir(people, step);
    this.#watchQuietGuests(people);
    this.#watchClock(snapshot);
    this.#watchClipping(people);
    this.#watchBalance(people);
    this.#watchLinks(people);
    this.#watchFlatMics(people);
    this.#watchDoor(snapshot.waiting ?? []);

    this.#closeUntouched();
    return this.#speak(now);
  }

  /**
   * Ids of cues that no longer apply, each reported once.
   * Call after observe() and clear them from the interface.
   * @returns {string[]}
   */
  resolved() {
    return this.resolvedIds.splice(0);
  }

  // ---- Hearing ----------------------------------------------------------

  #listen(person, step) {
    let heard = this.people.get(person.peerId);
    if (!heard) {
      heard = {
        noise: null,            // background level before the fader
        voiceMs: 0,             // recent evidence of talking
        everSpoke: false,
        quietSince: this.clock,
        speechMs: 0,            // total speech measured
        loudnessDb: null,       // average speech level before the fader
        topPeak: 0,             // recent highest peak before the fader
        clips: [],
        flatSince: null,
        flatIsNormal: false
      };
      this.people.set(person.peerId, heard);
    }

    const gain = isNumber(person.gain) ? person.gain : 100;
    const reachable = person.link !== 'lost' && person.link !== 'connecting';
    const open = !person.muted && gain > 0;
    const known = isNumber(person.level);
    const view = {
      peerId: person.peerId,
      name: cleanName(person.name),
      isSelf: Boolean(person.isSelf),
      role: person.role,
      link: person.link,
      playing: Boolean(person.playing),
      level: person.level,
      gain, reachable, open, known, heard,
      live: open && reachable && known,
      talking: false
    };

    if (!view.live) {
      heard.voiceMs = 0;
      heard.flatSince = null;
      heard.quietSince = this.clock;
      return view;
    }

    const raw = Math.max(0, person.level) / (gain / 100);
    const peak = isNumber(person.peak) ? Math.max(0, person.peak) : 0;

    if (peak >= CLIP_PEAK) heard.clips.push(this.clock);

    if (view.playing) {
      heard.voiceMs = 0;
      heard.flatSince = null;
      return view;
    }

    if (heard.noise === null || raw < heard.noise) {
      heard.noise = raw;
    } else {
      heard.noise += (raw - heard.noise) * (1 - Math.exp(-step / NOISE_RISE_MS));
    }

    const voiced = raw >= Math.max(SPEECH_LEVEL, heard.noise * SPEECH_OVER_NOISE);
    heard.voiceMs = voiced
      ? Math.min(VOICE_MEMORY_MS, heard.voiceMs + step)
      : Math.max(0, heard.voiceMs - step / 2);
    view.talking = heard.voiceMs >= VOICE_CONFIRM_MS;

    heard.topPeak = Math.max(peak / (gain / 100), heard.topPeak * Math.exp(-step / (2 * BALANCE_MEMORY_MS)));

    if (view.talking) {
      heard.everSpoke = true;
      heard.quietSince = this.clock;
      if (voiced) {
        // Plain average at first, then a moving one, so early words do not dominate.
        heard.speechMs += step;
        const weight = step / Math.min(BALANCE_MEMORY_MS, Math.max(step, heard.speechMs)) || 0;
        heard.loudnessDb = heard.loudnessDb === null
          ? toDb(raw)
          : heard.loudnessDb + (toDb(raw) - heard.loudnessDb) * weight;
      }
    }

    if (raw < FLAT_LEVEL) {
      heard.flatSince ??= this.clock;
    } else {
      if (heard.flatSince !== null && voiced && this.clock - heard.flatSince >= FLAT_NORMAL_MS) {
        heard.flatIsNormal = true;
      }
      heard.flatSince = null;
    }
    return view;
  }

  #forgetPeopleWhoLeft(people) {
    const present = new Set(people.map((person) => person.peerId));
    for (const peerId of this.people.keys()) {
      if (!present.has(peerId)) this.people.delete(peerId);
    }
  }

  // ---- Producer ---------------------------------------------------------

  #watchDeadAir(people, step) {
    const candidates = people.filter((person) => person.open && person.reachable);
    // A missing reading might be a voice. Do not claim silence we cannot confirm.
    const unknown = candidates.some((person) => !person.known);
    const sound = candidates.some((person) => person.known && person.level >= DEAD_AIR_LEVEL);
    this.soundMs = sound
      ? Math.min(VOICE_MEMORY_MS, this.soundMs + step)
      : Math.max(0, this.soundMs - step / 2);
    if (unknown || this.soundMs >= VOICE_CONFIRM_MS) this.lastSoundAt = this.clock;

    const silentMs = this.clock - this.lastSoundAt;
    const me = people.find((person) => person.isSelf);
    const mutedMe = me && !me.open && me.gain > 0;
    this.#condition('dead-air', {
      active: this.onAir && people.length > 0 && silentMs >= DEAD_AIR_MS,
      clear: !this.onAir || silentMs < DEAD_AIR_MS,
      cooldownMs: DEAD_AIR_COOLDOWN_MS,
      cue: () => ({
        from: CREW.producer,
        kind: 'dead-air',
        severity: 'urgent',
        text: mutedMe
          ? 'You\'re on air but muted, and listeners hear silence.'
          : 'Listeners hear silence right now, so say something or play a clip.',
        ...(mutedMe && {
          peerId: me.peerId,
          action: { label: 'Unmute me', type: 'unmute', args: { peerId: me.peerId } }
        })
      })
    });
  }

  #watchQuietGuests(people) {
    for (const person of people) {
      if (person.role !== 'guest' || person.isSelf) continue;
      const quietMs = this.clock - person.heard.quietSince;
      // A mic that sends nothing is the Engineer's problem, not a shy guest.
      const flat = this.conditions.get(`flat-mic:${person.peerId}`)?.cueId;
      const quiet = this.onAir && person.live && quietMs >= QUIET_GUEST_MS && !flat;
      this.#condition(`quiet-guest:${person.peerId}`, {
        active: quiet,
        clear: !quiet,
        cooldownMs: QUIET_GUEST_COOLDOWN_MS,
        cue: () => ({
          from: CREW.producer,
          kind: 'quiet-guest',
          severity: 'info',
          peerId: person.peerId,
          text: `${person.name} hasn't spoken for ${Math.floor(quietMs / MINUTE)} minutes, so try asking them a question.`
        })
      });
    }
  }

  #watchClock({ now, onAirSince }) {
    if (!this.onAir) return;
    const elapsed = now - onAirSince;
    const last = MILESTONE_MINUTES[MILESTONE_MINUTES.length - 1];
    const minutes = elapsed / MINUTE;
    const milestone = minutes >= last
      ? last + Math.floor((minutes - last) / MILESTONE_REPEAT_MINUTES) * MILESTONE_REPEAT_MINUTES
      : MILESTONE_MINUTES.filter((mark) => mark <= minutes).pop();
    if (!milestone || elapsed - milestone * MINUTE >= MILESTONE_SHOW_MS) return;
    this.#condition(`show-clock:${milestone}`, {
      active: true,
      clear: false,
      cue: () => ({
        from: CREW.producer,
        kind: 'show-clock',
        severity: 'info',
        text: `You've been on air for ${minutesText(milestone)}.`
      })
    });
  }

  // ---- Engineer ---------------------------------------------------------

  #watchClipping(people) {
    for (const person of people) {
      const { heard, peerId, gain } = person;
      const key = `clipping:${peerId}`;
      const lastClip = heard.clips[heard.clips.length - 1];
      heard.clips = heard.clips.filter((at) => this.clock - at <= CLIP_WINDOW_MS);
      if (lastClip !== undefined) heard.lastClipAt = lastClip;
      const calmMs = this.clock - (heard.lastClipAt ?? -Infinity);
      const lower = roundGain(gain * CLIP_GAIN_FACTOR);

      this.#condition(key, {
        active: person.live && heard.clips.length >= CLIP_HITS,
        clear: !person.open || calmMs >= CLIP_CLEAR_MS || this.#gainMoved(key, gain),
        cooldownMs: CLIP_COOLDOWN_MS,
        gain,
        cue: () => ({
          from: CREW.engineer,
          kind: 'clipping',
          severity: 'warn',
          peerId,
          text: person.isSelf
            ? 'You\'re too loud and may sound distorted, so turn down or move back from the mic.'
            : `${person.name} is too loud and may sound distorted.`,
          ...(lower < gain && { action: this.#gainAction(person, lower) })
        })
      });
    }
  }

  #watchBalance(people) {
    // Only people we have heard speak for long enough can be compared.
    const voices = people
      .filter((person) => person.live && person.heard.speechMs >= BALANCE_EVIDENCE_MS)
      .map((person) => ({ person, db: person.heard.loudnessDb + toDb(person.gain / 100) }));

    const isOpen = ({ person }) => Boolean(this.conditions.get(`balance:${person.peerId}`)?.cueId);
    // With two voices the gap has no obvious owner. Pick one, and stay with it.
    let odd = null;
    if (voices.length === 2) {
      odd = voices.find(isOpen) ?? voices.reduce((a, b) =>
        (Math.abs(b.db - TARGET_DB) > Math.abs(a.db - TARGET_DB) ? b : a));
    }

    for (const voice of voices) {
      const { person, db } = voice;
      const { peerId, gain, heard } = person;
      const key = `balance:${peerId}`;
      const others = voices.filter((other) => other !== voice);
      const gap = others.length ? db - median(others.map((other) => other.db)) : 0;
      const judged = others.length > 0 && (odd === null || odd === voice);
      const clipping = Boolean(this.conditions.get(`clipping:${peerId}`)?.cueId);

      this.#condition(key, {
        active: judged && !clipping && Math.abs(gap) >= BALANCE_CUE_DB,
        clear: !judged || Math.abs(gap) < BALANCE_CLEAR_DB || this.#gainMoved(key, gain),
        holdMs: BALANCE_HOLD_MS,
        clearMs: BALANCE_CLEAR_MS,
        cooldownMs: BALANCE_COOLDOWN_MS,
        gain,
        cue: () => {
          const quiet = gap < 0;
          let target = gain * fromDb(-gap);
          if (quiet && heard.topPeak > 0) {
            target = Math.min(target, Math.max(gain, (BOOST_PEAK_LIMIT / heard.topPeak) * 100));
          }
          const suggested = roundGain(target);
          const helps = quiet ? suggested > gain : suggested < gain;
          const than = others.length > 1
            ? 'everyone else'
            : (others[0].person.isSelf ? 'you' : others[0].person.name);
          const who = person.isSelf ? 'You\'re' : `${person.name} is`;
          const advice = person.isSelf
            ? `move ${quiet ? 'closer to' : 'back from'} the mic`
            : `ask them to move ${quiet ? 'closer to' : 'back from'} the mic`;
          return {
            from: CREW.engineer,
            kind: quiet ? 'too-quiet' : 'too-loud',
            severity: 'warn',
            peerId,
            text: `${who} much ${quiet ? 'quieter' : 'louder'} than ${than}${helps ? '' : `, so ${advice}`}.`,
            ...(helps && { action: this.#gainAction(person, suggested) })
          };
        }
      });
    }
  }

  #watchLinks(people) {
    for (const person of people) {
      const { peerId, link } = person;
      this.#condition(`link-lost:${peerId}`, {
        active: link === 'lost',
        clear: link === 'good' || link === 'poor',
        holdMs: LOST_LINK_MS,
        cooldownMs: LINK_COOLDOWN_MS,
        cue: () => ({
          from: CREW.engineer,
          kind: 'link-lost',
          severity: 'warn',
          peerId,
          text: person.isSelf
            ? 'Your connection dropped, so check your internet.'
            : `${person.name}'s connection dropped, so carry on without them for now.`
        })
      });
      this.#condition(`link-poor:${peerId}`, {
        active: link === 'poor',
        clear: link !== 'poor',
        holdMs: POOR_LINK_MS,
        clearMs: link === 'lost' ? 0 : LINK_CLEAR_MS,
        cooldownMs: LINK_COOLDOWN_MS,
        cue: () => ({
          from: CREW.engineer,
          kind: 'link-poor',
          severity: 'warn',
          peerId,
          text: person.isSelf
            ? 'Your connection is weak and you may sound choppy.'
            : `${person.name}'s connection is weak and they may sound choppy.`
        })
      });
    }
  }

  #watchFlatMics(people) {
    for (const person of people) {
      const { heard, peerId } = person;
      const flatMs = heard.flatSince === null ? 0 : this.clock - heard.flatSince;
      const limit = heard.everSpoke ? FLAT_KNOWN_MIC_MS : FLAT_NEW_MIC_MS;
      this.#condition(`flat-mic:${peerId}`, {
        active: person.live && !heard.flatIsNormal && flatMs >= limit,
        clear: heard.flatSince === null,
        cooldownMs: FLAT_COOLDOWN_MS,
        cue: () => ({
          from: CREW.engineer,
          kind: 'silent-mic',
          severity: 'warn',
          peerId,
          text: person.isSelf
            ? 'No sound is coming from your mic, so check it\'s plugged in and selected.'
            : `No sound is coming from ${person.name}'s mic, so ask them to check it.`
        })
      });
    }
  }

  // ---- Screener ---------------------------------------------------------

  #watchDoor(waiting) {
    for (const guest of waiting) {
      const name = cleanName(guest.name);
      this.#condition(`waiting:${guest.peerId}`, {
        active: true,
        clear: false,
        holdMs: WAITING_HOLD_MS,
        cooldownMs: WAITING_COOLDOWN_MS,
        cue: () => ({
          from: CREW.screener,
          kind: 'guest-waiting',
          severity: 'info',
          peerId: guest.peerId,
          text: `${name} is waiting to join.`,
          action: { label: `Let ${name} in`, type: 'admit', args: { peerId: guest.peerId } }
        })
      });
    }
  }

  // ---- Shared machinery -------------------------------------------------

  #gainAction(person, gain) {
    return {
      label: `${gain > person.gain ? 'Turn up' : 'Turn down'} to ${gain}%`,
      type: 'gain',
      args: { peerId: person.peerId, gain }
    };
  }

  /** Someone moved the fader since the cue, so let them hear the result first. */
  #gainMoved(key, gain) {
    const state = this.conditions.get(key);
    return Boolean(state?.cueId) && state.cueGain !== gain;
  }

  /**
   * Track one condition. It must stay active for holdMs before it may become a
   * cue, and stay clear for clearMs before that cue resolves. While its cue is
   * open it never cues again.
   */
  #condition(key, { active, clear, cue, holdMs = 0, clearMs = 0, cooldownMs = 0, gain }) {
    this.touched.add(key);
    let state = this.conditions.get(key);
    if (!state) {
      if (!active) return;
      state = { since: null, clearSince: null, cueId: null, cueGain: null, coolUntil: -Infinity };
      this.conditions.set(key, state);
    }
    state.cooldownMs = cooldownMs;

    if (state.cueId) {
      if (!clear) {
        state.clearSince = null;
      } else {
        state.clearSince ??= this.clock;
        if (this.clock - state.clearSince >= clearMs) this.#resolve(state);
      }
      return;
    }

    if (!active) {
      state.since = null;
      return;
    }
    state.since ??= this.clock;
    if (this.clock - state.since >= holdMs && this.clock >= state.coolUntil) {
      this.candidates.push({ state, cue: cue(), gain });
    }
  }

  #resolve(state) {
    this.resolvedIds.push(state.cueId);
    state.cueId = null;
    state.cueGain = null;
    state.since = null;
    state.clearSince = null;
    state.coolUntil = this.clock + state.cooldownMs;
  }

  /** The person left, the show ended or the moment passed. */
  #closeUntouched() {
    for (const [key, state] of this.conditions) {
      if (!this.touched.has(key)) {
        if (state.cueId) this.#resolve(state);
        state.since = null;
      }
      // Keep a cooling condition, so someone who drops in and out is not announced each time.
      if (!state.cueId && state.since === null && this.clock >= state.coolUntil) {
        this.conditions.delete(key);
      }
    }
  }

  /** Give the most important cue. Anything held back is considered again next time. */
  #speak(now) {
    if (this.candidates.length === 0) return [];
    this.candidates.sort((a, b) =>
      SEVERITY_ORDER[a.cue.severity] - SEVERITY_ORDER[b.cue.severity] || a.state.since - b.state.since);
    const { state, cue, gain } = this.candidates[0];

    if (cue.severity !== 'urgent') {
      this.cueTimes = this.cueTimes.filter((at) => this.clock - at < MINUTE);
      const last = this.cueTimes[this.cueTimes.length - 1];
      if (last !== undefined && this.clock - last < MIN_CUE_GAP_MS) return [];
      if (this.cueTimes.length >= MAX_CUES_PER_MINUTE) return [];
      this.cueTimes.push(this.clock);
    }

    state.cueId = `crew-${this.nextId++}`;
    state.cueGain = gain ?? null;
    state.clearSince = null;
    return [{ id: state.cueId, at: now, ...cue }];
  }
}

export default Crew;
