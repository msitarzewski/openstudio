/**
 * Standalone Audience Listener & Permanent Station Player (web/listen.html).
 * Zero dependencies on studio code.
 *
 * - /listen.html?room=<id> : one show (polls /api/live/<id>, plays /live/<id>, live captions)
 * - /listen.html           : the station's permanent address:
 *     - Polls /api/station/now (~10s visible, 45s hidden)
 *     - Supports live (own room OR carried show with streamUrl + from credit, no captions),
 *       archive replay (synced to server offset, no seek UI), and off air
 *     - One Play press carries smoothly across live <-> carried <-> replay <-> off
 *     - Shows upcoming schedule in local time (hidden when empty), /station.ics & /podcast.xml
 *     - Polls /api/station/friends (~60s) and shows "Stations we like" (hidden when empty;
 *       never shows unreachable or changed friends; http/https URLs only; textContent only)
 */

const CC_STORAGE_KEY = 'openstudio.listen.cc';
const STATION_POLL_VISIBLE_MS = 10_000;
const STATION_POLL_HIDDEN_MS = 45_000;
const FRIENDS_POLL_VISIBLE_MS = 60_000;
const FRIENDS_POLL_HIDDEN_MS = 180_000;
const ROOM_POLL_MS = 5_000;

const params = new URLSearchParams(location.search);
const fixedRoomId = (params.get('room') || '').trim();
const isStationMode = !fixedRoomId;

const stationNameEl = document.getElementById('station-name');
const stationDescEl = document.getElementById('station-desc');
const statusEl = document.getElementById('live-status');
const statusTextEl = document.getElementById('live-status-text');
const nowPlayingEl = document.getElementById('now-playing');
const showTitleEl = document.getElementById('show-title');
const showAuthorEl = document.getElementById('show-author');
const carriedCreditEl = document.getElementById('carried-credit');
const metaEl = document.getElementById('live-meta');
const elapsedEl = document.getElementById('live-elapsed');
const listenersEl = document.getElementById('live-listeners');
const playBtn = document.getElementById('play-btn');
const playIcon = document.getElementById('play-icon');
const pauseIcon = document.getElementById('pause-icon');
const playLabel = document.getElementById('play-label');
const noteEl = document.getElementById('player-note');
const ccRow = document.getElementById('cc-row');
const ccBtn = document.getElementById('cc-btn');
const captionsBox = document.getElementById('captions-box');
const captionsStatusEl = document.getElementById('captions-status');
const captionsLinesEl = document.getElementById('captions-lines');
const volumeSlider = document.getElementById('volume-slider');
const volumePct = document.getElementById('volume-pct');
const upcomingSection = document.getElementById('upcoming-section');
const tzNoteEl = document.getElementById('tz-note');
const upcomingListEl = document.getElementById('upcoming-list');
const friendsSection = document.getElementById('friends-section');
const friendsListEl = document.getElementById('friends-list');
const stationLinksEl = document.getElementById('station-links');
const audio = document.getElementById('stream-audio');
const announcerEl = document.getElementById('listen-announcer');

let wantPlaying = false;
let mode = 'off'; // 'live' | 'replay' | 'off'
let activeRoomId = fixedRoomId;
let carriedStreamUrl = '';
let carriedFrom = null; // null | { name, url }
let showTitle = '';
let showAuthor = '';
let liveSince = null;
let listeners = null;
let replayEpisode = null; // { id, author, duration, audioUrl }
let replayBaseOffset = 0;
let replayReplyAt = 0;
let upcoming = [];
let friends = [];
let hasLoadedOnce = false;

let currentMediaKey = '';
let pendingReplaySeek = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let pollTimer = null;
let friendsTimer = null;
let lastAnnouncedKey = '';
let announceTimer = null;

// Live captions state (own live room only; never offered for carried shows or replays)
let captionsEnabled = false;
let captionSource = null;
let captionRoomId = '';
let captionLines = [];
let captionsUnavailableMsg = '';

try {
  captionsEnabled = localStorage.getItem(CC_STORAGE_KEY) === '1';
} catch {
  captionsEnabled = false;
}

function safeHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim(), location.origin);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // Reject invalid URLs
  }
  return null;
}

function withCacheBuster(urlStr) {
  const parsed = new URL(urlStr, location.origin);
  parsed.searchParams.set('t', String(Date.now()));
  return parsed.href;
}

function announceOnce(key, message) {
  if (!announcerEl || !message || key === lastAnnouncedKey) return;
  lastAnnouncedKey = key;
  announcerEl.textContent = '';
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => {
    announcerEl.textContent = message;
  }, 40);
}

function formatElapsed(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '00:00';
  const totalSec = Math.floor(ms / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function formatUpcomingTime(epochMs) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) return '';
  const d = new Date(epochMs);
  const now = new Date();
  const timeStr = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) {
    return `Today, ${timeStr}`;
  }
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) {
    return `Tomorrow, ${timeStr}`;
  }
  const dayStr = d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  return `${dayStr}, ${timeStr}`;
}

function getLocalTimeZoneLabel() {
  try {
    const parts = new Intl.DateTimeFormat([], { timeZoneName: 'short' }).formatToParts(new Date());
    const tz = parts.find((p) => p.type === 'timeZoneName')?.value;
    return tz ? `Your time (${tz})` : 'Your local time';
  } catch {
    return 'Your local time';
  }
}

function currentReplayOffset() {
  if (!replayEpisode) return 0;
  const elapsedSec = Math.max(0, (performance.now() - replayReplyAt) / 1000);
  const raw = Math.max(0, replayBaseOffset + elapsedSec);
  if (typeof replayEpisode.duration === 'number' && replayEpisode.duration > 1) {
    return Math.min(replayEpisode.duration - 0.5, raw);
  }
  return raw;
}

function updateElapsed() {
  if (mode === 'live' && typeof liveSince === 'number') {
    elapsedEl.textContent = formatElapsed(Math.max(0, Date.now() - liveSince));
  }
}

function renderUpcoming() {
  if (!isStationMode || !upcomingSection) return;
  stationLinksEl.hidden = false;

  while (upcomingListEl.firstChild) upcomingListEl.removeChild(upcomingListEl.firstChild);

  if (!upcoming || upcoming.length === 0) {
    upcomingSection.hidden = true;
    return;
  }

  upcomingSection.hidden = false;
  if (tzNoteEl) tzNoteEl.textContent = getLocalTimeZoneLabel();

  for (const item of upcoming) {
    const li = document.createElement('li');
    li.className = 'listen-upcoming-item';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'listen-upcoming-title-wrap';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'listen-upcoming-title';
    titleSpan.textContent = item.title || 'Scheduled show';
    titleWrap.appendChild(titleSpan);

    if (item.weekly) {
      const badge = document.createElement('span');
      badge.className = 'listen-upcoming-weekly';
      badge.textContent = 'Weekly';
      titleWrap.appendChild(badge);
    }

    const timeSpan = document.createElement('span');
    timeSpan.className = 'listen-upcoming-time';
    timeSpan.textContent = formatUpcomingTime(item.at);

    li.appendChild(titleWrap);
    li.appendChild(timeSpan);
    upcomingListEl.appendChild(li);
  }
}

function renderFriends() {
  if (!isStationMode || !friendsSection || !friendsListEl) return;
  while (friendsListEl.firstChild) friendsListEl.removeChild(friendsListEl.firstChild);

  // Never show unreachable or changed friends to listeners
  const visible = (friends || []).filter((f) => (
    f && f.status !== 'unreachable' && f.status !== 'changed' && (f.name || f.url)
  ));

  if (visible.length === 0) {
    friendsSection.hidden = true;
    return;
  }

  friendsSection.hidden = false;
  for (const friend of visible) {
    const li = document.createElement('li');
    li.className = 'listen-friend-item';

    const listenHref = safeHttpUrl(friend.listenUrl || friend.url);
    const displayName = (typeof friend.name === 'string' && friend.name.trim())
      ? friend.name.trim()
      : (friend.url || 'Friend station');

    const topRow = document.createElement('div');
    topRow.className = 'listen-friend-top';

    if (listenHref) {
      const link = document.createElement('a');
      link.className = 'listen-friend-name';
      link.href = listenHref;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = displayName;
      topRow.appendChild(link);
    } else {
      const nameSpan = document.createElement('span');
      nameSpan.className = 'listen-friend-name';
      nameSpan.textContent = displayName;
      topRow.appendChild(nameSpan);
    }
    li.appendChild(topRow);

    if (typeof friend.description === 'string' && friend.description.trim()) {
      const desc = document.createElement('p');
      desc.className = 'listen-friend-desc';
      desc.textContent = friend.description.trim();
      li.appendChild(desc);
    }

    if (friend.live && typeof friend.live === 'object') {
      const liveTitle = typeof friend.live.title === 'string' && friend.live.title.trim()
        ? friend.live.title.trim()
        : 'Live now';
      const liveWrap = listenHref ? document.createElement('a') : document.createElement('div');
      liveWrap.className = 'listen-friend-live';
      if (listenHref) {
        liveWrap.href = listenHref;
        liveWrap.target = '_blank';
        liveWrap.rel = 'noopener noreferrer';
      }
      const pill = document.createElement('span');
      pill.className = 'listen-friend-live-pill';
      pill.textContent = 'Live';
      const titleSpan = document.createElement('span');
      titleSpan.textContent = liveTitle;
      liveWrap.appendChild(pill);
      liveWrap.appendChild(titleSpan);
      li.appendChild(liveWrap);
    }

    friendsListEl.appendChild(li);
  }
}

function renderCarriedCredit() {
  if (!carriedCreditEl) return;
  while (carriedCreditEl.firstChild) carriedCreditEl.removeChild(carriedCreditEl.firstChild);

  if (mode !== 'live' || !carriedFrom || !carriedFrom.name) {
    carriedCreditEl.hidden = true;
    return;
  }

  carriedCreditEl.hidden = false;
  carriedCreditEl.appendChild(document.createTextNode('From '));
  const href = safeHttpUrl(carriedFrom.url);
  if (href) {
    const link = document.createElement('a');
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = carriedFrom.name;
    carriedCreditEl.appendChild(link);
  } else {
    const span = document.createElement('span');
    span.textContent = carriedFrom.name;
    carriedCreditEl.appendChild(span);
  }
}

function renderStatus() {
  const isLive = mode === 'live';
  const isReplay = mode === 'replay';
  const isCarried = isLive && !activeRoomId && Boolean(carriedStreamUrl);

  document.body.classList.toggle('is-live', isLive);
  statusEl.classList.toggle('is-live', isLive);
  statusEl.classList.toggle('is-archive', isReplay);

  if (!hasLoadedOnce) {
    statusTextEl.textContent = 'Checking station\u2026';
  } else if (isLive) {
    statusTextEl.textContent = 'Live now';
  } else if (isReplay) {
    statusTextEl.textContent = 'From the archive';
  } else {
    statusTextEl.textContent = 'Off air right now';
  }

  // Title, author, and carried-show credit (textContent only)
  const hasTitle = (isLive || isReplay) && Boolean(showTitle);
  const hasCredit = isCarried && Boolean(carriedFrom?.name);
  nowPlayingEl.hidden = !hasTitle && !hasCredit;
  showTitleEl.hidden = !hasTitle;
  showTitleEl.textContent = hasTitle ? showTitle : '';
  showAuthorEl.hidden = !isReplay || !showAuthor;
  showAuthorEl.textContent = isReplay && showAuthor ? showAuthor : '';
  renderCarriedCredit();

  // Live metadata: show elapsed when known; say nothing about listeners when null
  if (isLive) {
    const hasSince = typeof liveSince === 'number';
    const hasListeners = typeof listeners === 'number';
    elapsedEl.hidden = !hasSince;
    listenersEl.hidden = !hasListeners;
    if (hasSince) updateElapsed();
    if (hasListeners) {
      listenersEl.textContent = listeners === 1 ? '1 listening' : `${listeners} listening`;
    } else {
      listenersEl.textContent = '';
    }
    metaEl.hidden = !hasSince && !hasListeners;
  } else {
    metaEl.hidden = true;
  }

  // Play button
  playBtn.disabled = false;
  playBtn.classList.toggle('is-playing', wantPlaying);
  playBtn.classList.toggle('is-archive', wantPlaying && isReplay);
  playBtn.setAttribute('aria-pressed', String(wantPlaying));
  playBtn.setAttribute('aria-label', wantPlaying ? 'Pause radio stream' : 'Play radio stream');
  playIcon.toggleAttribute('hidden', wantPlaying);
  pauseIcon.toggleAttribute('hidden', !wantPlaying);
  playLabel.textContent = wantPlaying ? 'Pause' : 'Listen';

  // Live captions available ONLY when listening to a local room (never carried shows or archive)
  const canShowCC = Boolean(activeRoomId) && (!isStationMode || isLive);
  if (ccRow) ccRow.hidden = !canShowCC;
  if (!canShowCC) {
    closeCaptionsStream();
    captionsBox.hidden = true;
  } else {
    renderCaptions();
  }
  askForm.hidden = !(activeRoomId && mode === 'live');

  // Helpful quiet note when off air & not pressing play yet
  if (!wantPlaying && hasLoadedOnce && mode === 'off' && isStationMode && upcoming.length > 0) {
    const next = upcoming[0];
    noteEl.textContent = `Next up: ${next.title || 'Scheduled show'} \u2014 ${formatUpcomingTime(next.at)}`;
  } else if (!wantPlaying && mode !== 'off' && noteEl.textContent.startsWith('Next up:')) {
    noteEl.textContent = '';
  }

  renderUpcoming();

  // Announce meaningful status transitions ONCE to screen readers (never on every poll)
  if (hasLoadedOnce) {
    const creditKey = carriedFrom?.name || '';
    const announceKey = `${mode}:${showTitle || ''}:${creditKey}`;
    if (isLive) {
      const fromPart = creditKey ? ` from ${creditKey}` : '';
      announceOnce(
        announceKey,
        showTitle ? `Live now${fromPart}: ${showTitle}` : `Live now${fromPart}.`
      );
    } else if (isReplay) {
      announceOnce(announceKey, showTitle ? `From the archive: ${showTitle}` : 'Playing from the archive.');
    } else {
      const nextText = upcoming[0]
        ? ` Next up: ${upcoming[0].title || 'Scheduled show'}, ${formatUpcomingTime(upcoming[0].at)}.`
        : '';
      announceOnce(announceKey, `Off air right now.${nextText}`);
    }
  }
}

// === CAPTIONS IN YOUR LANGUAGE ===
// The browser translates on this device. Browsers that cannot do it do not show the choice.

const LANGUAGES = ['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'pl', 'uk', 'tr', 'ar', 'hi', 'ja', 'ko', 'zh'];
const languageSelect = document.getElementById('cc-language');
let language = '';             // '' shows what was said, as it was said
let translator = null;
let pair = '';                 // which languages it is for
let spoken = null;             // what they speak on this show, once somebody has

if ('Translator' in self && languageSelect) {
  const say = (code) => {
    const name = new Intl.DisplayNames([code], { type: 'language' }).of(code);
    return name[0].toLocaleUpperCase(code) + name.slice(1);
  };
  languageSelect.append(new Option('As spoken', ''), ...LANGUAGES.map((code) => new Option(say(code), code)));
  languageSelect.addEventListener('change', () => {
    language = languageSelect.value;
    for (const line of captionLines) delete line.translated;
    renderCaptions();
    if (!language) return;
    // At once, because only a click allows a download
    if (captionLines.length) captionLines.forEach(translate);
    else translatorBetween(spoken || 'en', language).catch((error) => cannotTranslate(language, error));
  });
}

/** Which language is being spoken? The same answer is good for the whole visit. */
async function spokenLanguage(text) {
  if (!('LanguageDetector' in self)) return 'en';
  const detector = await self.LanguageDetector.create();
  const [best] = await detector.detect(text);
  return best && best.confidence > 0.6 ? best.detectedLanguage : 'en';
}

function translatorBetween(from, to) {
  if (pair !== `${from} ${to}`) {
    pair = `${from} ${to}`;
    translator = from === to ? Promise.resolve(null) : self.Translator.create({ sourceLanguage: from, targetLanguage: to });
  }
  return translator;
}

async function translate(entry) {
  const wanted = language;
  try {
    spoken ??= (await spokenLanguage(entry.text)).split('-')[0];
    const ready = await translatorBetween(spoken, wanted);
    const translated = ready ? await ready.translate(entry.text) : '';
    if (language !== wanted) return;
    entry.translated = translated;
    renderCaptions();
  } catch (error) {
    cannotTranslate(wanted, error);
  }
}

function cannotTranslate(wanted, error) {
  if (language !== wanted) return;
  console.warn('Captions could not be translated:', error);
  language = '';
  pair = '';
  languageSelect.value = '';
  noteEl.textContent = 'This browser cannot translate into that language right now.';
}

// === ASK THE HOSTS ===

const askForm = document.getElementById('ask-form');
const askText = document.getElementById('ask-text');
const askNote = document.getElementById('ask-note');

askForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const send = askForm.querySelector('button');
  send.disabled = true;
  askNote.textContent = '';
  try {
    const response = await fetch(`/api/live/${encodeURIComponent(activeRoomId)}/questions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: askText.value, name: document.getElementById('ask-name').value }),
    });
    const { error } = await response.json();
    if (!response.ok) throw new Error(error);
    askText.value = '';
    askNote.textContent = 'Sent. The hosts can see it now.';
  } catch (error) {
    askNote.textContent = error instanceof TypeError ? 'You seem to be offline. Try again in a moment.' : error.message;
  } finally {
    send.disabled = false;
  }
});

// === LIVE CAPTIONS (EVENT SOURCE) ===

function renderCaptions() {
  if (!ccBtn || !captionsBox || !captionsStatusEl || !captionsLinesEl) return;
  const canShowCC = Boolean(activeRoomId) && (!isStationMode || mode === 'live');
  ccBtn.setAttribute('aria-pressed', String(captionsEnabled));
  ccBtn.setAttribute('aria-label', captionsEnabled ? 'Turn off live captions' : 'Turn on live captions');
  captionsBox.hidden = !captionsEnabled || !canShowCC;
  if (languageSelect) languageSelect.hidden = captionsBox.hidden || !languageSelect.length;
  if (!captionsEnabled || !canShowCC) return;

  while (captionsLinesEl.firstChild) {
    captionsLinesEl.removeChild(captionsLinesEl.firstChild);
  }

  if (captionsUnavailableMsg) {
    captionsStatusEl.hidden = false;
    captionsStatusEl.textContent = captionsUnavailableMsg;
    return;
  }

  if (captionLines.length === 0) {
    captionsStatusEl.hidden = false;
    captionsStatusEl.textContent = mode === 'live'
      ? 'Listening for speech\u2026'
      : 'Captions will appear here once the show is live.';
    return;
  }

  captionsStatusEl.hidden = true;
  for (const item of captionLines) {
    const line = document.createElement('p');
    line.className = 'listen-caption-line';
    if (item.speaker) {
      const spk = document.createElement('span');
      spk.className = item.ai ? 'listen-caption-speaker is-ai' : 'listen-caption-speaker';
      spk.textContent = item.ai ? `${item.speaker} (AI):` : `${item.speaker}:`;
      line.appendChild(spk);
    }
    line.appendChild(document.createTextNode(item.translated || item.text));
    if (item.translated) line.lang = language;
    captionsLinesEl.appendChild(line);
  }
}

function closeCaptionsStream() {
  if (captionSource) {
    captionSource.close();
    captionSource = null;
  }
  captionRoomId = '';
}

function syncCaptionsStream() {
  const canShowCC = Boolean(activeRoomId) && (!isStationMode || mode === 'live');
  if (!captionsEnabled || !canShowCC || typeof EventSource === 'undefined') {
    closeCaptionsStream();
    return;
  }
  if (captionSource && captionRoomId === activeRoomId) return;

  closeCaptionsStream();
  captionRoomId = activeRoomId;
  captionLines = [];
  captionsUnavailableMsg = '';
  renderCaptions();

  const es = new EventSource(`/api/live/${encodeURIComponent(activeRoomId)}/captions`);
  captionSource = es;

  es.addEventListener('caption-status', (e) => {
    try {
      const { status, message } = JSON.parse(e.data);
      captionsUnavailableMsg = status === 'unavailable'
        ? message || 'Live captions are not available on this station right now.'
        : '';
      renderCaptions();
    } catch {
      // Ignore malformed status event
    }
  });

  es.addEventListener('caption', (e) => {
    try {
      const data = JSON.parse(e.data);
      const text = typeof data?.text === 'string' ? data.text.trim() : '';
      if (!text) return;
      captionsUnavailableMsg = '';
      const entry = {
        id: data.id ?? `${data.start}-${Date.now()}`,
        speaker: typeof data.speaker === 'string' ? data.speaker.trim() : '',
        text,
        ai: data.ai === true,
      };
      const existingIdx = captionLines.findIndex((c) => c.id === entry.id);
      if (existingIdx !== -1) {
        captionLines[existingIdx] = entry;
      } else {
        captionLines = [...captionLines, entry].slice(-2);
      }
      renderCaptions();
      if (language) translate(entry);
    } catch {
      // Ignore malformed caption payload
    }
  });

  es.addEventListener('error', () => {
    if (!captionsEnabled || captionSource !== es) return;
    if (es.readyState === EventSource.CLOSED && !captionsUnavailableMsg) {
      captionsUnavailableMsg = 'Live captions are not available right now.';
      renderCaptions();
    }
  });
}

// === AUDIO PLAYBACK & TRANSITIONS (LIVE <-> CARRIED <-> REPLAY <-> OFF) ===

function clearReconnect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function stopAudio({ keepNote = false } = {}) {
  clearReconnect();
  pendingReplaySeek = null;
  currentMediaKey = '';
  reconnectAttempt = 0;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  if (!keepNote) {
    noteEl.textContent = mode === 'off' ? '' : 'Paused.';
  }
}

function startLiveUrl(streamHref, mediaKey) {
  if (!wantPlaying || !streamHref) return;
  clearReconnect();
  pendingReplaySeek = null;
  currentMediaKey = mediaKey;
  noteEl.textContent = 'Tuning in\u2026';
  audio.src = withCacheBuster(streamHref);
  audio.load();
  const promise = audio.play();
  if (promise && typeof promise.catch === 'function') {
    promise.catch(() => scheduleReconnect());
  }
}

function startReplayStream(episode) {
  const safeAudio = safeHttpUrl(episode?.audioUrl);
  if (!wantPlaying || !safeAudio) return;
  clearReconnect();
  currentMediaKey = `replay:${episode.id}`;
  pendingReplaySeek = currentReplayOffset();
  noteEl.textContent = 'Tuning into the archive\u2026';
  audio.src = safeAudio;
  audio.load();
}

function syncPlayback({ forceRestart = false } = {}) {
  if (!wantPlaying) return;

  if (mode === 'live' && activeRoomId) {
    const desiredKey = `live:${activeRoomId}`;
    if (forceRestart || currentMediaKey !== desiredKey || audio.paused || audio.ended || audio.error) {
      reconnectAttempt = 0;
      startLiveUrl(`/live/${encodeURIComponent(activeRoomId)}`, desiredKey);
    }
    return;
  }

  if (mode === 'live' && carriedStreamUrl) {
    const desiredKey = `carried:${carriedStreamUrl}`;
    if (forceRestart || currentMediaKey !== desiredKey || audio.paused || audio.ended || audio.error) {
      reconnectAttempt = 0;
      startLiveUrl(carriedStreamUrl, desiredKey);
    }
    return;
  }

  if (mode === 'replay' && replayEpisode?.audioUrl) {
    const desiredKey = `replay:${replayEpisode.id}`;
    if (forceRestart || currentMediaKey !== desiredKey || audio.paused || audio.ended || audio.error) {
      reconnectAttempt = 0;
      startReplayStream(replayEpisode);
    }
    return;
  }

  stopAudio({ keepNote: true });
  noteEl.textContent = isStationMode
    ? 'Off air right now \u2014 will start automatically when the station is on.'
    : 'Off air right now \u2014 will connect automatically when the show starts.';
}

function scheduleReconnect() {
  if (!wantPlaying) return;
  clearReconnect();
  const delays = [1500, 3000, 5000, 8000];
  const delay = delays[Math.min(reconnectAttempt, delays.length - 1)];
  reconnectAttempt += 1;

  if (mode === 'live') {
    noteEl.textContent = 'Signal dropped \u2014 reconnecting\u2026';
  } else if (mode === 'replay') {
    noteEl.textContent = 'Reconnecting to the archive\u2026';
  } else {
    noteEl.textContent = 'Off air right now \u2014 waiting for the station.';
  }

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!wantPlaying) return;
    pollNow();
  }, delay);
}

audio.addEventListener('loadedmetadata', () => {
  if (!wantPlaying || pendingReplaySeek === null || mode !== 'replay') return;
  const target = currentReplayOffset();
  pendingReplaySeek = null;
  const dur = Number.isFinite(audio.duration) ? audio.duration : (replayEpisode?.duration || Infinity);
  if (target >= dur - 0.5) {
    pollNow();
    return;
  }
  try {
    audio.currentTime = Math.max(0, target);
  } catch {
    // Ignore if stream is not seekable yet
  }
  const promise = audio.play();
  if (promise && typeof promise.catch === 'function') {
    promise.catch(() => scheduleReconnect());
  }
});

audio.addEventListener('playing', () => {
  reconnectAttempt = 0;
  noteEl.textContent = mode === 'replay' ? 'Listening to the archive.' : 'Listening live.';
});

audio.addEventListener('waiting', () => {
  if (wantPlaying) noteEl.textContent = 'Buffering\u2026';
});

audio.addEventListener('ended', () => {
  if (!wantPlaying) return;
  currentMediaKey = '';
  if (isStationMode) {
    pollNow();
  } else {
    scheduleReconnect();
  }
});

audio.addEventListener('error', () => {
  if (wantPlaying && audio.getAttribute('src')) {
    scheduleReconnect();
  }
});

audio.addEventListener('stalled', () => {
  if (wantPlaying && mode === 'live') {
    scheduleReconnect();
  }
});

// === POLLING ===

async function fetchStationMetaForRoomMode() {
  try {
    const res = await fetch('/api/station', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (data && typeof data.name === 'string' && data.name.trim()) {
      stationNameEl.textContent = data.name.trim();
      document.title = `${data.name.trim()} \u2014 Listen Live`;
    }
  } catch {
    // Keep default name
  }
}

async function pollRoomStatus() {
  try {
    const res = await fetch(`/api/live/${encodeURIComponent(fixedRoomId)}`, { cache: 'no-store' });
    hasLoadedOnce = true;
    if (res.ok) {
      const data = await res.json();
      const prevMode = mode;
      mode = data && data.live ? 'live' : 'off';
      liveSince = typeof data?.since === 'number' ? data.since : null;
      listeners = typeof data?.listeners === 'number' ? data.listeners : null;
      renderStatus();
      syncCaptionsStream();
      if (wantPlaying && (mode !== prevMode || (mode === 'live' && (audio.paused || audio.ended || audio.error)))) {
        syncPlayback();
      }
      return;
    }
    mode = 'off';
    liveSince = null;
    listeners = null;
    renderStatus();
  } catch {
    hasLoadedOnce = true;
    mode = 'off';
    liveSince = null;
    listeners = null;
    renderStatus();
    if (wantPlaying) noteEl.textContent = 'Cannot reach station \u2014 retrying\u2026';
  }
}

async function pollStationNow() {
  try {
    const res = await fetch('/api/station/now', { cache: 'no-store' });
    const receivedAt = performance.now();
    hasLoadedOnce = true;
    if (!res.ok) {
      mode = 'off';
      renderStatus();
      return;
    }
    const data = await res.json();

    if (typeof data.name === 'string' && data.name.trim()) {
      stationNameEl.textContent = data.name.trim();
      document.title = `${data.name.trim()} \u2014 Radio`;
    }
    const desc = typeof data.description === 'string' ? data.description.trim() : '';
    stationDescEl.hidden = !desc;
    stationDescEl.textContent = desc;

    const prevKey = `${mode}:${activeRoomId}:${carriedStreamUrl}:${replayEpisode?.id || ''}`;
    mode = data.mode === 'live' || data.mode === 'replay' ? data.mode : 'off';
    showTitle = typeof data.title === 'string' ? data.title.trim() : '';
    upcoming = Array.isArray(data.upcoming) ? data.upcoming : [];

    if (mode === 'live') {
      const room = typeof data.room === 'string' ? data.room.trim() : '';
      const safeStream = !room ? safeHttpUrl(data.streamUrl) : null;
      if (room) {
        activeRoomId = room;
        carriedStreamUrl = '';
        carriedFrom = null;
        liveSince = typeof data.since === 'number' ? data.since : null;
        listeners = typeof data.listeners === 'number' ? data.listeners : null;
      } else if (safeStream) {
        activeRoomId = '';
        carriedStreamUrl = safeStream;
        carriedFrom = data.from && typeof data.from === 'object'
          ? {
            name: typeof data.from.name === 'string' ? data.from.name.trim() : '',
            url: safeHttpUrl(data.from.url),
          }
          : null;
        liveSince = typeof data.since === 'number' ? data.since : null;
        listeners = null; // carried shows have no listener count here
      } else {
        mode = 'off';
        activeRoomId = '';
        carriedStreamUrl = '';
        carriedFrom = null;
        liveSince = null;
        listeners = null;
      }
      replayEpisode = null;
      showAuthor = '';
    } else if (mode === 'replay' && data.episode && safeHttpUrl(data.episode.audioUrl)) {
      activeRoomId = '';
      carriedStreamUrl = '';
      carriedFrom = null;
      liveSince = null;
      listeners = null;
      replayEpisode = {
        ...data.episode,
        audioUrl: safeHttpUrl(data.episode.audioUrl),
      };
      replayBaseOffset = typeof data.offset === 'number' ? Math.max(0, data.offset) : 0;
      replayReplyAt = receivedAt;
      showAuthor = typeof data.episode.author === 'string' ? data.episode.author.trim() : '';
    } else {
      mode = 'off';
      activeRoomId = '';
      carriedStreamUrl = '';
      carriedFrom = null;
      liveSince = null;
      listeners = null;
      replayEpisode = null;
      showAuthor = '';
    }

    renderStatus();
    syncCaptionsStream();

    const nextKey = `${mode}:${activeRoomId}:${carriedStreamUrl}:${replayEpisode?.id || ''}`;
    if (wantPlaying) {
      if (nextKey !== prevKey) {
        syncPlayback({ forceRestart: true });
      } else if ((mode === 'live' || mode === 'replay') && (audio.paused || audio.ended || audio.error)) {
        syncPlayback();
      }
    }
  } catch {
    hasLoadedOnce = true;
    renderStatus();
    if (wantPlaying) noteEl.textContent = 'Cannot reach station \u2014 retrying\u2026';
  }
}

async function pollFriends() {
  if (!isStationMode) return;
  try {
    const res = await fetch('/api/station/friends', { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    friends = Array.isArray(data?.friends) ? data.friends : [];
    renderFriends();
  } catch {
    // Keep last known friends silently
  }
}

function scheduleNextPoll() {
  clearTimeout(pollTimer);
  const delay = isStationMode
    ? (document.visibilityState === 'hidden' ? STATION_POLL_HIDDEN_MS : STATION_POLL_VISIBLE_MS)
    : ROOM_POLL_MS;
  pollTimer = setTimeout(() => {
    pollNow();
  }, delay);
}

function scheduleNextFriendsPoll() {
  if (!isStationMode) return;
  clearTimeout(friendsTimer);
  const delay = document.visibilityState === 'hidden' ? FRIENDS_POLL_HIDDEN_MS : FRIENDS_POLL_VISIBLE_MS;
  friendsTimer = setTimeout(async () => {
    await pollFriends();
    scheduleNextFriendsPoll();
  }, delay);
}

async function pollNow() {
  clearTimeout(pollTimer);
  if (isStationMode) {
    await pollStationNow();
  } else {
    await pollRoomStatus();
  }
  scheduleNextPoll();
}

// === USER INTERACTIONS ===

playBtn.addEventListener('click', () => {
  wantPlaying = !wantPlaying;
  renderStatus();
  if (wantPlaying) {
    reconnectAttempt = 0;
    if (mode === 'off') {
      syncPlayback();
      pollNow();
    } else {
      syncPlayback({ forceRestart: true });
    }
  } else {
    stopAudio();
  }
});

if (ccBtn) {
  ccBtn.addEventListener('click', () => {
    captionsEnabled = !captionsEnabled;
    try {
      localStorage.setItem(CC_STORAGE_KEY, captionsEnabled ? '1' : '0');
    } catch {
      // Ignore storage errors
    }
    if (captionsEnabled) {
      syncCaptionsStream();
      renderCaptions();
    } else {
      closeCaptionsStream();
      renderCaptions();
    }
  });
}

volumeSlider.addEventListener('input', () => {
  const val = Number(volumeSlider.value);
  audio.volume = Math.max(0, Math.min(1, val / 100));
  volumePct.textContent = `${val}%`;
});

document.addEventListener('visibilitychange', () => {
  if (isStationMode) {
    if (document.visibilityState === 'visible') {
      pollNow();
      scheduleNextFriendsPoll();
    } else {
      scheduleNextPoll();
      scheduleNextFriendsPoll();
    }
  }
});

audio.volume = 0.9;
renderStatus();
if (!isStationMode) {
  fetchStationMetaForRoomMode();
} else {
  pollFriends().then(() => scheduleNextFriendsPoll());
}
pollNow();
setInterval(updateElapsed, 1000);
