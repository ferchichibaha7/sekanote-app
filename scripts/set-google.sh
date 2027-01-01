#!/usr/bin/env bash
# Put the Google website client into sekanote's Cloudflare Worker. Secrets are never printed.
# Usage: scripts/set-google.sh path/to/client_secret_....json
set -euo pipefail
cd "$(dirname "$0")/.."
W="${WRANGLER:-wrangler}" # the wrangler command, signed in to your Cloudflare account
export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
field() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["web"][sys.argv[2]], end="")' "$1" "$2"; }
id="$(field "$1" client_id)"
[[ "$id" == *.apps.googleusercontent.com ]] || { echo "That is not a Google website client file."; exit 1; }
sed -i -E "s/(\"GOOGLE_CLIENT_ID\": \")[^\"]*/\1$id/" wrangler.jsonc
"$W" deploy > /dev/null
field "$1" client_secret | "$W" secret put GOOGLE_CLIENT_SECRET > /dev/null
# A new cookie key signs everyone out of Google sync, so only make one the first time.
if ! "$W" secret list | grep -q COOKIE_KEY; then
  python3 -I -c 'import secrets; print(secrets.token_urlsafe(48), end="")' | "$W" secret put COOKIE_KEY > /dev/null
fi
echo "Done. Google is connected to sekanote's server."
