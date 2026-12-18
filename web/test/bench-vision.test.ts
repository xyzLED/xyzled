// Times the vision steps on one saved frame. Skipped unless LEDMAP_FRAMES is set (see bench-capture.test.ts).
// @ts-expect-error node builtin; this project has no @types/node
import { readFileSync, readdirSync } from 'node:fs';
import { it } from 'vitest';
import { MovingBackground, detectBlobs, detectLeds, measureColors, nearestNeighborDist, type Frame } from '../src/core/vision';
import { litEnergy } from '../src/core/capture';

declare const process: { env: Record<string, string | undefined> };
const dir = process.env.LEDMAP_FRAMES;

it.skipIf(!dir)('times the vision steps', () => {
  const v = `${dir}/view-01`;
  const files = readdirSync(v) as string[];
  const load = (name: string): Frame => {
    const f = files.find((x) => x.startsWith(name + '_'))!;
    const [, w, h] = /_(\d+)x(\d+)\.rgba$/.exec(f)!.map(Number);
    return { data: new Uint8ClampedArray(readFileSync(`${v}/${f}`).buffer), width: w, height: h, t: 0 };
  };
  const time = (label: string, n: number, fn: () => unknown) => {
    fn();
    const t0 = performance.now();
    for (let i = 0; i < n; i++) fn();
    console.log(`${label}: ${((performance.now() - t0) / n).toFixed(1)} ms`);
  };
  const bgf = load('background'), ref = load('reference'), code = load('code-03');
  let bgm!: MovingBackground;
  time('MovingBackground (once per capture)', 3, () => (bgm = new MovingBackground([bgf, bgf])));
  time('align', 5, () => bgm.align(code));
  const bg = bgm.align(code);
  time('detectBlobs', 5, () => detectBlobs(code, bg, 24));
  const blobs = detectLeds(ref, bgm.align(ref), 40);
  const xs = blobs.map((b) => b.x), ys = blobs.map((b) => b.y), r = nearestNeighborDist(xs, ys).map((d) => Math.min(4, 0.45 * d));
  time('measureColors', 5, () => measureColors(code, bg, xs, ys, r));
  time('litEnergy', 5, () => litEnergy(code, bg, 40));
  time('detectLeds (once per capture)', 3, () => detectLeds(ref, bg, 40));
}, 600_000);
