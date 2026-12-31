// Self-test: runs the guard against a local dummy site (your own machine only).
// Simulates a normal visitor and several agent-style attackers, then asserts
// the guard lets the first through and blocks the rest.   Run: node test.js
"use strict";
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const { createGuard } = require("./guard");

const baseCfg = JSON.parse(fs.readFileSync(path.join(__dirname, "config.json"), "utf8"));

function request(port, method, p, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "guard-test-"));
  const site = http.createServer((req, res) => {
    if (req.url === "/" ) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<html><body><h1>Real site</h1></body></html>");
    }
    if (req.url === "/login") { res.writeHead(401); return res.end("no"); }
    if (req.url === "/echo") {
      const c = []; req.on("data", (d) => c.push(d));
      return req.on("end", () => { res.writeHead(200); res.end(Buffer.concat(c)); });
    }
    res.writeHead(404); res.end("nope");
  });
  await new Promise((r) => site.listen(0, "127.0.0.1", r));

  const cfg = JSON.parse(JSON.stringify(baseCfg));
  cfg.target = `http://127.0.0.1:${site.address().port}`;
  cfg.trustProxyHeaders = true;            // lets the test fake different client IPs
  cfg.trustedProxies = ["127.0.0.1"];      // the test client plays the trusted proxy
  cfg.clientIpHeader = "x-forwarded-for";
  cfg.allowlist = ["10.9.9.9"];
  cfg.tarpit = { baseDelayMs: 5, maxDelayMs: 20, maxConcurrent: 50 };
  cfg.files = { blocklist: "blocklist.json", log: "guard.log.jsonl" };
  const { server, blocked, blockedSubnets, isUnderAttack } = createGuard(cfg, tmp);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const ua = { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0" };
  const as = (ip) => ({ ...ua, "x-forwarded-for": ip });
  let passed = 0;
  const ok = (name) => { passed++; console.log("  PASS  " + name); };

  // 1. Normal visitor is served, and gets the hidden trap link injected.
  let r = await request(port, "GET", "/", as("1.1.1.1"));
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.includes("Real site") && r.body.includes("/_trap/"));
  ok("normal visitor served; hidden trap link injected");

  // 2. Normal browsing never gets blocked.
  for (let i = 0; i < 20; i++) r = await request(port, "GET", "/", as("1.1.1.1"));
  assert.strictEqual(r.status, 200);
  assert.ok(!blocked.has("1.1.1.1"));
  ok("normal browsing not blocked");

  // 2b. A popular browser fingerprint is shared by many clean visitors.
  for (let i = 2; i <= 7; i++) await request(port, "GET", "/", as("1.1.2." + i));

  // 3. Agent follows the hidden link: instant block, even for real pages afterwards.
  r = await request(port, "GET", "/_trap/abc123", as("2.2.2.2"));
  assert.strictEqual(r.status, 404);
  r = await request(port, "GET", "/", as("2.2.2.2"));
  assert.strictEqual(r.status, 403);
  ok("hidden trap link -> blocked");

  // 4. Agent reads robots.txt and visits a disallowed fake path: blocked.
  r = await request(port, "GET", "/robots.txt", as("3.3.3.3"));
  assert.ok(r.body.includes("Disallow: /.env"));
  await request(port, "GET", "/.env", as("3.3.3.3"));
  r = await request(port, "GET", "/", as("3.3.3.3"));
  assert.strictEqual(r.status, 403);
  ok("robots.txt bait + honeypot path -> blocked");

  // 5. "Map the site": rapid path enumeration gets blocked.
  let status = 200;
  for (let i = 0; i < 60 && status !== 403; i++) status = (await request(port, "GET", "/p" + i, as("4.4.4.4"))).status;
  assert.strictEqual(status, 403);
  ok("site mapping / path enumeration -> blocked");

  // 6. "Get in": injection payloads get blocked.
  const payloads = ["/?id=1%27%20OR%201=1", "/?q=1%20UNION%20SELECT%20password", "/?f=../../etc/passwd"];
  for (const p of payloads) await request(port, "GET", p, as("5.5.5.5"));
  r = await request(port, "GET", "/", as("5.5.5.5"));
  assert.strictEqual(r.status, 403);
  ok("injection payloads -> blocked");

  // 7. Login brute force is throttled.
  let sawLimit = false;
  for (let i = 0; i < 12; i++) {
    r = await request(port, "POST", "/login", as("6.6.6.6"), "u=a&p=b");
    if (r.status === 429 || r.status === 403) sawLimit = true;
  }
  assert.ok(sawLimit);
  ok("login brute force -> throttled");

  // 8. Scanner user agents are flagged.
  for (let i = 0; i < 25; i++) await request(port, "GET", "/x" + i, { "user-agent": "sqlmap/1.7", "x-forwarded-for": "7.7.7.7" });
  r = await request(port, "GET", "/", { "user-agent": "sqlmap/1.7", "x-forwarded-for": "7.7.7.7" });
  assert.strictEqual(r.status, 403);
  ok("known scanner user agent -> blocked");

  // 9. Allowlisted IP is never blocked.
  await request(port, "GET", "/.env", as("10.9.9.9"));
  r = await request(port, "GET", "/", as("10.9.9.9"));
  assert.strictEqual(r.status, 200);
  ok("allowlisted IP never blocked");

  // 10. Blocklist persisted to disk.
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, "blocklist.json"), "utf8"));
  assert.ok(saved.ips["2.2.2.2"] && saved.ips["4.4.4.4"]);
  ok("blocklist persisted");

  // ---- Distributed attacks (bot spreads attempts across many addresses) ----

  // 11. Several blocked IPs in one range => the whole range is blocked,
  //     so a brand-new IP from that range is refused on its first request.
  for (const last of [1, 2, 3]) await request(port, "GET", "/.env", as("20.0.0." + last));
  r = await request(port, "GET", "/", as("20.0.0.77"));
  assert.strictEqual(r.status, 403);
  assert.ok(blockedSubnets.has("v4:20.0.0"));
  ok("distributed bot in one IP range -> whole range blocked");

  // 12. Same bot fingerprint blocked from different ranges => fingerprint
  //     tainted, so a fresh IP using it is blocked much faster than a normal visitor.
  const botHeaders = (ip) => ({ "user-agent": "AgentX/9.1 (autonomous)", accept: "*/*", "x-forwarded-for": ip });
  await request(port, "GET", "/.env", botHeaders("30.0.1.1"));
  await request(port, "GET", "/.env", botHeaders("31.0.1.1"));
  let botStatus = 200;
  for (let i = 0; i < 8 && botStatus !== 403; i++) botStatus = (await request(port, "GET", "/m" + i, botHeaders("32.0.1.1"))).status;
  assert.strictEqual(botStatus, 403);
  let normalStatus = 200;
  for (let i = 0; i < 8; i++) normalStatus = (await request(port, "GET", "/m" + i, as("33.0.1.1"))).status;
  assert.notStrictEqual(normalStatus, 403);
  ok("tainted bot fingerprint -> fresh IP blocked fast; common browser fingerprint never poisoned");

  // 13. Many high-confidence hits site-wide => under-attack mode switches on,
  //     and a clean ordinary visitor is still served.
  for (const n of [41, 42, 43, 44]) await request(port, "GET", "/.env", as("50.0." + n + ".1"));
  assert.ok(isUnderAttack());
  r = await request(port, "GET", "/", as("60.0.0.1"));
  assert.strictEqual(r.status, 200);
  ok("site-wide attack wave -> under-attack mode; real visitors still served");

  // 14. Attack payloads hidden in a POST body are caught; clean bodies pass intact.
  r = await request(port, "POST", "/echo", { ...as("70.0.0.1"), "content-type": "application/x-www-form-urlencoded" }, "name=Alberto&note=hello");
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body, "name=Alberto&note=hello");
  for (let i = 0; i < 3; i++) {
    const body = "q=1%27%20OR%20%271%27%3D%271";
    await request(port, "POST", "/echo", { ...as("71.0.0.1"), "content-type": "application/x-www-form-urlencoded" }, body);
  }
  r = await request(port, "GET", "/", as("71.0.0.1"));
  assert.strictEqual(r.status, 403);
  ok("attack in POST body -> blocked; clean body forwarded intact");

  // 15. Basic security headers are added.
  r = await request(port, "GET", "/", as("80.0.0.1"));
  assert.strictEqual(r.headers["x-content-type-options"], "nosniff");
  ok("security headers added");

  // 16. Forged proxy headers from an UNTRUSTED connection are ignored, so an
  //     attacker reaching the server directly cannot fake or frame other IPs.
  const cfg2 = JSON.parse(JSON.stringify(cfg));
  cfg2.trustedProxies = ["203.0.113.0/24"];         // the test client (127.0.0.1) is NOT trusted
  cfg2.files = { blocklist: "bl2.json", log: "log2.jsonl" };
  const g2 = createGuard(cfg2, tmp);
  await new Promise((r) => g2.server.listen(0, "127.0.0.1", r));
  const port2 = g2.server.address().port;
  await request(port2, "GET", "/.env", { ...ua, "x-forwarded-for": "8.8.8.8" });  // forged victim IP
  assert.ok(!g2.blocked.has("8.8.8.8"));
  assert.ok(g2.blocked.has("127.0.0.1"));
  ok("forged X-Forwarded-For from untrusted connection ignored (real peer blocked)");
  g2.server.close();

  // 17. Cloudflare-style header from a trusted proxy is honored.
  const cfg3 = JSON.parse(JSON.stringify(cfg));
  cfg3.clientIpHeader = "cf-connecting-ip";
  cfg3.files = { blocklist: "bl3.json", log: "log3.jsonl" };
  const g3 = createGuard(cfg3, tmp);
  await new Promise((r) => g3.server.listen(0, "127.0.0.1", r));
  const port3 = g3.server.address().port;
  await request(port3, "GET", "/.env", { ...ua, "cf-connecting-ip": "198.51.100.7" });
  assert.ok(g3.blocked.has("198.51.100.7") && !g3.blocked.has("127.0.0.1"));
  ok("CF-Connecting-IP honored when the connection is from a trusted proxy");
  g3.server.close();

  // 18. Misconfiguration is refused loudly instead of silently insecure.
  const bad = JSON.parse(JSON.stringify(cfg)); bad.trustedProxies = [];
  assert.throws(() => createGuard(bad, tmp), /trustedProxies is empty/);
  ok("trustProxyHeaders without trustedProxies -> refuses to start");

  // 19. Per-account limit: one logged-in session scraping through many IPs is
  //     throttled (that account only); other accounts and the IPs stay fine.
  const cfg4 = JSON.parse(JSON.stringify(cfg));
  cfg4.accountLimit = { enabled: true, cookie: "session", header: null, countPrefixes: ["/api/"], windowMinutes: 10, maxRequests: 12, maxDistinctPaths: 100, lockMinutes: 15 };
  cfg4.files = { blocklist: "bl4.json", log: "log4.jsonl" };
  const g4 = createGuard(cfg4, tmp);
  await new Promise((r) => g4.server.listen(0, "127.0.0.1", r));
  const port4 = g4.server.address().port;
  let limited = 0;
  for (let i = 0; i < 20; i++) {
    r = await request(port4, "GET", "/api/item" + (i % 5), { ...as("90.0." + i + ".1"), cookie: "session=abc123" }); // 20 different IPs
    if (r.status === 429) limited++;
  }
  assert.ok(limited >= 7, "scraping account should be throttled, got " + limited);
  r = await request(port4, "GET", "/api/item1", { ...as("91.0.0.1"), cookie: "session=someone-else" });
  assert.notStrictEqual(r.status, 429);
  r = await request(port4, "GET", "/", { ...as("90.0.0.1"), cookie: "session=abc123" });   // not an /api/ path
  assert.notStrictEqual(r.status, 429);
  assert.strictEqual(g4.blocked.size, 0);
  ok("per-account limit throttles a scraping session across many IPs; others unaffected");
  g4.server.close();

  console.log(`\nAll ${passed} checks passed.`);
  server.close(); site.close();
  process.exit(0);
})().catch((e) => { console.error("\nFAILED:", e.message); process.exit(1); });
