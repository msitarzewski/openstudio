# Troubleshooting

Start with the part that looks like your problem. The studio usually says in
plain words what is wrong, so read the message on the screen first.

- [Starting the station](#starting-the-station)
- [Microphone](#microphone)
- [Guests cannot connect](#guests-cannot-connect)
- [Sound](#sound)
- [Listeners hear nothing](#listeners-hear-nothing)
- [Recordings and episodes](#recordings-and-episodes)
- [Icecast](#icecast)
- [Tests](#tests)
- [Reporting a problem](#reporting-a-problem)

## Starting the station

```bash
curl http://localhost:6736/health
# {"status":"ok","uptime":123}
```

**`EADDRINUSE`**: something else uses port 6736. Find it with `lsof -i :6736`, or
choose another port with `PORT` in `.env`.

**In Docker**: `docker compose ps` shows what runs, and
`docker compose logs signaling` shows why it stopped.

> **Before you delete anything**: `data/` holds your recordings, your episodes and
> your station's keys. In Docker they are in a volume, which
> `docker compose down -v` deletes. Copy them first.

## Microphone

| The studio says | Do this |
|---|---|
| "Your browser is blocking the microphone" | Allow it from the address bar, then try again |
| "No microphone found" | Plug one in, then try again |
| "Another app is using your microphone" | Close that app, then try again |

Browsers only allow microphones on `localhost` or over **https**. Over plain
`http://` from another computer, no browser setting will help: put the studio
behind a proxy such as Caddy (see `deploy/`).

## Guests cannot connect

Each person's tile shows "Good connection", "Weak connection", "Connecting…" or
"Connection lost". The studio keeps trying for as long as the person is there.

1. **Try two tabs on one computer.** If that works, the network is the problem.
2. **Behind a proxy**, WebSockets must be passed on, and `TRUST_PROXY` must be set.
   Without it all visitors count as one and reach `MAX_CONNECTIONS_PER_IP`.
3. **Strict company networks** need a TURN server, set in `station-manifest.json`.
   See what browsers receive with `curl http://localhost:6736/api/station`.
4. In Chrome and Edge, `chrome://webrtc-internals` shows each connection.

## Sound

**Someone hears an echo of themselves.** Nobody's own voice is ever sent back to
them, so it comes from the air in someone's room: a microphone picks up speakers.
Mute people one at a time until it stops. That person needs headphones.

**You hear the show twice.** Close the listener page, or mute it. It runs a few
seconds behind.

**Someone is silent.** Look at their tile. If their meter does not move, they
chose the wrong microphone. If they muted themselves, only they can undo it. If
the host muted them, only the host or a co-host can.

**Choppy sound.** Each browser sends its voice to every other person, so upload
grows with the number of people. Use a cable, close other apps, and stay below
about 15 people. The recordings are made in each person's own browser and do not
have these dropouts.

On `http://localhost`, the console can tell you more:

```javascript
studio.state.people              // everyone, with mute, level and connection
studio.state.room?.id
studio.audio.audioContext.state  // should be "running"
```

To measure exactly what each person hears, run `npm run lab`. It serves the
studio with test tones in place of microphones.

## Listeners hear nothing

- The studio must say that you are on air, not only that you are recording.
- `/listen.html` carries a show only when it is on your station's address. That
  takes the station key once per browser. It is in `data/station-key`.
- Browsers do not play sound until someone presses Play.
- **A proxy may hold the stream back.** Turn off response buffering for `/live/`.
- **A gap in the live show**: keep the host's computer awake. A sleeping browser
  sends nothing. After the show, choose "Clean studio originals" in the editor.

## Recordings and episodes

- **A guest's recording is not complete.** Ask them to open the studio again in the
  same browser. The rest is sent from there.
- **No finished episode**: this needs `ffmpeg`.
- **No transcript**: run `./setup-ai.sh`.
- **A show is gone.** Recordings are kept for 7 days and unpublished episodes for
  90 days after the last visit. Change `TAKES_KEEP_DAYS` and `EPISODES_KEEP_DAYS`
  in `.env`. Published episodes are always kept.
- **"Remove ums" misses some.** The transcription often leaves them out. Cut them
  by dragging over the waveform.

## Icecast

You do not need Icecast. If you use it, set `ICECAST_ENABLED=1`; listeners can then
also use `/stream/live.opus`.

**502**: the station cannot reach Icecast. Set `ICECAST_HOST` and `ICECAST_PORT` to
where it listens. Installed on the system that is usually port 8000; in the bundled
Docker setup it is 6737.

**404**: Icecast works, but nobody is on air. This is normal between shows.

Let your proxy send `/stream/*` to the station, not directly to Icecast. The station
blocks `/admin` and other paths that listeners must not reach.

## Tests

```bash
./run-pre-validation.sh   # everything
npm run test:studio       # only the browser tests
```

The browser tests need Chromium: `npx playwright install chromium`. To use a
browser that is already open for remote debugging, set
`CDP_URL=http://127.0.0.1:9222`.

## Reporting a problem

Open an issue at <https://github.com/msitarzewski/openstudio/issues> with what you
did, what happened, your browser and its version, and any red lines from the
browser console. Remove links to your studio and keys first.
