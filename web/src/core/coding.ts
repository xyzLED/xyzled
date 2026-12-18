// Ternary (R/G/B) identification codes: shortened ternary Hamming code [n, n-3, 3],
// whitened with a fixed pseudo-random offset, randomly assigned to LED indices.
import { rng } from './linalg';

export interface CodeBook {
  n: number; // symbols per LED (frames)
  ledCount: number;
  /** displayed symbol (0=R,1=G,2=B) for LED i at frame t: symbols[i*n+t] */
  symbols: Uint8Array;
  /** lookup: base-3 key of displayed word -> LED index */
  lookup: Map<number, number>;
  seed: number;
}

/** Parity-check columns of the ternary Hamming code (13 columns, GF(3)^3, first nonzero = 1), identity first. */
function hammingColumns(): number[][] {
  const cols: number[][] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let a = 0; a < 3; a++)
    for (let b = 0; b < 3; b++)
      for (let c = 0; c < 3; c++) {
        const v = [a, b, c];
        const first = v.find((x) => x !== 0);
        if (first !== 1) continue;
        if (cols.some((k) => k[0] === a && k[1] === b && k[2] === c)) continue;
        cols.push(v);
      }
  return cols; // 13
}

export function codeLengthFor(ledCount: number): number {
  let n = 6;
  while (3 ** (n - 3) < ledCount + 1) n++;
  if (n > 13) throw new Error(`Too many LEDs for code (max ${3 ** 10 - 1})`);
  return n;
}

export function wordKey(word: ArrayLike<number>, n: number): number {
  let k = 0;
  for (let t = 0; t < n; t++) k = k * 3 + word[t];
  return k;
}

export function buildCodeBook(ledCount: number, seed = 1234): CodeBook {
  const n = codeLengthFor(ledCount);
  const k = n - 3;
  const cols = hammingColumns().slice(0, n);
  const total = 3 ** k;
  const rand = rng(seed);
  // choose ledCount distinct messages (skip message 0), shuffled
  const msgs = Array.from({ length: total - 1 }, (_, i) => i + 1);
  for (let i = msgs.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [msgs[i], msgs[j]] = [msgs[j], msgs[i]];
  }
  const offset = Array.from({ length: n }, () => Math.floor(rand() * 3));
  const symbols = new Uint8Array(ledCount * n);
  const lookup = new Map<number, number>();
  const word = new Array(n).fill(0);
  for (let i = 0; i < ledCount; i++) {
    let m = msgs[i];
    for (let j = 0; j < k; j++) {
      word[3 + j] = m % 3;
      m = Math.floor(m / 3);
    }
    for (let r = 0; r < 3; r++) {
      let s = 0;
      for (let j = 0; j < k; j++) s += word[3 + j] * cols[3 + j][r];
      word[r] = (3 - (s % 3)) % 3;
    }
    for (let t = 0; t < n; t++) symbols[i * n + t] = (word[t] + offset[t]) % 3;
    lookup.set(wordKey(symbols.subarray(i * n, i * n + n), n), i);
  }
  return { n, ledCount, symbols, lookup, seed };
}

/** Packed 2-bit-per-LED frame for the firmware (palette index = symbol+1: 1=R,2=G,3=B). */
export function packFrame(cb: CodeBook, t: number): Uint8Array {
  const out = new Uint8Array(Math.ceil(cb.ledCount / 4));
  for (let i = 0; i < cb.ledCount; i++) {
    const p = cb.symbols[i * cb.n + t] + 1;
    out[i >> 2] |= p << ((i & 3) * 2);
  }
  return out;
}

export function packIndices(values: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(Math.ceil(values.length / 4));
  for (let i = 0; i < values.length; i++) out[i >> 2] |= (values[i] & 3) << ((i & 3) * 2);
  return out;
}

export interface DecodeResult {
  id: number;
  corrected: boolean;
  /** sum of log-prob of chosen symbols minus best alternative at corrected position */
  score: number;
}

/**
 * Decode one blob from per-frame symbol log-probabilities (n × 3).
 * Exact match or single-symbol correction (Hamming distance 3 guarantees uniqueness).
 */
export function decodeBlob(cb: CodeBook, logp: Float64Array): DecodeResult | null {
  const n = cb.n;
  const hard = new Array(n);
  const margin = new Array(n);
  let score = 0;
  for (let t = 0; t < n; t++) {
    let b = 0;
    for (let s = 1; s < 3; s++) if (logp[t * 3 + s] > logp[t * 3 + b]) b = s;
    hard[t] = b;
    let second = -Infinity;
    for (let s = 0; s < 3; s++) if (s !== b) second = Math.max(second, logp[t * 3 + s]);
    margin[t] = logp[t * 3 + b] - second;
    score += logp[t * 3 + b];
  }
  const exact = cb.lookup.get(wordKey(hard, n));
  if (exact !== undefined) return { id: exact, corrected: false, score };
  // try single corrections, least confident positions first
  const order = [...Array(n).keys()].sort((a, b) => margin[a] - margin[b]);
  let best: DecodeResult | null = null;
  for (const t of order) {
    const orig = hard[t];
    for (let s = 0; s < 3; s++) {
      if (s === orig) continue;
      hard[t] = s;
      const id = cb.lookup.get(wordKey(hard, n));
      if (id !== undefined) {
        const sc = score - logp[t * 3 + orig] + logp[t * 3 + s];
        if (!best || sc > best.score) best = { id, corrected: true, score: sc };
      }
    }
    hard[t] = orig;
  }
  return best;
}
