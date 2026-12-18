// A pretend controller for the website demo: answers the controller page's /api/* requests in
// the browser and renders effects with the firmware's own effect code (compiled to WebAssembly).
// The LEDs are a spiral on a cone, like lights wound around a small tree.
import fw from './gen/fw.json';
import { loadEffects, coneLayout } from './fx';

declare global {
  interface Window {
    __demoResolve?: (handler: (url: string, init?: RequestInit) => Promise<Response>) => void;
  }
}

type State = { on: boolean; bri: number; fx: number; speed: number; intensity: number; c1: number[]; c2: number[]; axis: number[] };
type Output = { type: string; pins: number[]; count: number; order: string; [k: string]: unknown };

const fxlib = await loadEffects();
const effects = fxlib.effects;
const fxId = fxlib.find;

// ---------------------------------------------------------------- model
const started = performance.now();
let state: State = { on: true, bri: 160, fx: fxId('Aurora'), speed: 128, intensity: 128, c1: [0, 0, 0], c2: [0, 0, 0], axis: [0, 0, 1] };
const cfg = {
  hostname: 'demo-tree',
  wifi: { ssid: 'Home', pass: '', hasPass: true, apPass: '' },
  mapperUrl: new URL('../mapper/', location.href).href,
  outputs: [{ type: 'ws2812', pins: [4], pin: 4, count: 250, skip: 0, order: 'GRB', reverse: false, invert: false, white: 'accurate', cct: 127, freq: 0 }] as Output[],
  segments: [{ name: 'Tree', start: 0, stop: 250, spacingMm: 100, leadMm: 0, maxBri: 255 }],
  abl: { maxMa: 4000, ledMa: 55 },
  gamma: true,
  fps: 50,
  bootPreset: 0,
  limits: { outputs: 16, segments: 16, leds: 4096, ledsPerOutput: 2048, pins: [4, 5, 6, 7, 8, 10, 0, 1, 2, 3, 20, 21], types: fw.types },
};
const preset = (name: string, s: Partial<State>) => ({ name, state: { ...state, ...s } });
const presets: (ReturnType<typeof preset> | null)[] = [
  preset('Fireworks', { fx: fxId('Fireworks') }),
  preset('Warm sweep', { fx: fxId('Rising tide'), c1: [255, 140, 40], c2: [20, 0, 60] }),
  preset('Spheres', { fx: fxId('Rainbow spheres') }),
  null, null, null, null, null,
];
const total = () => cfg.outputs.reduce((s, o) => s + (+o.count || 0), 0);

let mapPts: number[][] = [];
function buildMap() {
  mapPts = coneLayout(total());
  fxlib.setMap(mapPts);
}
buildMap();
const render = () => fxlib.render(state, performance.now() - started);

const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : d);
function applyState(j: Record<string, unknown>) {
  if (typeof j.ps === 'number' && presets[j.ps]) state = { ...presets[j.ps]!.state };
  if (typeof j.on === 'boolean') state.on = j.on;
  else if (j.on === 't') state.on = !state.on;
  state.bri = clamp(j.bri, 0, 255, state.bri);
  state.fx = clamp(j.fx, 0, effects.length - 1, state.fx);
  state.speed = clamp(j.speed, 0, 255, state.speed);
  state.intensity = clamp(j.intensity, 0, 255, state.intensity);
  for (const k of ['c1', 'c2'] as const) {
    const c = j[k];
    if (Array.isArray(c) && c.length >= 3) state[k] = c.slice(0, 3).map((v) => clamp(v, 0, 255, 0));
  }
  const a = j.axis;
  if (Array.isArray(a) && a.length === 3) {
    const n = Math.hypot(+a[0], +a[1], +a[2]);
    if (n > 1e-6) state.axis = a.map((v) => +v / n);
  }
}

function applyConfig(j: Record<string, unknown>): string | null {
  if (typeof j.hostname === 'string') {
    if (!/^[a-z0-9-]+$/.test(j.hostname)) return 'hostname: use a-z, 0-9 and -';
    cfg.hostname = j.hostname;
  }
  if (typeof j.mapperUrl === 'string') cfg.mapperUrl = j.mapperUrl;
  if (j.wifi && typeof j.wifi === 'object') Object.assign(cfg.wifi, { ssid: (j.wifi as { ssid?: string }).ssid ?? cfg.wifi.ssid });
  if (Array.isArray(j.outputs)) {
    const outs = j.outputs as Output[];
    if (!outs.length || outs.length > 16) return 'outputs: between 1 and 16 outputs';
    for (const [i, o] of outs.entries()) {
      const t = fw.types.find((x) => x.id === o.type);
      if (!t) return `output ${i + 1}: unknown LED type`;
      if (t.kind === 'net' && !/^\d+\.\d+\.\d+\.\d+$/.test(String(o.ip ?? ''))) return `output ${i + 1}: enter the receiver's IP address`;
      o.count = clamp(o.count, 0, 2048, 0);
      o.pin = o.pins?.[0] ?? -1;
    }
    if (outs.reduce((s, o) => s + o.count, 0) > 4096) return 'outputs: too many LEDs in total (max 4096)';
    cfg.outputs = outs;
  }
  if (Array.isArray(j.segments)) cfg.segments = j.segments as typeof cfg.segments;
  if (j.abl && typeof j.abl === 'object') Object.assign(cfg.abl, j.abl);
  if (typeof j.gamma === 'boolean') cfg.gamma = j.gamma;
  cfg.fps = clamp(j.fps, 5, 120, cfg.fps);
  cfg.bootPreset = clamp(j.bootPreset, 0, 8, cfg.bootPreset);
  for (const s of cfg.segments) if (s.stop > total()) return 'segments: stop is beyond the last LED';
  if (mapPts.length !== total()) buildMap();
  return null;
}

function info() {
  const n = total();
  const lo = [0, 1, 2].map((k) => Math.min(...mapPts.map((p) => p[k])) / 1000);
  const hi = [0, 1, 2].map((k) => Math.max(...mapPts.map((p) => p[k])) / 1000);
  return {
    version: fw.version + ' (demo)', build: '', chip: 'esp32c3', cores: 1,
    uptimeS: Math.round((performance.now() - started) / 1000), freeHeap: 182000, minFreeHeap: 150000,
    leds: n, fps: cfg.fps, currentMa: state.on ? Math.round(n * (1 + (state.bri / 255) * 12)) : n, ablActive: false, ledError: '',
    wifi: { connected: true, ip: '192.168.1.42', ssid: cfg.wifi.ssid, hostname: cfg.hostname, rssi: -52, apActive: false, apSsid: '' },
    map: { loaded: n > 0, count: n, units: 'mm', min: lo, max: hi },
    mapping: { active: false, connected: false, commands: 0, bleName: '' },
  };
}

// ---------------------------------------------------------------- HTTP
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const demoOnly = (what: string) => json({ error: `${what} needs a real controller. This is a demo running in your browser.` }, 409);

async function handle(url: string, init?: RequestInit): Promise<Response> {
  const u = new URL(url, location.href);
  const path = u.pathname.replace(/^.*?\/(api|json)\//, '/$1/');
  const method = (init?.method || 'GET').toUpperCase();
  const body = () => {
    try { return JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>; } catch { return {}; }
  };
  switch (`${method} ${path}`) {
    case 'GET /api/info': return json(info());
    case 'GET /api/state':
    case 'GET /json/state': return json(state);
    case 'POST /api/state':
    case 'POST /json/state': applyState(body()); return json(state);
    case 'GET /api/effects': return json(effects);
    case 'GET /api/live': return new Response(render(), { headers: { 'Content-Type': 'application/octet-stream' } });
    case 'GET /api/config': return json(cfg);
    case 'POST /api/config': {
      const err = applyConfig(body());
      return err ? json({ error: err }, 400) : json(cfg);
    }
    case 'GET /api/presets': return json(presets);
    case 'POST /api/presets': {
      const j = body(), slot = clamp(j.slot, 0, 7, -1);
      if (slot < 0) return json({ error: 'bad slot' }, 400);
      if (j.action === 'save') presets[slot] = { name: String(j.name || 'Preset'), state: { ...state } };
      else if (j.action === 'load' && presets[slot]) state = { ...presets[slot]!.state };
      else if (j.action === 'delete') presets[slot] = null;
      return json(presets);
    }
    case 'GET /api/map':
      return new Response('index,x,y,z\n' + mapPts.map((p, i) => `${i},${(p[0] / 1000).toFixed(4)},${(p[1] / 1000).toFixed(4)},${(p[2] / 1000).toFixed(4)}`).join('\n') + '\n', {
        headers: { 'Content-Type': 'text/csv' },
      });
    case 'GET /api/scan': return json([{ ssid: 'Home', rssi: -48, open: false }, { ssid: 'Neighbor 5G', rssi: -77, open: false }, { ssid: 'Café guest', rssi: -84, open: true }]);
    case 'POST /api/mapping': return demoOnly('Mapping');
    case 'POST /api/map':
    case 'DELETE /api/map': return demoOnly('Changing the map');
    case 'POST /api/update': return demoOnly('A firmware update');
    case 'POST /api/reboot': return demoOnly('Restarting');
  }
  return json({ error: 'not found' }, 404);
}

window.__demoResolve?.(handle);

// a small "demo" link in the top bar, back to the project's home page
const bar = document.querySelector('.topbar');
if (bar) {
  const a = document.createElement('a');
  a.href = '../';
  a.textContent = 'Demo';
  a.title = 'This controller runs in your browser. Back to the home page.';
  a.style.cssText = 'font-size:12px;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:2px 10px;text-decoration:none';
  bar.insertBefore(a, bar.querySelector('#top-status'));
}
