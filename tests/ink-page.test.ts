// Fixed page geometry and page settings (src/ink/page.ts, src/ink/model.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PAGE_PAD, PAGE_W, backgroundCss, clientToPage, fitPage, pageMatters, pageModeOn, pageToClient, pageWidthFor, parsePage, rescaleScroll } from "../src/ink/page.ts";
import { needsSidecar, parseDoc, serialize } from "../src/ink/model.ts";

const near = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test("fit: desktop shows the page at 1:1, tablets and phones scale it down to fit", () => {
  assert.equal(fitPage(1032, PAGE_W).k, 1);
  assert.equal(fitPage(1032, PAGE_W).hscroll, false);
  const tab = fitPage(800, PAGE_W);
  near(tab.k, 800 / (PAGE_W + 2 * PAGE_PAD));
  assert.equal(tab.hscroll, false);
  const phone = fitPage(412, PAGE_W);
  near(phone.k, 412 / (PAGE_W + 24));
  assert.ok(phone.k * PAGE_W <= 412);
  // Never wider than PAGE_W on a huge screen; a narrow legacy page is blown up to that width.
  assert.equal(fitPage(2400, PAGE_W).k, 1);
  near(fitPage(2400, 400).k * 400, PAGE_W, 1e-6 + 2 * PAGE_PAD);
});

test("fit: zooming past the pane scrolls sideways; the sheet is centred otherwise", () => {
  const f = fitPage(800, PAGE_W, 2);
  assert.equal(f.hscroll, true);
  assert.equal(f.left, 0);
  const g = fitPage(1200, PAGE_W);
  near(g.left, (1200 - g.outer * g.k) / 2);
});

test("client <-> page mapping is an exact inverse at any scale", () => {
  for (const k of [0.4877, 0.905, 1, 1.7, 3]) {
    const body = { left: 37.25, top: -812.5 };
    const [x, y] = clientToPage(300.5, 640.25, body, k);
    const [cx, cy] = pageToClient(x, y, body, k);
    near(cx, 300.5, 1e-9);
    near(cy, 640.25, 1e-9);
  }
  // The same page point lands on the same word whatever the device: page px are device independent.
  const word = { x: 401.2, y: 126.4 };
  for (const paneW of [1032, 834, 800, 412]) {
    const { k, left } = fitPage(paneW, PAGE_W);
    const body = { left: left + PAGE_PAD * k, top: 100 };
    const [cx, cy] = pageToClient(word.x, word.y, body, k);
    const [x, y] = clientToPage(cx, cy, body, k);
    near(x, word.x, 1e-9);
    near(y, word.y, 1e-9);
  }
});

test("rescaleScroll keeps the focused page point under the same screen position", () => {
  const k0 = 0.9, k1 = 1.8, origin = 40, at = 300, scroll = 500;
  const pagePt = (scroll + at - origin) / k0;
  const s1 = rescaleScroll(scroll, at, origin, origin, k0, k1);
  near((s1 + at - origin) / k1, pagePt, 1e-9);
});

test("page width: stored width, else the width older ink was drawn at, else PAGE_W", () => {
  assert.equal(pageWidthFor({ width: 700 }, 956, true), 700);
  assert.equal(pageWidthFor(undefined, 956, true), 956);
  assert.equal(pageWidthFor(undefined, 120, true), 320); // clamped
  assert.equal(pageWidthFor(undefined, 0, false), PAGE_W);
  assert.equal(pageWidthFor(undefined, 700, false), PAGE_W);
});

test("page mode: on with ink, while drawing or with a background; off when opted out", () => {
  assert.equal(pageModeOn({ hasInk: false, drawing: false }), false);
  assert.equal(pageModeOn({ hasInk: true, drawing: false }), true);
  assert.equal(pageModeOn({ hasInk: false, drawing: true }), true);
  assert.equal(pageModeOn({ hasInk: false, drawing: false, page: { background: "dots" } }), true);
  assert.equal(pageModeOn({ hasInk: true, drawing: true, page: { fixed: false } }), false);
});

test("page settings parse, survive a round trip, and keep a blank note's sidecar", () => {
  assert.deepEqual(parsePage({ width: 820, background: "grid", spacing: 24, fixed: true, x: 1 }), { width: 820, background: "grid", spacing: 24, fixed: true, x: 1 });
  assert.deepEqual(parsePage({ width: "a", background: "zigzag", spacing: 2, fixed: 1 }), {});
  assert.equal(parsePage(null), undefined);
  const d = parseDoc(JSON.stringify({ v: 3, width: 820, strokes: [], texts: [], shapes: [], page: { width: 820, background: "lines" } }));
  assert.deepEqual(d.page, { width: 820, background: "lines" });
  assert.equal(needsSidecar(d), true);
  assert.equal(pageMatters({ width: 820 }), false);
  assert.equal(needsSidecar(parseDoc(JSON.stringify({ v: 3, width: 820, strokes: [], texts: [], shapes: [], page: { width: 820 } }))), false);
  const again = parseDoc(serialize(d));
  assert.deepEqual(again.page, d.page);
  // Files without `page` (v1..v3) still load as before.
  assert.equal(parseDoc(JSON.stringify({ v: 2, width: 700, strokes: [], texts: [], shapes: [] })).page, undefined);
});

test("backgrounds are CSS layers (none draws nothing)", () => {
  assert.equal(backgroundCss("none", 32), null);
  const lines = backgroundCss("lines", 32, 1)!;
  assert.match(lines.image, /linear-gradient/);
  assert.equal(lines.size, "100% 32px");
  assert.equal(backgroundCss("grid", 24, 1, PAGE_PAD)!.image.split("linear-gradient").length - 1, 2);
  assert.match(backgroundCss("dots", 32)!.image, /radial-gradient/);
  assert.match(backgroundCss("margin", 32, 1, PAGE_PAD)!.image, /--ink-margin/);
});
