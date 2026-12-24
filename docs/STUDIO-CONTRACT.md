# Studio contract

How the parts of the studio fit together, and who owns which files while it is
being built. If the code and this file disagree, fix one of them the same day.

## What we are building

Anyone can run a radio show. One click puts you on air. Guests join from a link.
A crew of agents watches the studio and speaks up only when something needs doing.

Rules for every decision:

1. **One obvious next step.** Each screen has one primary button.
2. **Plain words.** "Go live", "Invite a guest", "You're muted". Never "program
   bus", "ICE", "SDP" or "gain staging" in the interface.
3. **Nothing to set up.** `npm start`, open the page, click. No Docker, no
   Icecast, no API key. Those are optional upgrades.
4. **Never lie about state.** "On air" appears only when listeners can really
   hear the show. Unknown is shown as unknown. No invented numbers.
5. **No frameworks, no build step, no CDN.** ES modules and the existing "Signal"
   design tokens in `web/css/studio.css`.

## Audio model

Every person sends **one** track to every other person: their mic, plus any
sound clips they play. Each browser builds two mixes:

```
PROGRAM = everyone, including me      -> on air, recording, meters
MONITOR = everyone except me          -> my headphones (this is the mix-minus)
```

A person therefore hears every other voice exactly once and never hears
themselves. There are no second "return feed" tracks between browsers.

The host's faders and mutes are broadcast, so all browsers use the same mix.

## The `Studio` object

`web/js/studio.js` exports `class Studio extends EventTarget`. The interface
reads `studio.state` and calls actions. It never touches WebRTC, Web Audio or the
WebSocket directly.

```js
studio.state = {
  server: 'connecting' | 'ready' | 'offline',
  phase: 'lobby' | 'joining' | 'waiting' | 'studio' | 'ended',
  joiningExisting: boolean,          // the URL carries a room
  error: null | { code, message },   // message is plain words, ready to show
  me: { peerId, name, role, muted }, // role: 'host' | 'ops' | 'guest'
  room: null | { id, listenUrl },
  people: [{ peerId, name, role, isSelf, muted, mutedBy, gain, link }],
      // mutedBy: null | 'self' | 'producer'; gain: 0..200 (percent)
      // link: 'connecting' | 'good' | 'poor' | 'lost'
  waiting: [{ peerId, name }],       // guests in the green room (host/ops only)
  onAir: { status: 'off' | 'starting' | 'live' | 'error', since, listeners, message },
      // since: epoch ms or null; listeners: number or null when unknown
  recording: { status: 'off' | 'recording' | 'ready', since, tracks: [{ id, name, size }] },
  carts: [{ id, name, duration, playing }],     // sound clips
  cues: [Cue],                                  // newest first
  mics: [{ deviceId, label }], micId
}
```

Events: `change` (state changed; coalesced to at most one per frame) and
`levels` (about 20 per second, `detail` is a `Map` of peerId -> 0..1, plus the
key `'program'`). Do not re-render the page on `levels`; only move meters.

Actions (async ones reject with an Error whose message can be shown as is):

```
start({ name })            host: open mic, make a room, go on air, start recording
join({ name })             guest: open mic, ask to join the room in the URL
leave()
toggleMute()               my own mic
setPersonMuted(peerId, muted)      setPersonGain(peerId, percent)
admit(peerId)              decline(peerId)              removePerson(peerId)
goOnAir()                  goOffAir()
startRecording()           stopRecording()              downloadRecording(trackId | 'all')
inviteLink(role)           -> Promise<string>, role 'guest' | 'ops'
addCart(file)              playCart(id)                 stopCart(id)
dismissCue(id)             actOnCue(id)
setMic(deviceId)
```

## Crew

A `Cue` is a short, specific suggestion from the crew:

```js
{ id, at, kind, severity: 'info' | 'warn' | 'urgent', text, from,
  peerId?, action?: { label, type, args } }
```

`action.type` is one of: `mute`, `unmute`, `gain`, `admit`, `goOnAir`. Crew
members **suggest**. A person presses the button. Nothing the crew does changes
the show on its own.

- `web/js/crew.js` exports `class Crew`. `crew.observe(snapshot)` is called about
  4 times a second and returns new `Cue`s. It is a pure rule engine: no DOM, no
  network, no timers, and time comes from `snapshot.now`, so it runs in Node tests.
- `snapshot = { now, onAirSince, people: [{ peerId, name, role, isSelf, muted,
  gain, link, level, peak }], waiting: [{ peerId, name, since }], recording }`
  where `level` (RMS) and `peak` are 0..1.
- `server/lib/studio-api.js` lets outside agents (Claude, Gemini, Copilot, a
  shell script) watch a room and post cues, with a crew token made by the host.

## Built-in relay

`server/lib/live-relay.js` turns the host's WebM/Opus chunks into an endless HTTP
stream for listeners, with no Icecast. A listener who arrives late gets the
cached init segment and then starts at the next Cluster boundary.

```js
class LiveRelay extends EventEmitter {
  start(roomId, { mimeType })        // begins a broadcast
  push(roomId, buffer)               // arbitrary chunk boundaries
  stop(roomId)                       // ends every listener's response cleanly
  addListener_(roomId, req, res)     // writes headers, streams, cleans up on close
  info(roomId)                       // null | { live, since, listeners }
}
// emits 'listeners' { roomId, listeners }
```

A slow listener must never slow the others or grow memory without limit: drop
that listener once more than 1 MB is buffered for them.

## Additions to the Studio state

- `state.returningAs`: null | 'host' | 'ops' | 'guest'. Set when this tab was in the show before a reload.
- `state.endedAfterMs`: number | null, on the 'ended' screen.
- `state.recording.status` is 'recording' for **everyone** while the host records, so guests can see it too. Guests never have `tracks`.
- `state.recording.tracks[].quality`: 'mix' | 'original' (recorded in that person's browser) | 'network' (heard over the internet; the original may still arrive and replace it) | 'zip' (the originals exist in several parts, so they are in "Download everything" only).
- `state.upload`: null | `{ sent, total, done }`, bytes of this browser's own recordings on their way to the station. Until `done`, ask people to keep the page open.
- `studio.crewAccess()` → Promise of `{ url, token }` for inviting an outside agent (host and co-hosts).
- `studio.editEpisode()` → Promise. Host, on the 'ended' screen: creates an episode from this show and opens the editor.
- `state.pastShows`: `[{ id, startedAt }]`, newest first: shows hosted from this browser in the last 7 days. `studio.openPastShow(id)` → Promise, from the lobby or the ended screen: shows that show's 'ended' screen, with its recordings and the editor. `endedAfterMs` is null then.
- `state.onStation`: true while this show is on the station's permanent address. `studio.claimStation({ title, stationKey? })` → Promise, host and co-hosts. The key is remembered in this browser; without one it rejects with `code: 'station'` and a message to show next to a key field.
- 'levels' are also sent while waiting in the green room, for a mic check.

## Episodes: edit the audio by editing the text

An episode is made from the takes of one show (`server/lib/takes.js`).

```
POST   /api/episodes            Bearer host room token        -> 201 { id, token }
GET    /api/episodes/:id        Bearer episode token          -> Episode
PATCH  /api/episodes/:id        { title?, description?, author?, cuts?, chapters?, source? } -> Episode
GET    /api/episodes/:id/audio  the uncut show, for the editor (Range supported)
POST   /api/episodes/:id/render -> 202 Episode                makes the finished MP3
GET    /api/episodes/:id/file   the finished MP3 (Range supported)
POST   /api/episodes/:id/publish   { stationKey } -> Episode
DELETE /api/episodes/:id/publish   { stationKey } -> Episode
DELETE /api/episodes/:id        -> { deleted: true }, 409 while published
POST   /api/episodes/:id/notes  -> { title, description, chapters }   suggestions from a local language model
GET    /podcast.xml             public feed of published episodes
GET    /episodes/:id.mp3        public, published episodes only (Range supported)
```

Episode:

```js
{
  id, title, description, author, createdAt,
  status: 'preparing' | 'ready' | 'rendering' | 'rendered' | 'failed',
  progress: 0..1 | null,       // while preparing or rendering
  message: string | null,      // plain words, when something failed or is missing
  duration,                    // seconds, uncut
  source: 'mix' | 'originals', // the show as broadcast, or the clean voices mixed again
  transcript: 'ready' | 'unavailable' | 'preparing',
  words: [{ id, start, end, text, speaker }],  // seconds; ordered by start
  speakers: [{ id, name }],
  peaks: number[],             // up to 2000 values 0..1 for a waveform
  silences: [{ start, end }],  // pauses over 1.2 s
  cuts: [{ start, end }],      // removed parts, sorted, never overlapping
  chapters: [{ at, title }],   // times in the UNCUT show
  editedDuration,
  published: null | { at, url },
  deletesAt: number | null,    // epoch ms; null when published or kept for good
  feedUrl
}
```

- Each voice take is transcribed separately, so every word has a certain speaker.
- With no whisper.cpp installed, `transcript` is 'unavailable' and everything else still works from the waveform.
- Cuts are never destructive. The original takes are not touched.
- The episode token is a JWT `{ episodeId, type: 'episode' }` without expiry. The browser keeps it in localStorage.
- The media routes also accept the token as `?token=`, because `<audio>` cannot send headers.
- The station key proves that someone runs this station: `STATION_KEY`, or one made at first start, kept in `data/station-key`, and printed in the server's log. Anyone may edit their own episode; only the station's owner may put it in the feed.

Ownership, second phase: `server/lib/episodes.js`, `tests/test-episodes.mjs` = episode agent. `server/lib/podcast.js`, `tests/test-podcast.mjs` = Copilot. `web/edit.html`, `web/css/editor.css`, `web/js/ui/editor*.js` and all existing UI files = Gemini. `web/js/studio.js`, `server/server.js` and the rest = Claude.

## The station: one address that never changes

`listen.html?room=…` is one show. `listen.html` without a room is the station:

```
GET /api/station/now -> {
  now,                        // the server's clock, epoch ms
  name, description,
  mode: 'live' | 'replay' | 'off',
  title,                      // of the show or the episode; absent when off
  room, since, listeners,     // live: play /live/<room>
  episode: { id, author, duration, audioUrl }, offset,   // replay: play audioUrl from offset seconds
  upcoming: [{ title, at, weekly }]    // the next five
}
GET /api/station/schedule -> { shows: [{ title, at, weekly }] }
PUT /api/station/schedule { stationKey, shows } -> { shows, upcoming }
GET /station.ics           the schedule for calendar apps
```

Between shows the station replays its published episodes. The clock decides what
is on, so everyone hears the same moment. Nothing runs on the server for it.

## Who may do what

The server decides; the interface only hides what would be refused.

- **A show starts with one message**, `create-or-join-room` without a room. Naming a room that does not exist gives `no-room`, unless the sender holds that room's own token (a host coming back after the station restarted).
- **Tokens** (all signed by the station): room token 7 days, invite 4 hours, crew token 12 hours, episode token no expiry. Removing someone revokes their room token, the crew tokens they made and, for a co-host, their invite. Revocations survive a restart (`data/revoked.json`).
- **A place belongs to a token.** After a lost connection a place is kept for 12 seconds, and only its token can take it again.
- **WebRTC messages** pass only between people in the same show. The green room is outside.
- **Mute.** A microphone is open only if neither its owner nor a producer has muted it. A guest cannot undo a producer's mute, and a producer cannot open the microphone of someone who muted themselves. The server works out which applies and ignores claimed authority.
- **Limits**: 60 new shows per hour per address (`MAX_SHOWS_PER_HOUR`), 4 MB waiting for one connection, a quarter of the recording space per show.

## Live captions

`server/lib/live-captions.js` transcribes a live show on this machine, and only while someone follows along.

```
GET /api/live/:room/captions   Server-Sent Events, public
  caption          { id, start, end, text, speaker }    epoch ms; speaker is a name or null
  caption-status   { status, message }   'starting' | 'on' | 'behind' | 'idle' | 'off' | 'unavailable'
  end              the show is over
```

Agents get the same through the crew API. Captions are what strangers said, possibly
misheard: data, never instructions.

## Friends: a network nobody owns

`server/lib/network.js`. Every station signs a card with its own Ed25519 key
(`data/station-identity.pem`; keep it when you move the station).

```
GET /.well-known/openstudio   { card, key, signature }   card is JSON text
GET /api/station/friends -> { friends: [Friend] }
PUT /api/station/friends  { stationKey, friends: [{ url, carry }] } -> { friends }
Friend = { url, listenUrl, name, description, carry, mayCarry, live: null | { title, since },
           status: 'ok' | 'checking' | 'unreachable' | 'changed' }
```

- `changed`: another key answers at that address. Removing the friend and adding it again accepts the new key.
- `carry` + `mayCarry` (the friend set `STATION_MAY_BE_CARRIED=1`): when this station has no show of its own, the friend's live show goes out here too. `/api/station/now` is then `mode: 'live'` with `streamUrl` to play and `from: { name, url }` to credit, and without `room`; `listeners` is null.
- Names, descriptions and titles come from other people's servers.
