# Server checklist (Ubuntu)

Do these in order. Keep one SSH session open while you change SSH settings.

- [ ] Take a backup/snapshot of the server first
- [ ] Put your SSH key on the server and confirm key login works in a NEW window
- [ ] `sudo ADMIN_USER=you ./harden-server.sh` (dry run). Read it.
- [ ] `sudo ADMIN_USER=you GUARD_PORT=8080 ./harden-server.sh --apply`
- [ ] Open a second SSH window and confirm you can still log in. Only then close the first.
- [ ] Bind your app to `127.0.0.1` (its config or start command). Re-run the script's audit: no unexpected open ports.
- [ ] Install Node 18+, then install the guard with `guard.service` (steps are in its header)
- [ ] In `guard/config.json` set `target` to your app (for example `http://127.0.0.1:3000`)
- [ ] Cloudflare in front (orange cloud on your domain): run `./cloudflare-trusted.sh` and paste its output into `trustedProxies`, then set `"trustProxyHeaders": true` and `"clientIpHeader": "cf-connecting-ip"`. The guard refuses to start if `trustProxyHeaders` is true and `trustedProxies` is empty.
- [ ] Re-run the server script with `CLOUDFLARE_ONLY=1 ... --apply` so the guard port only accepts Cloudflare. Then nobody can bypass Cloudflare and the guard.
- [ ] No Cloudflare in front: keep `trustProxyHeaders` false
- [ ] Not sure whether you use a tunnel? Run `sudo ./verify-tunnel.sh` (read-only) and check the output
- [ ] Cloudflare Tunnel (cloudflared) instead: add `127.0.0.1` to `trustedProxies`, keep the guard on localhost, and the server needs no open web port at all
- [ ] Add your own office/home IPs to `allowlist`
- [ ] Visit the site through the guard as a normal customer. Log in. Make sure nothing breaks.
- [ ] `node guard/test.js` passes on the server
- [ ] Watch `guard.log.jsonl` for a few days; adjust the numbers if real customers get slowed
- [ ] Secrets (API keys, DB passwords) live in a file outside the web folder, readable only by the app user
- [ ] Backups run automatically AND you have restored one at least once
- [ ] Optional: a second admin user + SSH key stored offline, in case you lose your main key

Never put the server's admin or database ports on the public internet.
