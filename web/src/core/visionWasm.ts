// WebAssembly engine for the per-frame image processing (src/core/wasm/vision.c). vision.ts uses it when it has
// been loaded with loadVisionWasm(); otherwise (or for inputs it doesn't cover) the TypeScript code runs, which
// gives the same results.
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
  size(w: number, h: number): boolean {
    if (w === this.w && h === this.h) return true;
    const t = this.ex.init(w, h, MAX_POINTS);
    if (!t) {
      this.w = this.h = 0;
      return false;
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
    return true;
  }

  /** Put the frame into wasm memory (skipped when it's already there). */
  load(f: Frame): boolean {
    if (!this.size(f.width, f.height)) return false;
    if (this.lastData !== f.data) {
      this.frame.set(f.data);
      this.lastData = f.data;
    }
    return true;
  }

  /** Whether `bg` is usable here: none, or the aligned background this engine holds. */
  covers(f: Frame, bg: Float32Array | null): boolean {
    return (bg === null || bg === this.out) && this.load(f);
  }
}

let engine: VisionEngine | null = null;

/** The loaded engine, or null when the TypeScript code is in use. */
export function visionEngine(): VisionEngine | null {
  return engine;
}

/** Load the engine from the wasm file's bytes or URL. Returns false (and keeps TypeScript) if that fails. */
export async function loadVisionWasm(src: BufferSource | string): Promise<boolean> {
  try {
    if (typeof WebAssembly === 'undefined') return false;
    const bytes = typeof src === 'string' ? await (await fetch(src)).arrayBuffer() : src;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    engine = new VisionEngine(instance.exports as unknown as Exports);
    return true;
  } catch (e) {
    console.warn('vision.wasm unavailable, using JavaScript', e);
    engine = null;
    return false;
  }
}

/** Switch back to the TypeScript code (for comparisons). */
export function unloadVisionWasm() {
  engine = null;
}
