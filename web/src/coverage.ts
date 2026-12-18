// Coverage chart: the solved LEDs "unrolled" around the vertical axis (angle across, height up),
// colored by how many captured views saw each LED, with the camera positions along the top.
// Gaps in the camera row and red patches show where more views are needed.
import type { SolveResult } from './core/types';

const COLORS = { few: '#e5484d', two: '#d9a441', good: '#5bb98c', cam: '#6fa8dc', grid: '#232327', text: '#8d8d96' };

export interface CoverageSummary {
  hint: string;
}

/**
 * Draw the chart into `canvas` and return a hint naming the worst-covered region.
 * `seen` = number of captured views that identified each LED; `viewIds` = ids of the captured
 * views in capture order (to number the camera markers like the views list).
 */
export function drawCoverage(canvas: HTMLCanvasElement, res: SolveResult, seen: Map<number, number>, viewIds: string[]): CoverageSummary {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 320, H = canvas.clientHeight || 200;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const placed = res.leds.filter((l) => l.status !== 'missing');
  if (placed.length < 4) return { hint: '' };
  const med = (a: number[]) => [...a].sort((p, q) => p - q)[a.length >> 1];
  const loc = placed.filter((l) => l.status === 'located');
  const ref = loc.length >= 4 ? loc : placed;
  const cx = med(ref.map((l) => l.x)), cy = med(ref.map((l) => l.y));
  const zs = placed.map((l) => l.z);
  const z0 = Math.min(...zs), z1 = Math.max(...zs);

  // angle 0 = direction of the first captured view's camera, so the chart starts where you did
  const camOf = new Map(res.cameras.map((c) => [c.view, c]));
  const cams = viewIds.map((id, k) => ({ k: k + 1, c: camOf.get(id) })).filter((v) => v.c);
  const az = (x: number, y: number) => Math.atan2(y - cy, x - cx);
  const a0 = cams.length ? az(cams[0].c!.center[0], cams[0].c!.center[1]) : 0;
  const rel = (a: number) => {
    let d = ((a - a0) * 180) / Math.PI;
    while (d < -180) d += 360;
    while (d >= 180) d -= 360;
    return d; // -180..180, 0 = view 1
  };

  const top = 22, bottom = H - 6, left = 6, right = W - 6;
  const X = (deg: number) => left + ((deg + 180) / 360) * (right - left);
  const Y = (z: number) => bottom - ((z - z0) / (z1 - z0 || 1)) * (bottom - top);

  ctx.strokeStyle = COLORS.grid;
  ctx.lineWidth = 1;
  for (let d = -180; d <= 180; d += 45) {
    ctx.beginPath();
    ctx.moveTo(X(d), top);
    ctx.lineTo(X(d), bottom);
    ctx.stroke();
  }

  const color = (n: number) => (n >= 3 ? COLORS.good : n === 2 ? COLORS.two : COLORS.few);
  // draw well-covered first so the problem LEDs stay visible on top
  const order = [...placed].sort((a, b) => (seen.get(b.i) ?? 0) - (seen.get(a.i) ?? 0));
  for (const l of order) {
    ctx.fillStyle = color(seen.get(l.i) ?? 0);
    ctx.beginPath();
    ctx.arc(X(rel(az(l.x, l.y))), Y(l.z), 2.5, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'center';
  for (const { k, c } of cams) {
    const x = X(rel(az(c!.center[0], c!.center[1])));
    ctx.fillStyle = COLORS.cam;
    ctx.beginPath();
    ctx.moveTo(x, top - 2);
    ctx.lineTo(x - 4, top - 9);
    ctx.lineTo(x + 4, top - 9);
    ctx.closePath();
    ctx.fill();
    ctx.fillText(String(k), x, top - 11);
  }

  // worst region: 8 sectors x 3 height bands with many LEDs seen fewer than 3 times, weighted
  // up when no camera has been near that side yet
  const camAz = cams.map(({ k, c }) => ({ k, d: rel(az(c!.center[0], c!.center[1])) }));
  const gap = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
  let worst: { s: number; b: number; bad: number; tot: number; score: number } | null = null;
  for (let s = 0; s < 8; s++)
    for (let b = 0; b < 3; b++) {
      const cell = placed.filter((l) => {
        const d = rel(az(l.x, l.y)) + 180;
        const h = (l.z - z0) / (z1 - z0 || 1);
        return Math.min(7, Math.floor(d / 45)) === s && Math.min(2, Math.floor(h * 3)) === b;
      });
      const bad = cell.filter((l) => (seen.get(l.i) ?? 0) < 3).length;
      const mid = s * 45 - 180 + 22.5;
      const away = camAz.length ? Math.min(...camAz.map((c) => gap(c.d, mid))) : 90;
      const score = bad * (1 + Math.min(away, 90) / 45);
      if (cell.length >= 5 && bad / cell.length > 0.3 && (!worst || score > worst.score)) worst = { s, b, bad, tot: cell.length, score };
    }
  if (!worst) return { hint: 'Coverage looks even all the way round.' };
  const mid = worst.s * 45 - 180 + 22.5;
  // describe the place by the camera positions around it
  const near = camAz.filter((c) => gap(c.d, mid) <= 25).map((c) => c.k);
  let where: string;
  if (near.length) where = `from about where you took view ${near[0]}`;
  else {
    const cw = camAz.filter((c) => ((c.d - mid + 360) % 360) < 180).sort((p, q) => ((p.d - mid + 360) % 360) - ((q.d - mid + 360) % 360))[0];
    const ccw = camAz.filter((c) => ((mid - c.d + 360) % 360) < 180).sort((p, q) => ((mid - p.d + 360) % 360) - ((mid - q.d + 360) % 360))[0];
    where = cw && ccw && cw.k !== ccw.k ? `between where you took views ${ccw.k} and ${cw.k}` : 'from the side with no camera markers above it';
  }
  const aim = worst.b === 2 ? ', aimed at the top' : worst.b === 0 ? ', aimed low' : '';
  return { hint: `Take more views ${where}${aim}: ${worst.bad} of ${worst.tot} LEDs there are seen fewer than 3 times.` };
}
