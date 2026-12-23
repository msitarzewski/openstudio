#!/bin/bash
# Runs every automated test. Do this before asking real people to join a test show.
# The browser tests need Chromium once: npx playwright install chromium

cd "$(dirname "$0")" || exit 1

PORT="${PORT:-6736}"
export PORT
STARTED=""
if ! curl -sf "http://localhost:$PORT/health" > /dev/null; then
  DATA_DIR="$(mktemp -d)"
  export DATA_DIR
  node server/server.js > /dev/null 2>&1 &
  STARTED=$!
  trap 'kill "$STARTED"; rm -rf "$DATA_DIR"' EXIT
  for _ in $(seq 1 30); do
    curl -sf "http://localhost:$PORT/health" > /dev/null && break
    sleep 0.5
  done
fi

FAILED=0
run_test() {
  echo "--- $1 ---"
  shift
  if "$@"; then echo "PASSED"; else echo "FAILED"; FAILED=$((FAILED + 1)); fi
  echo
}

run_test "Signaling and rooms" npm test
run_test "Station, crew, recordings and episodes" npm run test:unit
run_test "A whole show in real browser tabs" npm run test:studio
run_test "AI bootstrap script" npm run test:setup-ai

if [ "$FAILED" -gt 0 ]; then
  echo "$FAILED of 4 suites failed. Fix them before testing with real people."
  exit 1
fi
echo "All suites passed. Next: docs/testing/mix-minus-test-protocol.md"
