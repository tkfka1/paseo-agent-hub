#!/bin/sh
# Usage: scripts/build-image.sh <image:tag> [platforms]   (needs docker buildx)
set -eu
image=$1; platforms=${2:-linux/amd64,linux/arm64}
npm ci --no-audit --no-fund
npm run build
rm -rf prod-modules && mkdir prod-modules
cp package.json package-lock.json prod-modules/
(cd prod-modules && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
docker buildx build --platform "$platforms" -t "$image" --push .
