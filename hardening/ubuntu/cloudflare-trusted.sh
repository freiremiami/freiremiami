#!/usr/bin/env bash
# Prints Cloudflare's CURRENT IP ranges as a JSON array, ready to paste into
# guard/config.json as "trustedProxies". Run this on your server (needs internet).
# Source: Cloudflare's official lists. They change rarely; re-run now and then.
set -euo pipefail
v4="$(curl -fsS https://www.cloudflare.com/ips-v4)"
v6="$(curl -fsS https://www.cloudflare.com/ips-v6)"
printf '%s\n%s\n' "$v4" "$v6" | grep -E '^[0-9a-fA-F:.]+/[0-9]+$' | python3 -c '
import sys, json
print(json.dumps([l.strip() for l in sys.stdin if l.strip()], indent=2))'
