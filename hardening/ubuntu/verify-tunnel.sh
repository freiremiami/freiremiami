#!/usr/bin/env bash
# READ-ONLY check: is this server really reached through a Cloudflare Tunnel,
# with no open web port? Changes nothing, sends nothing. Run: sudo ./verify-tunnel.sh
# Then show the output to whoever is helping you.
set -uo pipefail
ok(){ printf '[ OK ] %s\n' "$*"; }; bad(){ printf '[FIX ] %s\n' "$*"; }; info(){ printf '[ i  ] %s\n' "$*"; }

echo "== 1. Is the tunnel program (cloudflared) installed and running?"
if command -v cloudflared >/dev/null 2>&1; then ok "cloudflared installed: $(cloudflared --version 2>&1 | head -1)"; else bad "cloudflared not found. If you use a tunnel it runs on this server (or another machine)."; fi
if systemctl is-active --quiet cloudflared 2>/dev/null; then ok "cloudflared service is running"
elif pgrep -x cloudflared >/dev/null 2>&1; then ok "cloudflared process is running (not as a systemd service)"
else bad "cloudflared is not running here"; fi

echo; echo "== 2. Where does the tunnel send traffic? (ingress)"
for f in /etc/cloudflared/config.yml /etc/cloudflared/config.yaml "$HOME/.cloudflared/config.yml"; do
  [[ -r "$f" ]] && { info "found $f"; grep -nE '^\s*(tunnel:|- hostname:|service:|hostname:)' "$f"; found=1; }
done
[[ -z "${found:-}" ]] && info "no local config file (tunnel may be managed from the Cloudflare dashboard; check Zero Trust > Networks > Tunnels: status should read HEALTHY, and its public hostname should point to your guard, e.g. http://localhost:8080)"

echo; echo "== 3. Is any web port open to the internet? (should be none)"
pub="$(ss -tlnH 2>/dev/null | awk '{print $4}' | grep -E '^(0\.0\.0\.0|\*|\[::\]):' | sort -u)"
if [[ -z "$pub" ]]; then ok "nothing listens on all interfaces"
else
  echo "$pub" | while read -r l; do
    port="${l##*:}"
    if [[ "$port" == "22" ]]; then info "SSH open on $l (expected; keep it key-only)"
    else bad "port $port listens on all interfaces ($l). With a tunnel the guard and app should listen on 127.0.0.1 only."; fi
  done
fi

echo; echo "== 4. Firewall"
if command -v ufw >/dev/null 2>&1; then ufw status 2>/dev/null | head -12; else info "ufw not installed"; fi

echo; echo "== 5. Guard config"
g="$(ls /opt/guard/config.json ./guard/config.json 2>/dev/null | head -1)"
if [[ -n "$g" ]]; then grep -E '"(listenHost|listenPort|target|trustProxyHeaders|clientIpHeader)"' "$g"; grep -A3 '"trustedProxies"' "$g" | head -5
  info "Tunnel setup: listenHost should be 127.0.0.1, trustedProxies should contain 127.0.0.1, trustProxyHeaders true, clientIpHeader cf-connecting-ip"
else info "guard config not found in the usual places"; fi
