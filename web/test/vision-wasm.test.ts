// The WebAssembly image processing (src/core/wasm/vision.c) must give exactly the TypeScript results.
// Runs on a synthetic scene, and on saved photos too when LEDMAP_FRAMES is set (see bench-capture.test.ts).
// @ts-expect-error node builtin; this project has no @types/node
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { MovingBackground, detectBlobs, detectLeds, ledSignal, measureColors, type Frame } from '../src/core/vision';
import { litEnergy, captureView, defaultCaptureSettings } from '../src/core/capture';
import { loadVisionWasm, unloadVisionWasm } from '../src/core/visionWasm';
import { buildCodeBook } from '../src/core/coding';
import type { LedLink, FrameSource } from '../src/core/types';

declare const process: { env: Record<string, string | undefined> };
const wasmFile = new URL('../src/core/gen/vision.wasm', import.meta.url);
const wasm = existsSync(wasmFile) ? readFileSync(wasmFile) : null;
afterEach(() => unloadVisionWasm());

/** A textured scene with a grid of LEDs, shifted by (sx, sy), with LED i lit in color lit(i). */
function scene(w: number, h: number, sx: number, sy: number, lit: (i: number) => [number, number, number] | null): Frame {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = x - sx, v = y - sy, i = (y * w + x) * 4;
      const t = 40 + 30 * Math.sin(u * 0.13) * Math.cos(v * 0.07) + ((u * 7 + v * 13) & 15);
      data[i] = t;
      data[i + 1] = t * 0.9;
      data[i + 2] = t * 1.1;
      data[i + 3] = 255;
    }
  let k = 0;
  for (let gy = 20; gy < h - 20; gy += 23)
    for (let gx = 20; gx < w - 20; gx += 29, k++) {
      const c = lit(k);
      if (!c) continue;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) {
          const x = gx + dx + sx, y = gy + dy + sy;
          if (x < 0 || y < 0 || x >= w || y >= h || dx * dx + dy * dy > 5) continue;
          const i = (y * w + x) * 4;
          data[i] = c[0];
          data[i + 1] = c[1];
          data[i + 2] = c[2];
        }
    }
  return { data, width: w, height: h, t: 0 };
}

/** Everything the vision functions produce for one background and a few frames. */
function run(bgFrames: Frame[], frames: Frame[], thr: number) {
  const out: unknown[] = [];
  const bgm = new MovingBackground(bgFrames);
  for (const f of frames) {
    const bg = bgm.align(f);
    out.push([bgm.dx, bgm.dy], Array.from(bg.subarray(0, 3000)), Array.from(bg.subarray(bg.length - 3000)));
    const blobs = detectBlobs(f, bg, thr * 0.6);
    out.push(blobs);
    const leds = detectLeds(f, bg, thr);
    out.push(leds);
    out.push(Array.from(ledSignal(f, bg, thr)).reduce((a, v, i) => (a + v * (i % 97)) % 1e9, 0));
    const xs = leds.map((b) => b.x), ys = leds.map((b) => b.y);
    out.push(Array.from(measureColors(f, bg, xs, ys, xs.map((_, i) => 1.5 + (i % 5)))));
    out.push(Array.from(measureColors(f, null, xs, ys, xs.map(() => 3))));
    out.push(litEnergy(f, bg, thr), litEnergy(f, null, thr));
  }
  out.push(Array.from(bgm.shifted(5, -7).subarray(0, 3000)));
  return out;
}

it.skipIf(!wasm)('matches TypeScript on a synthetic scene', async () => {
  const w = 320, h = 240;
  const bgFrames = [scene(w, h, 0, 0, () => null), scene(w, h, 0, 0, () => null)];
  const frames = [
    scene(w, h, 2, 1, () => [200, 200, 200]),
    scene(w, h, 3, 1, (i) => (i % 3 === 0 ? [220, 30, 20] : i % 3 === 1 ? [20, 210, 40] : null)),
    scene(w, h, 3, 2, (i) => (i % 2 ? [30, 40, 230] : null)),
    scene(w, h, 17, -9, () => [250, 250, 250]), // a big jump: the local search has to fall back
  ];
  const js = run(bgFrames, frames, 40);
  expect(await loadVisionWasm(wasm!)).toBe(true);
  const wa = run(bgFrames, frames, 40);
  expect(wa).toEqual(js);
});

const dir = process.env.LEDMAP_FRAMES;
it.skipIf(!wasm || !dir)('matches TypeScript on saved photos', async () => {
  const v = `${dir}/view-01`;
  const files = readdirSync(v) as string[];
  const load = (name: string): Frame => {
    const f = files.find((x) => x.startsWith(name + '_'))!;
    const [, w, h] = /_(\d+)x(\d+)\.rgba$/.exec(f)!.map(Number);
    return { data: new Uint8ClampedArray(readFileSync(`${v}/${f}`).buffer), width: w, height: h, t: 0 };
  };
  const bg = load('background');
  const frames = ['reference', 'cal-R', 'code-00', 'code-05'].map(load);
  const js = run([bg, bg], frames, 40);
  await loadVisionWasm(wasm!);
  expect(run([bg, bg], frames, 40)).toEqual(js);

  // and a whole capture, timed
  const capture = async () => {
    let state = 'background', t = 0;
    const cache = new Map<string, Frame>();
    const link = {
      ledCount: 400, maxFrames: 32, strings: [],
      fill: async (r: number, g: number, b: number) => { state = r + g + b === 0 ? 'background' : r && g && b ? 'reference' : r ? 'cal-R' : g ? 'cal-G' : 'cal-B'; },
      showFrame: async (i: number) => { state = `code-${String(i).padStart(2, '0')}`; },
      setPalette: async () => {}, uploadFrame: async () => {}, setBrightness: async () => {},
    } as unknown as LedLink;
    const cam: FrameSource = { width: 0, height: 0, grab: async (nb: number) => { if (!cache.has(state)) cache.set(state, load(state)); return { ...cache.get(state)!, t: (t = Math.max(t + 33, nb)) }; } };
    const t0 = performance.now();
    const r = await captureView(link, cam, null, buildCodeBook(400), { ...defaultCaptureSettings, dimBrightScenes: false });
    return { ms: performance.now() - t0, obs: r.view.obs };
  };
  const a = await capture();
  unloadVisionWasm();
  const b = await capture();
  console.log(`capture analysis: wasm ${Math.round(a.ms)} ms, JavaScript ${Math.round(b.ms)} ms; ${a.obs.length} LEDs decoded`);
  expect(a.obs).toEqual(b.obs);
}, 600_000);
