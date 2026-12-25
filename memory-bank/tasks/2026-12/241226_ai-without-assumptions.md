# 241226_ai-without-assumptions

## Objective
Let the crew and the AI voice use the model and speech servers a station already has,
and never need them: most stations have none.

## Outcome
- Settings that a model server refuses are left out also after a 422 (Lucid), and the
  form of the answer is then asked for in words (`server/lib/mind.js` `inWords()`)
- A 503 means "not now", so the server is asked up to five times, two seconds apart
- The producer waits 90 s for an answer; a real one took 44 s
- `AI_OWN_SHOW_ONLY=1` keeps model and voice for the station's own show. A key does the
  same, as before. One rule for all: `aiIsFor` in `server/lib/websocket-server.js`
- Suggested show notes in the editor now follow that rule. They did not, so anybody with
  a recording could use the owner's model or key
- A speech server that is down is found before the AI voice sits down (`speech.js` `status()`)
- `docker-compose.yml` passes the `TTS_` settings on

## Tests
- `tests/test-show.mjs`: a real server process with no ffmpeg, whisper, model or voice
  runs a whole show, says what is missing, and ends cleanly
- New: a server that answers 422, a speech server that comes and goes, notes for own shows only
- The rate limit test watches the server's side of the connection; it could hang before

## Known limits
- Speech recognition is not covered by `AI_OWN_SHOW_ONLY`: other people's shows get
  captions and transcripts too, one piece at a time, at low priority
