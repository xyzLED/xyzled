// The WebAssembly engine for the per-frame image processing (src/core/wasm/vision.c), used by vision.ts.
// loadVisionWasm() has to have finished before any image processing runs.
import type { Frame } from './vision';

interface Exports {
  memory: WebAssembly.Memory;
  init(w: number, h: number, points: number): number;
  bg_reset(): void;
  bg_add(): void;
  bg_finish(frames: number, r: number): void;
  align(maxShift: number, tracked: number, dx: number, dy: number): void;
  shifted(dx: number, dy: number): void;
  led_signal(threshold: number, useBg: number): void;
  detect_blobs(threshold: number, minArea: number, maxArea: number): number;
  measure(n: number, useBg: number): void;
  lit_energy(threshold: number, useBg: number): number;
}

const MAX_POINTS = 16384;

export class VisionEngine {
  w = 0;
  h = 0;
  private lastData: Uint8ClampedArray | null = null;
  frame!: Uint8Array;
  out!: Float32Array;
  val!: Uint8Array;
  blobs!: Float64Array;
  pts!: Float64Array;
  colors!: Float32Array;
  result!: Float64Array;
  blobCap = 0;
  ptsCap = 0;

  constructor(readonly ex: Exports) {}

  /** Make room for frames of w×h. Re-initializing discards the background. */
  size(w: number, h: number) {
    if (w === this.w && h === this.h) return;
    const t = this.ex.init(w, h, MAX_POINTS);
    if (!t) {
      this.w = this.h = 0;
      throw new Error(`Not enough memory for ${w}×${h} images`);
    }
    const b = this.ex.memory.buffer, L = new Int32Array(b, t, 9);
    this.w = w;
    this.h = h;
    this.blobCap = L[7];
    this.ptsCap = L[8];
    this.frame = new Uint8Array(b, L[0], w * h * 4);
    this.out = new Float32Array(b, L[1], w * h * 3);
    this.val = new Uint8Array(b, L[2], w * h);
    this.blobs = new Float64Array(b, L[3], this.blobCap * 4);
    this.pts = new Float64Array(b, L[4], this.ptsCap * 3);
    this.colors = new Float32Array(b, L[5], this.ptsCap * 3);
    this.result = new Float64Array(b, L[6], 4);
    this.lastData = null;
  }

  /** Put the frame into wasm memory (skipped when it's already there). */
  load(f: Frame) {
    this.size(f.width, f.height);
    if (this.lastData !== f.data) {
      this.frame.set(f.data);
      this.lastData = f.data;
    }
  }

  /** Load the frame for processing against `bg`: none, or the background this engine holds. */
  use(f: Frame, bg: Float32Array | null) {
    if (bg !== null && bg !== this.out) throw new Error('The background must come from MovingBackground');
    this.load(f);
  }
}

let engine: VisionEngine | null = null;

/** The engine; throws if loadVisionWasm() hasn't finished. */
export function vision(): VisionEngine {
  if (!engine) throw new Error('Image processing is still loading');
  return engine;
}

/** Load the engine from the wasm file's bytes or URL. */
export async function loadVisionWasm(src: BufferSource | string) {
  if (typeof WebAssembly === 'undefined') throw new Error('This browser has no WebAssembly, which the mapper needs');
  const bytes = typeof src === 'string' ? await (await fetch(src)).arrayBuffer() : src;
  const { instance } = await WebAssembly.instantiate(bytes, {});
  engine = new VisionEngine(instance.exports as unknown as Exports);
}
