import { buildCodeBook, CodeBook, packIndices } from './core/coding';
import SfmWorker from './sfm.worker.ts?worker&inline';
import { drawCoverage } from './coverage';
import { sendCaptureDiag, sendSessionFile, diagSessionId, configureDiag } from './platform/diag';
import { captureView, prepareController, defaultCaptureSettings, CaptureDebug } from './core/capture';
import { detectBlobs, Frame } from './core/vision';
import { loadVisionWasm } from './core/visionWasm';
import visionWasmUrl from './core/gen/vision.wasm?url';
import type { LedLink, FrameSource, MotionSource, CapturedView, SolveOptions, SolveResult, StringType } from './core/types';
import { BleLink } from './platform/ble';
import { CameraSource, DeviceMotionSource } from './platform/camera';
import { MapViewer } from './viewer';
import { toCSV, toJSON, toWledLedmap, download, Projection } from './export';
import { linkLengthsFromSegments } from './core/chain';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ------------------------------------------------------------------ state
const state = {
  link: null as LedLink | null,
  cam: null as FrameSource | null,
  motion: null as MotionSource | null,
  codebook: null as CodeBook | null,
  preparedKey: '',
  views: [] as CapturedView[],
  busy: false,
  auto: false,
  result: null as SolveResult | null,
  /** scale and string type from a loaded session file (live sessions get them from the controller) */
  sessionPitchM: null as number | null,
  sessionStringType: 'fairy' as StringType,
  /** background solve used only for the coverage chart */
  coverageRes: null as SolveResult | null,
  lastDebug: null as CaptureDebug | null,
};

const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem('xyzled.' + k) ?? localStorage.getItem('ledmapper.' + k); // older name
      return v == null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem('xyzled.' + k, JSON.stringify(v));
    } catch {
      /* ignore */
    }
  },
};

// Captured views are kept in local storage, so a reload (or the browser dropping the page in the background)
// doesn't lose a scan. Loaded sessions are kept the same way, with their solve options.
function saveViews() {
  try {
    if (!state.views.length) localStorage.removeItem('xyzled.views');
    else
      localStorage.setItem(
        'xyzled.views',
        JSON.stringify({ views: state.views, pitchM: state.sessionPitchM, stringType: state.sessionStringType }),
      );
    $('views-note').textContent = 'Views are kept on this phone until you clear them, also after reloading the page.';
  } catch {
    // storage full (a very long scan) or unavailable (private browsing)
    $('views-note').textContent = "These views can't be kept on this phone and would be lost on reload: use Map → … → Save.";
  }
}
function restoreViews() {
  const saved = store.get<{ views: CapturedView[]; pitchM: number | null; stringType: StringType } | null>('views', null);
  if (!saved?.views?.length) return;
  state.views = saved.views;
  state.sessionPitchM = saved.pitchM ?? null;
  state.sessionStringType = saved.stringType ?? 'fairy';
}

// ------------------------------------------------------------------ tabs
document.querySelectorAll<HTMLButtonElement>('.tab').forEach((b) =>
  b.addEventListener('click', () => showTab(b.dataset.tab!)),
);
function showTab(name: string) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', (t as HTMLElement).dataset.tab === name));
  document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + name));
}

// ------------------------------------------------------------------ sheets (slide-up panels)
function openSheet(id: string) {
  $(id).hidden = false;
  if (id === 'sheet-coverage') drawCoverageMap();
}
document.querySelectorAll<HTMLElement>('.sheet').forEach((sh) =>
  sh.querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', () => (sh.hidden = true))),
);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') document.querySelectorAll<HTMLElement>('.sheet').forEach((sh) => (sh.hidden = true));
});
$('btn-settings').addEventListener('click', () => openSheet('sheet-settings'));
$('btn-coverage').addEventListener('click', () => openSheet('sheet-coverage'));
$('btn-coverage-bar').addEventListener('click', () => openSheet('sheet-coverage'));
$('btn-more').addEventListener('click', () => openSheet('sheet-more'));
$('btn-camera-restart').addEventListener('click', () => $('btn-camera').click());
$('conn-pill').addEventListener('click', () => openConnect());
function openConnect() {
  $('connect-modal').hidden = false;
}

function setConnPill(text: string, on: boolean) {
  $('conn-pill').textContent = text;
  $('conn-pill').classList.toggle('on', on);
}

// ------------------------------------------------------------------ settings
const thr = $<HTMLInputElement>('threshold');
const settle = $<HTMLInputElement>('settle');
const fpsSym = $<HTMLSelectElement>('fps-sym');
const brightness = $<HTMLInputElement>('brightness');
const dimScenes = $<HTMLInputElement>('dim-scenes');
dimScenes.checked = store.get('dimScenes', true);
dimScenes.addEventListener('change', () => store.set('dimScenes', dimScenes.checked));
thr.value = String(store.get('threshold', defaultCaptureSettings.threshold));
settle.value = String(store.get('settle', defaultCaptureSettings.settleMs));
fpsSym.value = String(store.get('fpsSym', 2));
brightness.value = String(store.get('brightness', 40));
const syncLabels = () => {
  $('thr-val').textContent = thr.value;
  $('settle-val').textContent = settle.value;
  $('bright-val').textContent = brightness.value;
};
syncLabels();
for (const [el, key] of [[thr, 'threshold'], [settle, 'settle'], [fpsSym, 'fpsSym']] as const)
  el.addEventListener('change', () => {
    store.set(key, Number(el.value));
    syncLabels();
  });

// image processing (WebAssembly), needed before the first capture
const visionReady = loadVisionWasm(visionWasmUrl);
visionReady.catch(reportError);

// diagnostics: off by default, optional custom server address (both remembered on this device)
const diagOn = $<HTMLInputElement>('diag-on');
const diagUrl = $<HTMLInputElement>('diag-url');
diagOn.checked = store.get('diagEnabled', false);
diagUrl.value = store.get('diagUrl', '');
const applyDiag = () => configureDiag(diagOn.checked, diagUrl.value.trim());
applyDiag();
diagOn.addEventListener('change', () => {
  store.set('diagEnabled', diagOn.checked);
  applyDiag();
});
diagUrl.addEventListener('change', () => {
  store.set('diagUrl', diagUrl.value.trim());
  applyDiag();
});
thr.addEventListener('input', syncLabels);
settle.addEventListener('input', syncLabels);
brightness.addEventListener('input', syncLabels);
brightness.addEventListener('change', async () => {
  store.set('brightness', Number(brightness.value));
  await state.link?.setBrightness(Number(brightness.value)).catch(reportError);
});

function captureSettings() {
  return {
    ...defaultCaptureSettings,
    threshold: Number(thr.value),
    settleMs: Number(settle.value),
    framesPerSymbol: Number(fpsSym.value),
    dimBrightScenes: dimScenes.checked,
  };
}

function reportError(e: unknown) {
  console.error(e);
  const msg = (e as Error)?.message ?? String(e);
  $('capture-status').textContent = msg;
}

// ------------------------------------------------------------------ connect
$('btn-connect').addEventListener('click', async () => {
  try {
    $('conn-status').textContent = 'Connecting…';
    const link = await BleLink.connect();
    link.onDisconnect = () => {
      $('conn-status').textContent = 'The controller disconnected. Connect again to continue.';
      setConnPill('Disconnected', false);
      state.link = null;
      renderController();
      updateButtons();
      openConnect();
    };
    await useLink(link);
    $('conn-status').textContent = '';
    $('connect-modal').hidden = true;
    if (!state.cam) $('btn-camera').click();
  } catch (e) {
    $('conn-status').textContent = (e as Error).message ?? String(e);
  }
});

async function useLink(link: LedLink) {
  state.link = link;
  state.preparedKey = '';
  setConnPill(`${(link as { name?: string }).name ?? 'Connected'} · ${link.ledCount} LEDs`, true);
  renderController();
  await link.setBrightness(Number(brightness.value));
  await link.fill(40, 40, 40);
  updateButtons();
}

// LED setup comes from the controller (outputs and segments are set on its web page).
function renderController() {
  const link = state.link;
  $('controller-card').classList.toggle('hidden', !link?.uploadMap);
  if (!link) {
    $('controller-info').innerHTML = '<p class="muted">Not connected.</p>';
    return;
  }
  const segs = link.segments ?? [];
  const rows = link.strings.map((s, i) => `<div class="list-row"><span>Output ${i + 1}</span><span class="muted">${s.pin === 255 ? 'Network' : `GPIO ${s.pin}`} · ${s.count} LEDs</span></div>`);
  for (const g of segs)
    rows.push(
      `<div class="list-row"><span>LEDs ${g.start}–${g.stop - 1}</span><span class="muted">${g.spacingM ? (g.spacingM * 1000).toFixed(1) + ' mm apart' : 'spacing not set'}${g.leadM ? ` · ${(g.leadM * 1000).toFixed(0)} mm lead-in` : ''}</span></div>`,
    );
  $('controller-info').innerHTML =
    `<div class="list">${rows.join('')}</div>` +
    (segs.some((g) => g.spacingM) ? '' : '<p class="muted">Set the LED spacing in segments on the controller\'s LEDs page to get the map in meters.</p>');
}

function chainBreaks(): number[] {
  const out: number[] = [];
  let acc = 0;
  for (const s of state.link?.strings ?? []) {
    if (acc > 0) out.push(acc);
    acc += s.count;
  }
  return out;
}

// ------------------------------------------------------------------ camera
$('btn-camera').addEventListener('click', async () => {
  try {
    const sel = $<HTMLSelectElement>('camera-select');
    (state.cam as CameraSource | null)?.stop?.();
    const cam = await CameraSource.open($<HTMLVideoElement>('video'), sel.value || store.get<string | undefined>('cameraId', undefined));
    state.cam = cam;
    try {
      state.motion = await DeviceMotionSource.start();
    } catch {
      state.motion = null;
    }
    const cams = await CameraSource.listCameras();
    const current = cam.settings().deviceId as string | undefined;
    sel.innerHTML = cams.map((c, i) => `<option value="${c.deviceId}" ${c.deviceId === current ? 'selected' : ''}>${c.label || 'Camera ' + (i + 1)}</option>`).join('');
    sel.classList.toggle('hidden', cams.length < 2);
    sel.onchange = () => {
      store.set('cameraId', sel.value);
      $('btn-camera').click();
    };
    buildCameraControls(cam);
    $('camera-empty').classList.add('hidden');
    startPreviewLoop();
    updateButtons();
  } catch (e) {
    if (e instanceof DOMException && e.name === 'NotAllowedError') {
      reportError(
        new Error(
          'Camera permission denied. Check: (1) the address bar shows no certificate warning; Chrome refuses ' +
            'camera access on pages with certificate errors, so install the dev CA and restart Chrome; ' +
            '(2) site settings: tap the icon left of the address, then Permissions > Camera > Allow; ' +
            '(3) Android Settings > Apps > Chrome > Permissions > Camera is allowed.',
        ),
      );
    } else reportError(e);
  }
});

function buildCameraControls(cam: CameraSource) {
  const caps = cam.capabilities() as Record<string, { min: number; max: number; step: number } | string[]>;
  const set = cam.settings();
  const box = $('cam-controls');
  box.innerHTML = '';
  const addRange = (key: string, label: string, onChange: (v: number) => void) => {
    const c = caps[key] as { min: number; max: number; step: number } | undefined;
    if (!c || typeof c.min !== 'number') return;
    const l = document.createElement('label');
    l.className = 'field';
    const head = document.createElement('span');
    head.textContent = label;
    const val = document.createElement('output');
    head.append(val);
    const inp = document.createElement('input');
    inp.type = 'range';
    inp.min = String(c.min);
    inp.max = String(c.max);
    inp.step = String(c.step || (c.max - c.min) / 100);
    inp.value = String(set[key] ?? c.min);
    val.textContent = inp.value;
    inp.addEventListener('input', () => (val.textContent = inp.value));
    inp.addEventListener('change', () => onChange(Number(inp.value)));
    l.append(head, inp);
    box.append(l);
  };
  const addCheck = (label: string, onChange: (on: boolean) => void) => {
    const l = document.createElement('label');
    l.className = 'check';
    const inp = document.createElement('input');
    inp.type = 'checkbox';
    inp.addEventListener('change', () => onChange(inp.checked));
    l.append(inp, ' ' + label);
    box.append(l);
  };
  const modes = (k: string) => (Array.isArray(caps[k]) ? (caps[k] as string[]) : []);
  if (modes('exposureMode').includes('manual'))
    addCheck('Manual exposure', (on) => cam.applyAdvanced({ exposureMode: on ? 'manual' : 'continuous' }));
  addRange('exposureTime', 'Exposure time', (v) => cam.applyAdvanced({ exposureMode: 'manual', exposureTime: v }));
  addRange('exposureCompensation', 'Exposure compensation', (v) => cam.applyAdvanced({ exposureCompensation: v }));
  addRange('iso', 'ISO', (v) => cam.applyAdvanced({ exposureMode: 'manual', iso: v }));
  if (modes('whiteBalanceMode').includes('manual'))
    addCheck('Lock white balance', (on) => cam.applyAdvanced({ whiteBalanceMode: on ? 'manual' : 'continuous' }));
  if (modes('focusMode').includes('manual'))
    addCheck('Lock focus', (on) => cam.applyAdvanced({ focusMode: on ? 'manual' : 'continuous' }));
  addRange('zoom', 'Zoom', (v) => cam.applyAdvanced({ zoom: v }));
  if (!box.children.length) box.innerHTML = '<p class="muted">This camera has no manual controls. Use low LED brightness and a dim room.</p>';
}

// ------------------------------------------------------------------ preview / overlay
const overlay = $<HTMLCanvasElement>('overlay');
let previewRunning = false;
let lastFrame: Frame | null = null;

function drawOverlay(f: Frame, dbg: CaptureDebug | null, blobs?: { x: number; y: number }[]) {
  lastFrame = f;
  if (overlay.width !== f.width) {
    overlay.width = f.width;
    overlay.height = f.height;
  }
  const ctx = overlay.getContext('2d')!;
  ctx.clearRect(0, 0, overlay.width, overlay.height);
  ctx.lineWidth = Math.max(1.5, f.width / 640);
  const seen = seenCounts();
  if (dbg) {
    dbg.xs.forEach((x, i) => {
      const id = dbg.ids[i];
      let color = '#8d8d96';
      if (id != null) {
        const n = seen.get(id) ?? 0;
        color = n >= 3 ? '#5bb98c' : n === 2 ? '#d9a441' : '#e5484d';
        if (dbg.corrected[i]) ctx.setLineDash([3, 3]);
      }
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.arc(x, dbg.ys[i], 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    });
  } else if (blobs) {
    ctx.strokeStyle = 'rgba(236,236,238,0.75)';
    for (const b of blobs) {
      ctx.beginPath();
      ctx.arc(b.x, b.y, 6, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

function startPreviewLoop() {
  if (previewRunning) return;
  previewRunning = true;
  const tick = async () => {
    if (!state.cam) {
      previewRunning = false;
      return;
    }
    if (!state.busy) {
      try {
        const f = await state.cam.grab(performance.now());
        if (!state.busy) {
          const blobs = detectBlobs(f, null, Number(thr.value) + 20);
          drawOverlay(f, state.lastDebug && Date.now() - lastCaptureAt < 2500 ? state.lastDebug : null, blobs);
          $('hud').textContent = `${blobs.length} lights visible`;
        }
      } catch {
        /* ignore */
      }
    }
    setTimeout(tick, 200);
  };
  tick();
}

// ------------------------------------------------------------------ capture
let lastCaptureAt = 0;

async function ensurePrepared() {
  const link = state.link!;
  const key = `${link.ledCount}`;
  if (state.preparedKey === key && state.codebook) return state.codebook;
  const cb = buildCodeBook(link.ledCount);
  await prepareController(link, cb, (m, fr) => setProgress(m, fr));
  state.codebook = cb;
  state.preparedKey = key;
  return cb;
}

function setProgress(msg: string, frac: number) {
  $('capture-status').textContent = msg;
  $('progress-bar').style.width = `${Math.round(frac * 100)}%`;
}

async function captureOne(): Promise<boolean> {
  if (!state.link || !state.cam || state.busy) return false;
  state.busy = true;
  setSweepLabel(false); // any LED command stops the controller's sweep
  updateButtons();
  try {
    await visionReady;
    const cb = await ensurePrepared();
    const { view, debug, diag } = await captureView(
      state.link,
      state.cam,
      state.motion,
      cb,
      captureSettings(),
      setProgress,
      (f, dbg) => {
        drawOverlay(f, dbg);
        $('hud').textContent = 'Capturing… hold still';
      },
    );
    state.views.push(view);
    saveViews();
    state.lastDebug = debug;
    {
      const cam = state.cam as CameraSource;
      const viewNo = state.views.length;
      sendCaptureDiag(viewNo, diag, {
        session: diagSessionId,
        userAgent: navigator.userAgent,
        camera: { settings: cam.settings?.(), capabilities: cam.capabilities?.(), timestampKind: cam.timestampKind },
        controller: { ledCount: state.link.ledCount, strings: state.link.strings, segments: state.link.segments ?? null },
        obs: view.obs,
      }).then((ok) => ok && ($('hud').textContent = `Diagnostics for view ${viewNo} sent`));
    }
    lastCaptureAt = Date.now();
    if (lastFrame) drawOverlay(lastFrame, debug);
    const s = view.stats;
    const warn: string[] = [];
    // the LEDs are followed through the capture, so a slow drift is fine; more loses them (and then few are
    // identified, which isn't a brightness problem)
    if (s.tooMuchMotion) warn.push('The phone moved too much during the capture: hold steadier and capture this view again.');
    else if (s.decoded < 0.5 * s.blobs) warn.push('Many LEDs were not identified: lower the brightness or the exposure.');
    setProgress(`View ${state.views.length}: identified ${s.decoded} of ${s.blobs} LEDs in ${(s.durationMs / 1000).toFixed(1)} s. ` + (warn.join(' ') || 'Move to the next position.'), 1);
    renderCoverage();
    return true;
  } catch (e) {
    reportError(e);
    return false;
  } finally {
    state.busy = false;
    updateButtons();
  }
}

/**
 * On phones, capturing switches to fullscreen with the screen locked to portrait, so turning the phone doesn't
 * rotate the page (browsers allow the lock only in fullscreen). It needs a tap, and uses up the tap's permission,
 * so it happens on the capture buttons rather than on Connect, whose Bluetooth device picker needs that permission.
 * Leaving fullscreen (back gesture) is respected until the next capture tap.
 */
function fullscreenPortrait() {
  const el = document.documentElement;
  if (!matchMedia('(pointer: coarse)').matches || document.fullscreenElement || !el.requestFullscreen) return;
  el.requestFullscreen({ navigationUI: 'hide' })
    .then(() => (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.('portrait'))
    .catch(() => undefined); // not allowed here: carry on as before
}

$('btn-capture').addEventListener('click', () => {
  fullscreenPortrait();
  void captureOne();
});
$('btn-auto').addEventListener('click', async () => {
  fullscreenPortrait();
  state.auto = !state.auto;
  updateButtons();
  while (state.auto) {
    const ok = await captureOne();
    if (!ok) {
      state.auto = false;
      break;
    }
    for (let k = 3; k > 0 && state.auto; k--) {
      $('hud').textContent = `Move to the next position · ${k}`;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  updateButtons();
});

function updateButtons() {
  const ready = !!state.link && !!state.cam;
  $<HTMLButtonElement>('btn-capture').disabled = !ready || state.busy;
  $<HTMLButtonElement>('btn-auto').disabled = !ready;
  $('btn-auto').setAttribute('aria-pressed', String(state.auto));
  $('auto-state').textContent = state.auto ? 'on' : 'off';
  $('btn-capture').classList.toggle('busy', state.busy);
}

function seenCounts(): Map<number, number> {
  const m = new Map<number, number>();
  for (const v of state.views) for (const o of v.obs) m.set(o.id, (m.get(o.id) ?? 0) + 1);
  return m;
}

// Coverage chart: re-solved in the background (debounced) whenever the set of views changes.
let covWorker: Worker | null = null, covKey = '', covTimer = 0;
function updateCoverageMap() {
  const key = state.views.map((v) => v.id).join(',');
  if (state.views.length < 3) {
    covWorker?.terminate();
    covWorker = null;
    state.coverageRes = null;
    covKey = key;
    drawCoverageMap();
    return;
  }
  drawCoverageMap();
  if (key === covKey) return;
  covKey = key;
  clearTimeout(covTimer);
  covTimer = window.setTimeout(() => {
    covWorker?.terminate();
    const w = (covWorker = new SfmWorker());
    $('coverage-hint').textContent = 'Updating the coverage map…';
    w.onmessage = (e) => {
      if (e.data.type === 'log') return;
      w.terminate();
      if (covWorker !== w) return;
      covWorker = null;
      if (e.data.type === 'result' && e.data.result.ok) state.coverageRes = e.data.result;
      drawCoverageMap();
    };
    w.postMessage({ views: state.views, options: solveOptions() });
  }, 1500);
}

function drawCoverageMap() {
  const canvas = $<HTMLCanvasElement>('coverage-map');
  const res = state.coverageRes;
  canvas.classList.toggle('hidden', !res);
  $('coverage-legend').classList.toggle('hidden', !res);
  if (!res) {
    $('coverage-hint').textContent = state.views.length && state.views.length < 3 ? 'A coverage map appears after 3 views.' : '';
    return;
  }
  $('coverage-hint').textContent = drawCoverage(canvas, res, seenCounts(), state.views.map((v) => v.id)).hint;
}

function renderCoverage() {
  updateCoverageMap();
  const n = state.link?.ledCount ?? 0;
  const seen = seenCounts();
  const c = (k: number) => [...seen.values()].filter((v) => v >= k).length;
  const c1 = c(1), c2 = c(2), c3 = c(3);
  $('cov-views').textContent = String(state.views.length);
  $('cov-fill3').style.width = n ? `${(100 * c3) / n}%` : '0';
  $('cov-fill2').style.width = n ? `${(100 * (c2 - c3)) / n}%` : '0';
  $('cov-text').textContent = !n || !c1 ? 'No LEDs seen yet' : `${c3} of ${n} LEDs seen 3 or more times`;
  $('coverage').innerHTML = [
    ['Views', state.views.length],
    ['Seen once', c1],
    ['Seen 3×', c3],
  ]
    .map(([k, v]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`)
    .join('');
  $<HTMLButtonElement>('btn-clear-views').disabled = !state.views.length;
  $('views-list').innerHTML = state.views
    .map(
      (v, i) =>
        `<div class="list-row"><span>View ${i + 1} <span class="muted">· ${v.stats.decoded} of ${v.stats.blobs} identified${v.stats.motionPx != null ? ` · moved ${v.stats.motionPx} px` : ''}</span></span><button data-del="${i}">Delete</button></div>`,
    )
    .join('') || '<p class="muted">No views yet.</p>';
  document.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((b) =>
    b.addEventListener('click', () => {
      state.views.splice(Number(b.dataset.del), 1);
      saveViews();
      renderCoverage();
    }),
  );
}

// ------------------------------------------------------------------ solve + viewer
let viewer: MapViewer | null = null;
function getViewer() {
  if (!viewer) {
    viewer = new MapViewer($('viewer'));
    viewer.onPick = (i) => lightUp(i);
  }
  return viewer;
}

function solveOptions(): SolveOptions {
  const ledCount = state.link?.ledCount ?? Math.max(0, ...state.views.flatMap((v) => v.obs.map((o) => o.id + 1)));
  const breaks = state.link ? chainBreaks() : store.get<number[]>('chainBreaks', []);
  const segs = state.link?.segments ?? [];
  const linkLengthM = state.link
    ? segs.length
      ? linkLengthsFromSegments(ledCount, segs, breaks)
      : undefined
    : (store.get<(number | null)[] | null>('linkLengthM', null) ?? undefined);
  return {
    ledCount,
    chainBreaks: breaks,
    stringType: state.link ? 'fairy' : state.sessionStringType,
    pitchM: state.link ? null : state.sessionPitchM,
    linkLengthM,
    fInit: null,
  };
}

$('btn-solve').addEventListener('click', () => {
  if (state.views.length < 2) {
    $('solve-status').textContent = 'Capture at least 2 views first (ideally 10 or more).';
    return;
  }
  getViewer();
  $('solve-status').textContent = 'Solving…';
  $('log').textContent = '';
  $<HTMLButtonElement>('btn-solve').disabled = true;
  const worker = new SfmWorker();
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'log') {
      $('log').textContent += m.text + '\n';
      $('solve-status').textContent = m.text;
    } else {
      worker.terminate();
      $<HTMLButtonElement>('btn-solve').disabled = false;
      if (m.type === 'error') {
        $('solve-status').textContent = 'The solver crashed. See the log under More.';
        $('log').textContent += m.text;
        return;
      }
      const res = m.result as SolveResult;
      $('log').textContent = res.log.join('\n');
      sendSessionFile('solve-log.txt', res.log.join('\n'), 'text/plain');
      sendSessionFile('session.json', sessionJson());
      if (res.ok) sendSessionFile('result.json', JSON.stringify(res));
      if (!res.ok) {
        $('solve-status').textContent = res.message;
        return;
      }
      state.result = res;
      state.coverageRes = res;
      drawCoverageMap();
      $('solve-status').textContent = `Solved: ${res.stats.located} LEDs located, ${res.stats.viewsRegistered} of ${res.stats.viewsTotal} views used, ${res.stats.rmsPx.toFixed(2)} px error.`;
      renderSolveStats(res);
      getViewer().show(res);
      $('viewer-empty').classList.add('hidden');
    }
  };
  worker.postMessage({ views: state.views, options: solveOptions() });
});

function sessionJson() {
  return JSON.stringify({ format: 'xyzled-session', version: 1, options: solveOptions(), strings: state.link?.strings ?? null, views: state.views });
}

function renderSolveStats(res: SolveResult) {
  const s = res.stats;
  $('solve-stats').innerHTML = [
    ['Located', s.located],
    ['Filled in', s.interpolated],
    ['Suspect', s.suspect],
    ['Missing', s.missing],
    ['Error (RMS)', s.rmsPx.toFixed(2) + ' px'],
    ['Units', res.units],
  ]
    .map(([k, v]) => `<div class="stat"><b>${v}</b><span>${k}</span></div>`)
    .join('');
}

async function lightUp(i: number) {
  setSweepLabel(false);
  const r = state.result?.leds[i];
  $('pick-info').classList.remove('hidden');
  $('pick-info').textContent = r
    ? `LED ${i}: (${r.x.toFixed(3)}, ${r.y.toFixed(3)}, ${r.z.toFixed(3)}) ${res_units()} · ${r.status} · seen in ${r.views} views`
    : `LED ${i}`;
  viewer?.highlight(i);
  await state.link?.highlight(i, [255, 255, 255]).catch(reportError);
}
const res_units = () => (state.result?.units === 'm' ? 'm' : '(relative)');

$('btn-find').addEventListener('click', () => {
  const i = Number($<HTMLInputElement>('find-index').value);
  if (Number.isFinite(i)) lightUp(i);
});

// Sweep test. With current firmware: the controller's own "Plane sweep" effect (random plane
// directions) on the solved map, thinnest and fastest, in red: an inaccurate LED blinks out of
// step with its neighbors. The button toggles it. Older firmware: a z sweep driven from here.
const FX_PLANE = 3;
let sweepOn = false;
const setSweepLabel = (on: boolean) => {
  sweepOn = on;
  $('btn-sweep').textContent = on ? 'Stop sweep' : 'Sweep test';
};
$('btn-sweep').addEventListener('click', async () => {
  const link = state.link, res = state.result;
  if (!link || !res) return;
  if (link.canPreview && link.previewEffect && link.stopPreview) {
    try {
      if (sweepOn) {
        setSweepLabel(false);
        await link.stopPreview();
        await link.fill(40, 40, 40);
      } else {
        if (res.leds.length !== link.ledCount) throw new Error(`The map has ${res.leds.length} LEDs but the controller has ${link.ledCount}. Re-solve first.`);
        setSweepLabel(true);
        const pts = res.leds.map((l) => (l.status === 'missing' ? null : { x: l.x, y: l.y, z: l.z }));
        await link.previewEffect(pts, FX_PLANE, 255, 0, [255, 0, 0]);
      }
    } catch (e) {
      setSweepLabel(false);
      reportError(e);
    }
    return;
  }
  const steps = Math.min(16, link.maxFrames);
  const zs = res.leds.map((l) => l.z);
  const z0 = Math.min(...zs), z1 = Math.max(...zs);
  try {
    await link.setPalette([
      [0, 0, 0],
      [255, 255, 255],
      [0, 0, 0],
      [0, 0, 0],
    ]);
    for (let k = 0; k < steps; k++) {
      const vals = res.leds.map((l) => {
        if (l.status === 'missing') return 0;
        const b = Math.floor(((l.z - z0) / (z1 - z0 || 1)) * steps);
        return Math.min(steps - 1, b) === k ? 1 : 0;
      });
      await link.uploadFrame(k, packIndices(vals));
    }
    state.preparedKey = ''; // code frames overwritten
    for (let rep = 0; rep < 2; rep++)
      for (let k = 0; k < steps; k++) {
        await link.showFrame(rep % 2 ? steps - 1 - k : k);
        await new Promise((r) => setTimeout(r, 90));
      }
    await link.fill(40, 40, 40);
  } catch (e) {
    reportError(e);
  }
});

// ------------------------------------------------------------------ export + session
const need = () => {
  if (!state.result) {
    $('solve-status').textContent = 'Solve first.';
    return null;
  }
  return state.result;
};
$('btn-csv').addEventListener('click', () => {
  const r = need();
  if (r) download('led-coords.csv', toCSV(r), 'text/csv');
});
$('btn-json').addEventListener('click', () => {
  const r = need();
  if (r) download('led-map-3d.json', toJSON(r));
});
$('btn-ledmap').addEventListener('click', () => {
  const r = need();
  if (!r) return;
  const out = toWledLedmap(r, $<HTMLSelectElement>('projection').value as Projection);
  download('ledmap.json', out.json);
  $('solve-status').textContent = `ledmap.json: ${out.width} × ${out.height} grid, ${out.collisions} collisions.`;
});
$('btn-save-session').addEventListener('click', () => {
  download(
    `xyzled-session-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`,
    sessionJson(),
  );
});
$<HTMLInputElement>('load-session').addEventListener('change', async (e) => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.format !== 'xyzled-session' && data.format !== 'ledmapper-session') throw new Error('Not an xyzLED session file');
    state.views = data.views;
    if (data.options?.chainBreaks) store.set('chainBreaks', data.options.chainBreaks);
    store.set('linkLengthM', data.options?.linkLengthM ?? null);
    state.sessionPitchM = data.options?.pitchM ?? null;
    state.sessionStringType = data.options?.stringType ?? 'fairy';
    saveViews();
    renderCoverage();
    $('solve-status').textContent = `Loaded ${state.views.length} views. Press Solve 3D.`;
    $('sheet-more').hidden = true;
  } catch (err) {
    $('solve-status').textContent = (err as Error).message;
  }
});
function clearViews() {
  if (state.views.length && !confirm(`Delete all ${state.views.length} captured views?`)) return;
  state.views = [];
  state.sessionPitchM = null;
  state.sessionStringType = 'fairy';
  state.lastDebug = null;
  state.cam?.resetExposure?.().catch(() => {});
  saveViews();
  renderCoverage();
}
$('btn-clear').addEventListener('click', clearViews);
$('btn-clear-views').addEventListener('click', clearViews);

// ------------------------------------------------------------------ init
if (!('bluetooth' in navigator)) {
  $('conn-warning').textContent = 'This browser has no Web Bluetooth. Use Chrome on Android, over HTTPS. You can still load a saved session from Map → ….';
  $('conn-warning').classList.remove('hidden');
  $<HTMLButtonElement>('btn-connect').disabled = true;
}
restoreViews();
openConnect();
renderCoverage();
updateButtons();
// expose for debugging / automated tests
(window as unknown as { xyzled: unknown }).xyzled = { state };

// ------------------------------------------------------------------ controller (ESP-IDF firmware)
$('btn-send-map').addEventListener('click', async () => {
  const link = state.link, res = state.result;
  if (!link?.uploadMap) return;
  if (!res) {
    $('controller-status').textContent = 'Solve the 3D map first.';
    return;
  }
  if (res.leds.length !== link.ledCount) {
    $('controller-status').textContent = `The map has ${res.leds.length} LEDs but the controller has ${link.ledCount}. Re-solve with the current configuration.`;
    return;
  }
  const pts = res.leds.map((l) => (l.status === 'missing' ? null : { x: l.x, y: l.y, z: l.z }));
  try {
    $<HTMLButtonElement>('btn-send-map').disabled = true;
    await link.uploadMap(pts, res.units, (f) => ($('controller-status').textContent = `Sending map… ${Math.round(f * 100)}%`));
    $('controller-status').textContent = `Map stored on the controller (${pts.length} LEDs, ${res.units === 'm' ? 'meters' : 'relative units'}). Press Finish when you're done.`;
  } catch (e) {
    $('controller-status').textContent = (e as Error).message ?? String(e);
  } finally {
    $<HTMLButtonElement>('btn-send-map').disabled = false;
  }
});
$('btn-finish').addEventListener('click', async () => {
  const link = state.link;
  if (!link?.endMapping) return;
  try {
    await link.endMapping();
    $('controller-status').textContent = 'Done. The controller turned Bluetooth off and is running its effects again.';
  } catch (e) {
    $('controller-status').textContent = (e as Error).message ?? String(e);
  }
});
