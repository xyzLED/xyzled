import type { SolveResult } from './core/types';

export type Projection = 'front' | 'top' | 'side' | 'cylinder';

export function toCSV(res: SolveResult): string {
  const lines = ['index,x,y,z,status,views'];
  for (const l of res.leds) lines.push(`${l.i},${l.x.toFixed(4)},${l.y.toFixed(4)},${l.z.toFixed(4)},${l.status},${l.views}`);
  return lines.join('\n') + '\n';
}

export function toJSON(res: SolveResult): string {
  return JSON.stringify(
    {
      format: 'xyzled-3d',
      version: 1,
      units: res.units,
      up: '+z',
      scaleSource: res.stats.scaleSource,
      intrinsics: res.intrinsics,
      leds: res.leds.map((l) => ({ i: l.i, x: +l.x.toFixed(4), y: +l.y.toFixed(4), z: +l.z.toFixed(4), status: l.status, views: l.views })),
      cameras: res.cameras,
    },
    null,
    1,
  );
}

function project2(res: SolveResult, p: Projection): [number, number][] {
  return res.leds.map((l) => {
    switch (p) {
      case 'front':
        return [l.x, -l.z];
      case 'side':
        return [l.y, -l.z];
      case 'top':
        return [l.x, l.y];
      case 'cylinder':
        return [Math.atan2(l.y, l.x), -l.z];
    }
  });
}

/** WLED ledmap.json: grid of LED indices (-1 = empty). */
export function toWledLedmap(res: SolveResult, p: Projection, maxDim = 128): { json: string; width: number; height: number; collisions: number } {
  const pts = project2(res, p);
  const valid = res.leds.map((l) => l.status !== 'missing');
  const as = pts.filter((_, i) => valid[i]).map((q) => q[0]);
  const bs = pts.filter((_, i) => valid[i]).map((q) => q[1]);
  const a0 = Math.min(...as), a1 = Math.max(...as), b0 = Math.min(...bs), b1 = Math.max(...bs);
  const aspect = (a1 - a0 || 1) / (b1 - b0 || 1);
  const n = valid.filter(Boolean).length;
  let best = { width: 1, height: 1, map: [] as number[], collisions: Infinity };
  for (let k = Math.ceil(Math.sqrt(n)); k <= maxDim; k = Math.ceil(k * 1.25) + 1) {
    const width = Math.max(1, Math.min(maxDim, Math.round(aspect >= 1 ? k : k * aspect)));
    const height = Math.max(1, Math.min(maxDim, Math.round(aspect >= 1 ? k / aspect : k)));
    const map = new Array(width * height).fill(-1);
    let collisions = 0;
    pts.forEach((q, i) => {
      if (!valid[i]) return;
      const x = Math.round(((q[0] - a0) / (a1 - a0 || 1)) * (width - 1));
      const y = Math.round(((q[1] - b0) / (b1 - b0 || 1)) * (height - 1));
      const c = y * width + x;
      if (map[c] >= 0) collisions++;
      else map[c] = i;
    });
    best = { width, height, map, collisions };
    if (collisions <= n * 0.01 || (width >= maxDim && height >= maxDim)) break;
    if (width >= maxDim || height >= maxDim) break;
  }
  return {
    json: JSON.stringify({ n: `xyzled-${p}`, width: best.width, height: best.height, map: best.map }),
    width: best.width,
    height: best.height,
    collisions: best.collisions,
  };
}

export function download(name: string, text: string, type = 'application/json') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
}
