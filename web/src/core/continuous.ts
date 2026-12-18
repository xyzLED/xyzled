// Continuous scanning: the controller cycles code frames non-stop while the phone tracks every
// LED from frame to frame, so the user can walk around instead of holding still for each view.
//
// One cycle = 3 calibration frames (all lit LEDs red, green, blue) + the n code frames. Each
// tracked blob collects color measurements per step; at the end of a cycle it is decoded, and
// the decoded positions at the last frame become one "view" (emitted when the phone has moved
// enough since the previous one).
//
// Adaptive cycles: LEDs that are still poorly seen (often because glow merges them with their
// neighbors) get "sparse" cycles in which only a subset of them is lit, plus some well-known
// LEDs as anchors so the view can still be registered.
import { decodeBlob, packIndices, type CodeBook } from './coding';
import { detectLeds, measureColors, classify, PointGrid, type Blob, type Frame } from './vision';
import { litEnergy, dimExposure } from './capture';
import { median, rng } from './linalg';
import type { CapturedView, FrameSource, LedLink, MotionSource, Observation } from './types';

export interface ContinuousSettings {
  threshold: number;
  settleMs: number;
  framesPerSymbol: number;
  /** min median image motion (px) between emitted views */
  minMotionPx: number;
  /** every k-th cycle is sparse once there are poorly seen LEDs (0 = never) */
  sparseEvery: number;
  /** a LED counts as resolved once it appears in this many views */
  resolvedViews: number;
  /** Turn the camera exposure down in bright rooms (when supported). */
  dimBrightScenes: boolean;
}

/** Frame scale used while scanning continuously (cameras that support scaling). */
const PROCESS_SCALE = 0.5;

export const defaultContinuousSettings: ContinuousSettings = {
  threshold: 40,
  settleMs: 120,
  framesPerSymbol: 1,
  minMotionPx: 25,
  sparseEvery: 3,
  resolvedViews: 3,
  dimBrightScenes: true,
};

export interface ContinuousStatus {
  cycle: number;
  sparse: boolean;
  views: number;
  tracks: number;
  decodedLastCycle: number;
  resolved: number;
  fps: number;
  latencyMs: number;
}

export interface ContinuousCallbacks {
  onView?: (view: CapturedView, frame: Frame, data: Record<string, unknown>) => void;
  onFrame?: (frame: Frame, tracks: TrackInfo[]) => void;
  onStatus?: (s: ContinuousStatus) => void;
}

export interface TrackInfo {
  x: number;
  y: number;
  id: number | null;
}

interface Track {
  key: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number; // measurement radius
  lastFrame: number;
  /** summed RGB per cycle step and number of frames */
  sum: Float32Array;
  cnt: Uint16Array;
  id: number | null; // last decoded id
}

/** 2D affine map fitted by least squares (x' = A x + t), around the centroid for conditioning. */
function fitAffine(p: [number, number][], q: [number, number][]): ((x: number, y: number) => [number, number]) | null {
  const n = p.length;
  if (n < 6) return null;
  let mx = 0, my = 0, nx = 0, ny = 0;
  for (let i = 0; i < n; i++) { mx += p[i][0]; my += p[i][1]; nx += q[i][0]; ny += q[i][1]; }
  mx /= n; my /= n; nx /= n; ny /= n;
  let sxx = 0, sxy = 0, syy = 0, ax = 0, ay = 0, bx = 0, by = 0;
  for (let i = 0; i < n; i++) {
    const x = p[i][0] - mx, y = p[i][1] - my, u = q[i][0] - nx, v = q[i][1] - ny;
    sxx += x * x; sxy += x * y; syy += y * y;
    ax += x * u; ay += y * u; bx += x * v; by += y * v;
  }
  const det = sxx * syy - sxy * sxy;
  if (Math.abs(det) < 1e-6) return null;
  const a = (ax * syy - ay * sxy) / det, b = (ay * sxx - ax * sxy) / det;
  const c = (bx * syy - by * sxy) / det, d = (by * sxx - bx * sxy) / det;
  // reject wild fits (tracking a handful of wrong matches)
  if (Math.abs(a - 1) > 0.3 || Math.abs(d - 1) > 0.3 || Math.abs(b) > 0.3 || Math.abs(c) > 0.3) return null;
  return (x, y) => [nx + a * (x - mx) + b * (y - my), ny + c * (x - mx) + d * (y - my)];
}

export class ContinuousScanner {
  private stopped = false;
  private tracks: Track[] = [];
  private nextKey = 1;
  private frameNo = 0;
  private lastT = 0;
  private views: CapturedView[] = [];
  private seen = new Map<number, number>(); // id -> views containing it
  private lastEmitted: Map<number, [number, number]> | null = null;
  private rand = rng(7);
  private latencyMs = 0;
  private fps = 0;
  private readonly steps: number;

  constructor(
    private link: LedLink,
    private cam: FrameSource,
    private motion: MotionSource | null,
    private cb: CodeBook,
    private s: ContinuousSettings = defaultContinuousSettings,
    private on: ContinuousCallbacks = {},
  ) {
    this.steps = 3 + cb.n;
  }

  stop() {
    this.stopped = true;
  }

  private now() {
    return this.cam.now ? this.cam.now() : performance.now();
  }

  /** Next frame; with `notBefore`, the first frame captured at/after that time (camera time base). */
  private async grab(notBefore?: number): Promise<Frame> {
    const f = await this.cam.grab(Math.max(this.lastT + 1, notBefore ?? 0));
    if (this.lastT) this.fps = 0.9 * this.fps + 0.1 * (1000 / Math.max(1, f.t - this.lastT));
    this.lastT = f.t;
    this.frameNo++;
    return f;
  }

  /** Camera latency: time from an LED change to the first frame that shows it. */
  private async measureLatency() {
    await this.link.fill(0, 0, 0);
    let first: Frame | null = await this.grab(this.now() + 400);
    if (this.s.dimBrightScenes && this.cam.scaleExposure) {
      const r = await dimExposure(this.cam, async () => {
        const f = first ?? (await this.grab(this.now() + 300));
        first = null;
        return f;
      });
      if (r.changed) await this.grab(this.now() + 400);
    }
    await this.link.fill(120, 120, 120);
    const ack = this.now();
    const e: number[] = [], ts: number[] = [];
    for (;;) {
      const f = await this.grab(e.length ? undefined : ack);
      e.push(litEnergy(f, null, this.s.threshold));
      ts.push(f.t);
      const k = e.length;
      if (k >= 4 && Math.abs(e[k - 1] - e[k - 2]) < 0.05 * e[k - 1] && Math.abs(e[k - 2] - e[k - 3]) < 0.05 * e[k - 1]) break;
      if (f.t - ack > 2000) break;
    }
    const fin = e[e.length - 1];
    const i = e.findIndex((v) => v >= 0.85 * fin);
    const dt = median(ts.slice(1).map((t, k) => t - ts[k])) || 33;
    this.latencyMs = i >= 0 ? ts[i] - ack + dt : 200;
  }

  /** Follow every track into the new frame and spawn tracks for new blobs. Returns matched dets per track. */
  private track(f: Frame): Map<Track, Blob> {
    const dets = detectLeds(f, null, this.s.threshold);
    const live = this.tracks.filter((t) => this.frameNo - t.lastFrame <= 40);
    this.tracks = live;
    const matched = new Map<Track, Blob>();
    if (!dets.length) return matched;
    const grid = new PointGrid(dets.map((d) => d.x), dets.map((d) => d.y), 16);
    // 1. global translation: median offset from prediction to nearest detection
    const pred = live.map((t) => [t.x + t.vx, t.y + t.vy] as [number, number]);
    const dx: number[] = [], dy: number[] = [];
    pred.forEach(([x, y]) => {
      const nn = grid.nearest(x, y, 60);
      if (nn) { dx.push(dets[nn.idx].x - x); dy.push(dets[nn.idx].y - y); }
    });
    let map = (x: number, y: number): [number, number] => [x + (dx.length ? median(dx) : 0), y + (dy.length ? median(dy) : 0)];
    // 2. refine with an affine fit on confident matches (handles rotation / zoom while walking)
    for (let it = 0; it < 2; it++) {
      const P: [number, number][] = [], Q: [number, number][] = [];
      pred.forEach(([x, y]) => {
        const [px, py] = map(x, y);
        const nn = grid.nearest(px, py, 8);
        if (nn) { P.push([x, y]); Q.push([dets[nn.idx].x, dets[nn.idx].y]); }
      });
      const A = fitAffine(P, Q);
      if (A) map = A;
    }
    // 3. snap, one detection per track (closest pairs first)
    const cand: { t: number; d: number; dist: number }[] = [];
    pred.forEach(([x, y], ti) => {
      const [px, py] = map(x, y);
      const tr = live[ti];
      const nn = grid.nearest(px, py, Math.max(4, Math.min(12, 2 * tr.r)));
      if (nn) cand.push({ t: ti, d: nn.idx, dist: nn.d });
      else { tr.x = px; tr.y = py; } // not visible now (off, or hidden): keep predicting
    });
    cand.sort((a, b) => a.dist - b.dist);
    const usedT = new Set<number>(), usedD = new Set<number>();
    for (const c of cand) {
      if (usedT.has(c.t) || usedD.has(c.d)) continue;
      usedT.add(c.t);
      usedD.add(c.d);
      const tr = live[c.t], d = dets[c.d];
      tr.vx = 0.5 * tr.vx + 0.5 * (d.x - tr.x);
      tr.vy = 0.5 * tr.vy + 0.5 * (d.y - tr.y);
      tr.x = d.x;
      tr.y = d.y;
      tr.r = Math.max(1.5, Math.min(10, Math.sqrt(d.area / Math.PI) + 1));
      tr.lastFrame = this.frameNo;
      matched.set(tr, d);
    }
    // 4. new tracks for unmatched detections (not right next to an existing track)
    const tgrid = new PointGrid(this.tracks.map((t) => t.x), this.tracks.map((t) => t.y), 16);
    dets.forEach((d, i) => {
      if (usedD.has(i) || tgrid.nearest(d.x, d.y, 3)) return;
      const t: Track = {
        key: this.nextKey++, x: d.x, y: d.y, vx: 0, vy: 0, r: Math.max(1.5, Math.min(10, Math.sqrt(d.area / Math.PI) + 1)),
        lastFrame: this.frameNo, sum: new Float32Array(this.steps * 3), cnt: new Uint16Array(this.steps), id: null,
      };
      this.tracks.push(t);
      matched.set(t, d);
    });
    return matched;
  }

  private measure(f: Frame, step: number, matched: Map<Track, Blob>) {
    const tr = [...matched.keys()];
    if (!tr.length) return;
    const m = measureColors(f, null, tr.map((t) => t.x), tr.map((t) => t.y), tr.map((t) => t.r));
    tr.forEach((t, i) => {
      for (let c = 0; c < 3; c++) t.sum[step * 3 + c] += m[i * 3 + c];
      t.cnt[step]++;
    });
  }

  /** Which LEDs a cycle lights: all, or a subset of poorly seen LEDs plus anchors. */
  private planCycle(cycle: number): Uint8Array {
    const n = this.cb.ledCount;
    const lit = new Uint8Array(n).fill(1);
    if (!this.s.sparseEvery || cycle < 2 || cycle % this.s.sparseEvery !== this.s.sparseEvery - 1) return lit;
    const weak: number[] = [], strong: number[] = [];
    for (let i = 0; i < n; i++) ((this.seen.get(i) ?? 0) >= this.s.resolvedViews ? strong : weak).push(i);
    if (weak.length < Math.max(3, 0.03 * n) || strong.length < 12) return lit;
    lit.fill(0);
    // a third of the weak LEDs (so neighbors that merge are mostly split up) + a third of the strong ones
    for (const i of weak) if (this.rand() < 1 / 3) lit[i] = 1;
    for (const i of strong) if (this.rand() < 1 / 3) lit[i] = 1;
    return lit;
  }

  private stepFrame(step: number, lit: Uint8Array): Uint8Array {
    const n = this.cb.ledCount;
    const v = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (lit[i]) v[i] = step < 3 ? step + 1 : this.cb.symbols[i * this.cb.n + step - 3] + 1;
    return packIndices(v);
  }

  private finishCycle(f: Frame, cycle: number, sparse: boolean, lit: Uint8Array, startT: number): number {
    const n = this.cb.n;
    const dec: { t: Track; id: number; corrected: boolean; score: number }[] = [];
    const tmp = new Float64Array(3);
    for (const t of this.tracks) {
      if (this.frameNo - t.lastFrame > 2) continue; // must be visible at the snapshot frame
      if (t.cnt[0] === 0 || t.cnt[1] === 0 || t.cnt[2] === 0) continue;
      const protos = new Float32Array(9);
      for (let k = 0; k < 9; k++) protos[k] = t.sum[k] / t.cnt[Math.floor(k / 3)];
      const logp = new Float64Array(n * 3);
      let missing = 0;
      for (let s = 0; s < n; s++) {
        const c = t.cnt[3 + s];
        if (!c) {
          missing++;
          logp.fill(Math.log(1 / 3), s * 3, s * 3 + 3);
          continue;
        }
        const m = [t.sum[(3 + s) * 3] / c, t.sum[(3 + s) * 3 + 1] / c, t.sum[(3 + s) * 3 + 2] / c];
        classify(m, 0, protos, 0, tmp, 0);
        logp.set(tmp, s * 3);
      }
      if (missing > 1) continue;
      const r = decodeBlob(this.cb, logp);
      if (!r || (missing && r.corrected)) continue;
      if (!lit[r.id]) continue; // decoded an LED that was dark this cycle: wrong
      dec.push({ t, ...r });
    }
    // duplicates: keep a single exact decode, otherwise drop the id
    const byId = new Map<number, typeof dec>();
    for (const d of dec) byId.set(d.id, [...(byId.get(d.id) ?? []), d]);
    const obs: Observation[] = [];
    const pos = new Map<number, [number, number]>();
    for (const [id, ds] of byId) {
      const exact = ds.filter((d) => !d.corrected);
      const pick = ds.length === 1 ? ds[0] : exact.length === 1 ? exact[0] : null;
      if (!pick) continue;
      pick.t.id = id;
      obs.push({ id, u: pick.t.x, v: pick.t.y, conf: pick.corrected ? 0.5 : 1 });
      pos.set(id, [pick.t.x, pick.t.y]);
    }
    // reset per-cycle measurements
    for (const t of this.tracks) {
      t.sum.fill(0);
      t.cnt.fill(0);
    }
    // emit a view when the phone has moved enough (or it's a sparse cycle, whose LEDs are new information)
    let motion = Infinity;
    if (this.lastEmitted) {
      const d: number[] = [];
      for (const [id, p] of pos) {
        const q = this.lastEmitted.get(id);
        if (q) d.push(Math.hypot(p[0] - q[0], p[1] - q[1]));
      }
      motion = d.length >= 8 ? median(d) : Infinity;
    }
    if (obs.length >= 6 && (sparse || motion >= this.s.minMotionPx * (this.cam.setScale ? PROCESS_SCALE : 1))) {
      obs.sort((a, b) => a.id - b.id);
      const view: CapturedView = {
        id: `c${Date.now().toString(36)}${cycle}`,
        t: Date.now(),
        width: f.width,
        height: f.height,
        upCam: this.motion?.upInCamera() ?? null,
        obs,
        stats: {
          blobs: this.tracks.filter((t) => this.frameNo - t.lastFrame <= 2).length,
          decoded: obs.length,
          corrected: obs.filter((o) => o.conf < 1).length,
          trackRate: 1,
          durationMs: f.t - startT,
        },
      };
      this.views.push(view);
      for (const o of obs) this.seen.set(o.id, (this.seen.get(o.id) ?? 0) + 1);
      if (!sparse) this.lastEmitted = pos;
      this.on.onView?.(view, f, {
        mode: 'continuous', cycle, sparse, lit: sparse ? [...lit].reduce((a, v) => a + v, 0) : this.cb.ledCount,
        latencyMs: this.latencyMs, fps: this.fps, motionPx: motion, frameT: f.t, settings: this.s,
      });
    }
    return obs.length;
  }

  /** Run until stop() (or maxCycles). Returns the views emitted. */
  async run(maxCycles = Infinity): Promise<CapturedView[]> {
    // Every frame is analyzed, so work on half-resolution frames: 4x fewer pixels to read back
    // from the camera and search. LEDs still cover several pixels.
    this.cam.setScale?.(PROCESS_SCALE);
    try {
      return await this.runCycles(maxCycles);
    } finally {
      this.cam.setScale?.(1);
    }
  }

  private async runCycles(maxCycles: number): Promise<CapturedView[]> {
    await this.link.setPalette([
      [0, 0, 0],
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
    ]);
    await this.measureLatency();
    const settle = Math.max(this.s.settleMs, this.latencyMs);
    const steps = this.steps;
    // slots: full cycles in [0, steps), sparse cycles in [steps, 2*steps) when the controller has room
    const twoBanks = this.link.maxFrames >= 2 * steps;
    if (this.link.maxFrames < steps) throw new Error(`Controller stores ${this.link.maxFrames} frames, continuous scanning needs ${steps}`);
    let bankFull = false;
    const all = new Uint8Array(this.cb.ledCount).fill(1);
    for (let cycle = 0; cycle < maxCycles && !this.stopped; cycle++) {
      const lit = this.planCycle(cycle);
      const sparse = lit.some((v) => !v);
      const base = sparse && twoBanks ? steps : 0;
      if (sparse || !bankFull) {
        for (let s = 0; s < steps; s++) await this.link.uploadFrame(base + s, this.stepFrame(s, sparse ? lit : all));
        if (!sparse || !twoBanks) bankFull = !sparse;
      }
      const startT = this.now();
      let decoded = 0;
      for (let step = 0; step < steps && !this.stopped; step++) {
        await this.link.showFrame(base + step);
        const ack = this.now();
        let got = 0, first = true;
        while (got < this.s.framesPerSymbol && !this.stopped) {
          const f = await this.grab(first ? ack : undefined);
          first = false;
          const matched = this.track(f);
          if (f.t >= ack + settle) {
            this.measure(f, step, matched);
            got++;
          }
          this.on.onFrame?.(f, this.tracks.filter((t) => this.frameNo - t.lastFrame <= 2).map((t) => ({ x: t.x, y: t.y, id: t.id })));
          if (got === this.s.framesPerSymbol && step === steps - 1) decoded = this.finishCycle(f, cycle, sparse, lit, startT);
        }
      }
      this.on.onStatus?.({
        cycle, sparse, views: this.views.length, tracks: this.tracks.length, decodedLastCycle: decoded,
        resolved: [...this.seen.values()].filter((v) => v >= this.s.resolvedViews).length, fps: this.fps, latencyMs: this.latencyMs,
      });
    }
    await this.link.fill(120, 120, 120).catch(() => {});
    return this.views;
  }
}
