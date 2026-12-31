#!/usr/bin/env bash
# Ubuntu server hardening for a site protected by "guard".
# DRY RUN by default: prints what it would do. Add --apply to make changes.
# Run as root (sudo). Tested on Ubuntu 22.04/24.04 logic; review before applying.
set -euo pipefail

SSH_PORT="${SSH_PORT:-22}"          # port your SSH listens on
GUARD_PORT="${GUARD_PORT:-8080}"    # public port the guard listens on (use 443/80 if guard is the front door)
ADMIN_USER="${ADMIN_USER:-}"        # your normal (non-root) admin user, REQUIRED for --apply
CLOUDFLARE_ONLY="${CLOUDFLARE_ONLY:-0}"  # 1 = guard port reachable ONLY from Cloudflare (use when Cloudflare proxies your domain)
APPLY=0
[[ "${1:-}" == "--apply" ]] && APPLY=1

say()  { printf '\n== %s\n' "$*"; }
run()  { if (( APPLY )); then echo "+ $*"; eval "$@"; else echo "[dry-run] $*"; fi; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }

(( EUID == 0 )) || { echo "Run as root: sudo $0 [--apply]"; exit 1; }
echo "Mode: $([[ $APPLY == 1 ]] && echo APPLY || echo DRY-RUN)   SSH_PORT=$SSH_PORT GUARD_PORT=$GUARD_PORT ADMIN_USER=${ADMIN_USER:-<unset>} CLOUDFLARE_ONLY=$CLOUDFLARE_ONLY"

# ---- Safety check: never lock yourself out of SSH ----
if (( APPLY )); then
  [[ -n "$ADMIN_USER" ]] || { echo "Set ADMIN_USER=<your non-root user> first."; exit 1; }
  id "$ADMIN_USER" >/dev/null 2>&1 || { echo "User $ADMIN_USER does not exist."; exit 1; }
  home="$(getent passwd "$ADMIN_USER" | cut -d: -f6)"
  [[ -s "$home/.ssh/authorized_keys" ]] || { echo "REFUSING: $ADMIN_USER has no SSH key in $home/.ssh/authorized_keys. Disabling passwords now would lock you out. Add your key first."; exit 1; }
  groups "$ADMIN_USER" | grep -qE '\b(sudo|admin)\b' || { echo "REFUSING: $ADMIN_USER is not a sudo user, so root login cannot be disabled safely."; exit 1; }
fi

say "1. Security updates (automatic)"
run "apt-get update -y"
run "DEBIAN_FRONTEND=noninteractive apt-get upgrade -y"
run "DEBIAN_FRONTEND=noninteractive apt-get install -y unattended-upgrades ufw fail2ban"
run "dpkg-reconfigure -f noninteractive unattended-upgrades"

say "2. Firewall: deny everything inbound except SSH and the guard port"
run "ufw default deny incoming"
run "ufw default allow outgoing"
run "ufw allow ${SSH_PORT}/tcp"
if [[ "$CLOUDFLARE_ONLY" == "1" ]]; then
  echo "Guard port ${GUARD_PORT} will accept connections ONLY from Cloudflare (nobody can bypass Cloudflare)."
  if (( APPLY )); then
    ranges="$( (curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6) | grep -E '^[0-9a-fA-F:.]+/[0-9]+$')"
    [[ -n "$ranges" ]] || { echo "Could not download Cloudflare's ranges; not opening the guard port."; exit 1; }
    while read -r cidr; do ufw allow from "$cidr" to any port "${GUARD_PORT}" proto tcp; done <<< "$ranges"
  else
    echo "[dry-run] download Cloudflare ranges and: ufw allow from <each range> to any port ${GUARD_PORT} proto tcp"
  fi
else
  run "ufw allow ${GUARD_PORT}/tcp"
fi
run "ufw --force enable"

say "3. SSH: keys only, no root login (validated before reload)"
CONF=/etc/ssh/sshd_config.d/99-hardening.conf
if (( APPLY )); then
  cat > "$CONF" <<SSHD
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
AllowUsers ${ADMIN_USER}
SSHD
  if sshd -t; then systemctl reload ssh 2>/dev/null || systemctl reload sshd; echo "SSH hardened. KEEP THIS SESSION OPEN and test a second login before closing it."
  else rm -f "$CONF"; echo "sshd config test failed; change reverted."; exit 1; fi
else
  echo "[dry-run] write $CONF (PasswordAuthentication no, PermitRootLogin no, MaxAuthTries 3, AllowUsers ${ADMIN_USER:-<user>}) then 'sshd -t' and reload"
fi

say "4. fail2ban: ban repeated failed SSH logins"
if (( APPLY )); then
  cat > /etc/fail2ban/jail.d/sshd-hardening.local <<F2B
[sshd]
enabled = true
port = ${SSH_PORT}
maxretry = 4
findtime = 10m
bantime = 1h
F2B
  systemctl enable --now fail2ban; systemctl restart fail2ban
else
  echo "[dry-run] enable fail2ban sshd jail (4 failures in 10m => 1h ban)"
fi

say "5. Audit: what is listening on the network (look for your app)"
ss -tlnp 2>/dev/null | awk 'NR==1 || /LISTEN/' || true
echo
echo "Your app must listen on 127.0.0.1 only, so it can be reached ONLY through the guard."
if ss -tln 2>/dev/null | awk '{print $4}' | grep -E '^(0\.0\.0\.0|\*|\[::\]):' | grep -vE ":(${SSH_PORT}|${GUARD_PORT})$" | grep -q .; then
  warn "These ports listen on all interfaces besides SSH/guard. Bind them to 127.0.0.1 or close them:"
  ss -tln | awk '{print $4}' | grep -E '^(0\.0\.0\.0|\*|\[::\]):' | grep -vE ":(${SSH_PORT}|${GUARD_PORT})$" | sort -u >&2 || true
else
  echo "OK: nothing unexpected listens on all interfaces."
fi

say "Done"
(( APPLY )) || echo "This was a dry run. Review the plan, then: sudo ADMIN_USER=you SSH_PORT=22 GUARD_PORT=8080 $0 --apply"
