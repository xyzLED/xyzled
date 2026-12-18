// Home page: the firmware's effects on a cone of LEDs, drawn with additive glow.
import { loadEffects, coneLayout, type FxState } from './demo/fx';

const SHOW = [
  { name: 'Aurora' },
  { name: 'Fireworks' },
  { name: 'Rising tide', c1: [255, 140, 40], c2: [20, 0, 70] },
  { name: 'Rainbow spheres' },
  { name: 'Double helix', c1: [255, 60, 40], c2: [40, 140, 255] },
  { name: 'Meteor shower' },
];
const N = 250;

const cv = document.getElementById('cone') as HTMLCanvasElement;
const cx = cv.getContext('2d')!;
const label = document.getElementById('fx-name')!;
const fx = await loadEffects();
const pts = coneLayout(N);
fx.setMap(pts);

// normalize to a unit box around the center, z up
const lo = [0, 1, 2].map((k) => Math.min(...pts.map((p) => p[k])));
const hi = [0, 1, 2].map((k) => Math.max(...pts.map((p) => p[k])));
const c = lo.map((v, k) => (v + hi[k]) / 2), s = 1 / Math.max(...hi.map((v, k) => v - lo[k]));
const P = pts.map((p) => p.map((v, k) => (v - c[k]) * s));

let idx = 0, since = performance.now();
let state: FxState;
function pick(i: number) {
  idx = (i + SHOW.length) % SHOW.length;
  const e = SHOW[idx];
  state = { fx: fx.find(e.name), speed: 128, intensity: 128, c1: e.c1 ?? [0, 0, 0], c2: e.c2 ?? [0, 0, 0], axis: [0, 0, 1] };
  label.textContent = e.name;
  since = performance.now();
}
pick(0);
document.getElementById('fx-next')!.onclick = () => pick(idx + 1);

const view = { yaw: -0.6, pitch: 0.2, drag: null as null | { x: number; y: number }, idle: 0 };
cv.addEventListener('pointerdown', (e) => { view.drag = { x: e.clientX, y: e.clientY }; cv.setPointerCapture(e.pointerId); });
cv.addEventListener('pointermove', (e) => {
  if (!view.drag) return;
  view.yaw += (e.clientX - view.drag.x) * 0.01;
  view.pitch = Math.max(-1.2, Math.min(1.2, view.pitch + (e.clientY - view.drag.y) * 0.01));
  view.drag = { x: e.clientX, y: e.clientY };
});
const end = () => { view.drag = null; view.idle = performance.now() + 4000; };
cv.addEventListener('pointerup', end);
cv.addEventListener('pointercancel', end);

const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
let last = performance.now();
function frame(now: number) {
  const r = cv.getBoundingClientRect(), d = devicePixelRatio || 1;
  const w = Math.round(r.width * d), h = Math.round(r.height * d);
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  if (!view.drag && now > view.idle && !reduceMotion) view.yaw += (now - last) * 0.00015;
  last = now;
  if (now - since > 9000) pick(idx + 1);
  const px = fx.render(state, now);

  cx.globalCompositeOperation = 'source-over';
  cx.fillStyle = '#0a0a0b';
  cx.fillRect(0, 0, w, h);
  const cy = Math.cos(view.yaw), sy = Math.sin(view.yaw), cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
  const scale = Math.min(w, h) * 0.78, ox = w / 2, oy = h / 2;
  const proj = P.map((p, i) => {
    const x = p[0] * cy - p[1] * sy, y = p[0] * sy + p[1] * cy;
    const z = p[2] * cp - y * sp, depth = p[2] * sp + y * cp;
    const f = 2.4 / (2.4 + depth);
    return { i, x: ox + x * scale * f, y: oy - z * scale * f, depth, f };
  }).sort((a, b) => b.depth - a.depth);
  cx.globalCompositeOperation = 'lighter';
  const dot = Math.max(1.5, scale * 0.006);
  for (const q of proj) {
    const R = px[q.i * 3], G = px[q.i * 3 + 1], B = px[q.i * 3 + 2];
    if (R + G + B < 6) {
      cx.fillStyle = 'rgba(255,255,255,0.05)';
      cx.beginPath(); cx.arc(q.x, q.y, dot * q.f * 0.7, 0, 7); cx.fill();
      continue;
    }
    const glow = dot * 4.5 * q.f;
    const g = cx.createRadialGradient(q.x, q.y, 0, q.x, q.y, glow);
    g.addColorStop(0, `rgba(${R},${G},${B},0.55)`);
    g.addColorStop(1, `rgba(${R},${G},${B},0)`);
    cx.fillStyle = g;
    cx.beginPath(); cx.arc(q.x, q.y, glow, 0, 7); cx.fill();
    cx.fillStyle = `rgb(${Math.min(255, R + 60)},${Math.min(255, G + 60)},${Math.min(255, B + 60)})`;
    cx.beginPath(); cx.arc(q.x, q.y, dot * q.f, 0, 7); cx.fill();
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
