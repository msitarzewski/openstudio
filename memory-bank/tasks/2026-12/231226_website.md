# 231226_website

## Objective
Show the new studio to people who have not installed it: new pictures, a landing
page with a demo, and a README that matches.

## Outcome
- https://msitarzewski.github.io/openstudio/, the project's first website
- The demo plays a recorded show at the real table. Every voice is its own track,
  so taking a host's chair takes that voice out of the mix. Measured: silence for
  your own voice, and other people from their seats.
- Tested in Edge at 1440 and 390 pixels wide: no errors, no requests to other
  hosts, graphics never lost. Not tested in Safari or Firefox.

## Files
- `site/`: `index.html`, `site.css`, `demo.js`, `demo/` (four voices and captions), `shots/`
- `site/build.sh`: puts `_site/` together with the table, fonts and colours from `web/`
- `.github/workflows/pages.yml`: publishes from `main`
- `README.md`, `docs/screenshots/`

## Good to know
- The site breaks if `createTableScene` or `SEATS` change their interface, and no
  test covers that. `site/demo.js` is the only other user.
- The show in the demo is "The Dead Air Society". People are synthetic voices with
  a script; the AI guest's answers were made during the show. Names that the
  transcript misspelled are corrected in `site/demo/show.json`.
- One full-page screenshot of the phone layout at double resolution crashed WebGL
  in the shared browser for a few minutes. Take long pages at half scale.
