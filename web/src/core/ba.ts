// Sparse bundle adjustment: Levenberg–Marquardt with Schur complement on points.
// Parameters: free camera poses (6 each), optional shared intrinsics (f, k1), 3D points.
import { Mat3, Vec3, mat3Mul, expSO3, inv3, choleskySolve } from './linalg';
import { Intrinsics, Pose, project } from './geometry';

export interface BAObs {
  cam: number;
  pt: number;
  u: number;
  v: number;
}

export interface BAProblem {
  K: Intrinsics;
  poses: Pose[];
  fixedCams: Set<number>;
  points: Vec3[];
  obs: BAObs[];
  optimizeF: boolean;
  optimizeK1: boolean;
  huberPx: number;
}

export interface BAResult {
  initialRms: number;
  finalRms: number;
  iterations: number;
}

function perturbPose(p: Pose, d: ArrayLike<number>, o: number): Pose {
  return {
    R: mat3Mul(expSO3([d[o], d[o + 1], d[o + 2]]), p.R) as Mat3,
    t: [p.t[0] + d[o + 3], p.t[1] + d[o + 4], p.t[2] + d[o + 5]],
  };
}

function residual(K: Intrinsics, p: Pose, X: ArrayLike<number>, u: number, v: number): [number, number] {
  const [pu, pv, z] = project(K, p, X);
  if (!(z > 1e-9) || !isFinite(pu) || !isFinite(pv)) return [1e4, 1e4];
  return [pu - u, pv - v];
}

export function robustCost(prob: BAProblem): { cost: number; rms: number } {
  const d = prob.huberPx;
  let c = 0,
    sq = 0;
  for (const o of prob.obs) {
    const [ru, rv] = residual(prob.K, prob.poses[o.cam], prob.points[o.pt], o.u, o.v);
    const e2 = ru * ru + rv * rv;
    sq += e2;
    const e = Math.sqrt(e2);
    c += e <= d ? e2 : 2 * d * e - d * d;
  }
  return { cost: c, rms: Math.sqrt(sq / Math.max(1, prob.obs.length)) };
}

export function bundleAdjust(prob: BAProblem, maxIters = 20, onIter?: (it: number, rms: number) => void): BAResult {
  const nCam = prob.poses.length;
  const camIdx = new Int32Array(nCam).fill(-1);
  let nc = 0;
  for (let c = 0; c < nCam; c++) if (!prob.fixedCams.has(c)) camIdx[c] = nc++;
  const gParams: ('f' | 'k1')[] = [];
  if (prob.optimizeF) gParams.push('f');
  if (prob.optimizeK1) gParams.push('k1');
  const ng = gParams.length;
  const G0 = 6 * nc;
  const D = G0 + ng;

  // observations grouped by point
  const nPt = prob.points.length;
  const byPt: BAObs[][] = Array.from({ length: nPt }, () => []);
  for (const o of prob.obs) byPt[o.pt].push(o);

  let { cost, rms } = robustCost(prob);
  const initialRms = rms;
  let lambda = 1e-3;
  let it = 0;
  const eps = 1e-6;

  for (; it < maxIters; it++) {
    const U = new Float64Array(D * D);
    const gc = new Float64Array(D);
    const Vp: Float64Array[] = [];
    const gp: Float64Array[] = [];
    // W blocks per point: list of {off, rows, data(rows×3)}
    const Wp: { off: number; rows: number; data: Float64Array }[][] = [];
    const K = prob.K;
    const hd = prob.huberPx;

    for (let p = 0; p < nPt; p++) {
      const V = new Float64Array(9);
      const g = new Float64Array(3);
      const blocks: { off: number; rows: number; data: Float64Array }[] = [];
      const gBlock = ng ? { off: G0, rows: ng, data: new Float64Array(ng * 3) } : null;
      const X = prob.points[p];
      for (const o of byPt[p]) {
        const pose = prob.poses[o.cam];
        const r0 = residual(K, pose, X, o.u, o.v);
        const e = Math.hypot(r0[0], r0[1]);
        const w = e <= hd ? 1 : hd / e;
        // point jacobian 2x3
        const Jp: number[] = new Array(6);
        for (let k = 0; k < 3; k++) {
          const Xp: Vec3 = [X[0], X[1], X[2]];
          Xp[k] += eps * Math.max(1, Math.abs(X[k]));
          const h = Xp[k] - X[k];
          const r1 = residual(K, pose, Xp, o.u, o.v);
          Jp[k] = (r1[0] - r0[0]) / h;
          Jp[3 + k] = (r1[1] - r0[1]) / h;
        }
        for (let a = 0; a < 3; a++) {
          g[a] += w * (Jp[a] * r0[0] + Jp[3 + a] * r0[1]);
          for (let b = 0; b < 3; b++) V[a * 3 + b] += w * (Jp[a] * Jp[b] + Jp[3 + a] * Jp[3 + b]);
        }
        // camera jacobian 2x6
        const ci = camIdx[o.cam];
        let Jc: number[] | null = null;
        if (ci >= 0) {
          Jc = new Array(12);
          const d = [0, 0, 0, 0, 0, 0];
          for (let k = 0; k < 6; k++) {
            d.fill(0);
            d[k] = eps;
            const r1 = residual(K, perturbPose(pose, d, 0), X, o.u, o.v);
            Jc[k] = (r1[0] - r0[0]) / eps;
            Jc[6 + k] = (r1[1] - r0[1]) / eps;
          }
        }
        // global jacobian 2xng
        let Jg: number[] | null = null;
        if (ng) {
          Jg = new Array(2 * ng);
          gParams.forEach((name, k) => {
            const h = name === 'f' ? 1e-3 * K.f : 1e-6;
            const K2 = { ...K, [name]: K[name] + h };
            const r1 = residual(K2, pose, X, o.u, o.v);
            Jg![k] = (r1[0] - r0[0]) / h;
            Jg![ng + k] = (r1[1] - r0[1]) / h;
          });
        }
        // accumulate camera/global parts
        const parts: { off: number; n: number; J: number[] }[] = [];
        if (Jc) parts.push({ off: 6 * ci, n: 6, J: Jc });
        if (Jg) parts.push({ off: G0, n: ng, J: Jg });
        for (const A of parts) {
          for (let a = 0; a < A.n; a++) {
            const ja0 = A.J[a],
              ja1 = A.J[A.n + a];
            gc[A.off + a] += w * (ja0 * r0[0] + ja1 * r0[1]);
            for (const B of parts) {
              for (let b = 0; b < B.n; b++) {
                U[(A.off + a) * D + B.off + b] += w * (ja0 * B.J[b] + ja1 * B.J[B.n + b]);
              }
            }
          }
        }
        if (Jc) {
          const data = new Float64Array(18);
          for (let a = 0; a < 6; a++)
            for (let b = 0; b < 3; b++) data[a * 3 + b] = w * (Jc[a] * Jp[b] + Jc[6 + a] * Jp[3 + b]);
          blocks.push({ off: 6 * ci, rows: 6, data });
        }
        if (Jg && gBlock) {
          for (let a = 0; a < ng; a++)
            for (let b = 0; b < 3; b++) gBlock.data[a * 3 + b] += w * (Jg[a] * Jp[b] + Jg[ng + a] * Jp[3 + b]);
        }
      }
      if (gBlock) blocks.push(gBlock);
      Vp.push(V);
      gp.push(g);
      Wp.push(blocks);
    }

    let accepted = false;
    for (let attempt = 0; attempt < 6 && !accepted; attempt++) {
      // damped Schur system
      const S = new Float64Array(U);
      for (let i = 0; i < D; i++) S[i * D + i] += lambda * Math.max(U[i * D + i], 1e-6) + 1e-9;
      const rhs = new Float64Array(D);
      for (let i = 0; i < D; i++) rhs[i] = -gc[i];
      const Vinv: (Mat3 | null)[] = [];
      for (let p = 0; p < nPt; p++) {
        const V = Vp[p].slice();
        for (let k = 0; k < 3; k++) V[k * 4] += lambda * Math.max(V[k * 4], 1e-9) + 1e-12;
        const Vi = inv3(V);
        Vinv.push(Vi);
        if (!Vi) continue;
        const blocks = Wp[p];
        // T_A = W_A * Vinv  (rows×3)
        const T = blocks.map((B) => {
          const t = new Float64Array(B.rows * 3);
          for (let a = 0; a < B.rows; a++)
            for (let b = 0; b < 3; b++)
              t[a * 3 + b] = B.data[a * 3] * Vi[b] + B.data[a * 3 + 1] * Vi[3 + b] + B.data[a * 3 + 2] * Vi[6 + b];
          return t;
        });
        const g = gp[p];
        blocks.forEach((A, ai) => {
          const TA = T[ai];
          for (let a = 0; a < A.rows; a++) {
            rhs[A.off + a] += TA[a * 3] * g[0] + TA[a * 3 + 1] * g[1] + TA[a * 3 + 2] * g[2];
            for (const B of blocks) {
              for (let b = 0; b < B.rows; b++) {
                S[(A.off + a) * D + B.off + b] -=
                  TA[a * 3] * B.data[b * 3] + TA[a * 3 + 1] * B.data[b * 3 + 1] + TA[a * 3 + 2] * B.data[b * 3 + 2];
              }
            }
          }
        });
      }
      const dc = D > 0 ? choleskySolve(S, rhs, D) : new Float64Array(0);
      if (!dc) {
        lambda *= 10;
        continue;
      }
      // back-substitute points
      const newPts: Vec3[] = prob.points.map((X, p) => {
        const Vi = Vinv[p];
        if (!Vi) return X;
        const r = [-gp[p][0], -gp[p][1], -gp[p][2]];
        for (const B of Wp[p])
          for (let a = 0; a < B.rows; a++) {
            const da = dc[B.off + a];
            r[0] -= B.data[a * 3] * da;
            r[1] -= B.data[a * 3 + 1] * da;
            r[2] -= B.data[a * 3 + 2] * da;
          }
        return [
          X[0] + Vi[0] * r[0] + Vi[1] * r[1] + Vi[2] * r[2],
          X[1] + Vi[3] * r[0] + Vi[4] * r[1] + Vi[5] * r[2],
          X[2] + Vi[6] * r[0] + Vi[7] * r[1] + Vi[8] * r[2],
        ];
      });
      const newPoses = prob.poses.map((p, c) => (camIdx[c] >= 0 ? perturbPose(p, dc, 6 * camIdx[c]) : p));
      const newK = { ...prob.K };
      gParams.forEach((name, k) => (newK[name] += dc[G0 + k]));
      const trial: BAProblem = { ...prob, K: newK, poses: newPoses, points: newPts };
      const tc = robustCost(trial);
      if (tc.cost < cost && isFinite(tc.cost)) {
        const rel = (cost - tc.cost) / cost;
        prob.K = newK;
        prob.poses = newPoses;
        prob.points = newPts;
        cost = tc.cost;
        rms = tc.rms;
        lambda = Math.max(lambda / 3, 1e-9);
        accepted = true;
        onIter?.(it, rms);
        if (rel < 1e-6) return { initialRms, finalRms: rms, iterations: it + 1 };
      } else {
        lambda *= 5;
      }
    }
    if (!accepted) break;
  }
  return { initialRms, finalRms: rms, iterations: it };
}
