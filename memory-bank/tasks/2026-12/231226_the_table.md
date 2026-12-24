# 231226_the-table

## Objective
Make OpenStudio an example of what a studio should be in mid 2027: a room people
sit in, where AI takes part openly and never takes over.

## Outcome
- Tests: 315 passing. 18 signaling and rooms, 284 unit and API, 13 in real browser
  tabs. `tests/test-setup-ai.sh` passes too.
- Two independent reviews, one of the browser side and one of the server. All
  findings were handled.
- Five rehearsals with a local language model (`qwen4:35b-a3b` in Ollama) and local
  speech (Phonon). The people were synthetic voices reading a script; the AI
  guest's answers were made during the show.

## What was built
- **The Table**: `web/js/ui/table-scene.js` draws a room rendered in Blender
  (`tools/table/`, `web/img/table/`). Without WebGL a still picture is shown.
- **Seats**: `web/js/seating.js`, heard in the monitor only
- **AI voice**: `server/lib/table-voice.js`, `speech.js`, `mind.js`, `web/js/table-voice.js`
- **Producer**: `server/lib/producer.js`; moments and chapters wait in the editor
- **Direction by voice**: `server/lib/direction.js`, carried out by the browser of
  the host who spoke, with that host's rights
- **Listener questions**: `server/lib/questions.js`
- **Tall clips**: `web/js/ui/clip.js`, made in the browser
- **Signed voice record**: `/episodes/<id>.voices.json`
- API: `docs/STUDIO-CONTRACT.md`

New files were needed because each is a separate service that the existing ones
call; `show-notes-generator.js` now shares `mind.js` instead of its own model code.

Removed, unused: `server/lib/capabilities.js`, `server/test-clean.js`, `web/test-client.js`.

## Architectural decisions
See `decisions.md`, entries of 2026-12-23.

## Known limits
- Not tested: real people and microphones, Safari, Firefox, LM Studio with a key,
  a long show, podcast apps.
- The AI can invent things, and says them on air.
- When a person talks over the AI for most of a stretch, the caption names the AI.
- The voice record knows only the studio's own AI voices. A synthetic voice through
  a microphone counts as a person.
- "Suggest title, summary and chapters" can use a paid model for any show.
- Names that imitate others with lookalike letters are not caught.
