# Hardening pack

Protects what the guard can't see: the server operating system and your PC.
Everything runs locally. Nothing is sent anywhere.

- `ubuntu/harden-server.sh`: firewall, key-only SSH, auto security updates, fail2ban, and a check that your app is not exposed. Dry run by default; `--apply` changes things. It refuses to run `--apply` if it could lock you out.
- `ubuntu/guard.service`: runs the guard as a locked-down background service.
- `SERVER-CHECKLIST.md`, `PC-CHECKLIST.md`: step-by-step lists.
- `windows/audit-pc.ps1`: audits your Windows PC; `-Apply` fixes the safe items.

Note: the server script downloads updates from Ubuntu's servers (that is how patches arrive); it sends no data about you.
