#!/usr/bin/env bash
# Puts the website together in _site/. The table, its pictures, the fonts and the
# colours are the studio's own, so the site cannot drift away from it.
#   bash site/build.sh && python3 -m http.server -d _site 8000
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf _site
mkdir -p _site/studio/js/ui _site/studio/css _site/studio/img
cp -R site/index.html site/site.css site/demo.js site/demo site/shots _site/
cp web/js/seating.js _site/studio/js/
cp web/js/ui/table-scene.js _site/studio/js/ui/
cp web/css/tokens.css _site/studio/css/
cp -R web/fonts _site/studio/
cp -R web/img/table _site/studio/img/
