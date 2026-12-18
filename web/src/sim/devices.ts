// Simulated controller + camera + motion source backed by SimWorld.
import type { LedLink, FrameSource, MotionSource } from '../core/types';
import type { Frame } from '../core/vision';
import type { Vec3 } from '../core/linalg';
import { SimWorld } from './world';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SimLink implements LedLink {
  readonly maxFrames = 16;
  strings: { pin: number; count: number; max: number }[];
  private frames: Uint8Array[] = [];
  private palette: [number, number, number][] = [
    [0, 0, 0],
    [255, 0, 0],
    [0, 255, 0],
    [0, 0, 255],
  ];
  constructor(
    private world: SimWorld,
    private latencyMs = 0,
    stringSizes?: number[],
  ) {
    const n = world.pos.length;
    const a = Math.ceil(n / 2);
    const sizes = stringSizes ?? [a, n - a];
    if (sizes.reduce((x, y) => x + y, 0) !== n) throw new Error('string sizes must sum to the LED count');
    const pins = [16, 17, 18, 19, 21, 22, 23, 25];
    this.strings = sizes.map((m, i) => ({ pin: pins[i] ?? 26 + i, count: m, max: m }));
  }
  get ledCount() {
    return this.strings.reduce((s, x) => s + x.count, 0);
  }
  private async lat() {
    if (this.latencyMs) await sleep(this.latencyMs);
  }
  async fill(r: number, g: number, b: number) {
    await this.lat();
    for (let i = 0; i < this.world.pos.length; i++) this.world.colors.set([r, g, b], i * 3);
  }
  async setPalette(c: [number, number, number][]) {
    this.palette = c.map((x) => [...x] as [number, number, number]);
  }
  async uploadFrame(i: number, packed: Uint8Array) {
    this.frames[i] = packed.slice();
  }
  async showFrame(f: number) {
    await this.lat();
    const fr = this.frames[f];
    for (let i = 0; i < this.world.pos.length; i++) {
      const sym = (fr[i >> 2] >> ((i & 3) * 2)) & 3;
      this.world.colors.set(this.palette[sym], i * 3);
    }
  }
  async setBrightness(b: number) {
    this.world.brightness = b / 255 / 0.16;
  }
  async highlight(index: number, rgb: [number, number, number]) {
    await this.lat();
    this.world.colors.fill(0);
    if (index >= 0 && index < this.world.pos.length) this.world.colors.set(rgb, index * 3);
  }
  /** Map stored by uploadMap (demo of the ESP-IDF controller flow). */
  storedMap: ({ x: number; y: number; z: number } | null)[] | null = null;
  async uploadMap(pts: ({ x: number; y: number; z: number } | null)[], _units: 'm' | 'relative', onProgress?: (f: number) => void) {
    for (let k = 1; k <= 4; k++) {
      await sleep(this.latencyMs * 4);
      onProgress?.(k / 4);
    }
    this.storedMap = pts.slice();
  }
  async endMapping() {
    await this.lat();
  }
  async configure(counts: number[]) {
    counts.forEach((c, i) => (this.strings[i].count = Math.min(c, this.strings[i].max)));
  }
  disconnect() {}
}

export class SimCamera implements FrameSource {
  private lastT = 0;
  /** >0: the camera walks around the object continuously (one lap per orbitLapMs) instead of holding still. */
  orbitLapMs = 0;
  constructor(
    private world: SimWorld,
    private realtime = false,
  ) {}
  /** Non-realtime simulation runs on its own clock (frames 33 ms apart, however long rendering takes). */
  now() {
    return this.realtime ? performance.now() : this.lastT;
  }
  get width() {
    return this.world.width;
  }
  get height() {
    return this.world.height;
  }
  async grab(notBefore: number): Promise<Frame> {
    let t = Math.max(notBefore, this.lastT + 33);
    if (this.realtime) {
      const now = performance.now();
      if (t > now) await sleep(t - now);
      t = Math.max(t, performance.now());
    }
    this.lastT = t;
    if (this.orbitLapMs) this.world.pose = this.world.orbitPose(t, this.orbitLapMs);
    this.world.jitter();
    return this.world.render(t);
  }
}

export class SimMotion implements MotionSource {
  constructor(private world: SimWorld) {}
  upInCamera(): Vec3 {
    return this.world.upInCamera();
  }
}
