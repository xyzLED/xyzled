// Synthetic scene + renderer used by tests and the in-app demo mode.
import { Vec3, Mat3, sub3, normalize3, cross3, mat3Vec, mat3Mul, expSO3, rng, dot3, add3 } from '../core/linalg';
import type { Pose, Intrinsics } from '../core/geometry';
import type { Frame } from '../core/vision';

export type SceneKind = 'tree' | 'wall' | 'helix';

/**
 * `strings` (tree only): LEDs per independent string. Each string is its own spiral
 * starting at the base, rotated evenly around the trunk. Default: one string of n.
 */
export function makeScene(kind: SceneKind, n: number, seed = 7, strings: number[] = [n]): { pos: Vec3[]; normals: Vec3[] } {
  const r = rng(seed);
  const pos: Vec3[] = [];
  const normals: Vec3[] = [];
  if (kind === 'tree') {
    const H = 1.8, R0 = 0.65;
    const turns = strings.length > 1 ? 6 : 9;
    strings.forEach((m, k) => {
      const a0 = (k / strings.length) * 2 * Math.PI;
      for (let i = 0; i < m; i++) {
        const t = m > 1 ? i / (m - 1) : 0;
        const z = 0.1 + t * H;
        const rad = R0 * (1 - t) + 0.05;
        const a = a0 + t * turns * 2 * Math.PI + (r() - 0.5) * 0.15;
        const rr = rad * (0.85 + 0.15 * r());
        pos.push([rr * Math.cos(a), rr * Math.sin(a), z + (r() - 0.5) * 0.03]);
        normals.push(normalize3([Math.cos(a), Math.sin(a), 0.35]));
      }
    });
  } else if (kind === 'wall') {
    const cols = Math.ceil(Math.sqrt(n * 1.5));
    for (let i = 0; i < n; i++) {
      const row = Math.floor(i / cols), c = i % cols;
      const x = (row % 2 ? cols - 1 - c : c) * 0.08 - (cols * 0.08) / 2;
      pos.push([x, 0.05 * Math.sin(x * 3), 0.3 + row * 0.08]);
      normals.push([0, -1, 0]);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const t = i / n;
      const a = t * 6 * 2 * Math.PI;
      pos.push([0.4 * Math.cos(a), 0.4 * Math.sin(a), 0.2 + t * 1.2]);
      normals.push(normalize3([Math.cos(a), Math.sin(a), 0]));
    }
  }
  return { pos, normals };
}

export function lookAt(C: Vec3, target: Vec3, worldUp: Vec3 = [0, 0, 1]): Pose {
  const fwd = normalize3(sub3(target, C));
  const right = normalize3(cross3(fwd, worldUp));
  const down = cross3(fwd, right);
  const R: Mat3 = [...right, ...down, ...fwd];
  const t = mat3Vec(R, C).map((v) => -v) as Vec3;
  return { R, t };
}

export class SimWorld {
  colors: Uint8Array;
  brightness = 1;
  pose: Pose;
  K: Intrinsics;
  private r: () => number;
  jitterDeg = 0.3; // per-frame random-walk rotation
  noise = 4;
  ambient = 6;
  viewIndex = 0;
  totalViews = 12;

  constructor(
    public pos: Vec3[],
    public normals: Vec3[],
    public width = 1280,
    public height = 720,
    seed = 3,
  ) {
    this.colors = new Uint8Array(pos.length * 3);
    this.K = { f: 0.78 * Math.max(width, height), cx: width / 2, cy: height / 2, k1: -0.02 };
    this.r = rng(seed);
    this.pose = this.viewPose(0);
  }

  /** Camera pose for view k on an orbit around the object at two heights. */
  viewPose(k: number): Pose {
    const n = this.totalViews;
    const a = (k / n) * 2 * Math.PI * 1.0 - Math.PI / 2 + (this.r() - 0.5) * 0.1;
    const h = k % 2 ? 1.5 : 0.7;
    const rad = 2.6 + (this.r() - 0.5) * 0.3;
    const C: Vec3 = [rad * Math.cos(a), rad * Math.sin(a), h];
    return lookAt(C, [0, 0, 0.9]);
  }

  /** Smooth walk around the object for continuous scanning: one lap per lapMs, slowly bobbing height. */
  orbitPose(tMs: number, lapMs = 60000): Pose {
    const a = (tMs / lapMs) * 2 * Math.PI - Math.PI / 2;
    const h = 1.1 + 0.4 * Math.sin((tMs / 9000) * 2 * Math.PI);
    const rad = 2.6 + 0.2 * Math.sin((tMs / 5000) * 2 * Math.PI);
    return lookAt([rad * Math.cos(a), rad * Math.sin(a), h], [0, 0, 0.9]);
  }

  nextView() {
    this.viewIndex++;
    this.pose = this.viewPose(this.viewIndex);
  }

  jitter() {
    const s = (this.jitterDeg * Math.PI) / 180;
    const w: Vec3 = [(this.r() - 0.5) * 2 * s, (this.r() - 0.5) * 2 * s, (this.r() - 0.5) * 2 * s];
    this.pose = { R: mat3Mul(expSO3(w), this.pose.R), t: mat3Vec(expSO3(w), this.pose.t) };
  }

  upInCamera(): Vec3 {
    return mat3Vec(this.pose.R, [0, 0, 1]);
  }

  render(t = 0): Frame {
    const { width: w, height: h } = this;
    const img = new Float32Array(w * h * 3);
    for (let i = 0; i < img.length; i++) img[i] = this.ambient;
    // camera center in world: C = -R^T t
    const Rt = [this.pose.R[0], this.pose.R[3], this.pose.R[6], this.pose.R[1], this.pose.R[4], this.pose.R[7], this.pose.R[2], this.pose.R[5], this.pose.R[8]];
    const center = mat3Vec(Rt, this.pose.t).map((v) => -v) as Vec3;
    for (let i = 0; i < this.pos.length; i++) {
      const X = this.pos[i];
      const view = normalize3(sub3(center, X));
      if (dot3(view, this.normals[i]) < -0.25) continue; // occluded by the object body
      const c = add3(mat3Vec(this.pose.R, X), this.pose.t);
      if (c[2] <= 0.1) continue;
      const x = c[0] / c[2], y = c[1] / c[2];
      const d = 1 + this.K.k1 * (x * x + y * y);
      const u = this.K.f * d * x + this.K.cx, v = this.K.f * d * y + this.K.cy;
      if (u < -5 || v < -5 || u > w + 5 || v > h + 5) continue;
      const sig = Math.max(0.9, 2.4 / c[2]);
      const R = Math.ceil(sig * 3);
      const col = [this.colors[i * 3], this.colors[i * 3 + 1], this.colors[i * 3 + 2]].map((q) => q * this.brightness);
      const gain = 6;
      for (let yy = Math.floor(v - R); yy <= Math.ceil(v + R); yy++) {
        if (yy < 0 || yy >= h) continue;
        for (let xx = Math.floor(u - R); xx <= Math.ceil(u + R); xx++) {
          if (xx < 0 || xx >= w) continue;
          const g = Math.exp(-((xx + 0.5 - u) ** 2 + (yy + 0.5 - v) ** 2) / (2 * sig * sig));
          const p = (yy * w + xx) * 3;
          // bloom: some cross-channel leakage so saturated cores look whitish
          const s = (col[0] + col[1] + col[2]) * 0.08;
          img[p] += gain * g * (col[0] + s);
          img[p + 1] += gain * g * (col[1] + s);
          img[p + 2] += gain * g * (col[2] + s);
        }
      }
    }
    const data = new Uint8ClampedArray(w * h * 4);
    for (let p = 0, q = 0; p < w * h; p++, q += 3) {
      data[p * 4] = img[q] + (this.r() - 0.5) * this.noise;
      data[p * 4 + 1] = img[q + 1] + (this.r() - 0.5) * this.noise;
      data[p * 4 + 2] = img[q + 2] + (this.r() - 0.5) * this.noise;
      data[p * 4 + 3] = 255;
    }
    return { data, width: w, height: h, t };
  }
}

