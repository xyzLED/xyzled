// Re-runs the capture analysis on photos saved by the diagnostics upload, converted to raw
// RGBA files named <frame>_<W>x<H>.rgba (one folder per view). Skipped unless LEDMAP_FRAMES is set:
//   LEDMAP_FRAMES=<dir with view-01, view-02...> [LEDMAP_SESSION=<session.json>] [LEDMAP_OUT=views.json] npx vitest run test/replay-capture.test.ts --reporter=verbose
// @ts-expect-error node builtin; this project has no @types/node
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { it } from 'vitest';
import { buildCodeBook } from '../src/core/coding';
import { captureView, defaultCaptureSettings } from '../src/core/capture';
import { solve } from '../src/core/sfm';
import type { Frame } from '../src/core/vision';
import type { CapturedView, LedLink, FrameSource } from '../src/core/types';

declare const process: { env: Record<string, string | undefined> };
const dir = process.env.LEDMAP_FRAMES;

it.skipIf(!dir)('replays captures from saved photos', async () => {
  const session = process.env.LEDMAP_SESSION ? JSON.parse(readFileSync(process.env.LEDMAP_SESSION, 'utf8')) : null;
  const opts = session?.options ?? { ledCount: 200, chainBreaks: [] };
  const cb = buildCodeBook(opts.ledCount);
  const views: CapturedView[] = [];
  for (const v of (readdirSync(dir!) as string[]).filter((d) => d.startsWith('view-')).sort()) {
    const files = readdirSync(`${dir}/${v}`) as string[];
    const load = (name: string): Frame => {
      const f = files.find((x) => x.startsWith(name + '_'))!;
      const [, w, h] = /_(\d+)x(\d+)\.rgba$/.exec(f)!.map(Number);
      return { data: new Uint8ClampedArray(readFileSync(`${dir}/${v}/${f}`).buffer), width: w, height: h, t: 0 };
    };
    let state = 'background', t = 0;
    const link = {
      ledCount: opts.ledCount, maxFrames: 32, strings: [],
      fill: async (r: number, g: number, b: number) => { state = r + g + b === 0 ? 'background' : r && g && b ? 'reference' : r ? 'cal-R' : g ? 'cal-G' : 'cal-B'; },
      showFrame: async (i: number) => { state = `code-${String(i).padStart(2, '0')}`; },
      setPalette: async () => {}, uploadFrame: async () => {}, setBrightness: async () => {},
    } as unknown as LedLink;
    const cam: FrameSource = { width: 0, height: 0, grab: async (notBefore: number) => ({ ...load(state), t: (t = Math.max(t + 33, notBefore)) }) };
    const { view } = await captureView(link, cam, null, cb, defaultCaptureSettings);
    // gravity isn't in the photos; take it from the original session when available
    if (session) view.upCam = session.views[views.length]?.upCam ?? null;
    views.push(view);
    console.log(v, `blobs ${view.stats.blobs}, decoded ${view.stats.decoded} (${view.stats.corrected} corrected)`);
  }
  const res = solve(views, { ledCount: opts.ledCount, chainBreaks: opts.chainBreaks ?? [], stringType: 'fairy', pitchM: null, fInit: null });
  console.log(res.log.join('\n'));
  if (process.env.LEDMAP_OUT) writeFileSync(process.env.LEDMAP_OUT, JSON.stringify(views));
}, 300000);
