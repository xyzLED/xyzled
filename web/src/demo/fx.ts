// The firmware's effects, compiled to WebAssembly (see scripts/build-effects.mjs).
import wasmUrl from './gen/effects.wasm?url';

type Exports = {
  memory: WebAssembly.Memory;
  alloc(n: number): number;
  release(p: number): void;
  set_count(n: number): number;
  set_map(ptr: number, n: number): void;
  set_state(fx: number, sp: number, it: number, r1: number, g1: number, b1: number, r2: number, g2: number, b2: number, ax: number, ay: number, az: number): void;
  render(t: number): void;
  fx_count(): number;
  fx_name(i: number): number;
  fx_speed(i: number): number;
  fx_intensity(i: number): number;
  fx_axis(i: number): number;
  fx_colors(i: number): number;
  fx_needs_map(i: number): number;
};

export type EffectInfo = { id: number; name: string; colors: number; needsMap: boolean; speed?: string; intensity?: string; axis?: string };
export type FxState = { fx: number; speed: number; intensity: number; c1: number[]; c2: number[]; axis: number[] };

export async function loadEffects() {
  const { instance } = await WebAssembly.instantiateStreaming(fetch(wasmUrl), {});
  const wa = instance.exports as unknown as Exports;
  const cstr = (p: number) => {
    if (!p) return undefined;
    const m = new Uint8Array(wa.memory.buffer);
    let e = p;
    while (m[e]) e++;
    return new TextDecoder().decode(m.subarray(p, e));
  };
  const effects: EffectInfo[] = Array.from({ length: wa.fx_count() }, (_, i) => {
    const e: EffectInfo = { id: i, name: cstr(wa.fx_name(i)) ?? '', colors: wa.fx_colors(i), needsMap: !!wa.fx_needs_map(i) };
    const sp = cstr(wa.fx_speed(i)), it = cstr(wa.fx_intensity(i)), ax = cstr(wa.fx_axis(i));
    if (sp) e.speed = sp;
    if (it) e.intensity = it;
    if (ax) e.axis = ax;
    return e;
  });
  let px = 0, count = 0;
  return {
    effects,
    find: (name: string) => Math.max(0, effects.findIndex((e) => e.name === name)),
    /** LED positions in mm (z up); also sets the LED count. */
    setMap(pts: number[][]) {
      count = pts.length;
      px = wa.set_count(count);
      const p = wa.alloc(count * 12 || 12);
      new Float32Array(wa.memory.buffer, p, count * 3).set(pts.flat());
      wa.set_map(p, count);
      wa.release(p);
    },
    /** Colors of all LEDs at time t (ms), 3 bytes per LED. */
    render(s: FxState, t: number): Uint8Array<ArrayBuffer> {
      wa.set_state(s.fx, s.speed, s.intensity, s.c1[0], s.c1[1], s.c1[2], s.c2[0], s.c2[1], s.c2[2], s.axis[0], s.axis[1], s.axis[2]);
      wa.render(Math.round(t));
      return new Uint8Array(wa.memory.buffer, px, count * 3).slice() as Uint8Array<ArrayBuffer>;
    },
  };
}

/** A spiral on a cone in mm, like lights wound around a small tree: 1.6 m tall, 0.6 m radius. */
export function coneLayout(n: number): number[][] {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5;
  const pts: number[][] = [];
  for (let i = 0; i < n; i++) {
    const f = n > 1 ? i / (n - 1) : 0.5;
    const z = 50 + f * 1550, r = 600 * (1 - f) + 30, a = f * 11 * 2 * Math.PI;
    pts.push([r * Math.cos(a) + rnd() * 50, r * Math.sin(a) + rnd() * 50, z + rnd() * 40]);
  }
  return pts;
}
