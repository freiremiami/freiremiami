# Guard

A self-hosted reverse proxy that detects and blocks automated "map the site, then get in"
attackers, including AI agents. No dependencies (Node 18+). Nothing leaves your server.

## Run
1. Edit `config.json`: set `target` (the site to protect) and `listenPort`.
2. `node guard.js`
3. Point your public traffic (DNS, firewall, or your web server) at the guard port.
4. Verify: `node test.js` (simulates a normal visitor plus several attackers against a local dummy site).

Behind Cloudflare (or another proxy)? Set `"trustProxyHeaders": true`, list the proxy's IP ranges in
`"trustedProxies"` (for Cloudflare: `hardening/ubuntu/cloudflare-trusted.sh` prints them), and set
`"clientIpHeader": "cf-connecting-ip"` (or `"x-forwarded-for"` for nginx). Headers are believed only when the
connection really comes from a trusted proxy, so nobody can forge their IP. The guard refuses to start if
`trustProxyHeaders` is true and `trustedProxies` is empty. Clients connecting directly: leave it `false`.

## What it does
| Attack stage | Defense |
|---|---|
| Map the site | Hidden trap link injected into every HTML page, fake paths advertised in robots.txt, enumeration detection |
| Get in | Attack-pattern detection (SQLi, traversal, XSS, command injection, log4shell), login throttling, scanner user agents |
| Tools / no fixed signature | Behavior score per client that decays over time |
| Clean memory (fresh session each time) | Blocks by IP and behavior, not by session or cookie |
| Wide sweeps | Global per-IP rate limit (429) |

Score >= `tarpitAt`: responses are slowed. Score >= `blockAt`: 403 for `blockMinutes`.
Honeypot hit: immediate block. The blocklist survives restarts (`blocklist.json`).
Every decision is logged to `guard.log.jsonl`.

## Defense against distributed bots (many IPs)
- **Range blocking:** 3 blocked IPs in the same /24 (IPv6: /64) block the whole range.
- **Fingerprint tainting:** when the same client fingerprint (user agent, headers, header order) gets blocked from 2+ IPs, new IPs using it are scored 3x harder. Fingerprints shared by 5+ clean visitors (popular browsers) are never tainted, so an attacker can't poison them for real users.
- **Under-attack mode:** 10+ honeypot or attack-payload hits site-wide within a minute halves the block threshold and the rate limit for 15 minutes.
- **Request bodies:** small POST/PUT/PATCH form and JSON bodies (up to 8 KB) are scanned for attack payloads.
- Basic security headers (nosniff, frame, referrer) are added to responses.
All of this is tunable in `config.json` (`distributed`, `bodyInspect`, `securityHeaders`).

## Per-account limit (stops paying customers scraping your content)
Off by default. In `config.json` set `accountLimit.enabled` to `true` and tell it how your app identifies a logged-in
session: `"cookie": "session"` (the cookie's name) or `"header": "authorization"`. The guard stores only a hash of it.
An account that makes more than `maxRequests` (or touches more than `maxDistinctPaths` different pages) in
`windowMinutes` gets 429 for `lockMinutes` (doubling for repeat offenders). Only that account is slowed, even when
it rotates IPs. `countPrefixes` limits counting to your data paths (for example `/api/`), so normal page loads
and images never count. Set the numbers well above what a real customer does, then tighten them.

## Known limits (be aware)
- A bot that rotates through many ranges, uses unique fingerprints, and never touches a honeypot or attack pattern looks like a slow human. Nothing at this layer catches that perfectly. Add an edge WAF or CDN rate limiting if you face one.
- Multipart uploads and bodies over 8 KB are not scanned. Keep input validation and parameterized queries in your app: the guard reduces risk, it does not replace fixing the site.
- Blocking is per IP/range: shared IPs (offices, mobile carriers) could be affected, so use `allowlist` for trusted ones.
- Tune the numbers in `config.json` against your real traffic before relying on it.
