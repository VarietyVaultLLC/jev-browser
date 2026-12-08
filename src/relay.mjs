// One long-lived connection to the user's browser, shared by every session (JEV_BROWSER_CDP=relay).
//
// Chromium 144+ asks its user to allow each new remote-debugging connection, and has no setting that stops asking.
// Every MCP session that attached directly was one more "Allow remote debugging?" click. This relay holds the one
// connection: the user allows it once per browser start, and each client that connects to the relay gets its own
// browser session inside it (Target.attachToBrowserTarget), so two clients do not share auto-attach state or ids.
//
//   const relay = await startRelay({ endpoint: () => cdpEndpoint("edge") });
//   relay.url   // ws://127.0.0.1:9223/<token>: what a client connects to (chromium.connectOverCDP(relay.url))
//
// Messages are routed by session id only. Nothing is read from them, logged or kept.
import { randomBytes } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";

const BIG = 512 * 1024 * 1024;   // a full-page screenshot is one message
const ATTACHES = /^Target\.attachTo(Browser)?Target$/;

export async function startRelay({ endpoint, port = 9223, host = "127.0.0.1", token = randomBytes(16).toString("hex"),
  retryMs = 3000, deniedMs = 600_000, log = () => {} } = {}) {
  let up = null, open = false, nextId = 1, stopped = false, timer = null, connects = 0;
  const pending = new Map();   // our id on the browser's socket -> { client, id, method } or { internal }
  const owners = new Map();    // the browser's session id -> the client it belongs to
  const clients = new Set();

  const again = ms => { if (!stopped && !timer) timer = setTimeout(() => { timer = null; connectUp(); }, ms); };

  // The browser's side. One attempt at a time and no timeout on it: the handshake waits for the user's Allow click,
  // and a second attempt would only stack a second prompt.
  function connectUp() {
    if (stopped || up) return;
    let url;
    try { url = endpoint(); } catch (e) { log(`browser not ready: ${e.message}`); return again(retryMs); }
    const sock = up = new WebSocket(url, { perMessageDeflate: false, maxPayload: BIG });
    let opened = false, refused = false;
    connects++;
    sock.on("open", () => { opened = open = true; log("connected to the browser"); for (const c of clients) attach(c); });
    sock.on("message", data => fromBrowser(data));
    sock.on("error", e => { refused = e.code === "ECONNREFUSED"; log(`browser socket: ${e.code || e.message}`); });
    sock.on("close", () => {
      up = null; open = false; pending.clear(); owners.clear();
      for (const c of clients) c.ws.close(1012, "the browser connection ended");
      // Was open, or nothing listening yet: look again soon. Closed before it opened: the user said no, so wait.
      again(opened || refused ? retryMs : deniedMs);
      log(opened ? "browser connection ended" : refused ? "browser is not listening" : `not allowed; next try in ${deniedMs / 1000} s`);
    });
  }

  function attach(c) {
    const id = nextId++;
    pending.set(id, { internal: msg => {
      const root = msg.result?.sessionId;
      if (!root) return c.ws.close(1011, "the browser gave no session");
      if (!clients.has(c)) return detach(root);   // it left while we were asking
      c.root = root; owners.set(root, c);
      for (const m of c.queue.splice(0)) toBrowser(c, m);
    } });
    up.send(JSON.stringify({ id, method: "Target.attachToBrowserTarget" }));
  }
  const detach = sessionId => { if (open) up.send(JSON.stringify({ id: nextId++, method: "Target.detachFromTarget", params: { sessionId } })); };

  function toBrowser(c, msg) {
    if (msg.sessionId !== undefined && owners.get(msg.sessionId) !== c)
      return c.ws.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, error: { code: -32001, message: "Session with given id not found." } }));
    const id = nextId++;
    pending.set(id, { client: c, id: msg.id, method: msg.method });
    up.send(JSON.stringify({ ...msg, id, sessionId: msg.sessionId ?? c.root }));
  }

  function fromBrowser(data) {
    const msg = JSON.parse(data);
    let c;
    if (msg.id !== undefined) {   // an answer
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (p.internal) return p.internal(msg);
      c = p.client;
      if (!clients.has(c)) return;
      if (msg.result?.sessionId && ATTACHES.test(p.method)) owners.set(msg.result.sessionId, c);
      msg.id = p.id;
    } else {                      // an event: it goes to whoever owns the session it happened in
      c = owners.get(msg.sessionId);
      if (!c) return;
      if (msg.method === "Target.attachedToTarget") owners.set(msg.params.sessionId, c);
      else if (msg.method === "Target.detachedFromTarget") owners.delete(msg.params.sessionId);
    }
    if (msg.sessionId === c.root) delete msg.sessionId;   // the client's own top level
    c.ws.send(JSON.stringify(msg));
  }

  function drop(c) {
    if (!clients.delete(c)) return;
    for (const [sid, owner] of owners) if (owner === c) owners.delete(sid);
    if (c.root) detach(c.root);   // ends its sessions; the tabs it opened stay open
  }

  const server = new WebSocketServer({ host, port, maxPayload: BIG, perMessageDeflate: false,
    verifyClient: ({ req }) => req.url === `/${token}` });
  await new Promise((ok, no) => { server.once("listening", ok); server.once("error", no); });
  server.on("connection", ws => {
    const c = { ws, root: null, queue: [] };
    clients.add(c);
    ws.on("message", data => { const msg = JSON.parse(data); if (c.root) toBrowser(c, msg); else c.queue.push(msg); });
    ws.on("close", () => drop(c));
    ws.on("error", () => {});
    if (open) attach(c); else connectUp();
  });
  connectUp();   // ask for the Allow click now, not in the middle of someone's work

  return {
    url: `ws://${host}:${server.address().port}/${token}`,
    state: () => ({ browser: open ? "connected" : up ? "waiting" : "down", clients: clients.size, connects }),
    async stop() {
      stopped = true; clearTimeout(timer);
      for (const c of clients) c.ws.terminate();
      up?.terminate();
      await new Promise(r => server.close(r));
    },
  };
}
