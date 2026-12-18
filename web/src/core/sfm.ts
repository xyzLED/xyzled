// Incremental structure-from-motion with known correspondences (LED IDs),
// followed by metric scaling, gravity alignment and chain interpolation.
import { Vec3, I3, mat3T, mat3Vec, mat3Mul, sub3, add3, scale3, normalize3, cross3, dot3, norm3, rng, median, percentile, symEig } from './linalg';
import {
  Intrinsics, Pose, normalizePoint, essentialRansac, recoverPose, triangulate, depth, triangulationAngle,
  cameraCenter, pnpRansac, project,
} from './geometry';
import { bundleAdjust, BAObs } from './ba';
import type { CapturedView, SolveOptions, SolveResult, SolvedLed, LedStatus } from './types';

type P2 = [number, number];

/**
 * Solve, trying a second focal-length starting guess when the first one doesn't place every view
 * and the focal length isn't known. A start far from the truth (e.g. 1024 px for a wide phone
 * camera that is really ~520 px) can wreck the initial pair so that nothing else registers.
 */
export function solve(views: CapturedView[], opt: SolveOptions, onLog?: (s: string) => void): SolveResult {
  if (opt.fInit != null || !views.length) return solveOnce(views, opt, onLog);
  const M = Math.max(views[0].width, views[0].height);
  let best: SolveResult | null = null;
  for (const k of [0.8, 0.45]) {
    if (best) onLog?.(`Only ${best.stats.viewsRegistered}/${best.stats.viewsTotal} views placed; retrying with a wider-angle lens guess.`);
    const r = solveOnce(views, { ...opt, fInit: k * M }, onLog);
    const better = !best || r.stats.viewsRegistered > best.stats.viewsRegistered ||
      (r.stats.viewsRegistered === best.stats.viewsRegistered && r.stats.located > best.stats.located);
    if (better) best = r;
    if (best!.stats.viewsRegistered === best!.stats.viewsTotal) break;
  }
  return best!;
}

/**
 * The world's up direction (in the solver's frame) from the cameras. A view with gravity data (upCam, in the
 * picture's directions) gives it directly. Without, the picture's up is assumed to be one of four directions:
 * the phone held upright, sideways either way, or upside down. The up chosen is the one that agrees best with a
 * choice from every view (each view's candidate closest to it), tried from every candidate as a start. Without
 * any gravity data, "up" and "down" fit equally well, so the one where more photos were upright than upside down
 * wins.
 *
 * That estimate is then refined using only what doesn't depend on where the camera was aimed: in a photo taken
 * upright, the picture's left-right axis is level; taken sideways, its top-bottom axis is. (The picture's up
 * itself tips toward the object when the camera looks down at it, which tilts an average unless the photos are
 * spread evenly all around.) Up is the direction most perpendicular to those level axes, with photos that
 * disagree by more than ~10° (held at an angle) counting less and less.
 */
export function estimateUp(views: { R: number[]; upCam: Vec3 | null }[]): { up: Vec3; sideways: number; missing: number } {
  const inPicture: Vec3[] = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0]]; // upright, sideways, sideways, upside down
  const cands = views.map((v) => (v.upCam ? [v.upCam] : inPicture).map((c) => normalize3(mat3Vec(mat3T(v.R), c))));
  const missing = views.filter((v) => !v.upCam).length;
  const pick = (u: Vec3) => cands.map((cs) => cs.reduce((b, c, i) => (dot3(c, u) > dot3(cs[b], u) ? i : b), 0));
  let best = { up: [0, 0, 1] as Vec3, score: -Infinity, picks: [] as number[] };
  for (const seed of cands.flat()) {
    let u = seed, picks = pick(u);
    for (let it = 0; it < 20; it++) {
      u = normalize3(picks.reduce((a, k, vi) => add3(a, cands[vi][k]), [0, 0, 0] as Vec3));
      const next = pick(u);
      if (next.every((k, vi) => k === picks[vi])) break;
      picks = next;
    }
    const score = picks.reduce((a, k, vi) => a + dot3(cands[vi][k], u), 0);
    if (score > best.score + 1e-9) best = { up: u, score, picks };
  }
  let { up, picks } = best;
  if (missing === views.length) {
    const upright = picks.filter((k) => k === 0).length, upsideDown = picks.filter((k) => k === 3).length;
    if (upsideDown > upright) {
      up = scale3(up, -1);
      picks = pick(up);
    }
  }
  const sideways = picks.filter((k, vi) => !views[vi].upCam && (k === 1 || k === 2)).length;
  if (missing) up = levelAxes(views, up);
  return { up, sideways, missing };
}

/** Refine `up` from the level axes of the pictures (see estimateUp). */
function levelAxes(views: { R: number[]; upCam: Vec3 | null }[], start: Vec3): Vec3 {
  // per view: the axes that are level (two for a view with gravity, one of two otherwise)
  const options = views.map((v) => {
    const Rt = mat3T(v.R);
    if (v.upCam) {
      const g = normalize3(mat3Vec(Rt, v.upCam));
      const a = normalize3(cross3(g, Math.abs(g[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
      return { fixed: [a, cross3(g, a)], either: [] as Vec3[] };
    }
    return { fixed: [] as Vec3[], either: [mat3Vec(Rt, [1, 0, 0]), mat3Vec(Rt, [0, 1, 0])] }; // upright, sideways
  });
  const sigma = Math.sin((10 * Math.PI) / 180);
  let up = start;
  for (let it = 0; it < 15; it++) {
    const M = new Array(9).fill(0);
    const add = (h: Vec3) => {
      const r = dot3(up, h) / sigma, w = 1 / (1 + r * r);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i * 3 + j] += w * h[i] * h[j];
    };
    for (const o of options) {
      o.fixed.forEach(add);
      if (o.either.length) add(o.either.reduce((b, h) => (Math.abs(dot3(up, h)) < Math.abs(dot3(up, b)) ? h : b)));
    }
    const { values, vectors } = symEig(M, 3);
    const k = values.indexOf(Math.min(...values));
    let next: Vec3 = normalize3([vectors[k], vectors[3 + k], vectors[6 + k]]);
    if (dot3(next, up) < 0) next = scale3(next, -1);
    const moved = norm3(sub3(next, up));
    up = next;
    if (moved < 1e-6) break;
  }
  // keep the coarse estimate if the refinement wandered off (too few views to pin it down)
  return dot3(up, start) > Math.cos((30 * Math.PI) / 180) ? up : start;
}

function solveOnce(views: CapturedView[], opt: SolveOptions, onLog?: (s: string) => void): SolveResult {
  const log: string[] = [];
  const say = (s: string) => {
    log.push(s);
    onLog?.(s);
  };
  const fail = (message: string): SolveResult => ({
    ok: false, message, units: 'relative', intrinsics: null, cameras: [], leds: [],
    stats: { viewsRegistered: 0, viewsTotal: views.length, located: 0, interpolated: 0, missing: opt.ledCount, suspect: 0, rmsPx: NaN, scaleSource: 'none' },
    log,
  });

  if (views.length < 2) return fail('Need at least 2 views.');
  const W = views[0].width, H = views[0].height;
  const vs = views.filter((v) => v.width === W && v.height === H && v.obs.length >= 6);
  if (vs.length < 2) return fail('Need at least 2 views with detected LEDs and the same resolution.');
  if (vs.length < views.length) say(`Ignoring ${views.length - vs.length} views (different resolution or too few LEDs).`);

  // Pixel noise scale; all reprojection thresholds scale with it. Real LEDs behind needles and
  // blooming glow are a few px off (1 = ideal sharp points; it failed on a real tree).
  const px = opt.noisePx ?? 3;
  const K: Intrinsics = { f: opt.fInit ?? 0.8 * Math.max(W, H), cx: W / 2, cy: H / 2, k1: 0 };
  const rand = rng(42);
  const obsMaps = vs.map((v) => new Map(v.obs.map((o) => [o.id, [o.u, o.v] as P2])));
  const norm = (vi: number, id: number): P2 => {
    const p = obsMaps[vi].get(id)!;
    return normalizePoint(K, p[0], p[1]);
  };

  // ------------------------------------------------ initial pair
  const pairs: { i: number; j: number; shared: number[] }[] = [];
  for (let i = 0; i < vs.length; i++)
    for (let j = i + 1; j < vs.length; j++) {
      const shared = [...obsMaps[i].keys()].filter((id) => obsMaps[j].has(id));
      if (shared.length >= 15) pairs.push({ i, j, shared });
    }
  pairs.sort((a, b) => b.shared.length - a.shared.length);
  type Cand = { i: number; j: number; pose: Pose; ids: number[]; score: number };
  const cands: Cand[] = [];
  for (const pr of pairs.slice(0, 40)) {
    const a = pr.shared.map((id) => norm(pr.i, id));
    const b = pr.shared.map((id) => norm(pr.j, id));
    const res = essentialRansac(a, b, (2.5 * px) / K.f, rand, 300);
    if (!res) continue;
    const { pose } = recoverPose(res.E, a, b, res.inliers);
    const P0: Pose = { R: I3(), t: [0, 0, 0] };
    const c0: Vec3 = [0, 0, 0], c1 = cameraCenter(pose);
    let good = 0;
    const goodIds: number[] = [];
    for (const k of res.inliers) {
      const X = triangulate([{ pose: P0, x: a[k] }, { pose, x: b[k] }]);
      if (!X || X[2] <= 0 || depth(pose, X) <= 0) continue;
      if (triangulationAngle([c0, c1], X) >= 3) good++;
      goodIds.push(pr.shared[k]);
    }
    if (good >= 12) cands.push({ i: pr.i, j: pr.j, pose, ids: goodIds, score: good });
  }
  if (!cands.length)
    return fail('Could not find two views with enough shared LEDs and parallax. Move further between views (walk around, do not just turn).');
  cands.sort((a, b) => b.score - a.score);

  const poses: (Pose | null)[] = vs.map(() => null);
  let firstCam = cands[0].i;
  const points = new Map<number, Vec3>();
  const excluded = new Set<string>(); // `${view}:${id}`
  const okObs = (vi: number, id: number) => obsMaps[vi].has(id) && !excluded.has(`${vi}:${id}`);

  const breaks = new Set(opt.chainBreaks);
  const linked = (i: number) => i > 0 && i < opt.ledCount && !breaks.has(i); // wire between i-1 and i
  // Wire length of link i (between LED i-1 and i). Per-link lengths come from controller segments
  // (LEDs with different spacing chained together); otherwise the global pitch; otherwise 1 (relative).
  const isLen = (v: number | null | undefined): v is number => v != null && isFinite(v) && v > 0;
  const knownLens = (opt.linkLengthM ?? []).filter(isLen);
  const fallbackLen = opt.pitchM ?? (knownLens.length ? median(knownLens) : 1);
  const linkLen = (i: number) => (isLen(opt.linkLengthM?.[i]) ? opt.linkLengthM![i]! : fallbackLen);
  const linkMetric = (i: number) => isLen(opt.linkLengthM?.[i]) || !!opt.pitchM;
  const cumWire = new Float64Array(Math.max(1, opt.ledCount));
  for (let i = 1; i < opt.ledCount; i++) cumWire[i] = cumWire[i - 1] + linkLen(i);
  const wire = (a: number, b: number) => Math.abs(cumWire[b] - cumWire[a]);
  /** Nearest LED on each side along the same wire (within maxGap) for which `has` is true. */
  const chainNeighbors = (id: number, has: (j: number) => boolean, maxGap = 25): number[] => {
    const out: number[] = [];
    for (let j = id - 1; j >= 0 && id - j <= maxGap && linked(j + 1); j--) if (has(j)) { out.push(j); break; }
    for (let j = id + 1; j < opt.ledCount && j - id <= maxGap && linked(j); j++) if (has(j)) { out.push(j); break; }
    return out;
  };
  /**
   * Wire-length test: LEDs i and j can be at most the wire length between them apart.
   * `step` = allowed distance per unit of wire length (in the current coordinate units).
   * Returns max over neighbors of dist / allowed (> 1 = physically impossible), or 0 if there are no neighbors.
   * A point only counts as violating if it is too far from *every* neighbor, so one bad neighbor can't condemn it.
   */
  const chainViolation = (id: number, P: Vec3, pos: Map<number, Vec3>, step: number, skip?: number): number => {
    const nb = chainNeighbors(id, (j) => j !== skip && pos.has(j));
    if (!nb.length) return 0;
    return Math.min(...nb.map((j) => norm3(sub3(P, pos.get(j)!)) / (wire(j, id) * step)));
  };

  const registered = () => poses.map((p, i) => (p ? i : -1)).filter((i) => i >= 0);

  const triangulateNew = (minAngle = 2) => {
    const reg = registered();
    const cand = new Set<number>();
    for (const vi of reg) for (const id of obsMaps[vi].keys()) if (!points.has(id)) cand.add(id);
    let added = 0;
    for (const id of cand) {
      const vis = reg.filter((vi) => okObs(vi, id));
      if (vis.length < 2) continue;
      const fit = (set: number[]) => {
        const X = triangulate(set.map((vi) => ({ pose: poses[vi]!, x: norm(vi, id) })));
        if (!X || set.some((vi) => depth(poses[vi]!, X) <= 0)) return null;
        if (triangulationAngle(set.map((vi) => cameraCenter(poses[vi]!)), X) < minAngle) return null;
        return X;
      };
      const errOf = (vi: number, X: Vec3) => {
        const [u, v, z] = project(K, poses[vi]!, X);
        const o = obsMaps[vi].get(id)!;
        return z > 0 ? Math.hypot(u - o[0], v - o[1]) : Infinity;
      };
      let X = fit(vis);
      if (!X || median(vis.map((vi) => errOf(vi, X!))) > 6 * px) {
        // One or two bad observations (a mis-decoded ID, a reflection) spoil the joint fit:
        // find the largest set of views that agree, starting from each pair.
        X = null;
        let bestSet: number[] = [];
        for (let a = 0; a < vis.length; a++)
          for (let b = a + 1; b < vis.length; b++) {
            const Y = fit([vis[a], vis[b]]);
            if (!Y) continue;
            const set = vis.filter((vi) => errOf(vi, Y) < 4 * px);
            if (set.length > bestSet.length) bestSet = set;
          }
        if (bestSet.length < 2 || (vis.length >= 4 && bestSet.length < 3)) continue;
        X = fit(bestSet);
        if (!X || median(bestSet.map((vi) => errOf(vi, X!))) > 4 * px) continue;
        for (const vi of vis) if (!bestSet.includes(vi)) excluded.add(`${vi}:${id}`);
      }
      points.set(id, X);
      added++;
    }
    return added;
  };

  let lastRms = NaN;
  const runBA = (iters: number) => {
    const reg = registered();
    const camOf = new Map(reg.map((vi, k) => [vi, k]));
    const ids = [...points.keys()];
    const ptOf = new Map(ids.map((id, k) => [id, k]));
    const obs: BAObs[] = [];
    for (const vi of reg)
      for (const [id, p] of obsMaps[vi]) {
        if (!points.has(id) || excluded.has(`${vi}:${id}`)) continue;
        obs.push({ cam: camOf.get(vi)!, pt: ptOf.get(id)!, u: p[0], v: p[1] });
      }
    const prob = {
      K: { ...K },
      poses: reg.map((vi) => poses[vi]!),
      fixedCams: new Set([camOf.get(firstCam)!]),
      points: ids.map((id) => points.get(id)!),
      obs,
      optimizeF: reg.length >= 3,
      optimizeK1: reg.length >= 5,
      huberPx: 2 * px,
    };
    const r = bundleAdjust(prob, iters);
    lastRms = r.finalRms;
    if (prob.K.f > 0.2 * Math.max(W, H) && prob.K.f < 5 * Math.max(W, H) && Math.abs(prob.K.k1) < 1) {
      K.f = prob.K.f;
      K.k1 = prob.K.k1;
    }
    reg.forEach((vi, k) => (poses[vi] = prob.poses[k]));
    ids.forEach((id, k) => points.set(id, prob.points[k]));
  };

  const filterOutliers = () => {
    const reg = registered();
    const errs: number[] = [];
    const all: { vi: number; id: number; e: number }[] = [];
    for (const vi of reg)
      for (const [id, o] of obsMaps[vi]) {
        if (!points.has(id) || excluded.has(`${vi}:${id}`)) continue;
        const [u, v, z] = project(K, poses[vi]!, points.get(id)!);
        const e = z > 0 ? Math.hypot(u - o[0], v - o[1]) : 1e9;
        errs.push(e);
        all.push({ vi, id, e });
      }
    const thr = Math.max(4 * px, 3 * median(errs));
    let removed = 0;
    for (const a of all)
      if (a.e > thr) {
        excluded.add(`${a.vi}:${a.id}`);
        removed++;
      }
    for (const id of [...points.keys()]) {
      const n = reg.filter((vi) => okObs(vi, id)).length;
      if (n < 2) points.delete(id);
    }
    return removed;
  };

  /**
   * Enforce the wire-length constraint. With only 2 views, a mis-decoded observation still
   * triangulates with low reprojection error, so this is the only check that catches it.
   * Worst offender first: try dropping one observation; if no subset is consistent, drop the LED
   * (it is then interpolated along the chain).
   */
  const chainFilter = () => {
    const adj: number[] = [];
    for (const [id, p] of points) if (linked(id) && points.has(id - 1)) adj.push(norm3(sub3(p, points.get(id - 1)!)) / linkLen(id));
    if (adj.length < 10) return;
    // max distance per unit of wire: fairy strings are mostly stretched (p95 ~ pitch); allow margin for noise
    const step = 1.5 * percentile(adj, 95);
    const reg = registered();
    let fixed = 0, dropped = 0;
    for (let guard = 0; guard < points.size; guard++) {
      let worst = -1, worstScore = 1;
      for (const [id, p] of points) {
        const sc = chainViolation(id, p, points, step);
        if (sc > worstScore) { worstScore = sc; worst = id; }
      }
      if (worst < 0) break;
      const vis = reg.filter((vi) => okObs(vi, worst));
      let bestFix: { drop: number; X: Vec3; score: number } | null = null;
      if (vis.length >= 3)
        for (const drop of vis) {
          const keep = vis.filter((vi) => vi !== drop);
          const X = triangulate(keep.map((vi) => ({ pose: poses[vi]!, x: norm(vi, worst) })));
          if (!X || keep.some((vi) => depth(poses[vi]!, X) <= 0)) continue;
          const err = median(keep.map((vi) => {
            const [u, v] = project(K, poses[vi]!, X);
            const o = obsMaps[vi].get(worst)!;
            return Math.hypot(u - o[0], v - o[1]);
          }));
          const sc = chainViolation(worst, X, points, step, worst);
          if (err <= 4 * px && sc <= 1 && (!bestFix || sc < bestFix.score)) bestFix = { drop, X, score: sc };
        }
      if (bestFix) {
        excluded.add(`${bestFix.drop}:${worst}`);
        points.set(worst, bestFix.X);
        fixed++;
      } else {
        for (const vi of vis) excluded.add(`${vi}:${worst}`);
        points.delete(worst);
        chainRejected.push(worst);
        dropped++;
      }
    }
    if (fixed || dropped) say(`Wire-length check: re-solved ${fixed} LED(s) without a bad observation, rejected ${dropped} (${chainRejected.join(', ')}); they will be interpolated.`);
  };
  const chainRejected: number[] = [];

  // The two-view score alone can pick a pair whose reconstruction then collapses (e.g. one odd
  // close-up view), so build the start from the best few pairs and keep the largest.
  const K0 = { ...K };
  let start: { c: Cand; poses: (Pose | null)[]; points: Map<number, Vec3>; excluded: Set<string>; K: Intrinsics; rms: number } | null = null;
  for (const c of cands.slice(0, 6)) {
    poses.fill(null);
    points.clear();
    excluded.clear();
    Object.assign(K, K0);
    poses[c.i] = { R: I3(), t: [0, 0, 0] };
    poses[c.j] = c.pose;
    firstCam = c.i;
    triangulateNew(1.5);
    if (points.size < 6) continue;
    runBA(15);
    filterOutliers();
    if (!start || points.size > start.points.size)
      start = { c, poses: [...poses], points: new Map(points), excluded: new Set(excluded), K: { ...K }, rms: lastRms };
  }
  if (!start || start.points.size < 8)
    return fail('Could not find two views with enough shared LEDs and parallax. Move further between views (walk around, do not just turn).');
  poses.splice(0, poses.length, ...start.poses);
  points.clear();
  start.points.forEach((v, k) => points.set(k, v));
  excluded.clear();
  start.excluded.forEach((k) => excluded.add(k));
  Object.assign(K, start.K);
  firstCam = start.c.i;
  lastRms = start.rms;
  say(`Initial pair: views ${start.c.i + 1} & ${start.c.j + 1} (${start.c.score} well-triangulated LEDs).`);
  say(`Initial reconstruction: ${points.size} LEDs, ${lastRms.toFixed(2)} px RMS.`);

  // ------------------------------------------------ incremental registration
  const failedAt = new Map<number, number>();
  for (;;) {
    let pick = -1, pickCount = 0;
    for (let vi = 0; vi < vs.length; vi++) {
      if (poses[vi]) continue;
      if (failedAt.has(vi) && points.size < failedAt.get(vi)! * 1.2 + 5) continue;
      let c = 0;
      for (const id of obsMaps[vi].keys()) if (points.has(id)) c++;
      if (c > pickCount) {
        pickCount = c;
        pick = vi;
      }
    }
    if (pick < 0 || pickCount < 8) break;
    const ids = [...obsMaps[pick].keys()].filter((id) => points.has(id));
    const Xs = ids.map((id) => points.get(id)!);
    const xs = ids.map((id) => norm(pick, id));
    const res = pnpRansac(Xs, xs, (4 * px) / K.f, rand, 300);
    if (!res || res.inliers.length < Math.max(8, 0.3 * ids.length)) {
      failedAt.set(pick, points.size);
      say(`View ${pick + 1}: could not register yet (${res?.inliers.length ?? 0}/${ids.length} inliers).`);
      continue;
    }
    poses[pick] = res.pose;
    const added = triangulateNew();
    runBA(8);
    filterOutliers();
    say(`View ${pick + 1} registered (${res.inliers.length}/${ids.length} inliers, +${added} LEDs, ${points.size} total, ${lastRms.toFixed(2)} px).`);
  }

  triangulateNew();
  runBA(30);
  filterOutliers();
  triangulateNew();
  chainFilter();
  runBA(30);
  chainFilter();
  const reg = registered();
  say(`Final bundle adjustment: ${reg.length}/${vs.length} views, ${points.size} LEDs, ${lastRms.toFixed(2)} px RMS, f=${K.f.toFixed(0)} px, k1=${K.k1.toFixed(3)}.`);

  // ------------------------------------------------ world frame
  const pts = [...points.values()];
  const centroid = scale3(pts.reduce((a, p) => add3(a, p), [0, 0, 0] as Vec3), 1 / pts.length);
  const { up, sideways, missing } = estimateUp(reg.map((vi) => ({ R: poses[vi]!.R, upCam: vs[vi].upCam })));
  if (missing)
    say(
      `No gravity data for ${missing === reg.length ? 'any view' : `${missing} of ${reg.length} views`}: ` +
        `assuming the phone was held upright or sideways (${sideways} sideways).`,
    );
  const c0 = cameraCenter(poses[firstCam]!);
  let h = sub3(c0, centroid);
  h = sub3(h, scale3(up, dot3(h, up)));
  if (norm3(h) < 1e-9) h = Math.abs(up[0]) < 0.9 ? cross3(up, [1, 0, 0]) : cross3(up, [0, 1, 0]);
  const yAxis = scale3(normalize3(h), -1); // camera of first view sits at -Y
  const xAxis = normalize3(cross3(yAxis, up));
  const Rw = [...xAxis, ...yAxis, ...up];
  const toWorld = (p: Vec3): Vec3 => mat3Vec(Rw, sub3(p, centroid));
  const located = new Map<number, Vec3>();
  for (const [id, p] of points) located.set(id, toWorld(p));
  const zs = [...located.values()].map((p) => p[2]).sort((a, b) => a - b);
  const z0 = median(zs.slice(0, Math.max(1, Math.ceil(zs.length * 0.05))));
  for (const p of located.values()) p[2] -= z0;
  // center x/y on the bounding box middle
  const xsAll = [...located.values()].map((p) => p[0]), ysAll = [...located.values()].map((p) => p[1]);
  const mx = (Math.min(...xsAll) + Math.max(...xsAll)) / 2, my = (Math.min(...ysAll) + Math.max(...ysAll)) / 2;
  for (const p of located.values()) {
    p[0] -= mx;
    p[1] -= my;
  }

  // ------------------------------------------------ scale
  // distance / wire length for neighboring located LEDs (all links, and links with a metric length)
  const adj: number[] = [];
  const adjMetric: number[] = [];
  for (const [id, p] of located) {
    if (!linked(id)) continue;
    const q = located.get(id - 1);
    if (!q) continue;
    const r = norm3(sub3(p, q)) / linkLen(id);
    adj.push(r);
    if (linkMetric(id)) adjMetric.push(r);
  }
  let s = 1;
  let units: 'm' | 'relative' = 'relative';
  let scaleSource = 'normalized (largest dimension = 1)';
  if (adjMetric.length >= 5) {
    // strips are straight between LEDs (median = pitch); fairy wire sags (most stretched links ~ pitch)
    const ref = opt.stringType === 'strip' ? median(adjMetric) : percentile(adjMetric, 95);
    s = 1 / ref;
    units = 'm';
    const what = opt.linkLengthM?.some(isLen) ? 'segment spacing' : 'pitch';
    scaleSource = opt.stringType === 'strip' ? `strip ${what} (median spacing)` : `string ${what} (95th percentile spacing, approx.)`;
  } else {
    let ext = 0;
    for (let k = 0; k < 3; k++) {
      const v = [...located.values()].map((p) => p[k]);
      ext = Math.max(ext, Math.max(...v) - Math.min(...v));
    }
    s = 1 / (ext || 1);
  }
  for (const p of located.values()) for (let k = 0; k < 3; k++) p[k] *= s;
  const adjScaled = adj.map((d) => d * s);
  say(`Scale: ${scaleSource}.`);

  // ------------------------------------------------ chain: suspects + interpolation
  const viewCount = new Map<number, number>();
  for (const id of located.keys()) viewCount.set(id, reg.filter((vi) => okObs(vi, id)).length);
  // Final safety net in metric/normalized units. Anything still violating the wire length is
  // reported as 'suspect' but placed at its interpolated position, never at the impossible one.
  const stepLimit = 1.5 * (adjScaled.length ? percentile(adjScaled, 95) : 1);
  const status = new Map<number, LedStatus>();
  for (const [id, p] of located) status.set(id, chainViolation(id, p, located, stepLimit) > 1 ? 'suspect' : 'located');
  for (const id of chainRejected) if (!located.has(id)) status.set(id, 'suspect');
  const leds: SolvedLed[] = [];
  const good = (id: number) => located.has(id) && status.get(id) === 'located';
  for (let i = 0; i < opt.ledCount; i++) {
    if (located.has(i) && status.get(i) === 'located') {
      const p = located.get(i)!;
      leds.push({ i, x: p[0], y: p[1], z: p[2], status: 'located', views: viewCount.get(i) ?? 0 });
      continue;
    }
    // walk the chain within the segment
    let a = i - 1;
    while (a >= 0 && linked(a + 1) && !good(a)) a--;
    if (a >= 0 && !(linked(a + 1) && good(a))) a = -1;
    let b = i + 1;
    while (b < opt.ledCount && linked(b) && !good(b)) b++;
    if (b >= opt.ledCount || !linked(b) || !good(b)) b = -1;
    // verify a and b are in the same segment as i
    const sameSeg = (x: number, y: number) => {
      for (let k = Math.min(x, y) + 1; k <= Math.max(x, y); k++) if (!linked(k)) return false;
      return true;
    };
    if (a >= 0 && !sameSeg(a, i)) a = -1;
    if (b >= 0 && !sameSeg(i, b)) b = -1;
    let p: Vec3 | null = null;
    if (a >= 0 && b >= 0) {
      const t = wire(a, b) > 0 ? wire(a, i) / wire(a, b) : (i - a) / (b - a);
      const pa = located.get(a)!, pb = located.get(b)!;
      p = add3(pa, scale3(sub3(pb, pa), t));
    } else if (a >= 0) p = [...located.get(a)!] as Vec3;
    else if (b >= 0) p = [...located.get(b)!] as Vec3;
    const st: LedStatus = status.get(i) === 'suspect' ? 'suspect' : 'interpolated';
    if (p) leds.push({ i, x: p[0], y: p[1], z: p[2], status: st, views: viewCount.get(i) ?? 0 });
    else leds.push({ i, x: 0, y: 0, z: 0, status: 'missing', views: 0 });
  }

  const cameras = reg.map((vi) => {
    const P = poses[vi]!;
    const c = mat3Vec(Rw, sub3(cameraCenter(P), centroid));
    c[2] -= z0;
    c[0] -= mx;
    c[1] -= my;
    return { view: vs[vi].id, center: scale3(c, s), R: mat3Mul(P.R, mat3T(Rw)) };
  });
  const count = (st: LedStatus) => leds.filter((l) => l.status === st).length;
  const stats = {
    viewsRegistered: reg.length,
    viewsTotal: vs.length,
    located: count('located'),
    interpolated: count('interpolated'),
    missing: count('missing'),
    suspect: count('suspect'),
    rmsPx: lastRms,
    scaleSource,
  };
  say(`Located ${stats.located}, suspect ${stats.suspect}, interpolated ${stats.interpolated}, missing ${stats.missing}.`);
  return { ok: true, message: 'Solved', units, intrinsics: { ...K }, cameras, leds, stats, log };
}
