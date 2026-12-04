// browser_mouse: coordinate actions for pages with no elements to name (a canvas, a 3D view).
import { test } from "node:test";
import assert from "node:assert/strict";
import { JevBrowser } from "../src/session.mjs";

const PAGE = `data:text/html,<body style="margin:0"><canvas id=c width=400 height=300 style="display:block"></canvas><script>
window.log = [];
const c = document.getElementById("c");
for (const t of ["click", "contextmenu", "dblclick", "mousedown", "mouseup"]) c.addEventListener(t, e => { e.preventDefault(); log.push([t, e.offsetX, e.offsetY]); });
c.addEventListener("wheel", e => { e.preventDefault(); log.push(["wheel", Math.round(e.deltaY)]); }, { passive: false });
</script>`;

test("mouse: click, right click, drag and wheel land at the given page coordinates", async t => {
  const b = await JevBrowser.launch();
  t.after(() => b.close());
  await b.open(PAGE);
  const log = () => b.page.evaluate(() => window.log.splice(0));

  await b.mouse({ action: "click", x: 50, y: 60 });
  assert.deepEqual((await log()).find(e => e[0] === "click"), ["click", 50, 60]);
  await b.mouse({ action: "right_click", x: 10, y: 20 });
  assert.deepEqual((await log()).find(e => e[0] === "contextmenu"), ["contextmenu", 10, 20]);
  await b.mouse({ action: "drag", x: 100, y: 100, to_x: 300, to_y: 150 });
  const drag = await log();
  assert.deepEqual(drag.find(e => e[0] === "mousedown"), ["mousedown", 100, 100]);
  assert.deepEqual(drag.find(e => e[0] === "mouseup"), ["mouseup", 300, 150]);
  await b.mouse({ action: "wheel", x: 200, y: 150, dy: -300 });
  assert.deepEqual(await log(), [["wheel", -300]]);
  await assert.rejects(b.mouse({ action: "drag", x: 1, y: 1 }), /to_x/);
});

test("mouse: a confirm the click opens is dismissed unless accept_dialog", async t => {
  const b = await JevBrowser.launch();
  t.after(() => b.close());
  await b.open(`data:text/html,<body style="margin:0"><div style="width:200px;height:200px" onclick="document.title=confirm('Delete?')?'yes':'no'"></div>`);
  await b.mouse({ action: "click", x: 50, y: 50 });
  assert.equal(await b.page.title(), "no");
  await b.mouse({ action: "click", x: 50, y: 50, acceptDialog: true });
  assert.equal(await b.page.title(), "yes");
});
