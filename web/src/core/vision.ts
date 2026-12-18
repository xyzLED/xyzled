// Blob detection, color measurement and frame-to-frame tracking on RGBA frames. The per-pixel work runs in
// WebAssembly (wasm/vision.c, loaded by visionWasm.ts); this file holds the logic around it.
import { vision } from './visionWasm';

export interface Frame {
  data: Uint8ClampedArray; // RGBA
  width: number;
  height: number;
  t: number;
}

export interface Blob {
  x: number;
  y: number;
  area: number;
  peak: number;
}

/**
 * A background that follows the camera. A handheld phone drifts by 10-20 px over one capture;
 * in a dark room that doesn't matter, but in a bright one every high-contrast edge (blinds,
 * window frames, furniture) shows up in "frame minus background" and looks like an LED. So the
 * background (the average of the given frames) is aligned to each frame (global translation) and
 * dilated by r pixels to absorb the remaining sub-pixel shift and slight rotation.
 *
 * The background lives in WebAssembly memory: there is one at a time, and the arrays align() and shifted()
 * return are views of it, valid until the next call.
 */
export class MovingBackground {
  readonly w: number;
  readonly h: number;
  /** shift of the last aligned frame relative to the background (frame(x) ≈ bg(x - shift)) */
  dx = 0;
  dy = 0;
  /** whether dx, dy come from an earlier frame, so the next search can start there */
  private tracked = false;

  constructor(frames: Frame[], r = 2) {
    this.w = frames[0].width;
    this.h = frames[0].height;
    const e = vision();
    e.size(this.w, this.h);
    e.ex.bg_reset();
    for (const f of frames) {
      e.load(f);
      e.ex.bg_add();
    }
    e.ex.bg_finish(frames.length, r);
  }

  /**
   * Estimate the frame's shift relative to the background and return the aligned background. The first frame
   * gets a full search; later ones start from the previous shift, since a phone moves only a pixel or two
   * between frames.
   */
  align(f: Frame, maxShift = 48): Float32Array {
    const e = vision();
    e.load(f);
    e.ex.align(maxShift, this.tracked ? 1 : 0, this.dx, this.dy);
    this.dx = e.result[0];
    this.dy = e.result[1];
    this.tracked = true;
    return e.out;
  }

  /** The background shifted by (dx, dy), edges clamped. */
  shifted(dx: number, dy: number): Float32Array {
    const e = vision();
    e.ex.shifted(dx, dy);
    return e.out;
  }
}

/**
 * Per-pixel LED signal: max channel of (frame - background, if there is one), minus the local
 * level of that, zeroed below threshold. The local level (a low percentile over 32 px cells,
 * interpolated) removes broad brightening that isn't an LED: the LEDs lighting up the tree and
 * walls around them, and the camera re-exposing when they switch on.
 * `bg` is null or the array MovingBackground returned.
 */
export function ledSignal(f: Frame, bg: Float32Array | null, threshold: number): Uint8Array {
  const e = vision();
  e.use(f, bg);
  e.ex.led_signal(threshold, bg ? 1 : 0);
  return e.val.slice();
}

/** Connected components of the LED signal (see ledSignal) with an area in [minArea, maxArea]. */
export function detectBlobs(f: Frame, bg: Float32Array | null, threshold: number, minArea = 2, maxArea = 5000): Blob[] {
  const e = vision();
  e.use(f, bg);
  e.ex.led_signal(threshold, bg ? 1 : 0);
  const n = e.ex.detect_blobs(threshold, minArea, maxArea);
  if (n < 0) throw new Error('Too many bright spots in the picture');
  const b = e.blobs, out: Blob[] = new Array(n);
  for (let i = 0; i < n; i++) out[i] = { x: b[i * 4], y: b[i * 4 + 1], area: b[i * 4 + 2], peak: b[i * 4 + 3] };
  return out;
}

/**
 * LED detection for the reference (all lit) frame. Unlike detectBlobs it
 *  - splits blobs where glow joins several LEDs into one, by re-thresholding the blob
 *    at higher levels until its bright cores separate, and
 *  - drops faint specks (reflections on windows/walls, sensor noise) far dimmer than the
 *    LEDs themselves, which otherwise sometimes "decode" to a valid ID by chance.
 */
export function detectLeds(f: Frame, bg: Float32Array | null, threshold: number): Blob[] {
  const { width: w, height: h } = f;
  const N = w * h;
  const val = ledSignal(f, bg, threshold);
  const mark = new Int32Array(N); // generation stamp per pixel, so sub-searches need no clearing
  let gen = 0;
  const stack = new Int32Array(N);
  /** Connected components of `pixels` with val > level. */
  const components = (pixels: Int32Array | null, level: number): Int32Array[] => {
    const inSet = ++gen;
    if (pixels) for (const p of pixels) mark[p] = inSet;
    const seen = ++gen;
    const out: Int32Array[] = [];
    const ok = (nb: number) => val[nb] > level && mark[nb] !== seen && (!pixels || mark[nb] === inSet);
    const scan = (p: number) => {
      if (val[p] <= level || mark[p] === seen || (pixels && mark[p] !== inSet)) return;
      // the stack doubles as the component list: pixels are appended and never popped
      let n = 0;
      stack[n++] = p;
      mark[p] = seen;
      for (let k = 0; k < n; k++) {
        const q = stack[k], x = q % w;
        if (x > 0 && ok(q - 1)) { mark[q - 1] = seen; stack[n++] = q - 1; }
        if (x < w - 1 && ok(q + 1)) { mark[q + 1] = seen; stack[n++] = q + 1; }
        if (q >= w && ok(q - w)) { mark[q - w] = seen; stack[n++] = q - w; }
        if (q + w < N && ok(q + w)) { mark[q + w] = seen; stack[n++] = q + w; }
      }
      out.push(stack.slice(0, n));
    };
    if (pixels) for (const p of pixels) scan(p);
    else for (let p = 0; p < N; p++) scan(p);
    return out;
  };
  const toBlob = (pix: Int32Array, level: number): Blob => {
    let sw = 0, sx = 0, sy = 0, peak = 0;
    for (const q of pix) {
      const v = val[q] - level + 1;
      sw += v;
      sx += v * (q % w);
      sy += v * ((q / w) | 0);
      if (val[q] > peak) peak = val[q];
    }
    return { x: sx / sw + 0.5, y: sy / sw + 0.5, area: pix.length, peak };
  };

  const top = components(null, threshold).filter((c) => c.length >= 2 && c.length <= 20000);
  const areas = top.map((c) => c.length).sort((a, b) => a - b);
  const typical = areas.length ? areas[areas.length >> 1] : 10;
  const out: Blob[] = [];
  const split = (pix: Int32Array, level: number, depth: number) => {
    const b = toBlob(pix, level);
    if (depth < 4 && pix.length > Math.max(40, 3 * typical)) {
      for (const frac of [0.35, 0.6, 0.85]) {
        const lv = level + (b.peak - level) * frac;
        const parts = components(pix, lv).filter((c) => c.length >= 2);
        if (parts.length >= 2) {
          for (const part of parts) split(part, lv, depth + 1);
          return;
        }
      }
    }
    out.push(b);
  };
  for (const c of top) split(c, threshold, 0);

  // drop specks far dimmer than the LEDs (peak is background-subtracted brightness)
  const peaks = out.map((b) => b.peak).sort((a, b) => a - b);
  const ref = peaks.length ? peaks[Math.floor(0.9 * (peaks.length - 1))] : 0;
  const minPeak = Math.max(threshold, 0.35 * ref);
  return out.filter((b) => b.peak >= minPeak);
}


/** Simple uniform grid for nearest-neighbor queries. */
export class PointGrid {
  private cells = new Map<number, number[]>();
  constructor(
    private xs: ArrayLike<number>,
    private ys: ArrayLike<number>,
    private cell: number,
  ) {
    for (let i = 0; i < xs.length; i++) {
      const k = this.key(Math.floor(xs[i] / cell), Math.floor(ys[i] / cell));
      let a = this.cells.get(k);
      if (!a) this.cells.set(k, (a = []));
      a.push(i);
    }
  }
  private key(cx: number, cy: number) {
    return (cx + 50000) * 100000 + (cy + 50000);
  }
  nearest(x: number, y: number, maxDist: number, exclude = -1): { idx: number; d: number } | null {
    const r = Math.ceil(maxDist / this.cell);
    const cx = Math.floor(x / this.cell), cy = Math.floor(y / this.cell);
    let best = -1, bd = maxDist * maxDist;
    for (let i = -r; i <= r; i++)
      for (let j = -r; j <= r; j++) {
        const a = this.cells.get(this.key(cx + i, cy + j));
        if (!a) continue;
        for (const k of a) {
          if (k === exclude) continue;
          const d = (this.xs[k] - x) ** 2 + (this.ys[k] - y) ** 2;
          if (d < bd) { bd = d; best = k; }
        }
      }
    return best < 0 ? null : { idx: best, d: Math.sqrt(bd) };
  }
}

/** Distance to nearest other blob, for each blob. */
export function nearestNeighborDist(xs: number[], ys: number[], cap = 200): number[] {
  const g = new PointGrid(xs, ys, 16);
  return xs.map((x, i) => g.nearest(x, ys[i], cap, i)?.d ?? cap);
}

/**
 * Track points into a new frame: estimate global shift by median nearest-neighbor displacement,
 * then snap each predicted point to the nearest detection within snapRadius.
 * Returns fraction of points that snapped.
 */
export function trackPoints(
  xs: number[],
  ys: number[],
  dets: Blob[],
  searchRadius: number,
  snapRadius: number[],
): number {
  if (!dets.length || !xs.length) return 0;
  const g = new PointGrid(dets.map((d) => d.x), dets.map((d) => d.y), 16);
  const dx: number[] = [], dy: number[] = [];
  const step = Math.max(1, Math.floor(xs.length / 300));
  for (let i = 0; i < xs.length; i += step) {
    const nn = g.nearest(xs[i], ys[i], searchRadius);
    if (nn) {
      dx.push(dets[nn.idx].x - xs[i]);
      dy.push(dets[nn.idx].y - ys[i]);
    }
  }
  const med = (a: number[]) => {
    if (!a.length) return 0;
    const s = [...a].sort((p, q) => p - q);
    return s[s.length >> 1];
  };
  const sx = med(dx), sy = med(dy);
  let snapped = 0;
  for (let i = 0; i < xs.length; i++) {
    const px = xs[i] + sx, py = ys[i] + sy;
    const nn = g.nearest(px, py, snapRadius[i]);
    if (nn) {
      xs[i] = dets[nn.idx].x;
      ys[i] = dets[nn.idx].y;
      snapped++;
    } else {
      xs[i] = px;
      ys[i] = py;
    }
  }
  return snapped / xs.length;
}


/**
 * Mean background-subtracted RGB inside a disc around each point, minus the light the LEDs throw on their
 * surroundings (a low percentile of a ring around the disc). Returns n×3.
 */
export function measureColors(f: Frame, bg: Float32Array | null, xs: number[], ys: number[], radius: number[]): Float32Array {
  const e = vision();
  e.use(f, bg);
  const out = new Float32Array(xs.length * 3);
  // in batches of what the engine holds
  for (let s = 0; s < xs.length; s += e.ptsCap) {
    const n = Math.min(e.ptsCap, xs.length - s), p = e.pts;
    for (let i = 0; i < n; i++) {
      p[i * 3] = xs[s + i];
      p[i * 3 + 1] = ys[s + i];
      p[i * 3 + 2] = radius[s + i];
    }
    e.ex.measure(n, bg ? 1 : 0);
    out.set(e.colors.subarray(0, n * 3), s * 3);
  }
  return out;
}

/**
 * Classify a measured color against per-blob prototypes (R,G,B) in chromaticity space.
 * Writes log-probabilities for the 3 symbols into out[o..o+2].
 */
export function classify(
  m: ArrayLike<number>,
  mo: number,
  protos: Float32Array, // per blob 9 values: R(rgb) G(rgb) B(rgb)
  po: number,
  out: Float64Array,
  o: number,
  sigma = 0.12,
) {
  const s = m[mo] + m[mo + 1] + m[mo + 2];
  if (s < 3) {
    // too dark: no information
    out[o] = out[o + 1] = out[o + 2] = Math.log(1 / 3);
    return;
  }
  const c0 = m[mo] / s, c1 = m[mo + 1] / s;
  const ll = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const P = po + k * 3;
    const ps = protos[P] + protos[P + 1] + protos[P + 2] || 1;
    const d2 = (c0 - protos[P] / ps) ** 2 + (c1 - protos[P + 1] / ps) ** 2;
    ll[k] = -d2 / (2 * sigma * sigma);
  }
  const mx = Math.max(...ll);
  const lse = mx + Math.log(ll.reduce((a, v) => a + Math.exp(v - mx), 0));
  for (let k = 0; k < 3; k++) out[o + k] = Math.max(ll[k] - lse, -20);
}
