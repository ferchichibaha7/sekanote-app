#!/usr/bin/env bash
# Build the sekanote web app for hosting (see wrangler.jsonc). The public Google client id comes from wrangler.jsonc.
set -euo pipefail
cd "$(dirname "$0")/.."
export VITE_GOOGLE_CLIENT_ID="$(grep -oE '[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com' wrangler.jsonc || true)"
[ -n "$VITE_GOOGLE_CLIENT_ID" ] || echo "No Google client id: building without Google Drive sync"
VITE_SIGNIN_SERVER=1 npm run build:web
cat > dist-web/_headers <<'H'
/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Strict-Transport-Security: max-age=31536000
  Permissions-Policy: camera=(), microphone=(), geolocation=()
H
echo "Ready in dist-web"
