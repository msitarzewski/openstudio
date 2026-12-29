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
  me: { peerId, name, role, muted, staysMuted }, // role: 'host' | 'ops' | 'guest'
      // staysMuted: muted by myself, so nobody else can open my microphone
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
- `studio.deleteShow()` → Promise. Host, on the 'ended' screen: deletes the recordings of everyone and the unpublished episodes made from them (`DELETE /api/takes/:room`), and takes the show off this browser's list. Rejects with a message while an episode of it is published. Browsers that still hold parts of it drop them. `studio.deletePastShow(id)` → Promise: the same for a show in `state.pastShows`, from the lobby; it also works for a show without recordings.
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
GET    /episodes/:id.voices.json  public, published episodes only: which voices are AI, signed
```

Episode:

```js
{
  id, show, title, description, author, createdAt, // show: the room it was recorded in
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
  moments: [{ id, start, end, title, quote }], // worth a clip, noted live; times in the UNCUT show
  published: null | { at, url, voicesUrl, outdated }, // voicesUrl: null when published before it existed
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

## The Table

The studio is a table you sit at, not a desk you operate. It follows the show.
Four rules on top of the ones above:

1. **People first.** The stage shows who is here and who is talking. Controls appear
   when you reach for a person, and always from the keyboard.
2. **AI is always marked.** An AI voice says so in its name plate, in captions, on the
   listener page and in the finished episode. It can never be taken for a person.
3. **Nothing invented.** An AI voice states facts only from its sources, and otherwise
   says that it does not know. The producer quotes what was said, with the time.
4. **People decide.** AI hears and suggests. It speaks only when somebody at the table
   asks it to, and stops at once when a person talks over it or presses "Hush".

Everything works without a language model or a speech program. What is missing is
said once, in plain words, where you would have used it. `tests/test-show.mjs` runs a
whole show on a station that has none of it, and no ffmpeg either.

With `AI_OWN_SHOW_ONLY=1`, or any key set, the model and the voice serve only the show
on the station's own address (`aiIsFor` in `websocket-server.js`), and suggested notes
only episodes made from such a show.

### Seats

`web/js/seating.js` is the only place that decides who sits where. You always sit at
the near edge. Others keep their seat until they leave. A seat has a place in the
picture and a place in your headphones (`pan`, -1 left to 1 right), and they agree.
PROGRAM, recordings and what others receive stay centred.

### An AI voice at the table

It is a participant that the server adds: `{ peerId: 'ai-<uuid>', name, role: 'ai', muted, mutedBy, gain }`
in `people`, `room-joined` and `peer-joined`, like anyone else. There is no WebRTC
connection to it. **Its speech is not sent through anyone's microphone.** The server
sends every browser the same clip, and each plays it from the AI's seat, through a strip
like everybody else's, so faders, mutes, meters, PROGRAM and mix-minus just work.

Host or co-host to server:

```
seat-voice    { name, voice, about }     one per room; about: who it is, at most 2000 characters
unseat-voice  {}
ask-voice     { text? }                  answer now; text is a question typed by a producer
hush-voice    {}
```

Server to everyone in the room:

```
voice-state   { peerId, status: 'listening' | 'thinking' | 'speaking', asked: name | null }
voice-clip    { peerId, id, index, last, text, url, duration }   one sentence; play in order of index
voice-stop    { peerId, id }                                     drop what is left of this answer
```

`url` is `/api/voice/<room>/<clip>.wav`, needs the room token, and is gone after a minute.
Failures come as `error` with code `voice` and a message to show as is.

It answers when a caption from a person contains its name, or on `ask-voice`. The host's
browser sends `hush-voice` when a person talks over it for 0.4 seconds. Every answer is
kept as a take with `kind: 'voice'`, `role: 'ai'`, so the editor has it on its own track.

`studio.state.voice`: null | `{ peerId, name, status, asked, text }`. Actions: `seatVoice({ name, voice, about })`,
`unseatVoice()`, `askVoice(text?)`, `hushVoice()`.

### The producer

Reads the captions of a show that is on air and keeps, for hosts and co-hosts only:

```
producer-notes {
  status: 'off' | 'listening' | 'unavailable', message,
  topic: string | null,                        // what is being talked about now
  segments: [{ id, at, title }],               // the running order so far, epoch ms
  threads: [{ id, at, text, who, quote }],     // promised or asked, not yet picked up
  question: null | { id, text, for },          // one good next question
  moments: [{ id, start, end, title, quote }]  // worth a clip
}
```

`quote` is copied from a caption, never written by the model; a note whose quote cannot be
found in the captions is dropped. Client to server: `producer-done { id }` takes a thread or
question off the list. `studio.state.producer` holds the latest; action `producerDone(id)`.

### Direction by voice

A host or co-host can say "Studio, bring Micah in". `server/lib/direction.js` reads captions
of hosts and co-hosts only, with a fixed list of orders and no language model:

| Say "Studio, ..." | What happens |
|---|---|
| bring (or let, put) *name* in | that waiting guest comes in |
| mute / unmute *name* | as with the button |
| turn *name* up / down | 20 points on the fader |
| hush | the AI voice stops |

The server sends `direction { action, peerId, name }` only to the browser of whoever said it,
which uses the same actions as the buttons and shows what it did, with an undo.
`studio.state.direction`: null | `{ id, text, undo }`. An unclear name does nothing.
Going on air, off air and ending the show always need a hand on the button. This works
while captions run: with an AI voice, the producer, or a listener who follows them.

### Listeners who take part

`POST /api/live/<room>/questions { text, name? }` needs no token, only a show that is on air.
At most 280 characters, 3 per visitor in 5 minutes and 100 waiting per show; when it is full,
the network that sent most loses its oldest one. Only `application/json`, so another website
cannot make its visitors ask. Hosts and co-hosts get `questions { questions: [{ id, at, name, text }] }` and answer with `question-done { id }`.
`studio.state.questions` holds the list; action `questionDone(id)`. The text is a stranger's:
it is shown as text and never handed to an AI by itself.

Captions on the listener page can be read in another language. The listener's own browser
translates them, so nothing leaves the device. Captions of an AI voice carry `ai: true` and
are shown with "(AI)" after the name.

### Video clips

`web/js/ui/clip.js`, in the episode editor. A passage becomes a tall video (1080 by
1920, MP4 where the browser can, else WebM), made in the browser at playing speed.

- `filmClip({ audioUrl, episode, start, end, title, canvas, onProgress, signal })`
  gives a Blob. It uses the same table as the studio (`createTableScene({ size })`),
  leaves out what was cut from the episode, and lights whoever the transcript says
  is speaking.
- At most 3 minutes. It stops with a clear message when the page is hidden, because
  browsers then stop drawing.
- An AI voice is named as "Juno (AI voice)" for as long as its words are on screen.
- `episode.moments` are what the producer noted during the show. The editor lists
  them under "Worth a clip".

### Names

Transcription gets the names of the people at the table as a hint
(`namesIn` in `live-captions.js`, `names` in `whisper-transcriber.js`). Without it
"Juno, why ..." was heard as "Do you know why ...", and the AI voice never answered.

### The record of voices

Publishing signs a statement with the station's own key and serves it next to the MP3
as `/episodes/<id>.voices.json`: `{ card, key, signature }`. The signature is over the
text `card`, which holds
`{ version: 1, episode, title, station, publishedAt, sha256, voices: [{ name, ai }] }`.
`sha256` is of the MP3, so the statement fits that one file.

- The feed adds a sentence to the description ("Juno is an AI voice.") and links to
  the statement with `<atom:link rel="describedby">`.
- `ai: false` means only that the voice came through a microphone. A synthetic voice sent
  that way is not noticed.
- It lists the voices the station has a recording of, and its own AI voice even when that
  recording was lost. Names are what people called
  themselves. An episode made only from the broadcast mix has an empty list.
