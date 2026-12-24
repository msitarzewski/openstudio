# Signal Flow & Mix‑Minus

## 1) Session bring‑up
1. Host opens Studio → obtains station config & keys → connects to WS signaling.
2. Host creates a Room; signaling hands back an offer template and room token.
3. Additional hosts and callers join via invite URL; WS coordinates SDP exchange.
4. All peers attempt ICE; STUN first, TURN fallback via coturn.

## 2) Audio routing (Web Audio Graph)
- Each remote track is a `MediaStreamAudioSourceNode`.
- For each participant *i*, we create:
  - `GainNode` (mute = 0, live > 0)
  - `DynamicsCompressorNode` (light leveling)
  - `ChannelMerger` for stereo program if desired.

### Program
Everybody, including me. It goes on air and is recorded.

### Monitor (mix-minus)
Everybody except me. Every browser builds its own from the microphones it
receives. My voice is never sent back to me.

## 3) Mute semantics
- A mute closes the gate before anything leaves the browser.
- **By the host**: only the host or a co-host can undo it.
- **By yourself**: only you can undo it. It also holds when you mute in the green
  room, or when the station restarts.

## 4) Failure modes
- Peer drops: WS detects `peer_disconnected` → remove nodes; if host drops, elect a new producer if configured.
- TURN-only path: latency budget rises; degrade to audio‑only (no video), reduce Opus bitrate.
- Icecast outage: buffer locally and retry; optional secondary mountpoint.

## 5) Security
- Ed25519 station keys sign directory records.
- DTLS-SRTP on all media paths.
- Room tokens (JWT) scoped to role (host/caller) and time‑boxed.
