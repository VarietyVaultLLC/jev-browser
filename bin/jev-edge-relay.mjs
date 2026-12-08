#!/usr/bin/env node
// Keeps one allowed connection to your everyday browser and shares it with every session (see src/relay.mjs).
// Run it once per login (a logon task): the browser asks "Allow remote debugging?" once per browser start, and
// sessions set JEV_BROWSER_CDP=relay.
//
//   node bin/jev-edge-relay.mjs            JEV_RELAY_BROWSER=edge (default) | chrome | a profile directory
//                                          JEV_RELAY_PORT=9223
// It writes its address, with a token only this user's files can show, to %LOCALAPPDATA%\jev-edge-relay\endpoint
// and a short state log beside it. A second copy finds the port taken and exits.
import { appendFileSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startRelay } from "../src/relay.mjs";
import { cdpEndpoint, relayFile } from "../src/session.mjs";

const file = relayFile(), dir = dirname(file), logFile = join(dir, "relay.log");
mkdirSync(dir, { recursive: true });
let last = "";
const log = line => {
  if (line === last) return;   // the same state, every retry
  last = line;
  try { if (statSync(logFile).size > 1_000_000) rmSync(logFile); } catch {}
  appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
};

const browser = process.env.JEV_RELAY_BROWSER || "edge";
let relay;
try {
  relay = await startRelay({ endpoint: () => cdpEndpoint(browser), port: Number(process.env.JEV_RELAY_PORT) || 9223, log });
} catch (e) {
  if (e.code === "EADDRINUSE") { log("another relay is already running; this one exits"); process.exit(0); }
  throw e;
}
writeFileSync(file, relay.url + "\n");
log(`listening for sessions; browser: ${browser}`);
const bye = async () => { try { rmSync(file); } catch {} await relay.stop(); process.exit(0); };
process.on("SIGINT", bye); process.on("SIGTERM", bye);
