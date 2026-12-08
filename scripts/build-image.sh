#!/bin/sh
# Usage: scripts/build-image.sh <image:tag> [platforms]   (needs docker buildx)
# Runs the unit tests and, when a Chromium and `paseo` are available, the screen tests before
# building; a failure stops here, so a broken build never reaches the registry.
# SKIP_E2E=1 skips the screen tests (say so when you use it).
set -eu
image=$1; platforms=${2:-linux/amd64,linux/arm64}
npm ci --no-audit --no-fund
npm run typecheck
npm test
npm run build
if [ "${SKIP_E2E:-}" = "1" ]; then
  echo "build-image: screen tests skipped (SKIP_E2E=1)" >&2
elif command -v paseo >/dev/null 2>&1; then
  npm run test:e2e
else
  echo "build-image: paseo not on PATH, screen tests skipped" >&2
fi
rm -rf prod-modules && mkdir prod-modules
cp package.json package-lock.json prod-modules/
(cd prod-modules && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
docker buildx build --platform "$platforms" -t "$image" --push .
