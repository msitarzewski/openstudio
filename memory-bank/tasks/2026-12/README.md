# Tasks — December 2026

## Tasks Completed

### 2026-12-23: The whole vision
- One click to broadcast, green room, five-person mix-minus, AI crew, local
  recordings, text-based episode editor, podcast feed, station address, friends
- Replaced the return-feed design, which makes issue #16 obsolete
- Proved with a synthetic four-person talk show in real browser tabs, which found
  and fixed a mute that was lost on the way in from the green room
- Pattern: the studio is a plain object (`web/js/studio.js`); the interface,
  the tests and agents all use the same one
- See: [231226_whole_vision.md](./231226_whole_vision.md)

## Next
1. A real call with two or three people on different networks
2. Set `JWT_SECRET` and `TRUST_PROXY` before the next production deploy
