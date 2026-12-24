# Architecture Implementation Guide

How OpenStudio is built: files, audio, messages and the main decisions. For the
exact API between the interface, the studio and agents, see
[STUDIO-CONTRACT.md](./STUDIO-CONTRACT.md).

## Files

```
server/server.js              HTTP and WebSocket entry point, one process, one port
server/lib/
  websocket-server.js         every message a browser may send, and who may send it
  signaling-protocol.js       peer registry and relay
  room.js, room-manager.js    people, roles, mute, gain, green room
  auth.js, env.js             tokens, station key, .env
  show.js                     on air, recording and station state of a show
  live-relay.js               the show to every listener, without Icecast
  live-captions.js            what is being said, a few seconds behind
  takes.js                    each person's own recording, uploaded in pieces
  episodes.js                 takes -> transcript -> cuts -> MP3
  podcast.js                  the feed
  station.js                  the permanent address and schedule
  network.js                  signed station card, friends, carrying each other
  studio-api.js               what AI crew members can see and suggest
web/index.html                the studio
web/listen.html               the listener page
web/edit.html                 the episode editor
web/js/studio.js              the studio without any interface
web/js/audio-graph.js         every sound, and the two mixes made from it
web/js/connection-manager.js  one peer connection per other person
web/js/take-recorder.js       records locally, uploads, survives a reload
web/js/ui/                    the interface
tests/                        unit and API tests, plus a whole show in real browsers
tests/lab/                    microphones that play a tone, to measure who hears what
```

There is no build step. The browser loads the ES modules as they are.

## Audio

Every browser makes two mixes:

- **PROGRAM**: everyone, including me. This goes on air and is recorded.
- **MONITOR**: everyone except me. This goes to my headphones, and is the mix-minus.

```
other person -> gate -> fader -> compressor -+-> PROGRAM
                                             '-> MONITOR
my mic -> gate -+-> SEND (what other people receive)
                '-> fader -> compressor -------> PROGRAM
```

Each person sends only their own microphone to each other person. Nothing is
ever sent back to the person it came from, so there is no phase inversion and no
return feed. Implementation: `web/js/audio-graph.js`.

Muting closes the gate before SEND, so a muted microphone never leaves the
browser. A mute made in the green room, or before the station restarted, is kept
and reported to the station on entry (`web/js/studio.js`, `_entered`).

## Connections

Connections use the [Perfect Negotiation](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Perfect_negotiation)
pattern: one side yields when both make an offer at once. The conversation goes
on when the station is unreachable, because sound travels between browsers.

The server decides who someone is from their token, never from what their
message claims. Host and co-hosts can mute, set levels and admit people. Someone
who muted themselves can only be unmuted by themselves.

## Recording

The host's browser records PROGRAM. Every browser also records its own
microphone and uploads it in pieces, so bad internet does not reach the
recording. Pieces wait in IndexedDB until the station has them.

## Safari

See [SAFARI_WEBAUIO_QUIRKS.md](./SAFARI_WEBAUIO_QUIRKS.md).
