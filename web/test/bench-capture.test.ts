// Times the capture analysis on saved photos (see replay-capture.test.ts for the format). Skipped unless
// LEDMAP_FRAMES is set. To see how a phone with Chrome's JavaScript optimizer turned off fares, run it with
// NODE_OPTIONS="--no-opt --no-maglev":
//   LEDMAP_FRAMES=<dir with view-01...> [LEDMAP_LEDS=400] npx vitest run test/bench-capture.test.ts
// @ts-expect-error node builtin; this project has no @types/node
import { readFileSync, readdirSync } from 'node:fs';
import { it } from 'vitest';
import { buildCodeBook } from '../src/core/coding';
import { captureView, defaultCaptureSettings } from '../src/core/capture';
import type { Frame } from '../src/core/vision';
import type { LedLink, FrameSource } from '../src/core/types';

declare const process: { env: Record<string, string | undefined> };
const dir = process.env.LEDMAP_FRAMES;

it.skipIf(!dir)('times the capture analysis', async () => {
  const cb = buildCodeBook(Number(process.env.LEDMAP_LEDS ?? 400));
  for (const v of (readdirSync(dir!) as string[]).filter((d) => d.startsWith('view-')).sort()) {
    const files = readdirSync(`${dir}/${v}`) as string[];
    const cache = new Map<string, Frame>();
    const load = (name: string): Frame => {
      if (!cache.has(name)) {
        const f = files.find((x) => x.startsWith(name + '_'))!;
        const [, w, h] = /_(\d+)x(\d+)\.rgba$/.exec(f)!.map(Number);
        cache.set(name, { data: new Uint8ClampedArray(readFileSync(`${dir}/${v}/${f}`).buffer), width: w, height: h, t: 0 });
      }
      return cache.get(name)!;
    };
    let state = 'background', t = 0;
    const link = {
      ledCount: cb.ledCount, maxFrames: 32, strings: [],
      fill: async (r: number, g: number, b: number) => { state = r + g + b === 0 ? 'background' : r && g && b ? 'reference' : r ? 'cal-R' : g ? 'cal-G' : 'cal-B'; },
      showFrame: async (i: number) => { state = `code-${String(i).padStart(2, '0')}`; },
      setPalette: async () => {}, uploadFrame: async () => {}, setBrightness: async () => {},
    } as unknown as LedLink;
    // frames arrive instantly, so the time measured is the analysis alone
    const cam: FrameSource = { width: 0, height: 0, now: () => t, grab: async (notBefore: number) => ({ ...load(state), t: (t = Math.max(t + 33, notBefore)) }) };
    const t0 = performance.now();
    const { view, diag } = await captureView(link, cam, null, cb, { ...defaultCaptureSettings, dimBrightScenes: false });
    const ms = performance.now() - t0;
    const b = diag.data.breakdown as { processingMs: number };
    console.log(`${v}: ${Math.round(ms)} ms total, ${b.processingMs} ms in the per-frame processing; blobs ${view.stats.blobs}, decoded ${view.stats.decoded} (${view.stats.corrected} corrected)`);
  }
}, 600_000);
