// Statistics, header parsing, the request-size schedule, what the line is good for, shared links and the direct rules.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { quantile, median, jitter, mbps, serverTime, l4, meta, nextSize, rateNow, steady, settled } from "../src/measure.mjs";
import { fromMeta, fromMe, fromTrace, egress } from "../src/net.mjs";
import worker from "../src/worker.js";
import { uses, bloat, grade, gradeKey, gradeTier, fmtMbps, fmtMs, speedTier } from "../src/verdict.mjs";
import { encode, decode, sharePath } from "../src/share.mjs";
import { items, ruleSets, inline, remote, FORMATS } from "../src/rules.mjs";

test("statistics", () => {
  assert.equal(quantile([3, 1, 2], .5), 2);
  assert.equal(median([10, 20, 30, 40]), 25);
  assert.equal(median([]), null);
  assert.equal(jitter([10, 14, 10, 12]), (4 + 4 + 2) / 3);
  assert.equal(jitter([10]), null);
  assert.equal(mbps(12.5e6, 1000), 100);
});

test("Server-Timing: the Worker's time, and the kernel's round trip", () => {
  const h = 'cfSpeedEdge;dur=3, cfSpeedWorker;dur=16, cfL4;desc="?proto=TCP&rtt=196594&min_rtt=192364&rtt_var=13003&sent=11"';
  assert.equal(serverTime(h), 16);
  assert.equal(serverTime("cfRequestDuration;dur=7.5"), 7.5);
  assert.equal(serverTime(null), 0);
  assert.deepEqual(l4(h), { proto: "TCP", rtt: 196.594, minRtt: 192.364 });
  assert.equal(l4("cfSpeedEdge;dur=3"), null);
  const H = { "cf-meta-colo": "HKG", "cf-meta-ip": "1.2.3.4" };
  assert.deepEqual(meta(k => H[k] || null), { colo: "HKG", asn: "", country: "", city: "", ip: "1.2.3.4" });
});

test("request sizes grow with the speed, within bounds, in 64 KB steps", () => {
  assert.equal(nextSize(0, 4), 262144);
  assert.equal(nextSize(1e6, 4), 262144, "slow line: the smallest");
  const s = nextSize(400e6, 4);            // 400 Mbps, 4 streams, 1.2 s each: 15 MB
  assert.ok(s > 14e6 && s < 16e6, s);
  assert.equal(s % 65536, 0);
  assert.equal(nextSize(10e9, 1, { hi: 25e6 }), Math.round(25e6 / 65536) * 65536);
});

test("speed now, steady speed, and when it has settled", () => {
  // 100 Mbps (12.5 MB/s) after a slow first second
  const s = [[0, 0]];
  for (let t = 100; t <= 8000; t += 100) s.push([t, t <= 1000 ? t * 2500 : 2.5e6 + (t - 1000) * 12500]);
  assert.ok(Math.abs(rateNow(s) - 100) < .01, rateNow(s));
  assert.ok(Math.abs(steady(s) - 100) < .5, "after the ramp-up: " + steady(s));
  assert.ok(settled(s));
  assert.ok(!settled(s.slice(0, 30)), "not before 5 s");
  // still climbing: not settled
  const c = [[0, 0]];
  let b = 0;
  for (let t = 100; t <= 8000; t += 100) { b += t * 30; c.push([t, b]); }
  assert.ok(!settled(c));
  assert.equal(rateNow([[0, 0]]), 0);
  assert.equal(steady([[0, 0]]), 0);
});

test("the exit, and signs it isn't the visitor's own line", () => {
  const e = fromMeta({ clientIp: "114.254.73.157", asn: 4808, asOrganization: "China Unicom Beijing province network", country: "CN", city: "Beijing",
    colo: { iata: "HKG", city: "Hong Kong", cca2: "HK" } });
  assert.deepEqual(e, { ip: "114.254.73.157", cc: "CN", city: "Beijing", asn: 4808, org: "China Unicom Beijing province network", colo: "HKG", coloCity: "Hong Kong", coloCc: "HK", http: "" });
  assert.equal(fromMeta({}), null);
  assert.deepEqual(fromMe({ ip: "1.2.3.4", family: 4, country: "JP", city: "Tokyo", asn: 2516, org: "KDDI", colo: "NRT", http: "HTTP/2", region: null }),
    { ip: "1.2.3.4", cc: "JP", city: "Tokyo", asn: 2516, org: "KDDI", colo: "NRT", coloCity: "", coloCc: "", http: "HTTP/2" });
  assert.equal(fromMe(null), null);
  assert.deepEqual(fromTrace("fl=1\nip=1.2.3.4\nloc=XX\ncolo=NRT\n"), { ip: "1.2.3.4", cc: "", city: "", asn: null, org: "", colo: "NRT", coloCity: "", coloCc: "", http: "" });
  assert.equal(egress(e, { tz: "Asia/Shanghai" }).verdict, "direct", "home line in China");
  assert.deepEqual(egress(e, { tz: "Asia/Shanghai" }).reasons, []);
  assert.equal(egress({ ...e, cc: "HK" }, { tz: "Asia/Shanghai" }).verdict, "direct", "Hong Kong counts as China's");
  const dc = egress({ ...e, cc: "JP", org: "Vultr Holdings LLC", asn: 20473 }, { tz: "Asia/Shanghai" });
  assert.equal(dc.verdict, "proxy");
  assert.deepEqual(dc.reasons.map(r => r.k), ["r_dc", "r_tz"]);
  assert.deepEqual(dc.reasons.find(r => r.k === "r_tz"), { k: "r_tz", home: "CN", cc: "JP" });
  assert.deepEqual(dc.reasons.find(r => r.k === "r_dc"), { k: "r_dc", org: "Vultr Holdings LLC", asn: 20473 });
  const vpn = egress({ ...e, cc: "JP", org: "Mullvad VPN AB", asn: 20473 }, { tz: "Asia/Tokyo" });
  assert.equal(vpn.verdict, "proxy");
  assert.deepEqual(vpn.reasons.map(r => r.k), ["r_vpn"], "a VPN brand, not a data centre");
  const cf = egress({ ...e, cc: "JP", org: "", asn: 13335 }, { tz: "Asia/Tokyo" });
  assert.equal(cf.verdict, "proxy", "Cloudflare's ASN is a proxy exit with no WARP answer");
  assert.deepEqual(cf.reasons.map(r => r.k), ["r_dc"]);
  const riyadh = egress({ ...e, cc: "SA", org: "STC", asn: 25019 }, { tz: "Asia/Riyadh" });
  assert.equal(riyadh.verdict, "direct", "the core's fuller time-zone table knows Riyadh");
  assert.deepEqual(riyadh.reasons, []);
  assert.equal(egress(fromTrace("ip=1.2.3.4\nloc=JP\n"), {}).verdict, "unknown", "an address alone is not 'direct'");
  assert.equal(egress(null).verdict, "unknown");
  assert.deepEqual(egress(null).reasons, []);
});

test("the page's token: sent when the meta has one, renewed once after a 401, never when absent", async () => {
  const { readToken, writeToken, authHeaders, wsURL, freshToken, offerWithAuth } = await import("../src/rtc.mjs");
  const meta = { content: "v1.2000000000.n.scope.hmac" };
  const doc = { querySelector: s => s === 'meta[name="ms-auth"]' ? { getAttribute: () => meta.content, setAttribute: (k, v) => { meta.content = v; } } : null };
  assert.equal(readToken(doc), "v1.2000000000.n.scope.hmac");
  assert.equal(readToken({ querySelector: () => null }), "");
  assert.deepEqual(authHeaders(""), {});
  assert.deepEqual(authHeaders("t"), { Authorization: "Bearer t" });
  assert.equal(wsURL("https://h:2087", "t"), "wss://h:2087/ws?token=t");
  assert.equal(wsURL("https://h:2087", ""), "wss://h:2087/ws");
  assert.equal(await freshToken(doc), "v1.2000000000.n.scope.hmac", "a fresh token is used as it is");

  // nearly expired: one request to the same-origin renewal endpoint, and the meta is updated
  const oldFetch = globalThis.fetch, oldDoc = globalThis.document;
  let fetched = 0;
  globalThis.fetch = async u => { fetched++; assert.equal(u, "/_ms/token"); return { ok: true, json: async () => ({ token: "v1.2000000600.n.scope.hmac" }) }; };
  globalThis.document = doc;
  try {
    writeToken("v1.1.n.scope.hmac", doc);
    assert.equal(await freshToken(doc), "v1.2000000600.n.scope.hmac");
    assert.equal(readToken(doc), "v1.2000000600.n.scope.hmac");
    assert.equal(fetched, 1);
  } finally { globalThis.fetch = oldFetch; globalThis.document = oldDoc; }

  let calls = [], renews = 0;
  const r = await offerWithAuth(t => { calls.push(t); return Promise.resolve({ status: calls.length === 1 ? 401 : 200 }); }, "old", async () => { renews++; return "new"; });
  assert.equal(r.status, 200); assert.deepEqual(calls, ["old", "new"]); assert.equal(renews, 1);
  calls = []; renews = 0;
  const r2 = await offerWithAuth(t => { calls.push(t); return Promise.resolve({ status: 401 }); }, "old", async () => { renews++; return "new"; });
  assert.equal(r2.status, 401); assert.deepEqual(calls, ["old", "new"], "a second 401 is not retried again"); assert.equal(renews, 1);
  assert.equal(await freshToken({ querySelector: () => null }), "", "no meta, no token");
  calls = []; renews = 0;
  const r3 = await offerWithAuth(t => { calls.push(t); return Promise.resolve({ status: 401 }); }, "", async () => { renews++; return ""; });
  assert.equal(r3.status, 401); assert.deepEqual(calls, [""], "no replacement token, no second try"); assert.equal(renews, 1);
});

test("the ms-rtc keys are comma lists, the mainland point first", async () => {
  const { list, asURL, SIGS, WTS } = await import("../src/rtc.mjs");
  assert.deepEqual(list(" https://a:2087 , https://b:2087 "), ["https://a:2087", "https://b:2087"]);
  assert.deepEqual(list(""), []);
  assert.deepEqual(list("a,,b,"), ["a", "b"]);
  assert.equal(asURL("rtc.example:40101"), "https://rtc.example:40101", "the contract's wt is host:port");
  assert.equal(asURL("https://rtc.example:40101"), "https://rtc.example:40101");
  assert.deepEqual(SIGS, [], "no meta in Node: nothing to measure");
  assert.deepEqual(WTS, []);
});

test("the vendored egress core says which commit it came from", async () => {
  const s = await readFile(new URL("../src/egress.js", import.meta.url), "utf8");
  assert.match(s, /^\/\/ vendored from 1ms\.dog\/src\/egress\.js VERSION 9 \(0405a7c\)/);
  const { VERSION, classify, tzCountry } = await import("../src/egress.js");
  assert.equal(VERSION, "9");
  assert.equal(classify({ mode: "single" }).verdict, "unknown", "no answers: nothing is assumed");
  // a zone keeps the country of its place (VERSION 5 mapped links' targets and got these wrong), while the
  // backward links whose target is on another continent keep their hand-corrected country
  for (const [tz, cc] of [["Europe/Amsterdam", "NL"], ["Europe/Stockholm", "SE"], ["Africa/Accra", "GH"],
    ["Asia/Kuala_Lumpur", "MY"], ["Pacific/Majuro", "MH"], ["Asia/Shanghai", "CN"], ["Iceland", "IS"],
    ["Africa/Asmera", "ER"], ["Pacific/Ponape", "FM"], ["America/Virgin", "VI"]]) {
    assert.equal(tzCountry(tz), cc, tz);
  }
});

test("what the line is good for", () => {
  const fast = { down: 500, up: 100, idle: 8, jit: 1, ldown: 20, lup: 25 };
  assert.deepEqual(Object.values(uses(fast)), ["good", "good", "good", "good", "good"]);
  assert.equal(bloat(fast), 17); assert.equal(grade(fast), "A");
  const far = { down: 30, up: 4, idle: 190, jit: 12, ldown: 400, lup: 230 };
  const u = uses(far);
  assert.equal(u.video, "good"); assert.equal(u.call, "ok"); assert.equal(u.game, "poor"); assert.equal(u.cloud, "poor"); assert.equal(u.live, "poor");
  assert.equal(grade(far), "D", "+210 ms");
  assert.deepEqual(Object.values(uses({})), ["", "", "", "", ""], "nothing measured yet");
  assert.equal(uses({ down: 50 }).game, "", "game needs the latencies");
});

test("bufferbloat grade: Waveform's thresholds on the worse direction's rise", () => {
  const at = (ldown, lup = null) => grade({ idle: 20, ldown, lup });
  assert.equal(at(24.9), "A+"); assert.equal(at(25), "A");
  assert.equal(at(49.9), "A"); assert.equal(at(50), "B");
  assert.equal(at(79.9), "B"); assert.equal(at(80), "C");
  assert.equal(at(219.9), "C"); assert.equal(at(220), "D");
  assert.equal(at(419.9), "D"); assert.equal(at(420), "F");
  assert.equal(at(22, 300), "D", "upload worse than download");
  assert.equal(at(10), "A+", "lower than idle counts as no rise");
  assert.equal(grade({ idle: 20 }), "", "nothing under load yet");
  assert.equal(grade({}), "");
  assert.deepEqual(["A+", "A", "B", "C", "D", "F"].map(gradeKey), ["ap", "a", "b", "c", "d", "f"]);
  assert.deepEqual(["A+", "A", "B", "C", "D", "F", ""].map(gradeTier), ["t1", "t1", "t2", "t3", "t4", "t5", ""]);
});

test("numbers as shown", () => {
  assert.equal(fmtMbps(4.567), "4.57"); assert.equal(fmtMbps(45.67), "45.7"); assert.equal(fmtMbps(456.7), "457"); assert.equal(fmtMbps(null), "–");
  assert.equal(fmtMs(3.14), "3.1"); assert.equal(fmtMs(38.6), "39");
  assert.equal(speedTier(1000), "t1"); assert.equal(speedTier(5), "t5");
});

test("a shared result survives the link; other formats refused", () => {
  const r = { ts: 1793500000000, cc: "CN", colo: "HKG", down: 287.43, up: 41.25, idle: 38.2, jit: 3.1, ldown: 96.4, lup: null, jdown: 12.3, jup: null };
  const code = encode(r);
  assert.match(code, /^2~[0-9a-z]+~CN~HKG~/);
  assert.match(code, /^[0-9A-Za-z~._-]+$/, "path-safe");
  const back = decode(code);
  assert.deepEqual({ ...back, v: undefined }, { ...r, v: undefined });
  assert.deepEqual(decode(encode({ ...r, cc: "", colo: "" })).cc, "");
  assert.equal(grade(back), "B", "the grade comes back with the latencies");
  // format 1 links (before the loaded jitters) still read
  const old = decode("1~t3pdkw~CN~HKG~2n9n~11a1~ei~v~2nw~");
  assert.equal(old.v, 1); assert.equal(old.down, 1234.67); assert.equal(old.ldown, 345.2); assert.equal(old.jdown, null);
  assert.equal(decode("3~x~-~-~1~1~1~1~1~1~1~1"), null, "a later format");
  assert.equal(decode("1~x~-~-~1~1~1~1~1~1~1~1"), null, "format 1 with too many fields");
  assert.equal(decode("1~x~-~-~zz!~1~1~1~1~1"), null, "garbage");
  assert.equal(decode("1~x~-~-~~~~~~"), null, "no speeds");
  assert.deepEqual(sharePath("/zh-cn/r/" + code), { slug: "zh-cn", code });
  assert.deepEqual(sharePath("/r/" + code), { slug: "", code });
  assert.equal(sharePath("/zh-cn/"), null);
});

test("direct rules name the test's host, nothing broader", () => {
  const it = items();
  assert.deepEqual(it.map(i => i.d), ["speed.cloudflare.com"]);
  const sets = ruleSets("https://speed.1ms.dog");
  assert.ok(sets["clash.yaml"].includes("  - DOMAIN,speed.cloudflare.com\n"));
  assert.ok(sets["quanx.list"].includes("host, speed.cloudflare.com, direct"));
  assert.ok(!/DOMAIN-KEYWORD|DOMAIN-SUFFIX|host-suffix/i.test(Object.values(sets).join("")), "never all of Cloudflare");
  assert.deepEqual(JSON.parse(sets["singbox.json"]).rules[0], { domain: ["speed.cloudflare.com"], domain_suffix: [] });
  for (const f of FORMATS) assert.ok(inline(f, { top: "t" }).includes("speed.cloudflare.com"), f);
  assert.deepEqual(JSON.parse(inline("xray", { top: "t" })).routing.rules[0].domain, ["full:speed.cloudflare.com"]);
  assert.equal(remote("xray", "x", { top: "t" }), null);
  assert.ok(remote("clash", "https://speed.1ms.dog", { top: "t" }).includes("https://speed.1ms.dog/rules/clash.yaml"));
});
test("history: only well-formed records, newest first, at most 20; change and evening peak", async () => {
  const { parse, add, change, isPeak, MAX } = await import("../src/history.mjs");
  assert.deepEqual(parse("not json"), []);
  assert.deepEqual(parse('{"a":1}'), []);
  const r = { ts: 1, down: 100, up: 20, idle: 9, jit: 1, ldown: 20, lup: 30, jdown: 2, jup: 3, ip: "1.2.3.4", cc: "CN", org: "X", peak: true };
  assert.deepEqual(parse(JSON.stringify([r, { ts: "x" }, { ts: 2 }, { ...r, cc: "bad", down: "9" }])), [r, { ...r, cc: "", down: null }]);
  let h = [];
  for (let i = 0; i < 25; i++) h = add(h, { ...r, ts: i });
  assert.equal(h.length, MAX); assert.equal(h[0].ts, 24);
  assert.equal(change(110, 100), 10); assert.equal(change(90, 100), -10); assert.equal(change(5, 0), null); assert.equal(change(null, 5), null);
  assert.ok(isPeak(new Date(2026, 10, 1, 21))); assert.ok(!isPeak(new Date(2026, 10, 1, 23)));
});


test("a result link whose code can't be read is a 404, not a redirect", async () => {
  const env = { ASSETS: { fetch: () => { throw new Error("not reached"); } } };
  for (const p of ["/r/zz", "/zh-cn/r/zz", "/r/2~x"]) assert.equal((await worker.fetch(new Request("https://speed.1ms.dog" + p), env)).status, 404, p);
});

test("UDP loss per phase: both ways, and split into there and back by the server's count", async () => {
  const { lossOf } = await import("../src/rtc.mjs");
  assert.equal(lossOf(0, 0, []), null);
  const a = lossOf(100, 98, Array(97).fill(20));
  assert.equal(Math.round(a.loss * 10) / 10, 3);
  assert.equal(Math.round(a.up * 10) / 10, 2);
  assert.equal(Math.round(a.down * 100) / 100, 1.02);
  assert.equal(a.jit, 0);
  const b = lossOf(10, null, [10, 30, 20]);
  assert.equal(b.up, null); assert.equal(b.down, null); assert.equal(b.jit, 15); assert.equal(b.rtt, 20);
});

test("QUIC verdict: works, slowed, blocked, can't check, server unreachable", async () => {
  const { quicVerdict } = await import("../src/rtc.mjs");
  assert.equal(quicVerdict({ api: false }), "na");
  assert.equal(quicVerdict({ api: true, wt: null, ws: null }), "down");
  assert.equal(quicVerdict({ api: true, wt: null, ws: { rtt: 50 } }), "blocked");
  assert.equal(quicVerdict({ api: true, wt: { rtt: 52, lost: 0 }, ws: { rtt: 50 } }), "ok");
  assert.equal(quicVerdict({ api: true, wt: { rtt: 120, lost: 0 }, ws: { rtt: 50 } }), "slow");
  assert.equal(quicVerdict({ api: true, wt: { rtt: 50, lost: 0.4 }, ws: { rtt: 50 } }), "slow");
});

test("the two measurement points: which side loses packets, or one side not measured", async () => {
  const { compareSides } = await import("../src/rtc.mjs");
  assert.equal(compareSides(null, null).side, "none");
  assert.equal(compareSides(null, 0.5).side, "partial");
  assert.equal(compareSides(0.5, null).side, "partial");
  assert.equal(compareSides(0.5, 0.2).side, "same");
  assert.equal(compareSides(0.2, 4).side, "border");
  assert.equal(compareSides(4, 0.2).side, "domestic");
  assert.equal(compareSides(4, 7).side, "both");
  assert.equal(compareSides(1, 0.9).side, "domestic");   // 1% is already bad: the threshold the help uses
  const p = compareSides(null, 4);
  assert.equal(p.os, 4); assert.equal(p.cn, null);
});

test("a connection that fails after the offer already failed is a state, not an unhandled rejection", async () => {
  // #169: open's rejection is "UDP didn't get through", but when ready fails at the offer nobody ever waits on
  // open. The browser then makes the connection failed, and that rejection used to surface as an error of its own,
  // filling the error table with "failed ... unknown" and hiding the real blocked-UDP state.
  const { udp } = await import("../src/rtc.mjs");
  const rejects = [];
  const onRej = r => rejects.push(r);
  process.on("unhandledRejection", onRej);
  const real = { setTimeout: globalThis.setTimeout, fetch: globalThis.fetch, pc: globalThis.RTCPeerConnection };
  let pc = null;
  try {
    globalThis.setTimeout = () => 0;                      // the module's own 6 s races must not hold the test open
    globalThis.fetch = async () => { throw new Error("network"); };
    globalThis.RTCPeerConnection = class {
      constructor() { pc = this; this.connectionState = "new"; }
      createDataChannel() { return { readyState: "connecting", send() {} }; }
      async createOffer() { return { type: "offer", sdp: "" }; }
      async setLocalDescription() {}
      async getStats() { return new Map(); }
      close() {}
    };
    const u = udp("https://rtc.test:2087");
    for (let i = 0; i < 20 && u.state === "connecting"; i++) await new Promise(r => setImmediate(r));
    assert.equal(u.state, "down", "no server answered, so the page says unreachable");
    pc.connectionState = "failed";                        // what the browser does next
    pc.onconnectionstatechange();
    for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
    assert.deepEqual(rejects, [], "the failed connection is read by stop(), never thrown at the page");
  } finally {
    globalThis.setTimeout = real.setTimeout; globalThis.fetch = real.fetch;
    if (real.pc) globalThis.RTCPeerConnection = real.pc; else delete globalThis.RTCPeerConnection;
    process.off("unhandledRejection", onRej);
  }
});
