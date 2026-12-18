import { describe, it, expect } from 'vitest';
import { buildCodeBook, decodeBlob } from '../src/core/coding';
import { solve } from '../src/core/sfm';
import { captureView, prepareController, defaultCaptureSettings } from '../src/core/capture';
import { makeScene, SimWorld } from '../src/sim/world';
import { SimLink, SimCamera, SimMotion } from '../src/sim/devices';
import { project, triangulate, normalizePoint } from '../src/core/geometry';
import { Vec3, svd3, mat3Mul, mat3T, det3, mat3Vec, sub3, norm3, median, rng } from '../src/core/linalg';
import type { CapturedView, SolveResult } from '../src/core/types';
import { linkLengthsFromSegments } from '../src/core/chain';

/** Similarity alignment (Umeyama) of A onto B; returns aligned errors. */
function alignedErrors(A: Vec3[], B: Vec3[]): number[] {
  const n = A.length;
  const ca = [0, 0, 0], cb = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { ca[k] += A[i][k] / n; cb[k] += B[i][k] / n; }
  const Sig = new Array(9).fill(0);
  let va = 0;
  for (let i = 0; i < n; i++) {
    const a = sub3(A[i], ca), b = sub3(B[i], cb);
    va += (a[0] ** 2 + a[1] ** 2 + a[2] ** 2) / n;
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) Sig[r * 3 + c] += (b[r] * a[c]) / n;
  }
  const { U, s, V } = svd3(Sig);
  const S = [1, 0, 0, 0, 1, 0, 0, 0, det3(U) * det3(V) < 0 ? -1 : 1];
  const R = mat3Mul(mat3Mul(U, S), mat3T(V));
  const scale = (s[0] * S[0] + s[1] * S[4] + s[2] * S[8]) / va;
  return A.map((a, i) => {
    const p = mat3Vec(R, sub3(a, ca)).map((v, k) => scale * v + cb[k]);
    return norm3(sub3(p, B[i]));
  });
}

function evaluate(res: SolveResult, truth: Vec3[]) {
  const loc = res.leds.filter((l) => l.status === 'located');
  const errs = alignedErrors(loc.map((l) => [l.x, l.y, l.z]), loc.map((l) => truth[l.i]));
  return { n: loc.length, med: median(errs), p95: [...errs].sort((a, b) => a - b)[Math.floor(errs.length * 0.95)] };
}

describe('coding', () => {
  it('has min distance 3 and corrects single errors', () => {
    const cb = buildCodeBook(200);
    const n = cb.n;
    let minD = 99;
    for (let i = 0; i < 200; i++)
      for (let j = i + 1; j < 200; j++) {
        let d = 0;
        for (let t = 0; t < n; t++) if (cb.symbols[i * n + t] !== cb.symbols[j * n + t]) d++;
        minD = Math.min(minD, d);
      }
    expect(minD).toBeGreaterThanOrEqual(3);
    const r = rng(1);
    for (let i = 0; i < 200; i++) {
      const lp = new Float64Array(n * 3).fill(-5);
      for (let t = 0; t < n; t++) lp[t * 3 + cb.symbols[i * n + t]] = 0;
      const bad = Math.floor(r() * n);
      lp.fill(-5, bad * 3, bad * 3 + 3);
      lp[bad * 3 + ((cb.symbols[i * n + bad] + 1) % 3)] = -0.5;
      expect(decodeBlob(cb, lp)?.id).toBe(i);
    }
  });
});

describe('sfm on synthetic observations', () => {
  it('reconstructs a tree from noisy projections', () => {
    const { pos, normals } = makeScene('tree', 400);
    const world = new SimWorld(pos, normals);
    const r = rng(9);
    const views: CapturedView[] = [];
    for (let k = 0; k < 12; k++) {
      world.viewIndex = k;
      world.pose = world.viewPose(k);
      const center = mat3Vec(mat3T(world.pose.R), world.pose.t).map((v) => -v);
      const obs = [];
      for (let i = 0; i < pos.length; i++) {
        const view = sub3(center, pos[i]);
        if (view[0] * normals[i][0] + view[1] * normals[i][1] + view[2] * normals[i][2] < -0.25 * norm3(view)) continue;
        const [u, v] = project(world.K, world.pose, pos[i]);
        if (u < 0 || v < 0 || u >= 1280 || v >= 720) continue;
        obs.push({ id: i, u: u + (r() - 0.5) * 0.8, v: v + (r() - 0.5) * 0.8, conf: 1 });
      }
      views.push({ id: `v${k}`, t: k, width: 1280, height: 720, upCam: world.upInCamera(), obs, stats: { blobs: 0, decoded: obs.length, corrected: 0, trackRate: 1, durationMs: 0 } });
    }
    const res = solve(views, { ledCount: pos.length, chainBreaks: [], stringType: 'fairy', pitchM: null, fInit: null });
    expect(res.ok).toBe(true);
    const ev = evaluate(res, pos);
    console.log('synthetic obs:', ev, res.stats, res.intrinsics);
    expect(res.stats.viewsRegistered).toBeGreaterThanOrEqual(10);
    expect(ev.n).toBeGreaterThan(350);
    expect(ev.med).toBeLessThan(0.01); // < 1 cm on a 1.8 m tree
  }, 60000);
});

/** Rotation that best maps A onto B (Umeyama, as in alignedErrors). */
function alignRotation(A: Vec3[], B: Vec3[]): number[] {
  const n = A.length, ca = [0, 0, 0], cb = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) { ca[k] += A[i][k] / n; cb[k] += B[i][k] / n; }
  const Sig = new Array(9).fill(0);
  for (let i = 0; i < n; i++) {
    const a = sub3(A[i], ca), b = sub3(B[i], cb);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) Sig[r * 3 + c] += b[r] * a[c];
  }
  const { U, V } = svd3(Sig);
  return mat3Mul(mat3Mul(U, [1, 0, 0, 0, 1, 0, 0, 0, det3(U) * det3(V) < 0 ? -1 : 1]), mat3T(V));
}

describe('up direction without gravity data', () => {
  // the phone held upright, sideways either way, or (rarely) upside down: a roll about the camera's axis
  const roll = (deg: number) => {
    const a = (deg * Math.PI) / 180, exact = deg % 90 === 0;
    const c = exact ? Math.round(Math.cos(a)) : Math.cos(a), s = exact ? Math.round(Math.sin(a)) : Math.sin(a);
    return [c, -s, 0, s, c, 0, 0, 0, 1];
  };
  // per view, in order around the object: sideways stretches add up rather than cancel, as in a real scan
  for (const [name, rolls] of [
    ['all upright', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]],
    ['upright, then sideways for half the way around', [90, 90, 90, 90, 90, 90, 0, 0, 0, 0, 0, 0]],
    ['mostly sideways, both ways', [90, 90, 90, 90, -90, -90, -90, 90, 90, 0, 0, 0]],
    ['one photo held at an angle', [35, 90, 90, 90, 0, 0, 0, 0, 0, 0, 0, 0]],
  ] as const)
    it(`levels the map: ${name}`, () => {
      const { pos, normals } = makeScene('tree', 400);
      const world = new SimWorld(pos, normals);
      const r = rng(9);
      const views: CapturedView[] = [];
      for (let k = 0; k < 12; k++) {
        const p0 = world.viewPose(k), Rz = roll(rolls[k]);
        const pose = { R: mat3Mul(Rz, p0.R), t: mat3Vec(Rz, p0.t) };
        const center = mat3Vec(mat3T(pose.R), pose.t).map((v) => -v);
        const obs = [];
        for (let i = 0; i < pos.length; i++) {
          const view = sub3(center, pos[i]);
          if (view[0] * normals[i][0] + view[1] * normals[i][1] + view[2] * normals[i][2] < -0.25 * norm3(view)) continue;
          const [u, v] = project(world.K, pose, pos[i]);
          if (u < 0 || v < 0 || u >= 1280 || v >= 720) continue;
          obs.push({ id: i, u: u + (r() - 0.5) * 0.8, v: v + (r() - 0.5) * 0.8, conf: 1 });
        }
        views.push({ id: `v${k}`, t: k, width: 1280, height: 720, upCam: null, obs, stats: { blobs: 0, decoded: obs.length, corrected: 0, trackRate: 1, durationMs: 0 } });
      }
      const res = solve(views, { ledCount: pos.length, chainBreaks: [], stringType: 'fairy', pitchM: null, fInit: null });
      expect(res.ok).toBe(true);
      const loc = res.leds.filter((l) => l.status === 'located');
      // the map's up (+z), turned into the simulation's frame, where up is +z too
      const R = alignRotation(loc.map((l) => [l.x, l.y, l.z]), loc.map((l) => pos[l.i]));
      const upInTruth = mat3Vec(R, [0, 0, 1]);
      const tiltDeg = (Math.acos(Math.min(1, upInTruth[2])) * 180) / Math.PI;
      console.log(`${name}: map tilted ${tiltDeg.toFixed(1)}°`);
      expect(tiltDeg).toBeLessThan(2);
    }, 60000);
});

describe('wire-length constraint', () => {
  it('never outputs an LED far from its chain neighbors, even with a wrong 2-view match', () => {
    const sizes = [200, 200, 200];
    const { pos, normals } = makeScene('tree', 600, 7, sizes);
    const world = new SimWorld(pos, normals);
    const r = rng(3);
    const views: CapturedView[] = [];
    for (let k = 0; k < 10; k++) {
      world.pose = world.viewPose(k);
      const center = mat3Vec(mat3T(world.pose.R), world.pose.t).map((v) => -v);
      const obs = [];
      for (let i = 0; i < pos.length; i++) {
        const view = sub3(center, pos[i]);
        if (view[0] * normals[i][0] + view[1] * normals[i][1] + view[2] * normals[i][2] < -0.25 * norm3(view)) continue;
        const [u, v] = project(world.K, world.pose, pos[i]);
        if (u < 0 || v < 0 || u >= 1280 || v >= 720) continue;
        obs.push({ id: i, u: u + (r() - 0.5) * 0.8, v: v + (r() - 0.5) * 0.8, conf: 1 });
      }
      views.push({ id: `v${k}`, t: k, width: 1280, height: 720, upCam: world.upInCamera(), obs, stats: { blobs: 0, decoded: obs.length, corrected: 0, trackRate: 1, durationMs: 0 } });
    }
    // Victims: seen in exactly 2 views, and in the second one the ID sits on a different, distant LED
    // (what a wrong single-error correction produces). Reprojection error alone cannot catch this.
    // The decoy is chosen to lie near the epipolar line, so the wrong pair triangulates cleanly.
    const poseOf = (v: CapturedView) => world.viewPose(Number(v.id.slice(1)));
    const findDecoy = (id: number) => {
      const seen = views.filter((v) => v.obs.some((o) => o.id === id));
      if (seen.length < 2) return null;
      const a = seen[0].obs.find((x) => x.id === id)!;
      let best: { seen: CapturedView[]; decoy: CapturedView['obs'][number]; err: number } | null = null;
      for (const x of seen[1].obs) {
        if (Math.abs(x.id - id) < 30) continue;
        const X = triangulate([
          { pose: poseOf(seen[0]), x: normalizePoint(world.K, a.u, a.v) },
          { pose: poseOf(seen[1]), x: normalizePoint(world.K, x.u, x.v) },
        ]);
        if (!X || norm3(sub3(X, pos[id])) < 0.3) continue;
        const [u0, v0] = project(world.K, poseOf(seen[0]), X), [u1, v1] = project(world.K, poseOf(seen[1]), X);
        const err = Math.hypot(u0 - a.u, v0 - a.v) + Math.hypot(u1 - x.u, v1 - x.v);
        if (!best || err < best.err) best = { seen, decoy: x, err };
      }
      return best;
    };
    // one victim per string, away from the string ends: the LED whose best decoy fits most cleanly
    const victims: number[] = [];
    for (const s0 of [0, 200, 400]) {
      let pick = -1, pickErr = Infinity;
      for (let id = s0 + 20; id < s0 + 180; id += 3) {
        const d = findDecoy(id);
        if (d && d.err < pickErr) { pickErr = d.err; pick = id; }
      }
      expect(pickErr).toBeLessThan(5); // summed over both views: passes the reprojection filters
      const d = findDecoy(pick)!;
      for (const v of d.seen.slice(2)) v.obs = v.obs.filter((o) => o.id !== pick);
      const o = d.seen[1].obs.find((x) => x.id === pick)!;
      d.seen[1].obs = d.seen[1].obs.filter((x) => x !== d.decoy);
      o.u = d.decoy.u;
      o.v = d.decoy.v;
      victims.push(pick);
    }
    const res = solve(views, { ledCount: 600, chainBreaks: [200, 400], stringType: 'fairy', pitchM: null, fInit: null });
    expect(res.ok).toBe(true);
    const L = res.leds;
    const d = (a: number, b: number) => Math.hypot(L[a].x - L[b].x, L[a].y - L[b].y, L[a].z - L[b].z);
    const adj: number[] = [];
    for (let i = 1; i < 600; i++) if (i % 200 && L[i].status === 'located' && L[i - 1].status === 'located') adj.push(d(i, i - 1));
    const step = median(adj);
    for (const id of victims) {
      expect(L[id].status).not.toBe('located');
      expect(d(id, id - 1)).toBeLessThan(3 * step);
      expect(d(id, id + 1)).toBeLessThan(3 * step);
    }
    // no LED anywhere is placed physically impossibly far from both wire neighbors
    for (let i = 1; i < 599; i++) {
      if ((i + 1) % 200 === 0 || i % 200 === 0) continue;
      expect(Math.min(d(i, i - 1), d(i, i + 1))).toBeLessThan(4 * step);
    }
  }, 60000);
});

describe('segments with different spacing', () => {
  it('derives per-link wire lengths', () => {
    const L = linkLengthsFromSegments(10, [
      { start: 0, stop: 4, spacingM: 0.05, leadM: 0, maxBri: 255 },
      { start: 4, stop: 8, spacingM: 0.1, leadM: 0.3, maxBri: 255 },
    ], [8]);
    expect(L[0]).toBeNull();
    expect(L[2]).toBeCloseTo(0.05);
    expect(L[4]).toBeCloseTo(0.4); // max(0.05, 0.1) + 0.3 lead-in
    expect(L[6]).toBeCloseTo(0.1);
    expect(L[8]).toBeNull(); // chain break
    expect(L[9]).toBeNull(); // no segment
  });

  it('recovers metric scale from chained segments with different spacing', () => {
    // a strip helix: 150 LEDs at 5 cm, then 150 at 10 cm, exact spacing along the curve
    const pos: Vec3[] = [], normals: Vec3[] = [];
    const R = 0.4, rise = 0.12; // per turn
    const c = Math.hypot(R, rise / (2 * Math.PI)); // arc length per radian
    let arc = 0;
    for (let i = 0; i < 300; i++) {
      if (i > 0) arc += i < 150 ? 0.05 : 0.1;
      const a = arc / c;
      pos.push([R * Math.cos(a), R * Math.sin(a), 0.1 + (a / (2 * Math.PI)) * rise]);
      normals.push([Math.cos(a), Math.sin(a), 0.3]);
    }
    const world = new SimWorld(pos, normals);
    const r = rng(5);
    const views: CapturedView[] = [];
    for (let k = 0; k < 12; k++) {
      world.pose = world.viewPose(k);
      const center = mat3Vec(mat3T(world.pose.R), world.pose.t).map((v) => -v);
      const obs = [];
      for (let i = 0; i < pos.length; i++) {
        const view = sub3(center, pos[i]);
        if (view[0] * normals[i][0] + view[1] * normals[i][1] + view[2] * normals[i][2] < -0.25 * norm3(view)) continue;
        const [u, v] = project(world.K, world.pose, pos[i]);
        if (u < 0 || v < 0 || u >= 1280 || v >= 720) continue;
        obs.push({ id: i, u: u + (r() - 0.5) * 0.8, v: v + (r() - 0.5) * 0.8, conf: 1 });
      }
      views.push({ id: `v${k}`, t: k, width: 1280, height: 720, upCam: world.upInCamera(), obs, stats: { blobs: 0, decoded: obs.length, corrected: 0, trackRate: 1, durationMs: 0 } });
    }
    const segs = [
      { start: 0, stop: 150, spacingM: 0.05, leadM: 0, maxBri: 255 },
      { start: 150, stop: 300, spacingM: 0.1, leadM: 0, maxBri: 255 },
    ];
    const res = solve(views, { ledCount: 300, chainBreaks: [], stringType: 'strip', pitchM: null, linkLengthM: linkLengthsFromSegments(300, segs, []), fInit: null });
    expect(res.ok).toBe(true);
    expect(res.units).toBe('m');
    const L = res.leds;
    const d = (a: number, b: number) => Math.hypot(L[a].x - L[b].x, L[a].y - L[b].y, L[a].z - L[b].z);
    const truth = norm3(sub3(pos[0], pos[299]));
    expect(Math.abs(d(0, 299) / truth - 1)).toBeLessThan(0.03); // metric scale within 3%
    expect(evaluate(res, pos).med).toBeLessThan(0.01);
  }, 60000);
});

describe('end-to-end with rendered frames', () => {
  it('captures, decodes and solves a simulated tree', async () => {
    const { pos, normals } = makeScene('tree', 300);
    const world = new SimWorld(pos, normals);
    world.totalViews = 10;
    const link = new SimLink(world);
    const cam = new SimCamera(world);
    const motion = new SimMotion(world);
    const cb = buildCodeBook(link.ledCount);
    await prepareController(link, cb);
    const views: CapturedView[] = [];
    let correct = 0, wrong = 0;
    for (let k = 0; k < world.totalViews; k++) {
      // observations are positions in the reference (all-white) frame, which is the
      // first frame passed to onFrame; check them against the pose at that moment
      let refPose: typeof world.pose | null = null;
      const { view } = await captureView(link, cam, motion, cb, { ...defaultCaptureSettings, settleMs: 0 }, undefined, () => {
        refPose ??= world.pose;
      });
      views.push(view);
      for (const o of view.obs) {
        const [u, v] = project(world.K, refPose ?? world.pose, pos[o.id]);
        if (Math.hypot(u - o.u, v - o.v) < 40) correct++;
        else wrong++;
      }
      world.nextView();
    }
    console.log('decode correct/wrong', correct, wrong, views.map((v) => `${v.stats.decoded}/${v.stats.blobs}`).join(' '));
    expect(wrong / (correct + wrong)).toBeLessThan(0.02);
    const res = solve(views, { ledCount: pos.length, chainBreaks: [], stringType: 'fairy', pitchM: null, fInit: null });
    expect(res.ok).toBe(true);
    const ev = evaluate(res, pos);
    console.log('end-to-end:', ev, res.stats);
    expect(ev.med).toBeLessThan(0.02);
    expect(res.stats.located + res.stats.interpolated).toBeGreaterThan(280);
  }, 120000);

  it('handles the demo setup: 3 independent strings of 200', async () => {
    const sizes = [200, 200, 200];
    const { pos, normals } = makeScene('tree', 600, 7, sizes);
    const world = new SimWorld(pos, normals);
    world.totalViews = 12;
    const link = new SimLink(world, 0, sizes);
    expect(link.strings.map((s) => s.max)).toEqual(sizes);
    // each string starts at the base
    for (const start of [0, 200, 400]) expect(pos[start][2]).toBeLessThan(0.2);
    const cam = new SimCamera(world);
    const motion = new SimMotion(world);
    const cb = buildCodeBook(link.ledCount);
    await prepareController(link, cb);
    const views: CapturedView[] = [];
    for (let k = 0; k < world.totalViews; k++) {
      const { view } = await captureView(link, cam, motion, cb, { ...defaultCaptureSettings, settleMs: 0 });
      views.push(view);
      world.nextView();
    }
    const res = solve(views, { ledCount: 600, chainBreaks: [200, 400], stringType: 'fairy', pitchM: null, fInit: null });
    expect(res.ok).toBe(true);
    const ev = evaluate(res, pos);
    console.log('3 strings:', ev, res.stats);
    expect(ev.med).toBeLessThan(0.02);
    expect(res.stats.located + res.stats.interpolated).toBeGreaterThan(560);
  }, 180000);
});
