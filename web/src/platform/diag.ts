// Optional capture diagnostics (frames as JPEG + measurements as JSON), posted to
// <server>/<session>/<path>. Off unless the user turns it on; the server defaults to the
// dev server's /api/diag. Silently stops if the server can't be reached.
import type { CaptureDiag } from '../core/capture';
import type { Frame } from '../core/vision';

const session = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
let available: boolean | null = null; // unknown until the first upload
let enabled = false;
let base = '../api/diag';

/** Turn diagnostics on or off and set the server address ('' = the dev server's /api/diag). */
export function configureDiag(on: boolean, url: string) {
  enabled = on;
  base = (url || '../api/diag').replace(/\/+$/, '');
  available = null; // retry with the new settings
}

async function post(path: string, body: Blob | string, type: string): Promise<boolean> {
  if (!enabled || available === false) return false;
  try {
    const r = await fetch(`${base}/${session}/${path}`, { method: 'POST', body, headers: { 'Content-Type': type } });
    available = r.ok;
  } catch {
    available = false;
  }
  return !!available;
}

async function toJpeg(f: Frame): Promise<Blob> {
  const c = new OffscreenCanvas(f.width, f.height);
  c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(f.data), f.width, f.height), 0, 0);
  return c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
}

// uploads run one after another so they don't compete with a running capture
let queue: Promise<unknown> = Promise.resolve();

/** Queue a capture's diagnostics for upload. Resolves to whether it was stored. */
export function sendCaptureDiag(index: number, diag: CaptureDiag, extra: Record<string, unknown>): Promise<boolean> {
  const dir = `view-${String(index).padStart(2, '0')}`;
  const job = queue.then(async () => {
    if (!(await post(`${dir}/data.json`, JSON.stringify({ ...extra, ...diag.data }), 'application/json'))) return false;
    for (const { name, frame } of diag.frames) await post(`${dir}/${name}.jpg`, await toJpeg(frame), 'image/jpeg');
    return true;
  });
  queue = job.catch(() => undefined);
  return job;
}

/** Store a text/JSON file at the session level (session export, solve log). */
export function sendSessionFile(name: string, text: string, type = 'application/json'): Promise<boolean> {
  const job = queue.then(() => post(name, text, type));
  queue = job.catch(() => undefined);
  return job;
}

export const diagSessionId = session;
