import { test } from "node:test";
import assert from "node:assert/strict";
import { idleTimer } from "../src/idle.mjs";

const wait = ms => new Promise(r => setTimeout(r, ms));

test("idleTimer fires once after the last call ends, never during one", async () => {
  let fired = 0;
  const t = idleTimer(80, () => fired++);
  t.start(); await wait(150); assert.equal(fired, 0);   // a long call is not cut off
  t.end(); await wait(40); t.start(); t.end();           // a new call restarts the wait
  await wait(50); assert.equal(fired, 0);
  await wait(60); assert.equal(fired, 1);
  await wait(120); assert.equal(fired, 1);               // once, not repeatedly
});

test("idleTimer with 0 never fires", async () => {
  let fired = 0;
  const t = idleTimer(0, () => fired++);
  t.start(); t.end(); await wait(30); assert.equal(fired, 0);
});
