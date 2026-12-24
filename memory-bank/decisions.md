# Decisions

Why things are the way they are, newest first. Decisions before December 2026 are in
`activeContext.md#Recent Decisions` and the task documents.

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

