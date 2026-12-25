# Tasks — December 2026

## Tasks Completed

### 2026-12-23: The Table
- The studio as a room, an AI voice, a producer that listens, direction by voice,
  listener questions, translated captions, tall clips, signed voice record
- Proved with five rehearsals with real models and synthetic people
- Pattern: AI is optional everywhere; without a model the rest works the same
- See: [231226_the_table.md](./231226_the_table.md)

### 2026-12-23: The whole vision
- One click to broadcast, green room, five-person mix-minus, AI crew, local
  recordings, text-based episode editor, podcast feed, station address, friends
- Replaced the return-feed design, which makes issue #16 obsolete
- Proved with a synthetic four-person talk show in real browser tabs, which found
  and fixed a mute that was lost on the way in from the green room
- Pattern: the studio is a plain object (`web/js/studio.js`); the interface,
  the tests and agents all use the same one
- See: [231226_whole_vision.md](./231226_whole_vision.md)

### 2026-12-23: The website
- A landing page with a working demo, new pictures, and a new README front
- Pattern: the site uses the studio's own table, fonts and colours (`site/build.sh`)
- See: [231226_website.md](./231226_website.md)

## Next
1. A real call with two or three people on different networks
2. Before the next production deploy, see `activeContext.md#Before the next deploy`

### 2026-12-24: Security before the deploy
- Reviewed server, browser code, dependencies and production host; fixed what was found
- See: [241226_security-before-deploy.md](./241226_security-before-deploy.md)

### 2026-12-24: AI without assumptions
- More model servers work, the owner can keep the AI for their own show, and a station
  with none of it is tested as a whole
- See: [241226_ai-without-assumptions.md](./241226_ai-without-assumptions.md)
