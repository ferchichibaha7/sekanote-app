// Stroke geometry for mymind ink (written for mymind; perfect-freehand-like, tuned for real handwriting).
//
// Pipeline:  raw samples [x, y, pressure, t, tilt?]
//   1. de-duplicate (sub-pixel jitter) while keeping the newest sample under the pen tip
//   2. pressure: real stylus pressure, or simulated from speed for mouse / finger
//   3. light *symmetric* smoothing ([1 2 1] kernel, endpoints pinned): removes jitter without the
//      "rubber band" lag a causal streamline filter adds, so the ink stays under the nib
//   4. cubic Hermite resampling (arc-length tangents) so fast, sparse strokes still curve smoothly
//   5. outline: a swept round nib (pieces cut at sharp turns, each with round caps, filled nonzero so
//      the pieces union cleanly) or a flat chisel nib for the highlighter
// Everything is local: a sample only depends on a few neighbours, so the first part of a live stroke
// never changes once more input arrives. The live renderer relies on that to draw incrementally.

export interface InkStyle {
  size: number; // nominal nib diameter (reference px)
  thinning: number; // 0 = constant width; 0.5 = width ranges 0.5x..1.5x with pressure
  smoothing: number; // passes of the symmetric smoothing kernel (0..3)
  taperStart: number; // length over which the start tapers in (0 = none)
  taperEnd: number; // same for the end (only applied to finished strokes)
  simulatePressure: boolean; // derive pressure from speed (mouse / finger)
  tip: "round" | "chisel";
  tiltWiden?: number; // widen by this factor at full pen tilt (marker)
}

/** A raw input sample: [x, y, pressure, t(ms), tilt(0..1)?]. */
export type InPt = ArrayLike<number | undefined>;

/** Growable scratch + result buffers. Reuse one per live stroke to avoid per-frame allocations. */
export class SampleBuf {
  // output samples
  x = new Float32Array(512);
  y = new Float32Array(512);
  r = new Float32Array(512);
  n = 0;
  // per kept input point: index of the first output sample of the segment starting there
  seg = new Int32Array(128);
  kept = 0;
  // kept input (after de-dup), smoothed copies, cumulative length
  kx = new Float64Array(128);
  ky = new Float64Array(128);
  kp = new Float64Array(128);
  kt = new Float64Array(128);
  ka = new Float64Array(128);
  sx = new Float64Array(128);
  sy = new Float64Array(128);
  sp = new Float64Array(128);
  sl = new Float64Array(128);
  total = 0;

  ensureKept(n: number) {
    if (this.kx.length >= n) return;
    const cap = Math.max(n, this.kx.length * 2);
    const grow = <T extends Float64Array | Int32Array>(a: T): T => {
      const b = new (a.constructor as { new (n: number): T })(cap);
      b.set(a);
      return b;
    };
    this.kx = grow(this.kx);
    this.ky = grow(this.ky);
    this.kp = grow(this.kp);
    this.kt = grow(this.kt);
    this.ka = grow(this.ka);
    this.sx = grow(this.sx);
    this.sy = grow(this.sy);
    this.sp = grow(this.sp);
    this.sl = grow(this.sl);
    this.seg = grow(this.seg);
  }

  private ensureOut(n: number) {
    if (this.x.length >= n) return;
    const cap = Math.max(n, this.x.length * 2);
    const grow = (a: Float32Array) => {
      const b = new Float32Array(cap);
      b.set(a);
      return b;
    };
    this.x = grow(this.x);
    this.y = grow(this.y);
    this.r = grow(this.r);
  }

  push(x: number, y: number, r: number) {
    if (this.n >= this.x.length) this.ensureOut(this.n + 1);
    this.x[this.n] = x;
    this.y[this.n] = y;
    this.r[this.n] = r;
    this.n++;
  }
}

/** Number of trailing kept input points whose samples may still change when more input arrives. */
export const UNSTABLE_TAIL = 6;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

function taper(t: number): number {
  if (t >= 1) return 1;
  if (t <= 0) return 0.08;
  // ease-out, never fully zero so the cap stays a visible point
  return Math.max(0.08, Math.sin((t * Math.PI) / 2));
}

/**
 * Resample a stroke into nib positions + radii.
 * `scale` = screen px per reference px (controls sampling density); `extra` = predicted points
 * appended after `points` (live preview only).
 */
export function computeSamples(
  points: ArrayLike<InPt>,
  count: number,
  style: InkStyle,
  last: boolean,
  scale = 1,
  out: SampleBuf = new SampleBuf(),
  extra?: ArrayLike<InPt>
): SampleBuf {
  const total = count + (extra ? extra.length : 0);
  out.n = 0;
  out.kept = 0;
  out.total = 0;
  if (!total) return out;
  out.ensureKept(total + 1);
  const { kx, ky, kp, kt, ka } = out;
  const inv = 1 / Math.max(0.05, scale);
  const minD = 0.3 * inv;
  let K = 0;
  let simP = 0.5;
  for (let i = 0; i < total; i++) {
    const q = i < count ? points[i] : extra![i - count];
    const x = q[0] as number;
    const y = q[1] as number;
    let d = 0;
    if (K > 0) {
      const dx = x - kx[K - 1];
      const dy = y - ky[K - 1];
      d = Math.sqrt(dx * dx + dy * dy);
      if (d < minD) {
        // Too close to keep, but the newest sample must stay under the pen tip.
        if (i === total - 1 && K > 1) {
          kx[K - 1] = x;
          ky[K - 1] = y;
        }
        continue;
      }
    }
    let p: number;
    if (style.simulatePressure) {
      if (K > 0) {
        const dt = (q[3] ?? 0) - kt[K - 1];
        const v = (d * scale) / (dt > 0.5 ? dt : 8); // screen px per ms
        const target = 0.62 - 0.3 * Math.min(1, v / 2.2);
        simP += (target - simP) * 0.3;
      }
      p = simP;
    } else {
      const raw = q[2];
      p = raw == null || Number.isNaN(raw) ? 0.5 : raw <= 0 ? 0.02 : raw > 1 ? 1 : raw;
    }
    kx[K] = x;
    ky[K] = y;
    kp[K] = p;
    kt[K] = q[3] ?? 0;
    ka[K] = q[4] ?? 0;
    K++;
  }
  out.kept = K;
  const { sx, sy, sp, sl, seg } = out;
  for (let i = 0; i < K; i++) {
    sx[i] = kx[i];
    sy[i] = ky[i];
    sp[i] = kp[i];
  }
  // Symmetric smoothing; the endpoints stay pinned (the tip never lags the pen).
  const passes = Math.max(0, Math.min(3, Math.round(style.smoothing)));
  for (let pass = 0; pass < passes; pass++) smooth121(sx, sy, K);
  // Pressure is noisier than position on most digitizers: two passes, 1-D.
  for (let pass = 0; pass < 2; pass++) smooth1(sp, K);

  sl[0] = 0;
  for (let i = 1; i < K; i++) sl[i] = sl[i - 1] + Math.hypot(sx[i] - sx[i - 1], sy[i] - sy[i - 1]);
  const len = sl[K - 1];
  out.total = len;

  const half = style.size / 2;
  const minR = 0.22 * inv;
  const radius = (p: number, l: number, tilt: number) => {
    const pc = style.simulatePressure ? p : Math.pow(clamp01(p), 0.75);
    let r = half * (1 + style.thinning * (2 * pc - 1));
    if (style.tiltWiden) r *= 1 + style.tiltWiden * tilt;
    if (style.taperStart > 0) r *= taper(l / style.taperStart);
    if (last && style.taperEnd > 0) r *= taper((len - l) / style.taperEnd);
    return r < minR ? minR : r;
  };

  if (K === 1) {
    seg[0] = 0;
    out.push(sx[0], sy[0], Math.max(minR, half * (style.simulatePressure ? 0.85 : 1 + style.thinning * (2 * Math.pow(clamp01(sp[0]), 0.75) - 1))));
    return out;
  }

  const spacing = (style.tip === "chisel" ? 3 : 1.5) * inv;
  // Tangent (per unit length) at kept point i, from arc-length differences.
  const tanX = (i: number) => {
    const a = i > 0 ? i - 1 : i;
    const b = i < K - 1 ? i + 1 : i;
    const dl = sl[b] - sl[a];
    return dl > 1e-9 ? (sx[b] - sx[a]) / dl : 0;
  };
  const tanY = (i: number) => {
    const a = i > 0 ? i - 1 : i;
    const b = i < K - 1 ? i + 1 : i;
    const dl = sl[b] - sl[a];
    return dl > 1e-9 ? (sy[b] - sy[a]) / dl : 0;
  };
  let t0x = tanX(0);
  let t0y = tanY(0);
  for (let i = 0; i < K - 1; i++) {
    seg[i] = out.n;
    const t1x = tanX(i + 1);
    const t1y = tanY(i + 1);
    const x0 = sx[i], y0 = sy[i], x1 = sx[i + 1], y1 = sy[i + 1];
    const d = sl[i + 1] - sl[i];
    const n0 = Math.hypot(t0x, t0y) || 1;
    const n1 = Math.hypot(t1x, t1y) || 1;
    const cos = (t0x * t1x + t0y * t1y) / (n0 * n1);
    const ang = Math.acos(cos > 1 ? 1 : cos < -1 ? -1 : cos);
    const m = Math.min(48, Math.max(1, Math.ceil(d / spacing), Math.ceil(ang / 0.16)));
    const m0x = t0x * d, m0y = t0y * d, m1x = t1x * d, m1y = t1y * d;
    for (let j = 0; j < m; j++) {
      const t = j / m;
      const t2 = t * t;
      const t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1;
      const h10 = t3 - 2 * t2 + t;
      const h01 = -2 * t3 + 3 * t2;
      const h11 = t3 - t2;
      const x = h00 * x0 + h10 * m0x + h01 * x1 + h11 * m1x;
      const y = h00 * y0 + h10 * m0y + h01 * y1 + h11 * m1y;
      const p = sp[i] + (sp[i + 1] - sp[i]) * t;
      const a = ka[i] + (ka[i + 1] - ka[i]) * t;
      out.push(x, y, radius(p, sl[i] + d * t, a));
    }
    t0x = t1x;
    t0y = t1y;
  }
  seg[K - 1] = out.n;
  out.push(sx[K - 1], sy[K - 1], radius(sp[K - 1], len, ka[K - 1]));
  return out;
}

function smooth121(xs: Float64Array, ys: Float64Array, n: number) {
  if (n < 3) return;
  let px = xs[0];
  let py = ys[0];
  for (let i = 1; i < n - 1; i++) {
    const cx = xs[i];
    const cy = ys[i];
    xs[i] = (px + 2 * cx + xs[i + 1]) * 0.25;
    ys[i] = (py + 2 * cy + ys[i + 1]) * 0.25;
    px = cx;
    py = cy;
  }
}

function smooth1(v: Float64Array, n: number) {
  if (n < 3) return;
  let p = v[0];
  for (let i = 1; i < n - 1; i++) {
    const c = v[i];
    v[i] = (p + 2 * c + v[i + 1]) * 0.25;
    p = c;
  }
}

// ---------- outlines ----------

/** Anything that accepts path commands: Path2D, CanvasRenderingContext2D, or SvgSink. */
export interface PathSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw?: boolean): void;
  closePath(): void;
}

let NX = new Float32Array(512);
let NY = new Float32Array(512);

function dot(sink: PathSink, x: number, y: number, r: number) {
  sink.moveTo(x + r, y);
  sink.arc(x, y, r, 0, -2 * Math.PI, true);
  sink.closePath();
}

/**
 * Outline of a round nib swept over samples [from, to] (inclusive). Emits one closed sub-path per
 * smooth piece; pieces are cut wherever the path turns tighter than the nib radius (the offset curve
 * would fold there), and each piece gets round caps, so the union is exact with the nonzero rule.
 * All sub-paths share one orientation.
 */
export function roundOutline(b: SampleBuf, from: number, to: number, sink: PathSink) {
  const { x, y, r } = b;
  if (to >= b.n) to = b.n - 1;
  if (from < 0) from = 0;
  if (to < from) return;
  if (to === from) {
    dot(sink, x[from], y[from], r[from]);
    return;
  }
  if (NX.length < b.n) {
    NX = new Float32Array(b.n * 2);
    NY = new Float32Array(b.n * 2);
  }
  let a = from;
  let ax = x[from + 1] - x[from];
  let ay = y[from + 1] - y[from];
  let la = Math.hypot(ax, ay);
  for (let i = from + 1; i < to; i++) {
    const bx = x[i + 1] - x[i];
    const by = y[i + 1] - y[i];
    const lb = Math.hypot(bx, by);
    if (lb < 1e-7) continue;
    if (la > 1e-7) {
      const ang = Math.abs(Math.atan2(ax * by - ay * bx, ax * bx + ay * by));
      if (ang > 0.85 || r[i] * ang > 0.48 * (la + lb)) {
        piece(b, a, i, sink);
        a = i;
      }
    }
    ax = bx;
    ay = by;
    la = lb;
  }
  piece(b, a, to, sink);
}

function piece(b: SampleBuf, a: number, e: number, sink: PathSink) {
  const { x, y, r } = b;
  // Normals (tangent rotated +90deg); central differences inside, one-sided at the piece ends.
  let any = false;
  for (let i = a; i <= e; i++) {
    const i0 = i === a ? a : i - 1;
    const i1 = i === e ? e : i + 1;
    let tx = x[i1] - x[i0];
    let ty = y[i1] - y[i0];
    let l = Math.hypot(tx, ty);
    if (l < 1e-7) {
      // repeated point: borrow the previous normal
      if (i > a) {
        NX[i] = NX[i - 1];
        NY[i] = NY[i - 1];
        continue;
      }
      tx = 1;
      ty = 0;
      l = 1;
    } else any = true;
    NX[i] = -ty / l;
    NY[i] = tx / l;
  }
  if (!any) {
    let m = r[a];
    for (let i = a; i <= e; i++) if (r[i] > m) m = r[i];
    dot(sink, x[a], y[a], m);
    return;
  }
  sink.moveTo(x[a] + NX[a] * r[a], y[a] + NY[a] * r[a]);
  for (let i = a + 1; i <= e; i++) sink.lineTo(x[i] + NX[i] * r[i], y[i] + NY[i] * r[i]);
  const ae = Math.atan2(NY[e], NX[e]);
  sink.arc(x[e], y[e], r[e], ae, ae - Math.PI, true);
  for (let i = e - 1; i >= a; i--) sink.lineTo(x[i] - NX[i] * r[i], y[i] - NY[i] * r[i]);
  const aa = Math.atan2(NY[a], NX[a]);
  sink.arc(x[a], y[a], r[a], aa - Math.PI, aa - 2 * Math.PI, true);
  sink.closePath();
}

const HX = new Float64Array(8);
const HY = new Float64Array(8);
const HULL = new Int32Array(17);

/**
 * Flat chisel nib (highlighter): a narrow upright rectangle (height = 2r, width = 2r * aspect)
 * swept along the samples, emitted as one convex hull per segment (all with the same orientation).
 */
export function chiselOutline(b: SampleBuf, from: number, to: number, sink: PathSink, aspect = 0.2) {
  const { x, y, r } = b;
  if (to >= b.n) to = b.n - 1;
  if (from < 0) from = 0;
  if (to < from) return;
  const rect = (i: number, j: number) => {
    const hy = r[i];
    const hx = Math.max(0.5, hy * aspect);
    HX[j] = x[i] - hx; HY[j] = y[i] - hy;
    HX[j + 1] = x[i] + hx; HY[j + 1] = y[i] - hy;
    HX[j + 2] = x[i] + hx; HY[j + 2] = y[i] + hy;
    HX[j + 3] = x[i] - hx; HY[j + 3] = y[i] + hy;
  };
  if (to === from) {
    rect(from, 0);
    emitPoly(sink, 4, true);
    return;
  }
  for (let i = from; i < to; i++) {
    rect(i, 0);
    rect(i + 1, 4);
    emitPoly(sink, hull8(), false);
  }
}

/** Emit points 0..n-1 of HX/HY (or HULL-indexed when !direct) with negative shoelace orientation. */
function emitPoly(sink: PathSink, n: number, direct: boolean) {
  const ix = (k: number) => (direct ? k : HULL[k]);
  let area = 0;
  for (let k = 0; k < n; k++) {
    const p = ix(k);
    const q = ix((k + 1) % n);
    area += HX[p] * HY[q] - HX[q] * HY[p];
  }
  if (area > 0) {
    sink.moveTo(HX[ix(n - 1)], HY[ix(n - 1)]);
    for (let k = n - 2; k >= 0; k--) sink.lineTo(HX[ix(k)], HY[ix(k)]);
  } else {
    sink.moveTo(HX[ix(0)], HY[ix(0)]);
    for (let k = 1; k < n; k++) sink.lineTo(HX[ix(k)], HY[ix(k)]);
  }
  sink.closePath();
}

const ORDER = new Int32Array(8);
/** Convex hull (monotone chain) of the 8 points in HX/HY; writes indices to HULL, returns count. */
function hull8(): number {
  for (let i = 0; i < 8; i++) ORDER[i] = i;
  // insertion sort by x then y
  for (let i = 1; i < 8; i++) {
    const v = ORDER[i];
    let j = i - 1;
    while (j >= 0 && (HX[ORDER[j]] > HX[v] || (HX[ORDER[j]] === HX[v] && HY[ORDER[j]] > HY[v]))) {
      ORDER[j + 1] = ORDER[j];
      j--;
    }
    ORDER[j + 1] = v;
  }
  const cross = (o: number, a: number, b: number) => (HX[a] - HX[o]) * (HY[b] - HY[o]) - (HY[a] - HY[o]) * (HX[b] - HX[o]);
  let k = 0;
  for (let i = 0; i < 8; i++) {
    while (k >= 2 && cross(HULL[k - 2], HULL[k - 1], ORDER[i]) <= 0) k--;
    HULL[k++] = ORDER[i];
  }
  for (let i = 6, t = k + 1; i >= 0; i--) {
    while (k >= t && cross(HULL[k - 2], HULL[k - 1], ORDER[i]) <= 0) k--;
    HULL[k++] = ORDER[i];
  }
  return k - 1;
}

/** Path sink that builds an SVG path string (arcs split into <=90deg pieces). */
export class SvgSink implements PathSink {
  d = "";
  private cx = 0;
  private cy = 0;
  private f(v: number) {
    return (Math.round(v * 100) / 100).toString();
  }
  moveTo(x: number, y: number) {
    this.d += `M${this.f(x)} ${this.f(y)}`;
    this.cx = x;
    this.cy = y;
  }
  lineTo(x: number, y: number) {
    this.d += `L${this.f(x)} ${this.f(y)}`;
    this.cx = x;
    this.cy = y;
  }
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw = false) {
    let sweep = a1 - a0;
    if (ccw && sweep > 0) sweep -= 2 * Math.PI;
    if (!ccw && sweep < 0) sweep += 2 * Math.PI;
    const sx = x + Math.cos(a0) * r;
    const sy = y + Math.sin(a0) * r;
    if (Math.abs(sx - this.cx) > 0.01 || Math.abs(sy - this.cy) > 0.01) this.lineTo(sx, sy);
    const steps = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-9));
    const rr = this.f(r);
    for (let k = 1; k <= steps; k++) {
      const a = a0 + (sweep * k) / steps;
      const ex = x + Math.cos(a) * r;
      const ey = y + Math.sin(a) * r;
      this.d += `A${rr} ${rr} 0 0 ${sweep > 0 ? 1 : 0} ${this.f(ex)} ${this.f(ey)}`;
      this.cx = ex;
      this.cy = ey;
    }
  }
  closePath() {
    this.d += "Z";
  }
}
