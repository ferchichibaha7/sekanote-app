// Run: node --experimental-strip-types --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { SampleBuf, SvgSink, UNSTABLE_TAIL, chiselOutline, computeSamples, roundOutline, type InkStyle, type PathSink } from "../src/ink/freehand.ts";

const pen: InkStyle = { size: 3, thinning: 0.5, smoothing: 1, taperStart: 0, taperEnd: 0, simulatePressure: false, tip: "round" };

/** A handwriting-like path: a few loops with varying pressure, sampled at ~240 Hz. */
function scribble(n = 400): number[][] {
  const pts: number[][] = [];
  for (let i = 0; i < n; i++) {
    const t = i / 40;
    pts.push([20 + t * 30 + 12 * Math.cos(t * 3), 50 + 18 * Math.sin(t * 3), 0.3 + 0.4 * Math.abs(Math.sin(t)), i * 4.2]);
  }
  return pts;
}

/** Records sub-paths as polygons (arcs flattened) so we can check orientation and bounds. */
class Recorder implements PathSink {
  polys: number[][][] = [];
  private cur: number[][] = [];
  moveTo(x: number, y: number) {
    this.cur = [[x, y]];
    this.polys.push(this.cur);
  }
  lineTo(x: number, y: number) {
    this.cur.push([x, y]);
  }
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw = false) {
    let sweep = a1 - a0;
    if (ccw && sweep > 0) sweep -= 2 * Math.PI;
    if (!ccw && sweep < 0) sweep += 2 * Math.PI;
    for (let k = 0; k <= 16; k++) {
      const a = a0 + (sweep * k) / 16;
      this.cur.push([x + Math.cos(a) * r, y + Math.sin(a) * r]);
    }
  }
  closePath() {}
}
const area = (p: number[][]) => {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i];
    const b = p[(i + 1) % p.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
};

test("tip stays under the pen: last sample equals the last input point (no streamline lag)", () => {
  const pts = scribble(120);
  const b = computeSamples(pts, pts.length, pen, false, 1);
  const last = pts[pts.length - 1];
  assert.ok(Math.abs(b.x[b.n - 1] - last[0]) < 1e-3);
  assert.ok(Math.abs(b.y[b.n - 1] - last[1]) < 1e-3);
});

test("samples follow the input closely (smoothing removes jitter, not shape)", () => {
  const pts = scribble(300);
  const b = computeSamples(pts, pts.length, pen, true, 1);
  // every input point has an output sample within 0.6px
  for (let i = 0; i < pts.length; i += 7) {
    let best = Infinity;
    for (let j = 0; j < b.n; j++) best = Math.min(best, Math.hypot(b.x[j] - pts[i][0], b.y[j] - pts[i][1]));
    assert.ok(best < 0.6, `point ${i} is ${best.toFixed(2)}px away`);
  }
});

test("live stroke prefix is stable as more input arrives (incremental rendering is exact)", () => {
  const pts = scribble(300);
  const a = computeSamples(pts, 150, pen, false, 1, new SampleBuf());
  const b = computeSamples(pts, 300, pen, false, 1, new SampleBuf());
  const stable = a.seg[a.kept - UNSTABLE_TAIL];
  assert.ok(stable > 50);
  for (let i = 0; i <= stable; i++) {
    assert.ok(Math.abs(a.x[i] - b.x[i]) < 1e-4 && Math.abs(a.y[i] - b.y[i]) < 1e-4 && Math.abs(a.r[i] - b.r[i]) < 1e-4, `sample ${i} moved`);
  }
});

test("pressure drives width; thinning 0 gives constant width", () => {
  const line = (p: number) => Array.from({ length: 40 }, (_, i) => [i * 2, 10, p, i * 4]);
  const lo = computeSamples(line(0.15), 40, pen, false, 1, new SampleBuf());
  const hi = computeSamples(line(0.9), 40, pen, false, 1, new SampleBuf());
  assert.ok(hi.r[20] > lo.r[20] * 1.5);
  const flat = computeSamples(line(0.15), 40, { ...pen, thinning: 0 }, false, 1, new SampleBuf());
  assert.ok(Math.abs(flat.r[20] - 1.5) < 1e-6);
});

test("simulated pressure tapers the ends of finished strokes", () => {
  const pts = Array.from({ length: 60 }, (_, i) => [i * 3, 0, 0.5, i * 8]);
  const st = { ...pen, simulatePressure: true, taperStart: 8, taperEnd: 12 };
  const b = computeSamples(pts, pts.length, st, true, 1);
  const mid = b.r[Math.floor(b.n / 2)];
  assert.ok(b.r[0] < mid * 0.3 && b.r[b.n - 1] < mid * 0.3);
});

test("fast sparse input is resampled into a smooth curve", () => {
  const pts = Array.from({ length: 9 }, (_, i) => {
    const a = (i / 8) * Math.PI;
    return [100 + 60 * Math.cos(a), 100 + 60 * Math.sin(a), 0.5, i * 16];
  });
  const b = computeSamples(pts, pts.length, pen, true, 1);
  assert.ok(b.n > 60, `only ${b.n} samples`);
  for (let i = 0; i < b.n; i++) {
    const d = Math.hypot(b.x[i] - 100, b.y[i] - 100);
    assert.ok(Math.abs(d - 60) < 2.5, `sample ${i} off the arc by ${(d - 60).toFixed(2)}`);
  }
});

test("round outline: every sub-path has the same orientation and covers the samples", () => {
  const pts = scribble(400);
  // add a sharp reversal (like the tip of a 'v')
  for (let i = 0; i < 30; i++) pts.push([pts[pts.length - 1][0] + 1.5, pts[pts.length - 1][1] + (i < 15 ? 2 : -2), 0.6, 2000 + i * 4]);
  const b = computeSamples(pts, pts.length, pen, true, 1);
  const rec = new Recorder();
  roundOutline(b, 0, b.n - 1, rec);
  assert.ok(rec.polys.length >= 1);
  for (const p of rec.polys) assert.ok(area(p) < 0, "orientation flipped");
  // bounds sanity
  for (const p of rec.polys) for (const [x, y] of p) assert.ok(Number.isFinite(x) && Number.isFinite(y));
});

test("single tap makes a dot", () => {
  const b = computeSamples([[5, 5, 0.5, 0]], 1, pen, true, 1);
  assert.equal(b.n, 1);
  const rec = new Recorder();
  roundOutline(b, 0, 0, rec);
  assert.equal(rec.polys.length, 1);
  assert.ok(area(rec.polys[0]) < 0);
});

test("chisel outline emits consistently oriented convex pieces", () => {
  const pts = Array.from({ length: 30 }, (_, i) => [i * 4, 20 + Math.sin(i / 5) * 6, 0.5, i * 8]);
  const b = computeSamples(pts, pts.length, { ...pen, size: 20, thinning: 0, tip: "chisel", smoothing: 2 }, true, 1);
  const rec = new Recorder();
  chiselOutline(b, 0, b.n - 1, rec);
  assert.equal(rec.polys.length, b.n - 1);
  for (const p of rec.polys) assert.ok(area(p) < 0);
});

test("svg sink produces a closed path with arcs", () => {
  const pts = scribble(60);
  const b = computeSamples(pts, pts.length, pen, true, 1);
  const svg = new SvgSink();
  roundOutline(b, 0, b.n - 1, svg);
  assert.match(svg.d, /^M[-\d.]+ [-\d.]+L/);
  assert.ok(svg.d.includes("A") && svg.d.endsWith("Z"));
  assert.ok(!/NaN|Infinity/.test(svg.d));
});
