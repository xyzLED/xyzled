// Captures one "view": a full code cycle, tracked and decoded into LED observations.
import { CodeBook, decodeBlob, packFrame } from './coding';
import { detectBlobs, detectLeds, MovingBackground, measureColors, nearestNeighborDist, trackPoints, classify, Frame } from './vision';
import type { LedLink, FrameSource, MotionSource, CapturedView, Observation } from './types';
import { median } from './linalg';
import { vision } from './visionWasm';

export interface CaptureSettings {
  threshold: number; // detection threshold (0-255, background subtracted)
  settleMs: number; // wait after LED update ack before using frames
  framesPerSymbol: number;
  white: [number, number, number];
  /** Turn the camera exposure down in bright rooms so the LEDs stand out (when supported). */
  dimBrightScenes: boolean;
}

export const defaultCaptureSettings: CaptureSettings = {
  threshold: 40,
  settleMs: 120,
  framesPerSymbol: 2,
  white: [120, 120, 120],
  dimBrightScenes: true,
};

/** Mean scene brightness (0-255) the exposure is dimmed to; only scenes above ×1.5 of it are dimmed. */
const TARGET_LUMA = 30;

/** Mean luma of a frame, subsampled. */
export function meanLuma(f: Frame): number {
  const d = f.data;
  let s = 0, n = 0;
  for (let i = 0; i < d.length; i += 4 * 7) {
    s += d[i] + 2 * d[i + 1] + d[i + 2];
    n++;
  }
  return s / (4 * Math.max(1, n));
}

/**
 * In a bright room the LEDs barely stand out (and saturate over bright backgrounds), so turn the
 * exposure down until the scene with the LEDs off averages about TARGET_LUMA. Done once per scan:
 * after that the exposure stays fixed, so every view sees the LEDs the same way.
 *
 * Phones differ in how image brightness follows exposure (tone curves), so the response is
 * learned from each step: brightness ∝ exposure^g, starting from g = 1.
 */
export async function dimExposure(cam: FrameSource, grab: () => Promise<Frame>): Promise<{ luma: number[]; changed: boolean }> {
  const luma: number[] = [];
  let changed = false;
  if (!cam.scaleExposure || cam.exposureLocked) return { luma, changed };
  let g = 1, prevY = 0, prevF = 1;
  for (let k = 0; k < 6; k++) {
    const y = Math.max(0.5, meanLuma(await grab()));
    luma.push(Math.round(y));
    if (k > 0 && Math.abs(Math.log(prevF)) > 0.05) g = Math.min(1.5, Math.max(0.3, Math.log(y / prevY) / Math.log(prevF)));
    if (y <= 1.4 * TARGET_LUMA && y >= TARGET_LUMA / 1.4) break;
    if (k === 0 && y < TARGET_LUMA) break; // already dark: leave auto exposure alone
    const factor = Math.min(8, Math.max(1 / 32, (TARGET_LUMA / y) ** (1 / g)));
    if (!(await cam.scaleExposure(factor))) break;
    changed = true;
    prevY = y;
    prevF = factor;
  }
  return { luma, changed };
}

export interface CaptureDebug {
  xs: number[];
  ys: number[];
  ids: (number | null)[];
  corrected: boolean[];
}

export type Progress = (msg: string, frac: number) => void;

/** Everything needed to re-analyze a capture offline (sent to the dev server). */
export interface CaptureDiag {
  frames: { name: string; frame: Frame }[];
  data: Record<string, unknown>;
}

// Camera pipeline latency (LED change -> first frame showing it), measured on each
// capture and reused as a floor for the settle time.
let measuredLatencyMs = 0;

/** Sum of above-threshold brightness over a subsampled frame (vs background, if given: null or MovingBackground's). */
export function litEnergy(f: Frame, bg: Float32Array | null, thr: number): number {
  const e = vision();
  e.use(f, bg);
  return e.ex.lit_energy(thr, bg ? 1 : 0);
}

/** Upload code frames + RGB palette to the controller. */
export async function prepareController(link: LedLink, cb: CodeBook, onProgress?: Progress) {
  if (cb.n > link.maxFrames) throw new Error(`Code needs ${cb.n} frames but controller stores ${link.maxFrames}`);
  await link.setPalette([
    [0, 0, 0],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ]);
  for (let t = 0; t < cb.n; t++) {
    onProgress?.(`Uploading code frame ${t + 1}/${cb.n}`, t / cb.n);
    await link.uploadFrame(t, packFrame(cb, t));
  }
}

export async function captureView(
  link: LedLink,
  cam: FrameSource,
  motion: MotionSource | null,
  cb: CodeBook,
  s: CaptureSettings,
  onProgress?: Progress,
  onFrame?: (f: Frame, dbg: CaptureDebug | null) => void,
  perFrameHook?: () => void,
): Promise<{ view: CapturedView; debug: CaptureDebug; diag: CaptureDiag }> {
  const t0 = performance.now();
  const diagFrames: CaptureDiag['frames'] = [];
  // per step: when the LED command was sent and acknowledged, frame times, and time spent processing
  const timing: { step: string; sentMs: number; ackMs: number; frameMs: number[]; procMs?: number }[] = [];
  cam.takeGrabLog?.();
  let sentAt = t0;
  /** Send an LED command, noting when it was sent (the ack time is when the grab starts). */
  const send = async (p: () => Promise<void>) => {
    sentAt = performance.now();
    await p();
  };
  let procMs = 0;
  const steps = 3 + 4 + cb.n;
  let step = 0;
  const prog = (m: string) => onProgress?.(m, step++ / steps);

  let settle = Math.max(s.settleMs, measuredLatencyMs);
  const grabAfter = async (n: number, step: string) => {
    const out: Frame[] = [];
    const ack = performance.now();
    let after = ack + settle;
    for (let k = 0; k < n; k++) {
      perFrameHook?.();
      const f = await cam.grab(after);
      out.push(f);
      after = f.t + 1;
    }
    timing.push({ step, sentMs: sentAt - t0, ackMs: ack - t0, frameMs: out.map((f) => f.t - t0) });
    return out;
  };
  /** Grab frames after an LED change until the image stops changing (max 2.5 s). */
  const grabUntilStable = async (step: string, bgRef: MovingBackground | null, thr: number) => {
    const ack = performance.now();
    const fr: Frame[] = [], e: number[] = [];
    let after = ack;
    // the background as captured, not aligned to each frame: alignment can take long enough on a slow phone
    // to skip frames, which would make the measured camera latency (and so every later wait) too long
    const bg = bgRef ? bgRef.shifted(0, 0) : null;
    for (;;) {
      perFrameHook?.();
      const f = await cam.grab(after);
      after = f.t + 1;
      fr.push(f);
      e.push(litEnergy(f, bg, thr));
      const k = e.length, tol = 0.04 * Math.max(e[k - 1], 1e3);
      if (k >= 3 && f.t - ack >= s.settleMs && Math.abs(e[k - 1] - e[k - 2]) < tol && Math.abs(e[k - 2] - e[k - 3]) < tol) break;
      if (f.t - ack > 2500) break;
    }
    timing.push({ step, sentMs: sentAt - t0, ackMs: ack - t0, frameMs: fr.map((f) => f.t - t0) });
    return { fr, e, ack };
  };

  // 1. background: wait until the previous (white) state has left the picture
  prog('Background');
  await send(() => link.fill(0, 0, 0));
  let dark = await grabUntilStable('background', null, 0);
  let exposure: { luma: number[]; changed: boolean } | null = null;
  if (s.dimBrightScenes && cam.scaleExposure) {
    prog('Adjusting exposure');
    let first: Frame | null = dark.fr[dark.fr.length - 1];
    const now = () => cam.now?.() ?? performance.now();
    exposure = await dimExposure(cam, async () => {
      const f = first ?? (await cam.grab(now() + Math.max(300, settle)));
      first = null;
      return f;
    });
    if (exposure.changed) dark = await grabUntilStable('background', null, 0);
  }
  const bgFrames = dark.fr.slice(-2);
  const bgm = new MovingBackground(bgFrames);
  diagFrames.push({ name: 'background', frame: bgFrames[bgFrames.length - 1] });

  // 2. reference (all white); also measures the camera latency
  prog('Locating LEDs');
  await send(() => link.fill(...s.white));
  const lit = await grabUntilStable('reference', bgm, s.threshold);
  const ref = lit.fr[lit.fr.length - 1];
  const eFinal = lit.e[lit.e.length - 1];
  const firstLit = lit.fr.findIndex((_, i) => lit.e[i] >= 0.85 * eFinal);
  const dts = lit.fr.slice(1).map((f, i) => f.t - lit.fr[i].t);
  const frameInterval = dts.length ? median(dts) : 33;
  const latency = firstLit >= 0 ? lit.fr[firstLit].t - lit.ack : NaN;
  if (isFinite(latency) && eFinal > 0) {
    measuredLatencyMs = Math.min(600, latency + frameInterval);
    settle = Math.max(s.settleMs, measuredLatencyMs);
  }
  diagFrames.push({ name: 'reference', frame: ref });
  const upCam = motion?.upInCamera() ?? null;
  const refShift = [0, 0];
  // whether an alignment ended at the edge of its search range (MovingBackground.align's maxShift, 48 px, plus
  // the full search's rounding to 4 px)
  let alignAtLimit = false;
  const checkLimit = () => (alignAtLimit ||= Math.max(Math.abs(bgm.dx), Math.abs(bgm.dy)) >= 48);
  const blobs = detectLeds(ref, bgm.align(ref), s.threshold);
  checkLimit();
  refShift[0] = bgm.dx;
  refShift[1] = bgm.dy;
  if (blobs.length < 4) throw new Error(`Only ${blobs.length} LEDs detected. Darken the room, move closer or lower the detection threshold.`);
  const x0 = blobs.map((b) => b.x), y0 = blobs.map((b) => b.y);
  const xs = [...x0], ys = [...y0];
  const nn = nearestNeighborDist(xs, ys);
  const snapR = nn.map((d) => Math.min(8, Math.max(1.5, 0.45 * d)));
  const measR = nn.map((d, i) => Math.min(Math.max(1.5, Math.sqrt(blobs[i].area / Math.PI) + 1), Math.max(1.5, 0.45 * d)));
  const searchR = Math.min(60, Math.max(10, median(nn) * 3));
  const B = blobs.length;
  onFrame?.(ref, { xs, ys, ids: xs.map(() => null), corrected: [] });

  const trackRates: number[] = [];
  const shifts: number[][] = [];
  /** Align the background to the frame, then follow the LEDs into it. Returns the aligned background. */
  const track = (f: Frame) => {
    const bg = bgm.align(f);
    checkLimit();
    shifts.push([bgm.dx - refShift[0], bgm.dy - refShift[1]]);
    const dets = detectBlobs(f, bg, s.threshold * 0.6);
    trackRates.push(trackPoints(xs, ys, dets, searchR, snapR));
    return bg;
  };

  // 3. color prototypes
  const protos = new Float32Array(B * 9);
  const cal: [number, number, number][] = [
    [s.white[0] * 2, 0, 0],
    [0, s.white[1] * 2, 0],
    [0, 0, s.white[2] * 2],
  ].map((c) => c.map((v) => Math.min(255, v)) as [number, number, number]);
  for (let k = 0; k < 3; k++) {
    prog(`Calibrating ${'RGB'[k]}`);
    await send(() => link.fill(...cal[k]));
    const fr = await grabAfter(s.framesPerSymbol, `cal-${'RGB'[k]}`);
    diagFrames.push({ name: `cal-${'RGB'[k]}`, frame: fr[fr.length - 1] });
    const p0 = performance.now();
    for (const f of fr) {
      const bg = track(f);
      const m = measureColors(f, bg, xs, ys, measR);
      for (let i = 0; i < B; i++) for (let c = 0; c < 3; c++) protos[i * 9 + k * 3 + c] += m[i * 3 + c] / fr.length;
    }
    procMs += timing[timing.length - 1].procMs = performance.now() - p0;
    onFrame?.(fr[fr.length - 1], { xs, ys, ids: xs.map(() => null), corrected: [] });
  }

  // 4. code frames
  const logp = new Float64Array(B * cb.n * 3);
  const meas = new Float32Array(B * cb.n * 3); // mean measured RGB per blob and frame
  for (let t = 0; t < cb.n; t++) {
    prog(`Code frame ${t + 1}/${cb.n}`);
    await send(() => link.showFrame(t));
    const fr = await grabAfter(s.framesPerSymbol, `code-${t}`);
    diagFrames.push({ name: `code-${String(t).padStart(2, '0')}`, frame: fr[fr.length - 1] });
    const tmp = new Float64Array(3);
    const p0 = performance.now();
    for (const f of fr) {
      const bg = track(f);
      const m = measureColors(f, bg, xs, ys, measR);
      for (let i = 0; i < B; i++) for (let c = 0; c < 3; c++) meas[(i * cb.n + t) * 3 + c] += m[i * 3 + c] / fr.length;
      for (let i = 0; i < B; i++) {
        classify(m, i * 3, protos, i * 9, tmp, 0);
        for (let c = 0; c < 3; c++) logp[(i * cb.n + t) * 3 + c] += tmp[c];
      }
    }
    procMs += timing[timing.length - 1].procMs = performance.now() - p0;
    onFrame?.(fr[fr.length - 1], { xs, ys, ids: xs.map(() => null), corrected: [] });
  }
  await link.fill(...s.white);

  // 5. decode
  const cand: { blob: number; id: number; corrected: boolean; score: number }[] = [];
  const decodes: (ReturnType<typeof decodeBlob>)[] = [];
  for (let i = 0; i < B; i++) {
    const r = decodeBlob(cb, logp.subarray(i * cb.n * 3, (i + 1) * cb.n * 3));
    decodes.push(r);
    if (r) cand.push({ blob: i, ...r });
  }
  // duplicates: keep exact over corrected, then the brighter blob. Glow around a bright LED
  // (lit needles, the wire) carries the same code as the LED but sits beside it.
  const byId = new Map<number, (typeof cand)[number]>();
  for (const c of cand) {
    const prev = byId.get(c.id);
    if (!prev || (prev.corrected && !c.corrected) || (prev.corrected === c.corrected && blobs[c.blob].peak > blobs[prev.blob].peak)) byId.set(c.id, c);
  }
  // chain check for corrected decodes
  const posOf = (id: number) => {
    const c = byId.get(id);
    return c ? [x0[c.blob], y0[c.blob]] : null;
  };
  const adj: number[] = [];
  for (const [id, c] of byId) {
    if (c.corrected) continue;
    const n2 = byId.get(id + 1);
    if (n2 && !n2.corrected) adj.push(Math.hypot(x0[c.blob] - x0[n2.blob], y0[c.blob] - y0[n2.blob]));
  }
  const D = adj.length >= 5 ? median(adj) : Infinity;
  for (const [id, c] of [...byId]) {
    if (!c.corrected || !isFinite(D)) continue;
    const d = [id - 1, id + 1]
      .map(posOf)
      .filter((p): p is number[] => !!p)
      .map((p) => Math.hypot(p[0] - x0[c.blob], p[1] - y0[c.blob]));
    if (d.length && d.every((v) => v > 5 * D)) byId.delete(id);
  }

  const obs: Observation[] = [];
  const ids: (number | null)[] = xs.map(() => null);
  const corrected = xs.map(() => false);
  for (const [id, c] of byId) {
    obs.push({ id, u: x0[c.blob], v: y0[c.blob], conf: c.corrected ? 0.5 : 1 });
    ids[c.blob] = id;
    corrected[c.blob] = c.corrected;
  }
  obs.sort((a, b) => a.id - b.id);
  const trackRate = trackRates.length ? Math.min(...trackRates) : 1;
  // Camera motion, from the background alignment of each frame (relative to the reference frame). Too much: more
  // than 30 px (captures have failed from ~50 px; up to ~25 px is fine), an alignment at the edge of its search
  // range (the real motion was larger than measured), or most LEDs lost between frames.
  const motionPx = Math.round(Math.max(0, ...shifts.map(([dx, dy]) => Math.hypot(dx, dy))));
  const tooMuchMotion = motionPx > 30 || alignAtLimit || trackRate < 0.3;
  const view: CapturedView = {
    id: `v${Date.now().toString(36)}`,
    t: Date.now(),
    width: ref.width,
    height: ref.height,
    upCam,
    obs,
    stats: {
      blobs: B,
      decoded: obs.length,
      corrected: obs.filter((o) => o.conf < 1).length,
      trackRate,
      motionPx,
      tooMuchMotion,
      durationMs: performance.now() - t0,
    },
  };
  onProgress?.('Done', 1);
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const diag: CaptureDiag = {
    frames: diagFrames,
    data: {
      viewId: view.id,
      settings: s,
      codebook: { n: cb.n, ledCount: cb.ledCount, seed: cb.seed },
      latencyMs: latency,
      frameIntervalMs: frameInterval,
      settleUsedMs: settle,
      darkEnergy: dark.e,
      litEnergy: lit.e,
      timing,
      breakdown: breakdown(timing, cam.takeGrabLog?.() ?? [], procMs, t0, performance.now()),
      stats: view.stats,
      trackRates,
      exposure,
      shifts,
      refShift,
      blobs: blobs.map((b, i) => ({
        x: r2(b.x),
        y: r2(b.y),
        area: b.area,
        peak: b.peak,
        nn: r2(nn[i]),
        measR: r2(measR[i]),
        proto: Array.from(protos.subarray(i * 9, i * 9 + 9), r2),
        meas: Array.from(meas.subarray(i * cb.n * 3, (i + 1) * cb.n * 3), r2),
        decode: decodes[i],
        id: ids[i],
      })),
    },
  };
  return { view, debug: { xs: x0, ys: y0, ids, corrected }, diag };
}

/** Where a capture's time went, for diagnostics. */
function breakdown(
  timing: { sentMs: number; ackMs: number }[],
  grabs: import('./types').GrabLog[],
  procMs: number,
  t0: number,
  t1: number,
) {
  const r = (v: number) => Math.round(v);
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const sorted = (a: number[]) => [...a].sort((x, y) => x - y);
  const pct = (a: number[], q: number) => (a.length ? sorted(a)[Math.min(a.length - 1, Math.floor(q * a.length))] : 0);
  const reads = grabs.map((g) => g.readMs), waits = grabs.map((g) => g.doneMs - g.askedMs - g.readMs);
  const g0 = grabs[0];
  return {
    totalMs: r(t1 - t0),
    ledCommandsMs: r(sum(timing.map((t) => t.ackMs - t.sentMs))),
    frameWaitMs: r(sum(waits)),
    pixelReadMs: r(sum(reads)),
    processingMs: r(procMs),
    grabs: grabs.length,
    readMsMedian: r(pct(reads, 0.5)),
    readMsMax: r(pct(reads, 1)),
    skippedFrames: sum(grabs.map((g) => g.skipped)),
    frameAgeMsMedian: r(pct(grabs.map((g) => g.ageMs), 0.5)),
    frameSize: g0 ? `${g0.width}x${g0.height} (video ${g0.videoWidth}x${g0.videoHeight})` : null,
  };
}
