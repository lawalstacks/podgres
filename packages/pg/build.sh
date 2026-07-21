#!/bin/sh
set -e
node build.mjs
npx tsc --emitDeclarationOnly --outDir dist 2>/dev/null || true
