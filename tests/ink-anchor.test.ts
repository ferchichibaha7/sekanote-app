// Run: node --experimental-strip-types --test tests/ink-anchor.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BlockIndex,
  assignOrdinals,
  blockRef,
  coveredRange,
  findQuoteBlock,
  hashText,
  locateQuote,
  makeBlock,
  mergeLineRects,
  placeHighlight,
  resolveAnchor,
  shiftFor,
  similarity,
  underStroke,
  wordOverlap,
  type BlockInfo,
} from "../src/ink/anchor.ts";
import { INK_VERSION, parseDoc, serialize } from "../src/ink/model.ts";

/** Lay out blocks top to bottom, 40px each, from [type, text] pairs (line = index * 2). */
function layout(spec: [string, string][], lineStep = 2, h = 40): BlockInfo[] {
  return assignOrdinals(spec.map(([t, x], i) => makeBlock(i * lineStep, i * h, i * h + h - 8, t, x)));
}

const NOTE: [string, string][] = [
  ["h1", "Groceries"],
  ["p", "Buy apples, pears and a loaf of bread before the weekend."],
  ["ul", "milk eggs butter"],
  ["p", "Call the plumber about the kitchen sink on Monday morning."],
  ["p", "Note"],
  ["p", "Note"],
];

test("hash is stable FNV-1a and whitespace-insensitive via normText", () => {
  assert.equal(hashText(""), "811c9dc5");
  assert.equal(hashText("a"), "e40c292c");
  const a = makeBlock(0, 0, 1, "p", "Hello   world\n");
  const b = makeBlock(0, 0, 1, "p", " Hello world");
  assert.equal(a.hash, b.hash);
});

test("exact match survives lines inserted above (line and top change)", () => {
  const before = layout(NOTE);
  const a = { line: before[3].line, top: before[3].top, b: blockRef(before[3]) };
  const after = layout([["p", "A brand new paragraph typed at the top."], ["p", "And another one."], ...NOTE]);
  const r = resolveAnchor(a, new BlockIndex(after));
  assert.equal(r.how, "exact");
  assert.equal(after[r.i].text, before[3].text);
  assert.equal(shiftFor(a, r, after), after[r.i].top - before[3].top);
  assert.equal(shiftFor(a, r, after), 80);
});

test("identical blocks are told apart by ordinal", () => {
  const blocks = layout(NOTE);
  const second = { line: blocks[5].line, top: blocks[5].top, b: blockRef(blocks[5]) };
  assert.equal(second.b.n, 1);
  const r = resolveAnchor(second, new BlockIndex(blocks));
  assert.equal(r.i, 5);
  // The first "Note" was deleted: the second becomes ordinal 0 and is found by hash ("moved").
  const fewer = layout(NOTE.filter((_, i) => i !== 4));
  const r2 = resolveAnchor(second, new BlockIndex(fewer));
  assert.equal(r2.how, "moved");
  assert.equal(fewer[r2.i].text, "Note");
});

test("edited paragraph is found by fuzzy snippet match", () => {
  const blocks = layout(NOTE);
  const a = { line: 6, top: blocks[3].top, b: blockRef(blocks[3]) };
  const edited = layout(NOTE.map(([t, x], i) => [t, i === 3 ? "Call the plumber about the bathroom sink on Monday morning, early." : x] as [string, string]));
  const r = resolveAnchor(a, new BlockIndex(edited));
  assert.equal(r.how, "fuzzy");
  assert.equal(r.i, 3);
});

test("deleted block → orphan, never silently re-attached elsewhere", () => {
  const blocks = layout(NOTE);
  const a = { line: 6, top: blocks[3].top, b: blockRef(blocks[3]) };
  const gone = layout(NOTE.filter((_, i) => i !== 3));
  const r = resolveAnchor(a, new BlockIndex(gone));
  assert.equal(r.how, "orphan");
  assert.equal(r.i, -1);
  assert.equal(shiftFor(a, r, gone), 0); // stays at its last position
});

test("v2 anchors (line only) resolve by source line, then nearest line, then absolute", () => {
  const blocks = layout(NOTE);
  const ix = new BlockIndex(blocks);
  assert.deepEqual(resolveAnchor({ line: 4, top: 80 }, ix), { i: 2, how: "line" });
  assert.equal(resolveAnchor({ line: 5, top: 80 }, ix).how, "line");
  assert.equal(resolveAnchor({ line: 400, top: 80 }, ix).how, "free");
  assert.equal(resolveAnchor(undefined, ix).how, "free");
  assert.equal(resolveAnchor({ line: 0, top: 0 }, new BlockIndex([])).how, "free");
});

test("similarity", () => {
  assert.equal(similarity("abc", "abc"), 1);
  assert.ok(similarity("night", "nacht") < 0.5);
  assert.ok(similarity("Call the plumber about the kitchen sink", "Call the plumber about the bathroom sink") > 0.6);
});

test("locateQuote: stored offsets, moved quote, whitespace changes, missing", () => {
  const t = "The quick brown fox jumps over the lazy dog";
  assert.deepEqual(locateQuote(t, 4, 15, "quick brown"), [4, 15]);
  const t2 = "Well, the quick brown fox jumps";
  assert.deepEqual(locateQuote(t2, 4, 15, "quick brown"), [10, 21]);
  // Nearest occurrence to the old offset wins.
  const t3 = "fox a fox b fox";
  assert.deepEqual(locateQuote(t3, 10, 13, "fox"), [12, 15]);
  const t4 = "the quick\n   brown fox";
  const r = locateQuote(t4, 4, 15, "quick brown")!;
  assert.equal(t4.slice(r[0], r[1]).replace(/\s+/g, " "), "quick brown");
  assert.equal(locateQuote(t, 0, 3, "zebra"), null);
});

test("mergeLineRects merges inline boxes per line", () => {
  const m = mergeLineRects([
    { x: 10, y: 0, w: 30, h: 20 },
    { x: 40, y: 1, w: 20, h: 18 },
    { x: 0, y: 24, w: 50, h: 20 },
    { x: 0, y: 50, w: 0, h: 20 },
  ]);
  assert.equal(m.length, 2);
  assert.deepEqual(m[0], { x: 10, y: 0, w: 50, h: 20 });
});

test("placeHighlight: moves with its words, re-draws when they re-wrap", () => {
  const hl = { s: 4, e: 15, q: "quick brown", x: 40, y: 100, w: 90, n: 1 };
  // Same shape, text moved down 60 and right 12 (words inserted earlier on the line).
  assert.deepEqual(placeHighlight(hl, [{ x: 52, y: 160, w: 91, h: 22 }]), { mode: "move", dx: 12, dy: 60 });
  // Wrapped onto two lines (narrower window) → bands.
  const p = placeHighlight(hl, [
    { x: 300, y: 100, w: 40, h: 22 },
    { x: 0, y: 124, w: 50, h: 22 },
  ]);
  assert.equal(p.mode, "rects");
  // Zoomed text: one line but much wider → bands.
  assert.equal(placeHighlight(hl, [{ x: 40, y: 100, w: 130, h: 30 }]).mode, "rects");
});

test("coveredRange picks the characters under the stroke", () => {
  const centres = Array.from({ length: 20 }, (_, i) => ({ i, x: i * 10 + 5, y: 10 }));
  assert.deepEqual(coveredRange(centres, (x) => x > 30 && x < 90), [3, 9]);
  assert.equal(coveredRange(centres, () => false), null);
});

test("v2 files migrate to v3 on load; v3 extras survive a round trip", () => {
  const v2 = JSON.stringify({
    v: 2,
    width: 700,
    strokes: [{ id: "a", tool: "pen", color: "auto", size: 2, points: [[1, 2, 0.5, 0], [3, 4, 0.5, 8, 0.2]], anchor: { line: 4, top: 80 } }],
    texts: [{ id: "t", x: 1, y: 2, w: 100, text: "hi", color: "auto", size: 17, font: "ui", anchor: { line: 0, top: 0 } }],
    shapes: [{ id: "s", kind: "rect", x1: 0, y1: 0, x2: 10, y2: 10, color: "auto", size: 2 }],
  });
  const d = parseDoc(v2);
  assert.equal(d.v, INK_VERSION);
  assert.equal(d.v, 3);
  assert.deepEqual(d.strokes[0].anchor, { line: 4, top: 80 });
  const v3 = {
    v: 3,
    width: 700,
    future: { keep: true },
    strokes: [
      {
        id: "h",
        tool: "highlighter",
        color: "#F5B83D",
        size: 20,
        points: [[0, 10, 0.5, 0], [90, 10, 0.5, 30]],
        anchor: { line: 2, top: 40, b: { t: "p", h: "deadbeef", s: "Buy apples", n: 0 }, extra: 1 },
        hl: { s: 4, e: 10, q: "apples", x: 30, y: 0, w: 50, n: 1 },
        newField: "x",
      },
    ],
    texts: [],
    shapes: [],
  };
  const back = JSON.parse(serialize(parseDoc(JSON.stringify(v3))));
  assert.equal(back.v, 3);
  assert.deepEqual(back.future, { keep: true });
  assert.equal(back.strokes[0].newField, "x");
  assert.equal(back.strokes[0].anchor.extra, 1);
  assert.deepEqual(back.strokes[0].anchor.b, v3.strokes[0].anchor.b);
  assert.equal(back.strokes[0].hl.q, "apples");
});

test("serialize rebases items onto their block's current position", () => {
  const d = parseDoc(
    JSON.stringify({
      v: 3,
      width: 700,
      strokes: [
        { id: "h", tool: "highlighter", color: "auto", size: 20, points: [[0, 10, 0.5, 0]], anchor: { line: 2, top: 40 }, hl: { s: 0, e: 3, q: "Buy", x: 0, y: 0, w: 30, n: 1 } },
      ],
      texts: [{ id: "t", x: 5, y: 50, w: 100, text: "hi", color: "auto", size: 17, font: "ui", anchor: { line: 2, top: 40 } }],
      shapes: [],
    })
  );
  const anchor = { line: 6, top: 120, b: { t: "p", h: "00000000", s: "Buy", n: 0 } };
  const out = JSON.parse(serialize(d, () => ({ dx: 2, dy: 80, anchor })));
  assert.deepEqual(out.strokes[0].points[0].slice(0, 2), [2, 90]);
  assert.deepEqual(out.strokes[0].anchor, anchor);
  assert.equal(out.strokes[0].hl.y, 80); // highlight box moves with the points
  assert.equal(out.texts[0].y, 130);
  // Without a layout nothing moves.
  const same = JSON.parse(serialize(d, () => null));
  assert.deepEqual(same.strokes[0].points[0].slice(0, 2), [0, 10]);
});

test("a paragraph edited at its start is still found (word overlap / tail)", () => {
  const long = "The target paragraph has some words; please highlight IMPORTANT WORDS here and keep reading until the end of this fairly long sentence.";
  const blocks = layout([["p", "Intro."], ["p", long], ["p", "Outro."]]);
  const a = { line: 2, top: blocks[1].top, b: blockRef(blocks[1]) };
  assert.ok(a.b.e, "long blocks also store their tail");
  const edited = layout([
    ["p", "Intro."],
    ["p", long.replace("has some words;", "has some words, and now also a longer clause added in front of them;")],
    ["p", "Outro."],
  ]);
  const r = resolveAnchor(a, new BlockIndex(edited));
  assert.equal(r.how, "fuzzy");
  assert.equal(r.i, 1);
  // Rewritten start, same ending: the tail still finds it.
  const rewritten = layout([["p", "Intro."], ["p", "Completely different opening words. " + long.slice(60)], ["p", "Outro."]]);
  assert.equal(resolveAnchor(a, new BlockIndex(rewritten)).i, 1);
  assert.ok(wordOverlap("one two three four five", "five four three two one", false) === 1);
  assert.equal(wordOverlap("too short", "too short", false), 0);
});

test("findQuoteBlock finds the paragraph holding a highlighted quote", () => {
  const blocks = layout([["p", "alpha beta"], ["p", "gamma IMPORTANT WORDS delta"], ["p", "IMPORTANT WORDS again"]]);
  assert.equal(findQuoteBlock(blocks, "IMPORTANT WORDS", 2), 1);
  assert.equal(findQuoteBlock(blocks, "IMPORTANT WORDS", 4), 2);
  assert.equal(findQuoteBlock(blocks, "nope nope", 0), -1);
});

test("underStroke ignores the end caps", () => {
  const pts = [[10, 10], [50, 10], [100, 10]];
  assert.ok(underStroke(pts, 30, 14, 10));
  assert.ok(underStroke(pts, 99, 10, 10));
  assert.ok(!underStroke(pts, 104, 10, 10)); // past the last point
  assert.ok(!underStroke(pts, 6, 10, 10)); // before the first point
  assert.ok(!underStroke(pts, 50, 25, 10));
  assert.ok(!underStroke([[1, 1]], 1, 1, 10));
});
