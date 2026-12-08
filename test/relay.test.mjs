// The relay (src/relay.mjs): many clients, one connection to the browser. Offline: the "user's browser" is a
// Playwright Chromium on a temp profile with a debug port, behind a counter that sees every connection made to it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { WebSocket, WebSocketServer } from "ws";
import { startRelay } from "../src/relay.mjs";
import { JevBrowser, cdpEndpoint } from "../src/session.mjs";

const doc = t => `data:text/html,<title>${t}</title><p>${t}</p>`;
const until = async (ok, ms = 8000) => { const t0 = Date.now(); while (!(await ok())) { if (Date.now() - t0 > ms) throw new Error("timed out"); await new Promise(r => setTimeout(r, 50)); } };

// A browser with a debug port, and a pass-through in front of it that counts connections: each one would be an
// "Allow remote debugging?" prompt on a real everyday browser.
async function countedBrowser(t) {
  const dir = mkdtempSync(join(tmpdir(), "jev-relay-"));
  const theirs = await chromium.launchPersistentContext(dir, { args: ["--remote-debugging-port=0"], viewport: null });
  await until(() => existsSync(join(dir, "DevToolsActivePort")));
  const real = cdpEndpoint(dir);
  const counter = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false, maxPayload: 2 ** 29 });
  await new Promise(r => counter.once("listening", r));
  let connections = 0;
  counter.on("connection", down => {
    connections++;
    const upstream = new WebSocket(real, { perMessageDeflate: false, maxPayload: 2 ** 29 });
    const early = [];
    down.on("message", d => upstream.readyState === 1 ? upstream.send(d.toString()) : early.push(d.toString()));
    upstream.on("open", () => early.splice(0).forEach(d => upstream.send(d)));
    upstream.on("message", d => down.readyState === 1 && down.send(d.toString()));
    upstream.on("close", () => down.close()); down.on("close", () => upstream.close());
    upstream.on("error", () => {}); down.on("error", () => {});
  });
  t.after(async () => { counter.close(); await theirs.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  return { theirs, url: `ws://127.0.0.1:${counter.address().port}/x`, connections: () => connections };
}

test("relay: three clients, two of them after the first left, are one connection to the browser", async t => {
  const b = await countedBrowser(t);
  const relay = await startRelay({ endpoint: () => b.url, port: 0, log: () => {} });
  t.after(() => relay.stop());

  const one = await chromium.connectOverCDP(relay.url);
  const two = await chromium.connectOverCDP(relay.url);
  const p1 = await one.contexts()[0].newPage(); await p1.goto(doc("one"));
  const p2 = await two.contexts()[0].newPage(); await p2.goto(doc("two"));
  assert.equal(await p1.title(), "one");
  assert.equal(await p2.title(), "two");
  assert.equal(await p1.evaluate(() => 6 * 7), 42);
  assert.ok((await p2.screenshot()).length > 100);                       // a large reply comes back whole
  assert.deepEqual(relay.state(), { browser: "connected", clients: 2, connects: 1 });

  await one.close();                                                      // the first client leaves
  await until(() => relay.state().clients === 1);
  assert.equal(await p2.evaluate(() => document.title), "two");           // the other is untouched
  const titles = async () => (await Promise.all(b.theirs.pages().map(p => p.title()))).sort();
  assert.ok((await titles()).includes("one"));                            // and the tab the first one opened stays open

  const three = await chromium.connectOverCDP(relay.url);                 // a later session: still no new connection
  const p3 = await three.contexts()[0].newPage(); await p3.goto(doc("three"));
  assert.equal(await p3.title(), "three");
  const jev = await JevBrowser.launch({ cdpUrl: relay.url });               // the real session class, through the relay
  await jev.open(doc("jev"));
  assert.equal(await jev.page.title(), "jev");
  await jev.close();
  assert.equal(b.connections(), 1);
  await two.close(); await three.close();
});

test("relay: a client without the token is turned away, and one client cannot use another's session", async t => {
  const b = await countedBrowser(t);
  const relay = await startRelay({ endpoint: () => b.url, port: 0 });
  t.after(() => relay.stop());
  const bad = new WebSocket(relay.url.replace(/\/[^/]+$/, "/wrong"));
  const refused = await new Promise(r => { bad.on("error", () => r(true)); bad.on("open", () => r(false)); });
  assert.equal(refused, true);

  const ask = (ws, msg) => new Promise(r => { const h = d => { const m = JSON.parse(d); if (m.id === msg.id) { ws.off("message", h); r(m); } }; ws.on("message", h); ws.send(JSON.stringify(msg)); });
  const a = new WebSocket(relay.url), c = new WebSocket(relay.url);
  await Promise.all([a, c].map(ws => new Promise(r => ws.once("open", r))));
  t.after(() => { a.close(); c.close(); });
  const targets = (await ask(a, { id: 5, method: "Target.getTargets" })).result.targetInfos;   // same id on both sockets
  const version = await ask(c, { id: 5, method: "Browser.getVersion" });
  assert.ok(targets.length >= 1);
  assert.match(version.result.product, /Chrome|Edg/);
  assert.equal(version.sessionId, undefined);                              // a client sees its own top level, not ours
  const page = targets.find(x => x.type === "page");
  const mine = (await ask(a, { id: 6, method: "Target.attachToTarget", params: { targetId: page.targetId, flatten: true } })).result.sessionId;
  assert.equal((await ask(a, { id: 7, sessionId: mine, method: "Runtime.evaluate", params: { expression: "1+1" } })).result.result.value, 2);
  assert.match((await ask(c, { id: 8, sessionId: mine, method: "Runtime.evaluate", params: { expression: "1+1" } })).error.message, /not found/);
});

test("relay: when the browser goes away its clients are dropped, and it reconnects once the browser is back", async t => {
  let target = null;
  const fake = () => { const s = new WebSocketServer({ host: "127.0.0.1", port: 0 }); s.on("connection", ws => ws.on("message", d => { const m = JSON.parse(d); ws.send(JSON.stringify({ id: m.id, result: { sessionId: "S" + m.id } })); })); return new Promise(r => s.once("listening", () => r(s))); };
  let server = await fake();
  target = `ws://127.0.0.1:${server.address().port}/`;
  const relay = await startRelay({ endpoint: () => { if (!target) throw new Error("no browser"); return target; }, port: 0, retryMs: 50 });
  t.after(async () => { await relay.stop(); server.close(); });
  await until(() => relay.state().browser === "connected");
  const client = new WebSocket(relay.url);
  await new Promise(r => client.once("open", r));
  const closed = new Promise(r => client.once("close", r));
  target = null;
  for (const ws of server.clients) ws.terminate();
  server.close();
  await closed;                                                           // told, not left hanging
  await until(() => relay.state().browser === "down");
  server = await fake();
  target = `ws://127.0.0.1:${server.address().port}/`;
  await until(() => relay.state().browser === "connected");
  assert.equal(relay.state().connects, 2);                                // one per browser start
});

test("cdpEndpoint: relay means the endpoint the running relay wrote", () => {
  const env = { LOCALAPPDATA: "L" }, seen = [];
  assert.equal(cdpEndpoint("relay", { env, read: f => { seen.push(f); return "ws://127.0.0.1:9223/abc\n"; } }), "ws://127.0.0.1:9223/abc");
  assert.deepEqual(seen, [join("L", "jev-edge-relay", "endpoint")]);
  assert.throws(() => cdpEndpoint("relay", { env, read: () => { throw new Error("ENOENT"); } }), /jev-edge-relay/);
});
