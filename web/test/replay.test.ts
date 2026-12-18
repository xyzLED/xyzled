// Replays a saved session through the solver (skipped unless LEDMAP_SESSION is set):
//   LEDMAP_SESSION=diagnostics/<session>/session.json [NOISE=1,2,3] [FINIT=550] npx vitest run test/replay.test.ts --reporter=verbose
// @ts-expect-error node builtin; this project has no @types/node
import { readFileSync } from 'node:fs';
import { it } from 'vitest';
import { solve } from '../src/core/sfm';

declare const process: { env: Record<string, string | undefined> };
const file = process.env.LEDMAP_SESSION;
it.skipIf(!file)('replays a session', () => {
  const s = JSON.parse(readFileSync(file!, 'utf8'));
  const vs = s.views as { obs: { id: number }[] }[];
  const sets = vs.map((v) => new Set(v.obs.map((o) => o.id)));
  const rows = sets.map((a, i) => sets.map((b, j) => (i === j ? a.size : [...a].filter((x) => b.has(x)).length)).join('\t'));
  console.log('shared LEDs between views:\n' + rows.join('\n'));
  for (const noisePx of (process.env.NOISE ? process.env.NOISE.split(',').map(Number) : [undefined])) { console.log('--- noisePx', noisePx);
  const res = solve(s.views, { ...s.options, noisePx, fInit: process.env.FINIT ? Number(process.env.FINIT) : s.options.fInit }, (m) => console.log(m));
  console.log(res.ok, JSON.stringify(res.stats));
  const L = res.leds.filter((l: any) => l.status === 'located');
  const adj: number[] = [];
  for (let i = 1; i < res.leds.length; i++) {
    const a: any = res.leds[i - 1], b: any = res.leds[i];
    if (a.status === 'located' && b.status === 'located') adj.push(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z));
  }
  adj.sort((a, b) => a - b);
  const md = adj[adj.length >> 1];
  console.log(`neighbor spacing: ${adj.length} pairs, p90/median ${(adj[Math.floor(0.9 * adj.length)] / md).toFixed(2)}, max/median ${(adj[adj.length - 1] / md).toFixed(2)}`);
  if (L.length) {
    const ext = (k: 'x' | 'y' | 'z') => { const v = L.map((l: any) => l[k]).sort((a: number, b: number) => a - b); return [v[Math.floor(v.length * 0.05)], v[Math.floor(v.length * 0.95)]].map((x) => x.toFixed(2)).join('..'); };
    console.log('extent x', ext('x'), 'y', ext('y'), 'z', ext('z'));
    // radius vs height bands (tree should narrow towards the top)
    const zs = L.map((l: any) => l.z), z0 = Math.min(...zs), z1 = Math.max(...zs);
    const bands = [0, 1, 2, 3, 4].map((b) => { const sel = L.filter((l: any) => (l.z - z0) / (z1 - z0) >= b / 5 && (l.z - z0) / (z1 - z0) < (b + 1) / 5 + 1e-9); const r = sel.map((l: any) => Math.hypot(l.x, l.y)).sort((a: number, c: number) => a - c); return `${sel.length}:${(r[r.length >> 1] ?? 0).toFixed(2)}`; });
    console.log('median radius by height band (bottom->top):', bands.join(' '));
    console.log('cameras', res.cameras.map((c: any) => JSON.stringify(c.center ?? c.position ?? Object.keys(c))).join(' '));
    console.log('LED 47,48,46 (top):', [46, 47, 48].map((i) => JSON.stringify(res.leds[i])).join(' '));
  } }
}, 120000);
