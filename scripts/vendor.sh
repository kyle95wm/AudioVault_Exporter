#!/usr/bin/env bash
# Copy ffmpeg.wasm from node_modules into vendor/ so the site is fully self-hosted.
set -euo pipefail
cd "$(dirname "$0")/.."
rm -rf vendor && mkdir -p vendor/ffmpeg vendor/core
cp node_modules/@ffmpeg/ffmpeg/dist/esm/*.js vendor/ffmpeg/
cp node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.{js,wasm} vendor/core/
echo "Vendored ffmpeg.wasm into vendor/"
