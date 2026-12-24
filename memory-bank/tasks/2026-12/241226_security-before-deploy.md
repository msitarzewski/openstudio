# 241226_security-before-deploy

## Objective
Security review of the new studio before it goes to openstudio.zerologic.com, and fixes for what it found.

## Outcome
- Two independent reviews (server, browser) with proofs that were run, plus dependencies and the production host.
- No way to run code, read the server's files or become host. One finding would have stopped the deploy: a visitor could fill the disk (`server/lib/episodes.js` `decodeAll`, `server/lib/takes.js` `sendZip`).
- Everything of medium severity in the code is fixed, each attack on the server has a test. See `CHANGELOG.md#Security`.

## Decisions
- `ICECAST_ENABLED` stays unset in production. Listeners do not need it.
- `TRUST_PROXY=cloudflare` believes a header, so node has to listen on 127.0.0.1 only (`BIND_ADDRESS`).
- Uploads refused for too many at once answer 503, because browsers retry that by themselves.

## Left as it is
- The episode editor plays audio from an address with `?token=`; that token does not expire. The proxies keep no logs of it.
- `archiver` brings a file pattern library with known slowness. Nothing here uses patterns.

## Deployed
2026-12-24 to openstudio.zerologic.com. Icecast and TURN listen on 127.0.0.1 only; people connect with Cloudflare's STUN server. Tested there with a host, a guest and a listener using test tones, in Edge.
