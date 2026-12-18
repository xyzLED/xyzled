import { it, expect } from 'vitest';
import { buildCodeBook } from '../src/core/coding';
import { solve } from '../src/core/sfm';
import { ContinuousScanner, defaultContinuousSettings } from '../src/core/continuous';
import { makeScene, SimWorld } from '../src/sim/world';
import { SimLink, SimCamera, SimMotion } from '../src/sim/devices';
import { project, type Pose } from '../src/core/geometry';
import { median } from '../src/core/linalg';

it('continuous scan while walking around a tree', async () => {
  const { pos, normals } = makeScene('tree', 200);
  const world = new SimWorld(pos, normals, 960, 540);
  world.jitterDeg = 0.05;
  const link = new SimLink(world, 0, [200]);
  const cam = new SimCamera(world);
  cam.orbitLapMs = 40000;
  const cb = buildCodeBook(200);
  const poses = new Map<number, Pose>();
  let correct = 0, wrong = 0, sparseViews = 0;
  const scanner = new ContinuousScanner(link, { width: cam.width, height: cam.height, now: () => cam.now(), grab: async (nb) => { const f = await cam.grab(nb); poses.set(f.t, world.pose); return f; } }, new SimMotion(world), cb, defaultContinuousSettings, {
    onStatus: (st) => console.log(JSON.stringify(st)),
    onView: (view, _f, data) => {
      const P = poses.get(data.frameT as number)!;
      if (data.sparse) sparseViews++;
      for (const o of view.obs) {
        const [u, v] = project(world.K, P, pos[o.id]);
        if (Math.hypot(u - o.u, v - o.v) < 6) correct++;
        else wrong++;
      }
    },
  });
  const views = await scanner.run(Number((globalThis as any).process?.env?.CYCLES ?? 20));
  console.log(`views ${views.length} (${sparseViews} sparse), obs correct ${correct} wrong ${wrong}`, views.map((v) => v.obs.length).join(' '));
  expect(views.length).toBeGreaterThanOrEqual(10);
  expect(wrong / (correct + wrong)).toBeLessThan(0.02);
  const res = solve(views, { ledCount: 200, chainBreaks: [], stringType: 'fairy', pitchM: null, fInit: null });
  console.log(res.log.slice(-3).join('\n'));
  expect(res.ok).toBe(true);
  expect(res.stats.located).toBeGreaterThan(170);
  void median;
}, 300000);
