[![CI](https://github.com/msitarzewski/openstudio/actions/workflows/ci.yml/badge.svg)](https://github.com/msitarzewski/openstudio/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE) ![Node 18+](https://img.shields.io/badge/node-18%2B-brightgreen) [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](https://github.com/msitarzewski/openstudio/pulls) [![Sponsor](https://img.shields.io/badge/Sponsor-%E2%9D%A4-pink?logo=github)](https://github.com/sponsors/msitarzewski)

<div align="center">
<a href="https://msitarzewski.github.io/openstudio/"><img src="docs/screenshots/studio.webp" alt="A show in OpenStudio: Micah, Russell and Juno, an AI voice drawn as a blue ring, around a table seen from the host's chair. A caption shows what Juno says, and a panel shows the producer's notes and a listener's question." width="820"></a>
</div>

# OpenStudio

> Your voice. Your frequency. No permission required.

**[Sit at the table](https://msitarzewski.github.io/openstudio/)** and hear a real show, from any chair · **[Try the live studio](https://openstudio.zerologic.com)** · [Report Bug](https://github.com/msitarzewski/openstudio/issues) · [Sponsor](https://github.com/sponsors/msitarzewski)

---

Somewhere right now, a community radio host is calculating whether they can afford another month of their streaming platform. A podcast collective just lost their entire archive because a service shut down. An independent voice got silenced — not by censorship, but by a credit card expiration.

OpenStudio exists because broadcasting should not require permission. No account creation. No monthly invoice. No terms of service between you and your audience. You clone a repo, you start broadcasting. Your station runs on your hardware. Your audio never touches a server you don't control.

This is a broadcast studio built the way radio was meant to work — direct, unmediated, yours. Vanilla JavaScript. Web Audio API. No framework, no build step, no dependency you didn't choose. Self-host it on a Raspberry Pi, a $5 VPS, a closet server at the back of your hackerspace. If you can run Node, you can run a station — rent free.

Connect guests over WebRTC mesh. Mix-minus lets everybody hear everybody but themselves — the same technique used in professional studios, now running in a browser tab. Stream to your listeners straight from your own server. Record every voice on its own track, edit the show like a text, and publish it to your own feed. No platform stands between your signal and the world.

---

## Quick Start

```bash
git clone https://github.com/msitarzewski/openstudio.git
cd openstudio && npm install && npm start
# Open http://localhost:6736 and click GO LIVE
```

One command, one process, one port. No Docker, no Icecast, no account. One click opens your microphone, puts you on air and starts recording.

Prefer a container? `docker build -t openstudio -f server/Dockerfile . && docker run -p 6736:6736 -v openstudio-data:/data openstudio`

> Browsers only allow microphones on `localhost` or over **https**. To have guests from elsewhere, put the studio behind a proxy such as Caddy (see `deploy/`), and set `TRUST_PROXY=1`. Behind Cloudflare use `TRUST_PROXY=cloudflare`. If the proxy runs on the same computer, also set `BIND_ADDRESS=127.0.0.1`.

Upgrading from 0.3? Read the [upgrade notes](CHANGELOG.md#upgrading-from-032) first.

## What it looks like

| A guest at the door | After the show |
|---|---|
| <img src="docs/screenshots/greenroom.webp" alt="The studio with a notice: Russell is waiting in the green room, with the buttons Bring in and Not now." width="400"> | <img src="docs/screenshots/editor.webp" alt="The episode editor: the sound as a waveform with chapters, and the show as text by speaker." width="400"> |
| Guests open a link and wait until you bring them in. | Delete a sentence and it's gone from the sound. |

<img src="docs/screenshots/listener.webp" alt="The listener's page on a phone: Live now, a pause button, captions translated to Spanish, and a field to ask the hosts something." width="230" align="right">

**What listeners get**: a plain player at an address that never changes, with captions, translation where their browser can do that, and a way to ask the hosts something.

There is more on [the website](https://msitarzewski.github.io/openstudio/), including a clip with sound. The people in these pictures are synthetic voices reading a script; the AI guest's answers were made during the show.

<br clear="right">

## What you get

**A show anyone can run**
- **One click to air.** Listeners get a plain web player, straight from your own server.
- **Guests need a link, nothing else.** They wait in a green room until you bring them in.
- **Everybody hears everybody but themselves.** That is mix-minus, and the test suite proves it with five real browsers: each voice arrives exactly once, and never your own.
- Faders and mutes that hold for everyone, sound clips, co-hosts, and up to about 15 people.
- **It survives real life.** Reload the page, lose the connection, or restart the server in the middle of a show: people keep talking and the show picks itself up.

**A table, not a mixing desk**
- Everyone has a seat in a real room, and you hear them from where they sit. The lamp above whoever speaks lights up. Your listeners get the normal, centred mix.
- **Direct it by voice.** Say "Studio, bring Micah in", "Studio, turn Russell down" or "Studio, hush", and undo it with one click. These are fixed orders, only for hosts, and never for going on or off air. They work while the studio writes along: with an AI voice at the table, the producer's notes, or a listener reading captions.
- **A producer that listens.** It keeps the running order, the questions nobody answered yet, a good next question and the moments worth a clip. Only the hosts see it.
- **An AI voice, if you want one.** It has a seat, a name and your notes. It speaks when someone speaks to it, says "I don't know" when it should, and stops the moment you talk over it. It is a ring of blue light and never a face, and it is marked as an AI everywhere: at the table, in captions, transcripts and clips.
- **Listeners take part.** They send the hosts a question from the player, and read the captions in their own language where the browser can translate.

**Recordings worth keeping**
- Every guest is recorded **in their own browser**, before the internet can damage the sound, and sent to your station in the background. A closed laptop or a crash loses nothing: the rest arrives when that browser comes back.
- Download everyone as separate tracks, already lined up.

**Edit the audio by editing the text**
- After the show, read it. Delete a sentence and it is gone from the audio. Take out the ums, shorten long pauses, add chapters. Nothing is ever destroyed.
- One button makes a finished MP3 at podcast loudness, with chapters. One more publishes it to **your own podcast feed**, `/podcast.xml`.
- **Clips for your phone's feed.** Select some words, or take a moment the producer noted, and get a tall video of the table with the words on screen. It is made in your browser.
- **A signed record of the AI voices.** Every published episode comes with a statement, signed by your station, that names each voice the studio's AI spoke with. Anyone can check that it belongs to that MP3.

**A station, not only a studio**
- One address for your audience that never changes: `/listen.html`. It carries your live show, and between shows it replays your episodes, in step for everyone who tunes in.
- **Friends, not a platform.** Recommend other stations by their address and, if both agree, carry each other's live shows when you have none. Every station signs with its own key; there is no directory and no company in the middle.
- A schedule, also as a calendar people can subscribe to: `/station.ics`.

**A crew that watches the desk**
- A built-in crew notices what a busy host misses: someone too quiet, clipping, muted while talking, or waiting at the door. It suggests; you press the button.
- Invite any AI agent (Claude, Gemini, Copilot, a shell script) with a token. It can watch, read along with what is being said, and suggest. It cannot touch the show.
- **Live captions**, made on your own machine, for your listeners too.

**Yours**
- Vanilla JavaScript, no framework, no build step, no tracking, no CDN. Transcription runs on your own machine.

## Optional extras

| For | You need |
|---|---|
| Lined-up tracks, finished episodes | `ffmpeg` (`brew install ffmpeg`, `apt install ffmpeg`) |
| Transcripts, editing by text | `./setup-ai.sh`: builds [whisper.cpp](https://github.com/ggerganov/whisper.cpp) and downloads a model (about 1.5 GB) |
| The producer, and suggested titles, summaries and chapters | any OpenAI-compatible model; LM Studio or Ollama on your own machine by default. The producer also needs transcripts |
| An AI voice at the table | the same, and a speech program: Phonon (`ptts`) on your own machine, or a server with the OpenAI speech API |
| Guests behind strict company networks | a TURN server, set in `station-manifest.json` |
| An existing Icecast | `ICECAST_ENABLED=1` |

None of these is required. Without them everything else works, and the studio says in plain words what is missing. `AI_OWN_SHOW_ONLY=1` keeps the model and the AI voice for your own show.

Settings live in `.env`; [`.env.example`](.env.example) explains each one.

### Publishing

Your station has a key, shown in the log at first start and kept in `data/station-key`. You need it once per browser to publish an episode or put a show on the station's address. Everyone else can run a show and edit their own recording, but only you speak for the station.

### Inviting an agent

In the Crew panel choose **Add an AI crew member** and paste the instructions into your agent. The three endpoints are described in [`server/lib/studio-api.js`](server/lib/studio-api.js).

## How it works

```mermaid
flowchart TB
    subgraph Browsers["Everyone's browser"]
        Mic["🎙️ Microphone"] --> Out["Your voice, once,<br/>to each other person"]
        Mic --> Take["Local recording<br/>kept safe until sent"]
        In["Everyone else"] --> Monitor["Your headphones<br/>everybody but you"]
    end
    Host["Host's browser<br/>PROGRAM: everybody"] -->|live mix| Relay
    Take -->|in the background| Takes
    subgraph Station["Your station: one Node process"]
        Relay["Live relay"]
        Takes["Recordings"] --> Editor["Transcript and editor"] --> Feed["MP3 and podcast feed"]
        Crew["Crew API"]
    end
    Relay --> Listeners[["📻 Listeners"]]
    Feed --> Listeners
    Agents["🤖 Agents"] <-->|watch and suggest| Crew
```

People talk to each other directly over WebRTC. The server introduces them, decides who may do what, and serves the audience. The design is written down in [docs/STUDIO-CONTRACT.md](docs/STUDIO-CONTRACT.md).

## Architecture

For detailed architecture documentation, see [docs/ARCHITECTURE-IMPLEMENTATION.md](docs/ARCHITECTURE-IMPLEMENTATION.md).

**Stack**: Node.js · WebSocket · WebRTC · Web Audio · ffmpeg and whisper.cpp when present

## Roadmap

- [x] **0.1** — Core studio: WebRTC mesh, mix-minus, mute controls, Icecast streaming
- [x] **0.2** — Single-server deploy, multi-track recording, live demo
- [x] **0.2.1** — Security hardening: JWT room tokens, rate limiting, CORS, RBAC
- [x] **0.3** — Power Move: Whisper.cpp transcription, audio cleaning pipeline, Clean/Raw export, self-hosted fonts
- [x] **0.3.1** — MP3 export fix, single-zip bundle download, configurable LLM endpoint
- [ ] **Next** — one-click live, green room, local recordings, text-based editing, podcast feed, permanent station address, AI crew, live captions, station identities (Ed25519) and friends, the table, AI voices, direction by voice, video clips
- [ ] **Later** — finding stations beyond your friends, an SFU for rooms of 25+

## Development

```bash
# Development mode with hot reload
npm run dev

# Tests
npm run test:unit       # server, protocol, recordings, episodes
npm run test:studio     # a whole show with five people in real browsers
npm test                # protocol tests against a running server

# Hear what the tests hear: every tab speaks in its own tone
npm run lab             # then open http://localhost:6797/?tone=440

# The website (site/), with the studio's own table in it. Published from main by GitHub Actions
bash site/build.sh && python3 -m http.server -d _site 8000
```

See [docs/vision.md](docs/vision.md) for the full project vision and philosophy.

## Known Gaps

Honest about what's there and what isn't:

- **Not yet proven with real people.** The new studio passes its tests in real browsers and has carried several shows with synthetic voices. It has not had a long show with real people and microphones, or a test in Safari or Firefox.
- **AI voices speak English only** for now, and can still be wrong. Give them notes about what they should know.
- **The signed record knows only the studio's own AI voices.** Somebody who sends a synthetic voice through their microphone is listed as a person.
- **Video clips are made at playing speed**, with the page in view: a one-minute clip takes a minute.
- **Mesh scale ceiling** — WebRTC mesh tops out around 15 participants. Larger rooms need an SFU.

## Contributing

PRs welcome! Please read the existing code before contributing — the codebase is intentionally minimal.

1. Fork the repo
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes
4. Push to the branch
5. Open a Pull Request

## Sponsor

OpenStudio is free, open-source, and built by independent developers. If it's useful to you, [sponsor the project on GitHub](https://github.com/sponsors/msitarzewski) to keep it that way.

## License

[MIT](LICENSE) — use it however you want.

---

<div align="center">
<em>talk hard.</em>
</div>
