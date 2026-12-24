# Decisions

Why things are the way they are, newest first. Decisions before December 2026 are in
`activeContext.md#Recent Decisions` and the task documents.

### 2026-12-23: An AI voice is a participant, and always marked
**Status**: Approved
**Context**: An AI guest must be heard, recorded, muted and captioned like anybody else, and nobody may mistake it for a person.
**Decision**: It takes a seat with its own role, `ai`, which only the server gives (`server/lib/table-voice.js`). The server sends its speech as sound clips to every browser. Name, captions, clips and episode carry the mark.
**Alternatives**: A hidden browser tab as a guest; mixing it into the host's microphone.
**Consequences**: Mute and recording work unchanged. A synthetic voice that comes in through a microphone still counts as a person.
**References**: `tasks/2026-12/231226_the_table.md`

### 2026-12-23: Paid AI only for the station's own show
**Status**: Approved
**Context**: Anyone who can reach a station can start a show, so strangers could spend the owner's money.
**Decision**: With `LLM_API_KEY` or `TTS_API_KEY` set, the AI voice and the producer work only in the show on the station's own address (`mayUse` in `server/lib/websocket-server.js`).
**Alternatives**: Only limit how often people may ask.
**Consequences**: The owner must claim the address with the station key first. "Suggest title, summary and chapters" in the editor is not restricted yet.
**References**: `tasks/2026-12/231226_the_table.md`

### 2026-12-23: Seats are heard only in the studio
**Status**: Approved
**Context**: Voices from different places are easier to tell apart, but podcasts are often heard through one earbud.
**Decision**: Only the monitor is placed left to right (`web/js/audio-graph.js`, `web/js/seating.js`). The show and the recordings stay centred.
**Alternatives**: Stereo for listeners too.
**Consequences**: What the host hears differs from what goes out, on purpose.
**References**: `tasks/2026-12/231226_the_table.md`

### 2026-12-23: Each listener builds their own mix-minus
**Status**: Approved
**Context**: The host built one mix per person by phase inversion and sent it back as a second track. When that track got lost, someone heard silence for a whole show (issue #16).
**Decision**: Everybody sends only their microphone to everybody else. Each browser makes PROGRAM (everyone) and MONITOR (everyone but me) itself. See `web/js/audio-graph.js:5`.
**Alternatives**: Keep return feeds and fix the renegotiation race; an SFU.
**Consequences**: You cannot hear yourself, because your voice is never sent back. No renegotiation. Upload grows with the number of people, so rooms of 25 or more still need an SFU.
**References**: `tasks/2026-12/231226_whole_vision.md`

### 2026-12-23: A mute belongs to the person who made it
**Status**: Approved
**Context**: The server is the authority on mute, but it does not know about a mute made in the green room or before it restarted.
**Decision**: On entry a browser never opens a microphone its owner closed; it tells the server instead (`web/js/studio.js:599`). A host cannot undo a self-mute.
**Alternatives**: Let the server remember mutes of people who wait.
**Consequences**: After a restart someone the host had muted is muted by themselves, so they can open their own microphone.
**References**: `tasks/2026-12/231226_whole_vision.md`

### 2026-12-23: Everybody records their own microphone
**Status**: Approved
**Context**: Recording the internet audio keeps every dropout.
**Decision**: Each browser records locally and uploads in pieces, resuming from the size the server reports (`server/lib/takes.js:177`).
**Alternatives**: Record on the server; record only the mix.
**Consequences**: Studio quality in spite of bad internet. Guests must keep the page open until it says "All sent".
**References**: `tasks/2026-12/231226_whole_vision.md`

### 2026-12-23: A built-in relay instead of Icecast
**Status**: Approved
**Context**: One click to broadcast is impossible when it needs Docker and Icecast.
**Decision**: The Node process passes the encoded show on to listeners (`server/lib/live-relay.js`). Icecast is optional (`ICECAST_ENABLED=1`).
**Alternatives**: Require Icecast.
**Consequences**: One process and one port. Listeners are limited by that machine's upload.
**References**: `tasks/2026-12/231226_whole_vision.md`

### 2026-12-23: Agents suggest, people decide
**Status**: Approved
**Context**: AI crew members watch the studio during a live show.
**Decision**: Agents get a separate token. They can read and send cues, and a person has to press the button.
**Alternatives**: Let agents mute and mix.
**Consequences**: An agent that goes wrong cannot hurt a show.
**References**: `tasks/2026-12/231226_whole_vision.md`

