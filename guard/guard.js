#!/usr/bin/env node
// Guard: a self-hosted reverse proxy that detects and blocks automated
// "map the site, then get in" attackers (including AI agents).
// Zero dependencies. Nothing leaves your server: no external calls at all.
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const net = require("net");
const { URL } = require("url");

const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
]);

// Common attack payload shapes (URL and small request bodies). Kept
// conservative to limit false positives on real users.
const ATTACK_PATTERNS = [
  /(\%27|')\s*(or|and)\s+[\w'"]+\s*=\s*[\w'"]+/i,   // ' OR 1=1
  /union(\s|\+|%20)+select/i,                        // UNION SELECT
  /(\.\.\/|\.\.\\|%2e%2e%2f|%2e%2e\/)/i,             // path traversal
  /<script|%3cscript|javascript:|onerror\s*=/i,      // XSS
  /(;|\||`|\$\()\s*(cat|ls|id|wget|curl|nc|bash|sh)\b/i, // command injection
  /\/etc\/passwd|\/proc\/self|boot\.ini/i,           // file probing
  /\$\{jndi:/i,                                      // log4shell
  /sleep\(\d+\)|benchmark\(|waitfor\s+delay/i,       // blind SQLi timing
];

function matchesAttack(text) {
  let decoded = text;
  try { decoded = decodeURIComponent(text.replace(/\+/g, " ")); } catch { /* keep raw */ }
  return ATTACK_PATTERNS.some((re) => re.test(text) || re.test(decoded));
}

function subnetOf(ip) {
  if (ip.includes(":")) return "v6:" + ip.split(":").slice(0, 4).join(":");
  const p = ip.split(".");
  return p.length === 4 ? "v4:" + p.slice(0, 3).join(".") : "other:" + ip;
}

function fingerprint(req) {
  const h = req.headers;
  const order = req.rawHeaders.filter((_, i) => i % 2 === 0).map((x) => x.toLowerCase()).join(",");
  const basis = [h["user-agent"], h["accept"], h["accept-language"], h["sec-ch-ua"], order].join("|");
  return crypto.createHash("sha1").update(basis).digest("hex").slice(0, 12);
}

function createGuard(cfg, baseDir) {
  const dir = baseDir || __dirname;
  const blocklistFile = path.resolve(dir, cfg.files.blocklist);
  const logFile = path.resolve(dir, cfg.files.log);
  const target = new URL(cfg.target);
  const honeypots = new Set(cfg.honeypots.paths.map((p) => p.toLowerCase()));
  const trapPrefix = cfg.honeypots.trapPrefix;
  const loginPaths = new Set(cfg.loginPaths);
  const allow = new Set(cfg.allowlist);
  const sc = cfg.scoring;
  const dist = cfg.distributed;
  const distWindow = dist.windowMinutes * 60000;

  const states = new Map();          // ip -> behavior state
  const blocked = new Map();         // ip -> { until, reason }
  const blockedSubnets = new Map();  // subnet -> { until, reason }
  const subnetBlocks = new Map();    // subnet -> [{ t, ip }]
  const accounts = new Map();        // hashed session/account id -> { reqs, strikes, lockedUntil }
  const fps = new Map();             // fingerprint -> { ips: Map(ip->t), taintedUntil }
  let hot = [];                      // timestamps of high-confidence events (site-wide)
  let elevatedUntil = 0;
  let tarpitted = 0;

  try {
    const saved = JSON.parse(fs.readFileSync(blocklistFile, "utf8"));
    const now = Date.now();
    for (const [ip, v] of Object.entries(saved.ips || {})) if (v.until > now) blocked.set(ip, v);
    for (const [sn, v] of Object.entries(saved.subnets || {})) if (v.until > now) blockedSubnets.set(sn, v);
  } catch { /* no saved blocklist yet */ }

  function persist() {
    try {
      fs.writeFileSync(blocklistFile, JSON.stringify({
        ips: Object.fromEntries(blocked), subnets: Object.fromEntries(blockedSubnets),
      }, null, 2));
    } catch { /* best effort */ }
  }

  function log(event) {
    try { fs.appendFileSync(logFile, JSON.stringify({ t: new Date().toISOString(), ...event }) + "\n"); }
    catch { /* best effort */ }
  }

  // Real client IP. Proxy headers are believed ONLY when the TCP connection
  // itself comes from a trusted proxy (for example Cloudflare). Otherwise an
  // attacker reaching the server directly could forge them to dodge blocks.
  const trusted = new net.BlockList();
  for (const entry of cfg.trustedProxies || []) {
    const [addr, bits] = String(entry).split("/");
    const fam = net.isIPv6(addr) ? "ipv6" : "ipv4";
    if (bits === undefined) trusted.addAddress(addr, fam); else trusted.addSubnet(addr, parseInt(bits, 10), fam);
  }
  if (cfg.trustProxyHeaders && !(cfg.trustedProxies || []).length) {
    throw new Error("trustProxyHeaders is true but trustedProxies is empty. List the proxy IP ranges (for Cloudflare see ubuntu/cloudflare-trusted.sh), or set trustProxyHeaders to false.");
  }
  function isTrusted(ip) {
    try { return trusted.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4"); } catch { return false; }
  }
  function clientIp(req) {
    const peer = (req.socket.remoteAddress || "unknown").replace(/^::ffff:/, "");
    if (!cfg.trustProxyHeaders || !isTrusted(peer)) return peer;
    const header = String(cfg.clientIpHeader || "cf-connecting-ip").toLowerCase();
    const raw = req.headers[header];
    if (!raw) return peer;
    const parts = String(raw).split(",").map((x) => x.trim()).filter(Boolean);
    if (header === "x-forwarded-for") {          // walk from the right, skip trusted proxies
      for (let i = parts.length - 1; i >= 0; i--) if (net.isIP(parts[i]) && !isTrusted(parts[i])) return parts[i];
      return peer;
    }
    return net.isIP(parts[0]) ? parts[0] : peer;  // single-value header like CF-Connecting-IP
  }

  function fpRec(fp) {
    let f = fps.get(fp);
    if (!f) { f = { ips: new Map(), clean: new Set(), taintedUntil: 0, seen: Date.now() }; fps.set(fp, f); }
    return f;
  }

  function isElevated(now) { return now < elevatedUntil; }
  function blockAtNow(now) { return isElevated(now) ? sc.blockAt / 2 : sc.blockAt; }

  function getState(ip) {
    let s = states.get(ip);
    if (!s) {
      s = { score: 0, last: Date.now(), reqs: [], paths: [], logins: [], uaFlagged: false, fp: "", mult: 1 };
      states.set(ip, s);
    }
    return s;
  }

  function decay(s, now) {
    s.score = Math.max(0, s.score - ((now - s.last) / 1000) * sc.decayPerSecond);
    s.last = now;
  }

  // High-confidence signals (honeypot, attack payload) feed the site-wide
  // "under attack" detector.
  function noteHot(now) {
    hot.push(now);
    hot = hot.filter((t) => now - t < 60000);
    if (hot.length >= dist.elevateAfterEvents && !isElevated(now)) {
      elevatedUntil = now + dist.elevatedMinutes * 60000;
      log({ event: "under-attack-mode", minutes: dist.elevatedMinutes });
    }
  }

  function addScore(ip, s, points, reason, highConfidence) {
    const now = Date.now();
    points *= s.mult;
    s.score += points;
    log({ ip, event: "score", points, total: Math.round(s.score), reason, fp: s.fp });
    if (highConfidence) noteHot(now);
    if (s.score >= blockAtNow(now)) block(ip, s, reason);
  }

  function block(ip, s, reason) {
    if (allow.has(ip) || blocked.has(ip)) return;
    const now = Date.now();
    blocked.set(ip, { until: now + sc.blockMinutes * 60000, reason });
    log({ ip, event: "blocked", reason, minutes: sc.blockMinutes });

    // Distributed defense 1: several blocked IPs in one range => block the range.
    const sn = subnetOf(ip);
    const list = (subnetBlocks.get(sn) || []).filter((x) => now - x.t < distWindow && x.ip !== ip);
    list.push({ t: now, ip });
    subnetBlocks.set(sn, list);
    if (list.length >= dist.subnetBlockAfterIps && !blockedSubnets.has(sn)) {
      blockedSubnets.set(sn, { until: now + sc.blockMinutes * 60000, reason: "subnet:" + list.length + " blocked IPs" });
      log({ event: "subnet-blocked", subnet: sn, ips: list.map((x) => x.ip) });
    }

    // Distributed defense 2: the same client fingerprint blocked from several
    // IPs => taint it. New IPs with that fingerprint get scored harder.
    if (s && s.fp) {
      const f = fpRec(s.fp);
      for (const [k, t] of f.ips) if (now - t > distWindow) f.ips.delete(k);
      f.ips.set(ip, now);
      // A fingerprint that many well-behaved visitors share (a popular browser)
      // is never tainted, otherwise an attacker could poison it for real users.
      const common = f.clean.size >= dist.commonFingerprintCleanIps;
      if (!common && f.ips.size >= dist.fingerprintTaintAfterIps && f.taintedUntil < now) {
        f.taintedUntil = now + sc.blockMinutes * 60000;
        log({ event: "fingerprint-tainted", fp: s.fp, ips: [...f.ips.keys()] });
      }
    }
    persist();
  }

  function prune(arr, now, windowMs) {
    while (arr.length && now - arr[0].t > windowMs) arr.shift();
  }

  function deny(res, code, body) {
    res.writeHead(code, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end(body);
  }

  function isHoneypot(pathname) {
    const p = pathname.toLowerCase();
    return honeypots.has(p) || p.startsWith(trapPrefix);
  }

  function robotsTxt() {
    const lines = ["User-agent: *"];
    for (const p of cfg.honeypots.paths) lines.push("Disallow: " + p);
    lines.push("Disallow: " + trapPrefix);
    return lines.join("\n") + "\n";
  }

  // Per-account limit: a logged-in customer scraping your content through many
  // IPs is invisible to per-IP limits. The account is identified by a cookie or
  // header, stored only as a hash. Over the limit => 429 for that account only.
  function accountId(req) {
    const al = cfg.accountLimit;
    if (!al || !al.enabled) return null;
    let v;
    if (al.cookie) {
      const m = String(req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + al.cookie.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "=([^;]+)"));
      v = m && m[1];
    } else if (al.header) v = req.headers[String(al.header).toLowerCase()];
    return v ? crypto.createHash("sha256").update(String(v)).digest("hex").slice(0, 16) : null;
  }

  function accountCheck(req, pathname, ip, now) {
    const al = cfg.accountLimit;
    const id = accountId(req);
    if (!id) return null;
    if (al.countPrefixes && al.countPrefixes.length && !al.countPrefixes.some((p) => pathname.startsWith(p))) return null;
    let a = accounts.get(id);
    if (!a) { a = { reqs: [], strikes: 0, lockedUntil: 0, seen: now }; accounts.set(id, a); }
    a.seen = now;
    if (a.lockedUntil > now) return { id, wait: Math.ceil((a.lockedUntil - now) / 1000) };
    a.reqs.push({ t: now, p: pathname });
    prune(a.reqs, now, al.windowMinutes * 60000);
    const distinct = new Set(a.reqs.map((x) => x.p)).size;
    if (a.reqs.length > al.maxRequests || distinct > al.maxDistinctPaths) {
      a.strikes++;
      a.reqs.length = 0;
      a.lockedUntil = now + al.lockMinutes * 60000 * a.strikes;   // repeat offenders wait longer
      log({ event: "account-limit", account: id, ip, strikes: a.strikes, lockMinutes: al.lockMinutes * a.strikes });
      return { id, wait: Math.ceil((a.lockedUntil - now) / 1000) };
    }
    return null;
  }

  // Buffer small form/JSON bodies so they can be scanned before forwarding.
  function inspectBody(req, cb) {
    const bi = cfg.bodyInspect;
    const len = parseInt(req.headers["content-length"] || "0", 10);
    const type = String(req.headers["content-type"] || "");
    const methodOk = ["POST", "PUT", "PATCH"].includes(req.method);
    if (!bi || !methodOk || !len || len > bi.maxBytes || /multipart/i.test(type)) return cb(undefined, "");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { const buf = Buffer.concat(chunks); cb(buf, buf.toString("utf8")); });
    req.on("error", () => cb(Buffer.alloc(0), ""));
  }

  function handle(req, res) {
    const ip = clientIp(req);
    const now = Date.now();
    let url;
    try { url = new URL(req.url, "http://guard.local"); }
    catch { return deny(res, 400, "Bad request"); }
    const pathname = url.pathname;

    if (allow.has(ip)) return proxy(req, res, ip, null);

    const b = blocked.get(ip);
    if (b) {
      if (b.until > now) { log({ ip, event: "refused", path: pathname }); return deny(res, 403, "Forbidden"); }
      blocked.delete(ip); persist();
    }
    const sb = blockedSubnets.get(subnetOf(ip));
    if (sb) {
      if (sb.until > now) { log({ ip, event: "refused-subnet", path: pathname }); return deny(res, 403, "Forbidden"); }
      blockedSubnets.delete(subnetOf(ip)); persist();
    }

    const s = getState(ip);
    decay(s, now);
    s.fp = fingerprint(req);
    const f = fps.get(s.fp);
    s.mult = f && f.taintedUntil > now ? dist.taintMultiplier : 1;

    // Honeypot: no real visitor ever requests these, so any hit is a block.
    if (isHoneypot(pathname)) {
      addScore(ip, s, sc.honeypotHit, "honeypot:" + pathname, true);
      log({ ip, event: "honeypot", path: pathname });
      return deny(res, 404, "Not found"); // look like a normal miss
    }

    if (cfg.honeypots.serveRobotsTxt && pathname === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end(robotsTxt());
    }

    // Per-account limit (customers scraping through many IPs).
    const lim = accountCheck(req, pathname, ip, now);
    if (lim) {
      res.writeHead(429, { "content-type": "text/plain", "retry-after": String(lim.wait), "cache-control": "no-store" });
      return res.end("Too many requests for this account");
    }

    // Bad user agent (once per IP state).
    const ua = String(req.headers["user-agent"] || "").toLowerCase();
    if (!s.uaFlagged && (!ua || cfg.badUserAgents.some((x) => ua.includes(x)))) {
      s.uaFlagged = true;
      addScore(ip, s, sc.badUserAgent, "user-agent:" + (ua || "empty"), false);
    }

    // Attack payload patterns in the URL.
    if (matchesAttack(req.url)) {
      addScore(ip, s, sc.attackPattern, "attack-pattern", true);
      log({ ip, event: "attack-pattern", path: req.url.slice(0, 200) });
    }

    // Rate limit (halved while under attack).
    s.reqs.push({ t: now });
    prune(s.reqs, now, cfg.rateLimit.windowSeconds * 1000);
    const maxReq = isElevated(now) ? Math.ceil(cfg.rateLimit.maxRequests / 2) : cfg.rateLimit.maxRequests;
    if (s.reqs.length > maxReq) {
      addScore(ip, s, sc.rateLimited, "rate-limit", false);
      res.setHeader("retry-after", String(cfg.rateLimit.windowSeconds));
      if (blocked.has(ip)) return deny(res, 403, "Forbidden");
      return deny(res, 429, "Too many requests");
    }

    // Login throttle.
    if (req.method === "POST" && loginPaths.has(pathname)) {
      s.logins.push({ t: now });
      prune(s.logins, now, cfg.loginLimit.windowSeconds * 1000);
      if (s.logins.length > cfg.loginLimit.maxAttempts) {
        addScore(ip, s, sc.rateLimited * 2, "login-flood", false);
        if (blocked.has(ip)) return deny(res, 403, "Forbidden");
        return deny(res, 429, "Too many attempts");
      }
    }

    // Enumeration: many distinct paths in a short window = "map the site".
    s.paths.push({ t: now, p: pathname });
    prune(s.paths, now, sc.enumeration.windowSeconds * 1000);
    if (new Set(s.paths.map((x) => x.p)).size > sc.enumeration.distinctPaths) {
      s.paths.length = 0; // reset so we score once per burst
      addScore(ip, s, sc.enumeration.points, "enumeration", false);
    }

    inspectBody(req, (bodyBuf, bodyText) => {
      if (bodyText && matchesAttack(bodyText)) {
        addScore(ip, s, sc.attackPattern, "attack-pattern-body", true);
        log({ ip, event: "attack-pattern", where: "body", path: pathname });
      }
      if (blocked.has(ip)) return deny(res, 403, "Forbidden");

      // Tarpit: slow down suspicious clients so scanning costs them time.
      if (s.score >= sc.tarpitAt && tarpitted < cfg.tarpit.maxConcurrent) {
        const over = (s.score - sc.tarpitAt) / Math.max(1, blockAtNow(Date.now()) - sc.tarpitAt);
        const delay = Math.min(cfg.tarpit.maxDelayMs, cfg.tarpit.baseDelayMs * (1 + over * 4));
        tarpitted++;
        log({ ip, event: "tarpit", delayMs: Math.round(delay) });
        return setTimeout(() => { tarpitted--; if (!res.destroyed) proxy(req, res, ip, s, bodyBuf); }, delay);
      }
      proxy(req, res, ip, s, bodyBuf);
    });
  }

  function proxy(req, res, ip, s, bodyBuf) {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k)) headers[k] = v;
    headers.host = target.host;
    headers["x-forwarded-for"] = ip;
    headers["accept-encoding"] = "identity"; // so HTML can be inspected/injected
    if (bodyBuf) headers["content-length"] = bodyBuf.length;

    const up = http.request({
      hostname: target.hostname, port: target.port || 80,
      method: req.method, path: req.url, headers,
    }, (ur) => {
      const status = ur.statusCode || 502;
      if (s && (status === 401 || status === 403 || status === 404)) {
        addScore(ip, s, sc.errorStatus, "status:" + status, false);
      }
      if (s && status < 400 && s.score < sc.tarpitAt && s.fp) {
        const f = fpRec(s.fp);
        f.seen = Date.now();
        if (f.clean.size < 50) f.clean.add(ip);
      }
      const outHeaders = {};
      for (const [k, v] of Object.entries(ur.headers)) if (!HOP_BY_HOP.has(k)) outHeaders[k] = v;
      if (cfg.securityHeaders) {
        outHeaders["x-content-type-options"] = outHeaders["x-content-type-options"] || "nosniff";
        outHeaders["x-frame-options"] = outHeaders["x-frame-options"] || "SAMEORIGIN";
        outHeaders["referrer-policy"] = outHeaders["referrer-policy"] || "strict-origin-when-cross-origin";
      }
      const isHtml = /text\/html/i.test(String(ur.headers["content-type"] || ""));

      if (cfg.honeypots.injectHiddenLink && isHtml && s) {
        const chunks = [];
        ur.on("data", (c) => chunks.push(c));
        ur.on("end", () => {
          let html = Buffer.concat(chunks).toString("utf8");
          const trap = `<a href="${trapPrefix}${Math.random().toString(36).slice(2, 10)}" ` +
            `style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden" ` +
            `tabindex="-1" aria-hidden="true" rel="nofollow">.</a>`;
          html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, trap + "</body>") : html + trap;
          const buf = Buffer.from(html, "utf8");
          outHeaders["content-length"] = buf.length;
          res.writeHead(status, outHeaders);
          res.end(buf);
        });
      } else {
        res.writeHead(status, outHeaders);
        ur.pipe(res);
      }
    });
    up.on("error", () => { if (!res.headersSent) deny(res, 502, "Bad gateway"); else res.destroy(); });
    if (bodyBuf !== undefined) up.end(bodyBuf); else req.pipe(up);
  }

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [ip, s] of states) if (now - s.last > 600000 && s.score < 1) states.delete(ip);
    for (const [k, a] of accounts) if (now - a.seen > 3600000 && a.lockedUntil < now) accounts.delete(k);
    for (const [ip, v] of blocked) if (v.until <= now) blocked.delete(ip);
    for (const [sn, v] of blockedSubnets) if (v.until <= now) blockedSubnets.delete(sn);
    for (const [k, f] of fps) if (f.taintedUntil < now && now - f.seen > 3600000) fps.delete(k);
  }, 60000);
  cleanup.unref();

  const server = http.createServer(handle);
  server.on("close", () => clearInterval(cleanup));
  return {
    server, blocked, blockedSubnets, states,
    isUnderAttack: () => isElevated(Date.now()),
    isTainted: (fp) => { const f = fps.get(fp); return !!f && f.taintedUntil > Date.now(); },
  };
}

module.exports = { createGuard };

if (require.main === module) {
  const cfgPath = path.resolve(process.argv[2] || path.join(__dirname, "config.json"));
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  const { server } = createGuard(cfg, path.dirname(cfgPath));
  server.listen(cfg.listenPort, cfg.listenHost, () =>
    console.log(`Guard listening on ${cfg.listenHost}:${cfg.listenPort} -> ${cfg.target}`));
}
