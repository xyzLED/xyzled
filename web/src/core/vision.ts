// Blob detection, color measurement and frame-to-frame tracking on RGBA frames.
// The heavy loops also exist in WebAssembly (wasm/vision.c), used when loaded (see visionWasm.ts).
import { visionEngine, type VisionEngine } from './visionWasm';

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

/** Average RGB background (from one or more "all off" frames). */
export function makeBackground(frames: Frame[]): Float32Array {
  const { width, height } = frames[0];
  const bg = new Float32Array(width * height * 3);
  for (const f of frames) {
    const d = f.data;
    for (let i = 0, j = 0; i < d.length; i += 4, j += 3) {
      bg[j] += d[i];
      bg[j + 1] += d[i + 1];
      bg[j + 2] += d[i + 2];
    }
  }
  for (let j = 0; j < bg.length; j++) bg[j] /= frames.length;
  return bg;
}

/**
 * A background that follows the camera. A handheld phone drifts by 10-20 px over one capture;
 * in a dark room that doesn't matter, but in a bright one every high-contrast edge (blinds,
 * window frames, furniture) shows up in "frame minus background" and looks like an LED. So the
 * background is aligned to each frame (global translation) and dilated by a couple of pixels to
 * absorb the remaining sub-pixel shift and slight rotation.
 */
export class MovingBackground {
  readonly w: number;
  readonly h: number;
  /** per-channel max over a (2r+1)² window */
  private dil!: Float32Array;
  private lum!: Uint8Array; // quarter-resolution luma of the background
  private full!: Uint8Array; // full-resolution luma
  private out!: Float32Array;
  /** the WebAssembly engine holding this background, if it was available */
  private e: VisionEngine | null = null;
  /** shift of the last aligned frame relative to the background (frame(x) ≈ bg(x - shift)) */
  dx = 0;
  dy = 0;
  /** whether dx, dy come from an earlier frame, so the next search can start there */
  private tracked = false;

  constructor(frames: Frame[], r = 2) {
    const w = (this.w = frames[0].width), h = (this.h = frames[0].height);
    const e = visionEngine();
    if (e?.size(w, h)) {
      e.ex.bg_reset();
      for (const f of frames) {
        e.load(f);
        e.ex.bg_add();
      }
      e.ex.bg_finish(frames.length, r);
      this.e = e;
      this.out = e.out;
      return;
    }
    const bg = makeBackground(frames);
    this.dil = dilate3(bg, w, h, r);
    this.out = new Float32Array(this.dil.length);
    this.full = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) this.full[p] = (bg[p * 3] + 2 * bg[p * 3 + 1] + bg[p * 3 + 2]) >> 2;
    this.lum = quarter(this.full, w, h);
  }

  /**
   * Estimate the frame's shift relative to the background and return the aligned background.
   * The first frame gets a full search; later ones start from the previous shift and walk downhill, since a
   * handheld phone moves only a pixel or two between frames. That is ~50x less work, which matters on phones
   * where Chrome's JavaScript optimizer is turned off (Android's Advanced Protection does that).
   */
  align(f: Frame, maxShift = 48): Float32Array {
    const e = this.e;
    if (e?.load(f)) {
      e.ex.align(maxShift, this.tracked ? 1 : 0, this.dx, this.dy);
      this.dx = e.result[0];
      this.dy = e.result[1];
      this.tracked = true;
      return e.out;
    }
    let s = this.tracked ? this.descend(f, maxShift) : null;
    if (!s || Math.abs(s[0] - this.dx) > 12 || Math.abs(s[1] - this.dy) > 12) s = this.fullSearch(f, maxShift);
    this.dx = s[0];
    this.dy = s[1];
    this.tracked = true;
    this.shifted(this.dx, this.dy);
    return this.out;
  }

  /** Coarse search at quarter resolution, then refined at full resolution. */
  private fullSearch(f: Frame, maxShift: number): [number, number] {
    const { w, h } = this;
    const fl = new Uint8Array(w * h);
    const d = f.data;
    for (let p = 0, i = 0; p < w * h; p++, i += 4) fl[p] = (d[i] + 2 * d[i + 1] + d[i + 2]) >> 2;
    const q = quarter(fl, w, h);
    const w4 = w >> 2, h4 = h >> 2, R4 = Math.ceil(maxShift / 4);
    const c = bestShift(q, this.lum, w4, h4, 0, 0, R4, 2, 2);
    return bestShift(fl, this.full, w, h, c[0] * 4, c[1] * 4, 3, 3, 0.25);
  }

  /**
   * Local search from the previous shift: move to the best of the 8 neighbors until none is better. Uses the
   * same cost as the full-resolution step of fullSearch, over a fixed region, so costs are comparable.
   */
  private descend(f: Frame, maxShift: number): [number, number] | null {
    const { w, h, full } = this;
    const step = 3, m = maxShift + 1;
    // frame luma at the sample points only
    const cols: number[] = [], rows: number[] = [];
    for (let x = m; x < w - m; x += step) cols.push(x);
    for (let y = m; y < h - m; y += step) rows.push(y);
    if (!cols.length || !rows.length) return null;
    const nc = cols.length, a = new Uint8Array(nc * rows.length), d = f.data;
    for (let j = 0, k = 0; j < rows.length; j++)
      for (let i = 0; i < nc; i++, k++) {
        const o = (rows[j] * w + cols[i]) * 4;
        a[k] = (d[o] + 2 * d[o + 1] + d[o + 2]) >> 2;
      }
    const seen = new Map<number, number>();
    const cost = (dx: number, dy: number) => {
      const key = (dy + 512) * 1024 + dx + 512;
      let c = seen.get(key);
      if (c !== undefined) return c;
      if (Math.abs(dx) > maxShift || Math.abs(dy) > maxShift) c = Infinity;
      else {
        let sum = 0;
        for (let j = 0, k = 0; j < rows.length; j++) {
          const rb = (rows[j] - dy) * w - dx;
          for (let i = 0; i < nc; i++, k++) {
            const e = a[k] - full[rb + cols[i]];
            sum += e < 0 ? (e < -30 ? 30 : -e) : e > 30 ? 30 : e;
          }
        }
        c = sum / a.length + 0.25 * Math.hypot(dx, dy) * 0.05;
      }
      seen.set(key, c);
      return c;
    };
    let bx = this.dx, by = this.dy, best = cost(bx, by);
    for (let it = 0; it < 20; it++) {
      let nx = bx, ny = by;
      for (let oy = -1; oy <= 1; oy++)
        for (let ox = -1; ox <= 1; ox++) {
          const c = cost(bx + ox, by + oy);
          if (c < best) { best = c; nx = bx + ox; ny = by + oy; }
        }
      if (nx === bx && ny === by) return [bx, by];
      bx = nx;
      by = ny;
    }
    return null;
  }

  /** The background shifted by (dx, dy), edges clamped. */
  shifted(dx: number, dy: number): Float32Array {
    if (this.e) {
      this.e.ex.shifted(dx, dy);
      return this.e.out;
    }
    const { w, h, dil, out } = this;
    for (let y = 0; y < h; y++) {
      const sy = Math.min(h - 1, Math.max(0, y - dy));
      const x0 = Math.max(0, dx), x1 = Math.min(w, w + dx); // destination columns with a source
      const row = y * w * 3, srow = sy * w * 3;
      if (x1 > x0) out.set(dil.subarray(srow + (x0 - dx) * 3, srow + (x1 - dx) * 3), row + x0 * 3);
      for (let x = 0; x < x0; x++) out.set(dil.subarray(srow, srow + 3), row + x * 3);
      const last = srow + (w - 1) * 3;
      for (let x = Math.max(x1, 0); x < w; x++) out.set(dil.subarray(last, last + 3), row + x * 3);
    }
    return out;
  }
}

/**
 * Separable per-channel max filter over a (2r+1)² window: r passes of a 3-tap max in each direction. Written
 * without function calls in the loops, which are slow when Chrome's JavaScript optimizer is off.
 */
function dilate3(src: Float32Array, w: number, h: number, r: number): Float32Array {
  let a: Float32Array = src.slice(), b: Float32Array = new Float32Array(src.length);
  const pass = (stride: number, len: number, lines: number, lineStride: number) => {
    // 3-tap max along lines of `len` samples `stride` apart, for each channel
    for (let l = 0; l < lines; l++)
      for (let c = 0; c < 3; c++) {
        const o = l * lineStride + c;
        let prev = a[o], cur = prev;
        for (let k = 0; k < len; k++) {
          const i = o + k * stride;
          const next = k + 1 < len ? a[i + stride] : cur;
          let m = cur > prev ? cur : prev;
          if (next > m) m = next;
          b[i] = m;
          prev = cur;
          cur = next;
        }
      }
    const t = a;
    a = b;
    b = t;
  };
  for (let k = 0; k < r; k++) pass(3, w, h, w * 3); // horizontal
  for (let k = 0; k < r; k++) pass(w * 3, h, w, 3); // vertical
  return a;
}

function quarter(src: Uint8Array, w: number, h: number): Uint8Array {
  const w4 = w >> 2, h4 = h >> 2, out = new Uint8Array(w4 * h4);
  for (let y = 0; y < h4; y++)
    for (let x = 0; x < w4; x++) {
      let s = 0;
      for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) s += src[(y * 4 + j) * w + x * 4 + i];
      out[y * w4 + x] = s >> 4;
    }
  return out;
}

/**
 * Translation (dx, dy) minimizing a truncated absolute difference between a(x) and b(x - d),
 * searched within ±R of (cx, cy), sampling every `step` pixels. Truncation keeps the LEDs
 * themselves (which change between frames) from dominating; the small distance penalty keeps a
 * featureless (dark) scene at zero shift.
 */
function bestShift(a: Uint8Array, b: Uint8Array, w: number, h: number, cx: number, cy: number, R: number, step: number, penalty: number): [number, number] {
  let best: [number, number] = [cx, cy], bestCost = Infinity;
  const m = R + Math.max(Math.abs(cx), Math.abs(cy));
  for (let dy = cy - R; dy <= cy + R; dy++)
    for (let dx = cx - R; dx <= cx + R; dx++) {
      let cost = 0, n = 0;
      for (let y = m; y < h - m; y += step) {
        const ra = y * w, rb = (y - dy) * w - dx;
        for (let x = m; x < w - m; x += step) {
          const d = a[ra + x] - b[rb + x];
          cost += d < 0 ? (d < -30 ? 30 : -d) : d > 30 ? 30 : d;
          n++;
        }
      }
      cost = cost / Math.max(1, n) + penalty * Math.hypot(dx, dy) * 0.05;
      if (cost < bestCost) { bestCost = cost; best = [dx, dy]; }
    }
  return best;
}

/**
 * Per-pixel LED signal: max channel of (frame - background, if there is one), minus the local
 * level of that, zeroed below threshold. The local level (a low percentile over 32 px cells,
 * interpolated) removes broad brightening that isn't an LED: the LEDs lighting up the tree and
 * walls around them, and the camera re-exposing when they switch on.
 */
export function ledSignal(f: Frame, bg: Float32Array | null, threshold: number): Uint8Array {
  const e = visionEngine();
  if (e?.covers(f, bg)) {
    e.ex.led_signal(threshold, bg ? 1 : 0);
    return e.val.slice();
  }
  const { width: w, height: h, data } = f;
  const N = w * h;
  const val = new Uint8Array(N);
  if (bg)
    for (let p = 0, i = 0, j = 0; p < N; p++, i += 4, j += 3) {
      const r = data[i] - bg[j], g = data[i + 1] - bg[j + 1], b = data[i + 2] - bg[j + 2];
      const m = r > g ? (r > b ? r : b) : g > b ? g : b;
      val[p] = m > 0 ? m : 0; // Uint8Array store truncates; m <= 255
    }
  else
    for (let p = 0, i = 0; p < N; p++, i += 4) {
      const r = data[i], g = data[i + 1], b = data[i + 2];
      val[p] = r > g ? (r > b ? r : b) : g > b ? g : b;
    }
  // the level is only needed where the raw signal already clears the threshold (few pixels)
  const cell = 32;
  const { grid, gw, gh } = cellLevels(val, w, h, cell, 0.3);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(gh - 1, Math.max(0, (y + 0.5) / cell - 0.5));
    const y0 = Math.floor(fy), y1 = Math.min(gh - 1, y0 + 1), ty = fy - y0;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const v0 = val[row + x];
      if (v0 <= threshold) {
        val[row + x] = 0;
        continue;
      }
      const fx = Math.min(gw - 1, Math.max(0, (x + 0.5) / cell - 0.5));
      const x0 = Math.floor(fx), x1 = Math.min(gw - 1, x0 + 1), tx = fx - x0;
      const a = grid[y0 * gw + x0] * (1 - tx) + grid[y0 * gw + x1] * tx;
      const b = grid[y1 * gw + x0] * (1 - tx) + grid[y1 * gw + x1] * tx;
      const v = v0 - (a * (1 - ty) + b * ty);
      val[row + x] = v > threshold ? v : 0;
    }
  }
  return val;
}

/** Low percentile of `val` per cell (sampled on a 2 px grid). */
function cellLevels(val: Uint8Array, w: number, h: number, cell: number, pct: number) {
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell);
  const grid = new Float32Array(gw * gh);
  const hist = new Uint32Array(256);
  for (let gy = 0; gy < gh; gy++)
    for (let gx = 0; gx < gw; gx++) {
      hist.fill(0);
      let n = 0;
      const ye = Math.min(h, (gy + 1) * cell), xe = Math.min(w, (gx + 1) * cell);
      for (let y = gy * cell; y < ye; y += 2)
        for (let x = gx * cell, i = y * w + x; x < xe; x += 2, i += 2, n++) hist[val[i]]++;
      let k = 0, acc = 0;
      const target = pct * n;
      while (k < 255 && acc + hist[k] <= target) acc += hist[k++];
      grid[gy * gw + gx] = k;
    }
  return { grid, gw, gh };
}

/** Connected components of pixels whose max channel (minus background) exceeds threshold. */
export function detectBlobs(
  f: Frame,
  bg: Float32Array | null,
  threshold: number,
  minArea = 2,
  maxArea = 5000,
): Blob[] {
  const e = visionEngine();
  if (e?.covers(f, bg)) {
    e.ex.led_signal(threshold, bg ? 1 : 0);
    const n = e.ex.detect_blobs(threshold, minArea, maxArea);
    if (n >= 0) {
      const b = e.blobs, out: Blob[] = new Array(n);
      for (let i = 0; i < n; i++) out[i] = { x: b[i * 4], y: b[i * 4 + 1], area: b[i * 4 + 2], peak: b[i * 4 + 3] };
      return out;
    }
  }
  const { width: w, height: h } = f;
  const N = w * h;
  const val = ledSignal(f, bg, threshold);
  const visited = new Uint8Array(N);
  const stack = new Int32Array(N);
  const blobs: Blob[] = [];
  for (let p = 0; p < N; p++) {
    if (!val[p] || visited[p]) continue;
    let sp = 0;
    stack[sp++] = p;
    visited[p] = 1;
    let sw = 0, sx = 0, sy = 0, area = 0, peak = 0;
    while (sp > 0) {
      const q = stack[--sp];
      const x = q % w, y = (q / w) | 0;
      const v = val[q] - threshold + 1;
      sw += v;
      sx += v * x;
      sy += v * y;
      area++;
      if (val[q] > peak) peak = val[q];
      if (x > 0 && val[q - 1] && !visited[q - 1]) { visited[q - 1] = 1; stack[sp++] = q - 1; }
      if (x < w - 1 && val[q + 1] && !visited[q + 1]) { visited[q + 1] = 1; stack[sp++] = q + 1; }
      if (y > 0 && val[q - w] && !visited[q - w]) { visited[q - w] = 1; stack[sp++] = q - w; }
      if (y < h - 1 && val[q + w] && !visited[q + w]) { visited[q + w] = 1; stack[sp++] = q + w; }
    }
    if (area >= minArea && area <= maxArea) blobs.push({ x: sx / sw + 0.5, y: sy / sw + 0.5, area, peak });
  }
  return blobs;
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

/** Mean background-subtracted RGB inside a disc around each point. Returns n×3. */
export function measureColors(f: Frame, bg: Float32Array | null, xs: number[], ys: number[], radius: number[]): Float32Array {
  const e = visionEngine();
  if (e && xs.length <= e.ptsCap && e.covers(f, bg)) {
    const p = e.pts;
    for (let i = 0; i < xs.length; i++) {
      p[i * 3] = xs[i];
      p[i * 3 + 1] = ys[i];
      p[i * 3 + 2] = radius[i];
    }
    e.ex.measure(xs.length, bg ? 1 : 0);
    return e.colors.slice(0, xs.length * 3);
  }
  const { width: w, height: h, data } = f;
  const out = new Float32Array(xs.length * 3);
  const ring: number[] = [];
  for (let i = 0; i < xs.length; i++) {
    const r = radius[i];
    const r2 = r * r;
    const x0 = Math.max(0, Math.floor(xs[i] - r)), x1 = Math.min(w - 1, Math.ceil(xs[i] + r));
    const y0 = Math.max(0, Math.floor(ys[i] - r)), y1 = Math.min(h - 1, Math.ceil(ys[i] + r));
    let R = 0, G = 0, B = 0, n = 0;
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        if ((x + 0.5 - xs[i]) ** 2 + (y + 0.5 - ys[i]) ** 2 > r2) continue;
        const p = y * w + x;
        let rr = data[p * 4], gg = data[p * 4 + 1], bb = data[p * 4 + 2];
        if (bg) {
          rr -= bg[p * 3];
          gg -= bg[p * 3 + 1];
          bb -= bg[p * 3 + 2];
        }
        R += Math.max(0, rr);
        G += Math.max(0, gg);
        B += Math.max(0, bb);
        n++;
      }
    if (n) {
      out[i * 3] = R / n;
      out[i * 3 + 1] = G / n;
      out[i * 3 + 2] = B / n;
    }
    if (bg && n) {
      // local level from a ring around the LED: light the LEDs throw on their surroundings
      ring.length = 0;
      const r0 = r + 2, r1 = r + 5;
      for (let y = Math.max(0, Math.floor(ys[i] - r1)); y <= Math.min(h - 1, Math.ceil(ys[i] + r1)); y++)
        for (let x = Math.max(0, Math.floor(xs[i] - r1)); x <= Math.min(w - 1, Math.ceil(xs[i] + r1)); x++) {
          const d2 = (x + 0.5 - xs[i]) ** 2 + (y + 0.5 - ys[i]) ** 2;
          if (d2 < r0 * r0 || d2 > r1 * r1) continue;
          const p = y * w + x;
          ring.push(data[p * 4] - bg[p * 3], data[p * 4 + 1] - bg[p * 3 + 1], data[p * 4 + 2] - bg[p * 3 + 2]);
        }
      if (ring.length >= 24)
        for (let c = 0; c < 3; c++) {
          const v: number[] = [];
          for (let k = c; k < ring.length; k += 3) v.push(ring[k]);
          v.sort((p, q) => p - q);
          const lvl = v[Math.floor(0.25 * (v.length - 1))];
          if (lvl > 0) out[i * 3 + c] = Math.max(0, out[i * 3 + c] - lvl);
        }
    }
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
