// Multi-view geometry: camera model, essential matrix, pose recovery, triangulation, PnP.
import {
  Mat3, Vec3, mat3Mul, mat3T, mat3Vec, det3, svd3, nullVector, nearestRotation, expSO3,
  add3, sub3, dot3, norm3, scale3, I3, median,
} from './linalg';

export interface Intrinsics {
  f: number;
  cx: number;
  cy: number;
  k1: number;
}

export interface Pose {
  R: Mat3; // world -> camera
  t: Vec3;
}

export const cameraCenter = (p: Pose): Vec3 => scale3(mat3Vec(mat3T(p.R), p.t), -1);

export function project(K: Intrinsics, p: Pose, X: ArrayLike<number>): [number, number, number] {
  const c = add3(mat3Vec(p.R, X), p.t);
  const x = c[0] / c[2],
    y = c[1] / c[2];
  const d = 1 + K.k1 * (x * x + y * y);
  return [K.f * d * x + K.cx, K.f * d * y + K.cy, c[2]];
}

/** pixel -> undistorted normalized image coordinates */
export function normalizePoint(K: Intrinsics, u: number, v: number): [number, number] {
  const xd = (u - K.cx) / K.f,
    yd = (v - K.cy) / K.f;
  let x = xd,
    y = yd;
  for (let i = 0; i < 5; i++) {
    const d = 1 + K.k1 * (x * x + y * y);
    x = xd / d;
    y = yd / d;
  }
  return [x, y];
}

// ---------------------------------------------------------------- Essential matrix

type P2 = [number, number];

function eightPoint(a: P2[], b: P2[], idx: number[]): Mat3 {
  const rows = idx.map((i) => {
    const [x1, y1] = a[i];
    const [x2, y2] = b[i];
    return [x2 * x1, x2 * y1, x2, y2 * x1, y2 * y1, y2, x1, y1, 1];
  });
  const e = nullVector(rows, 9);
  const { U, s, V } = svd3(e);
  const m = (s[0] + s[1]) / 2;
  const D = [m, 0, 0, 0, m, 0, 0, 0, 0];
  return mat3Mul(mat3Mul(U, D), mat3T(V));
}

function sampson(E: Mat3, p1: P2, p2: P2): number {
  const x1: Vec3 = [p1[0], p1[1], 1],
    x2: Vec3 = [p2[0], p2[1], 1];
  const Ex1 = mat3Vec(E, x1);
  const Etx2 = mat3Vec(mat3T(E), x2);
  const num = dot3(x2, Ex1) ** 2;
  const den = Ex1[0] ** 2 + Ex1[1] ** 2 + Etx2[0] ** 2 + Etx2[1] ** 2;
  return num / (den || 1e-300);
}

export function essentialRansac(
  a: P2[],
  b: P2[],
  threshNorm: number,
  rand: () => number,
  iters = 300,
): { E: Mat3; inliers: number[] } | null {
  const n = a.length;
  if (n < 8) return null;
  const t2 = threshNorm * threshNorm;
  let best: number[] = [];
  for (let it = 0; it < iters; it++) {
    const sample = new Set<number>();
    while (sample.size < 8) sample.add(Math.floor(rand() * n));
    const E = eightPoint(a, b, [...sample]);
    const inl: number[] = [];
    for (let i = 0; i < n; i++) if (sampson(E, a[i], b[i]) < t2) inl.push(i);
    if (inl.length > best.length) best = inl;
  }
  if (best.length < 8) return null;
  // refine on inliers (twice)
  let E = eightPoint(a, b, best);
  for (let k = 0; k < 2; k++) {
    const inl: number[] = [];
    for (let i = 0; i < n; i++) if (sampson(E, a[i], b[i]) < t2) inl.push(i);
    if (inl.length < 8) break;
    best = inl;
    E = eightPoint(a, b, best);
  }
  return { E, inliers: best };
}

/** Linear triangulation from normalized observations. */
export function triangulate(views: { pose: Pose; x: P2 }[]): Vec3 | null {
  const rows: number[][] = [];
  for (const { pose, x } of views) {
    const R = pose.R,
      t = pose.t;
    const P = [
      [R[0], R[1], R[2], t[0]],
      [R[3], R[4], R[5], t[1]],
      [R[6], R[7], R[8], t[2]],
    ];
    rows.push(P[0].map((v, j) => x[0] * P[2][j] - v));
    rows.push(P[1].map((v, j) => x[1] * P[2][j] - v));
  }
  const X = nullVector(rows, 4);
  if (Math.abs(X[3]) < 1e-12) return null;
  return [X[0] / X[3], X[1] / X[3], X[2] / X[3]];
}

export function depth(p: Pose, X: ArrayLike<number>) {
  return p.R[6] * X[0] + p.R[7] * X[1] + p.R[8] * X[2] + p.t[2];
}

/** Max angle (deg) between rays from camera centers to X. */
export function triangulationAngle(centers: Vec3[], X: ArrayLike<number>): number {
  let best = 0;
  const dirs = centers.map((c) => {
    const d = sub3(X, c);
    return scale3(d, 1 / (norm3(d) || 1));
  });
  for (let i = 0; i < dirs.length; i++)
    for (let j = i + 1; j < dirs.length; j++) {
      const c = Math.min(1, Math.max(-1, dot3(dirs[i], dirs[j])));
      best = Math.max(best, Math.acos(c));
    }
  return (best * 180) / Math.PI;
}

export function recoverPose(E: Mat3, a: P2[], b: P2[], idx: number[]): { pose: Pose; good: number } {
  let { U, V } = svd3(E);
  if (det3(U) < 0) U = U.map((v) => -v);
  if (det3(V) < 0) V = V.map((v) => -v);
  const W = [0, -1, 0, 1, 0, 0, 0, 0, 1];
  const R1 = mat3Mul(mat3Mul(U, W), mat3T(V));
  const R2 = mat3Mul(mat3Mul(U, mat3T(W)), mat3T(V));
  const u3: Vec3 = [U[2], U[5], U[8]];
  const cands: Pose[] = [
    { R: R1, t: u3 },
    { R: R1, t: scale3(u3, -1) },
    { R: R2, t: u3 },
    { R: R2, t: scale3(u3, -1) },
  ];
  const P0: Pose = { R: I3(), t: [0, 0, 0] };
  let best = cands[0],
    bestGood = -1;
  const sub = idx.length > 200 ? idx.filter((_, k) => k % Math.ceil(idx.length / 200) === 0) : idx;
  for (const c of cands) {
    let good = 0;
    for (const i of sub) {
      const X = triangulate([
        { pose: P0, x: a[i] },
        { pose: c, x: b[i] },
      ]);
      if (X && X[2] > 0 && depth(c, X) > 0) good++;
    }
    if (good > bestGood) {
      bestGood = good;
      best = c;
    }
  }
  return { pose: best, good: bestGood };
}

// ---------------------------------------------------------------- PnP

function dltPnP(X: Vec3[], x: P2[], idx: number[]): Pose | null {
  // normalize 3D points
  const c: Vec3 = [0, 0, 0];
  for (const i of idx) for (let k = 0; k < 3; k++) c[k] += X[i][k] / idx.length;
  let s = 0;
  for (const i of idx) s += norm3(sub3(X[i], c)) / idx.length;
  if (s < 1e-12) return null;
  const rows: number[][] = [];
  for (const i of idx) {
    const Xn = scale3(sub3(X[i], c), 1 / s);
    const [u, v] = x[i];
    rows.push([Xn[0], Xn[1], Xn[2], 1, 0, 0, 0, 0, -u * Xn[0], -u * Xn[1], -u * Xn[2], -u]);
    rows.push([0, 0, 0, 0, Xn[0], Xn[1], Xn[2], 1, -v * Xn[0], -v * Xn[1], -v * Xn[2], -v]);
  }
  const p = nullVector(rows, 12);
  let M: Mat3 = [p[0], p[1], p[2], p[4], p[5], p[6], p[8], p[9], p[10]];
  let tn: Vec3 = [p[3], p[7], p[11]];
  if (det3(M) < 0) {
    M = M.map((v) => -v);
    tn = scale3(tn, -1);
  }
  const { s: sv } = svd3(M);
  const ls = (sv[0] + sv[1] + sv[2]) / 3; // = lambda * s
  if (ls < 1e-12) return null;
  const R = nearestRotation(M.map((v) => v / ls));
  const lambda = ls / s;
  const t = sub3(scale3(tn, 1 / lambda), mat3Vec(R, c));
  return { R, t };
}

function reprojErrNorm(p: Pose, X: Vec3, x: P2): number {
  const c = add3(mat3Vec(p.R, X), p.t);
  if (c[2] <= 0) return Infinity;
  return Math.hypot(c[0] / c[2] - x[0], c[1] / c[2] - x[1]);
}

export function pnpRansac(
  X: Vec3[],
  x: P2[],
  threshNorm: number,
  rand: () => number,
  iters = 200,
): { pose: Pose; inliers: number[] } | null {
  const n = X.length;
  if (n < 6) return null;
  let best: number[] = [];
  let bestPose: Pose | null = null;
  const count = (p: Pose, thr: number) => {
    const inl: number[] = [];
    for (let i = 0; i < n; i++) if (reprojErrNorm(p, X[i], x[i]) < thr) inl.push(i);
    return inl;
  };
  for (let it = 0; it < iters; it++) {
    const sample = new Set<number>();
    while (sample.size < 6) sample.add(Math.floor(rand() * n));
    let pose = dltPnP(X, x, [...sample]);
    if (!pose) continue;
    let inl = count(pose, threshNorm);
    // Local optimization: a 6-point DLT pose is very noise sensitive (narrow scenes, LEDs partly
    // hidden by branches), so polish promising hypotheses on their near-inliers before scoring.
    const loose = count(pose, 4 * threshNorm);
    if (loose.length >= 6 && loose.length > best.length) {
      for (let k = 0; k < 2; k++) {
        const set = k === 0 ? loose : count(pose, 2 * threshNorm);
        if (set.length < 6) break;
        pose = refinePoseNorm(pose, set.map((i) => X[i]), set.map((i) => x[i]), 8);
      }
      const refined = count(pose, threshNorm);
      if (refined.length > inl.length) inl = refined;
      else pose = dltPnP(X, x, [...sample])!;
    }
    if (inl.length > best.length) {
      best = inl;
      bestPose = pose;
    }
  }
  if (!bestPose || best.length < 6) return null;
  let pose = dltPnP(X, x, best) ?? bestPose;
  pose = refinePoseNorm(pose, best.map((i) => X[i]), best.map((i) => x[i]));
  const inl: number[] = [];
  for (let i = 0; i < n; i++) if (reprojErrNorm(pose, X[i], x[i]) < threshNorm) inl.push(i);
  return { pose, inliers: inl };
}

/** Gauss-Newton pose refinement on normalized reprojection error (Huber). */
export function refinePoseNorm(pose: Pose, X: Vec3[], x: P2[], iters = 10): Pose {
  let cur = pose;
  const res = (p: Pose) => {
    const r: number[] = [];
    for (let i = 0; i < X.length; i++) {
      const c = add3(mat3Vec(p.R, X[i]), p.t);
      const z = c[2] > 1e-9 ? c[2] : 1e-9;
      r.push(c[0] / z - x[i][0], c[1] / z - x[i][1]);
    }
    return r;
  };
  const apply = (p: Pose, d: number[]): Pose => ({
    R: mat3Mul(expSO3([d[0], d[1], d[2]]), p.R),
    t: [p.t[0] + d[3], p.t[1] + d[4], p.t[2] + d[5]],
  });
  for (let it = 0; it < iters; it++) {
    const r0 = res(cur);
    const absr: number[] = [];
    for (let i = 0; i < r0.length; i += 2) absr.push(Math.hypot(r0[i], r0[i + 1]));
    const delta = Math.max(1.5 * median(absr), 1e-6);
    const w = absr.map((e) => (e <= delta ? 1 : delta / e));
    const J: number[][] = [];
    const eps = 1e-6;
    for (let k = 0; k < 6; k++) {
      const d = [0, 0, 0, 0, 0, 0];
      d[k] = eps;
      const r1 = res(apply(cur, d));
      J.push(r1.map((v, i) => (v - r0[i]) / eps));
    }
    const H = new Float64Array(36),
      g = new Float64Array(6);
    for (let i = 0; i < r0.length; i++) {
      const wi = w[i >> 1];
      for (let a = 0; a < 6; a++) {
        g[a] += J[a][i] * r0[i] * wi;
        for (let b2 = 0; b2 < 6; b2++) H[a * 6 + b2] += J[a][i] * J[b2][i] * wi;
      }
    }
    for (let a = 0; a < 6; a++) H[a * 6 + a] *= 1.0001;
    const sol = solveSmall(H, g.map((v) => -v), 6);
    if (!sol) break;
    const next = apply(cur, sol);
    const c0 = r0.reduce((s, v) => s + v * v, 0);
    const c1 = res(next).reduce((s, v) => s + v * v, 0);
    if (c1 > c0) break;
    cur = next;
    if (Math.hypot(...sol) < 1e-10) break;
  }
  return cur;
}

function solveSmall(A: Float64Array, b: Float64Array, n: number): number[] | null {
  // Gaussian elimination with partial pivoting
  const M = Array.from({ length: n }, (_, i) => [...Array.from(A.subarray(i * n, i * n + n)), b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-300) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}
