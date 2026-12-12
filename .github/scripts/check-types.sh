#!/usr/bin/env bash
# Compile the production entry points and all their transitive imports.
set -euo pipefail
cd "$(dirname "$0")/../.."
tools=$(mktemp -d)
trap 'rm -rf -- "$tools"' EXIT
npm install --prefix "$tools" --ignore-scripts --no-audit --no-fund --no-package-lock \
  typescript@5.9.3 @types/node@24.10.1
"$tools/node_modules/.bin/tsc" --noEmit --strict --target es2024 --module preserve \
  --moduleResolution bundler --allowImportingTsExtensions --allowJs --skipLibCheck \
  --types node --typeRoots "$tools/node_modules/@types" \
  server/http.ts server/init-import-group.ts server/managed-file-manifest.ts
