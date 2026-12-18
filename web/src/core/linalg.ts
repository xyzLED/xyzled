// Small dense linear algebra helpers. Matrices are row-major number[] / Float64Array.

export type Vec3 = [number, number, number];
export type Mat3 = number[]; // length 9, row-major

export const I3 = (): Mat3 => [1, 0, 0, 0, 1, 0, 0, 0, 1];

export function mat3Mul(a: Mat3, b: Mat3): Mat3 {
  const r = new Array(9).fill(0);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++) {
      let s = 0;
      for (let k = 0; k < 3; k++) s += a[i * 3 + k] * b[k * 3 + j];
      r[i * 3 + j] = s;
    }
  return r;
}

export function mat3T(a: Mat3): Mat3 {
  return [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]];
}

export function mat3Vec(a: Mat3, v: ArrayLike<number>): Vec3 {
  return [
    a[0] * v[0] + a[1] * v[1] + a[2] * v[2],
    a[3] * v[0] + a[4] * v[1] + a[5] * v[2],
    a[6] * v[0] + a[7] * v[1] + a[8] * v[2],
  ];
}

export function det3(a: Mat3): number {
  return (
    a[0] * (a[4] * a[8] - a[5] * a[7]) -
    a[1] * (a[3] * a[8] - a[5] * a[6]) +
    a[2] * (a[3] * a[7] - a[4] * a[6])
  );
}

export const sub3 = (a: ArrayLike<number>, b: ArrayLike<number>): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add3 = (a: ArrayLike<number>, b: ArrayLike<number>): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale3 = (a: ArrayLike<number>, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot3 = (a: ArrayLike<number>, b: ArrayLike<number>) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a: ArrayLike<number>, b: ArrayLike<number>): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const norm3 = (a: ArrayLike<number>) => Math.hypot(a[0], a[1], a[2]);
export const normalize3 = (a: ArrayLike<number>): Vec3 => {
  const n = norm3(a) || 1;
  return [a[0] / n, a[1] / n, a[2] / n];
};

export function skew(v: ArrayLike<number>): Mat3 {
  return [0, -v[2], v[1], v[2], 0, -v[0], -v[1], v[0], 0];
}

/** Rodrigues: rotation vector -> matrix */
export function expSO3(w: ArrayLike<number>): Mat3 {
  const th = Math.hypot(w[0], w[1], w[2]);
  if (th < 1e-12) {
    const K = skew(w);
    return [1 + K[0], K[1], K[2], K[3], 1 + K[4], K[5], K[6], K[7], 1 + K[8]];
  }
  const k = [w[0] / th, w[1] / th, w[2] / th];
  const K = skew(k);
  const K2 = mat3Mul(K, K);
  const s = Math.sin(th),
    c = 1 - Math.cos(th);
  const R = I3();
  for (let i = 0; i < 9; i++) R[i] += s * K[i] + c * K2[i];
  return R;
}

/** Symmetric eigen-decomposition (cyclic Jacobi). Returns eigenvalues ascending and eigenvectors as columns (row-major n×n). */
export function symEig(Ain: ArrayLike<number>, n: number): { values: number[]; vectors: Float64Array } {
  const A = Float64Array.from(Ain);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i++) V[i * n + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p * n + q] ** 2;
    if (off < 1e-30) break;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        const apq = A[p * n + q];
        if (Math.abs(apq) < 1e-300) continue;
        const app = A[p * n + p],
          aqq = A[q * n + q];
        const theta = (aqq - app) / (2 * apq);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1),
          s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = A[k * n + p],
            akq = A[k * n + q];
          A[k * n + p] = c * akp - s * akq;
          A[k * n + q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = A[p * n + k],
            aqk = A[q * n + k];
          A[p * n + k] = c * apk - s * aqk;
          A[q * n + k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k * n + p],
            vkq = V[k * n + q];
          V[k * n + p] = c * vkp - s * vkq;
          V[k * n + q] = s * vkp + c * vkq;
        }
      }
  }
  const idx = [...Array(n).keys()].sort((a, b) => A[a * n + a] - A[b * n + b]);
  const values = idx.map((i) => A[i * n + i]);
  const vectors = new Float64Array(n * n);
  idx.forEach((src, dst) => {
    for (let k = 0; k < n; k++) vectors[k * n + dst] = V[k * n + src];
  });
  return { values, vectors };
}

/** Null vector (eigenvector of smallest eigenvalue) of AᵀA for an m×n matrix A given as rows. */
export function nullVector(rows: number[][], n: number): number[] {
  const AtA = new Float64Array(n * n);
  for (const r of rows)
    for (let i = 0; i < n; i++) {
      const ri = r[i];
      if (ri === 0) continue;
      for (let j = i; j < n; j++) AtA[i * n + j] += ri * r[j];
    }
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) AtA[i * n + j] = AtA[j * n + i];
  const { vectors } = symEig(AtA, n);
  const v: number[] = [];
  for (let k = 0; k < n; k++) v.push(vectors[k * n + 0]);
  return v;
}

/** SVD of a 3×3 matrix: A = U diag(s) Vᵀ, s descending. */
export function svd3(A: Mat3): { U: Mat3; s: Vec3; V: Mat3 } {
  const AtA = mat3Mul(mat3T(A), A);
  const { values, vectors } = symEig(AtA, 3);
  // descending
  const order = [2, 1, 0];
  const V: Mat3 = new Array(9).fill(0);
  const s: Vec3 = [0, 0, 0];
  order.forEach((src, dst) => {
    for (let k = 0; k < 3; k++) V[k * 3 + dst] = vectors[k * 3 + src];
    s[dst] = Math.sqrt(Math.max(0, values[src]));
  });
  const cols: Vec3[] = [];
  for (let j = 0; j < 3; j++) {
    const v: Vec3 = [V[j], V[3 + j], V[6 + j]];
    const u = mat3Vec(A, v);
    cols.push(s[j] > 1e-12 * Math.max(1, s[0]) ? scale3(u, 1 / s[j]) : [0, 0, 0]);
  }
  // fix degenerate columns with Gram-Schmidt / cross product
  if (norm3(cols[1]) < 0.5) {
    const a = cols[0];
    const t: Vec3 = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    cols[1] = normalize3(cross3(a, t));
  }
  if (norm3(cols[2]) < 0.5) cols[2] = normalize3(cross3(cols[0], cols[1]));
  const U: Mat3 = [cols[0][0], cols[1][0], cols[2][0], cols[0][1], cols[1][1], cols[2][1], cols[0][2], cols[1][2], cols[2][2]];
  return { U, s, V };
}

/** Closest rotation matrix (det +1) to M. */
export function nearestRotation(M: Mat3): Mat3 {
  const { U, V } = svd3(M);
  let R = mat3Mul(U, mat3T(V));
  if (det3(R) < 0) {
    const U2 = U.slice();
    U2[2] = -U2[2];
    U2[5] = -U2[5];
    U2[8] = -U2[8];
    R = mat3Mul(U2, mat3T(V));
  }
  return R;
}

/** In-place Cholesky solve of dense SPD system A x = b (A n×n row-major). Returns null if not SPD. */
export function choleskySolve(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i * n + j];
      const Li = i * n,
        Lj = j * n;
      for (let k = 0; k < j; k++) s -= L[Li + k] * L[Lj + k];
      if (i === j) {
        if (s <= 0) return null;
        L[Li + i] = Math.sqrt(s);
      } else L[Li + j] = s / L[Lj + j];
    }
  }
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= L[i * n + k] * y[k];
    y[i] = s / L[i * n + i];
  }
  const x = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i];
    for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k];
    x[i] = s / L[i * n + i];
  }
  return x;
}

/** Inverse of symmetric 3×3 (returns null if singular). */
export function inv3(m: ArrayLike<number>): Mat3 | null {
  const a = m[0], b = m[1], c = m[2], d = m[3], e = m[4], f = m[5], g = m[6], h = m[7], i = m[8];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-300) return null;
  const id = 1 / det;
  return [
    A * id, -(b * i - c * h) * id, (b * f - c * e) * id,
    B * id, (a * i - c * g) * id, -(a * f - c * d) * id,
    C * id, -(a * h - b * g) * id, (a * e - b * d) * id,
  ];
}

/** Deterministic PRNG (mulberry32) */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function median(arr: number[]): number {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function percentile(arr: number[], p: number): number {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.round((p / 100) * (s.length - 1))));
  return s[idx];
}
