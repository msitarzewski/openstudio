# 231226_whole-vision

## Objective
Build the whole vision: one click to broadcast, a five-person show with
mix-minus, guests in a green room, AI crew, recordings that survive bad
internet, episodes edited by editing text, a station with a permanent address,
and stations that carry each other.

## Outcome
- Tests: 202 passing. 18 signaling and rooms, 171 unit and API, 13 in real
  browser tabs. `tests/test-setup-ai.sh` passes too.
- Independent review: 36 findings in three rounds, all fixed. The last seven
  fixes were not checked again by the reviewer.
- A scripted 3:44 talk show ran in five browser tabs with synthetic voices
  (Phonon 31M): host, co-host, guest, a caller through the green room, and a
  listener. Transcripts of what each person heard contain everyone else and
  never themselves. It was edited in the editor and published to a local feed.

## What the talk show found
- **A mute made in the green room was lost on entry.** The page said "Muted" and
  the microphone went live. The server only knows people inside the room
  (`server/lib/websocket-server.js:617`), and the client took the server's answer as the truth. Now a
  mute is kept and reported on entry (`web/js/studio.js:599`), also after a station
  restart. Regression test: `tests/test-studio.mjs:116`.
- **"Remove ums" seemed to do nothing** when the page was scrolled: its panel
  opened behind the sticky toolbar. It is now part of it (`web/js/ui/editor-mount.js:360`).

## Main files
- Client: `web/js/studio.js` (no interface), `web/js/audio-graph.js`,
  `web/js/take-recorder.js`, `web/js/broadcaster.js`, `web/js/crew.js`, `web/js/ui/`
- Server: `server/lib/` `show.js`, `takes.js`, `episodes.js`, `podcast.js`,
  `live-relay.js`, `live-captions.js`, `studio-api.js`, `station.js`, `network.js`, `env.js`
- API between them: `docs/STUDIO-CONTRACT.md`
- Removed: the nine browser scripts and eight browser tests these replace

## Architectural decisions
See `decisions.md`, entries of 2026-12-23.

## Known limits
- Not tested with real people, microphones, music, home networks or a real proxy.
- AI show notes were not tested through the server with a real model.
- If the host's browser sleeps, the live mix has a gap and nothing says so. The
  separate voices still have the sound: choose "Clean studio originals".
- Whisper often leaves out "um" and "uh", so "Remove ums" cannot find them all
  (1 of 3 in the talk show). About 9% of word edges are off by more than 0.1 s.
- Live captions run for three shows at most.
- `server/lib/capabilities.js`, `server/test-clean.js` and `web/test-client.js`
  are no longer used by anything.

## Not built
Rooms of 25 or more, a Raspberry Pi image, finding stations beyond friends.
