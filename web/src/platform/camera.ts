// Rear camera via getUserMedia, frames via requestVideoFrameCallback.
import type { FrameSource, GrabLog, MotionSource } from '../core/types';
import type { Frame } from '../core/vision';
import type { Vec3 } from '../core/linalg';

type VFCMeta = { captureTime?: number; presentationTime?: number; expectedDisplayTime?: number; width: number; height: number };
type VideoWithVFC = HTMLVideoElement & {
  requestVideoFrameCallback(cb: (now: number, meta: VFCMeta) => void): number;
};

export class CameraSource implements FrameSource {
  private canvas = document.createElement('canvas');
  private ctx: CanvasRenderingContext2D;
  stream: MediaStream | null = null;
  track: MediaStreamTrack | null = null;
  /** Which timestamp frames carry: captureTime is best; the others lag the real capture. */
  timestampKind = 'unknown';

  constructor(public video: VideoWithVFC) {
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true })!;
  }

  static async open(video: HTMLVideoElement, deviceId?: string): Promise<CameraSource> {
    const src = new CameraSource(video as VideoWithVFC);
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: { ideal: 'environment' } }),
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      },
    });
    src.stream = stream;
    src.track = stream.getVideoTracks()[0];
    video.srcObject = stream;
    video.muted = true;
    video.playsInline = true;
    await video.play();
    await new Promise<void>((r) => (video.videoWidth ? r() : video.addEventListener('loadedmetadata', () => r(), { once: true })));
    return src;
  }

  static async listCameras(): Promise<MediaDeviceInfo[]> {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput');
  }

  /** Frames are delivered at this fraction of the camera resolution. */
  private scale = 1;
  setScale(s: number) {
    this.scale = s;
  }
  get width() {
    return Math.round(this.video.videoWidth * this.scale);
  }
  get height() {
    return Math.round(this.video.videoHeight * this.scale);
  }

  private grabLog: GrabLog[] = [];
  takeGrabLog() {
    const l = this.grabLog;
    this.grabLog = [];
    return l;
  }

  grab(notBefore: number): Promise<Frame> {
    const askedMs = performance.now();
    let skipped = 0;
    return new Promise((resolve) => {
      const tick = (now: number, meta: VFCMeta) => {
        const t = meta.captureTime ?? meta.presentationTime ?? now;
        this.timestampKind = meta.captureTime != null ? 'captureTime' : meta.presentationTime != null ? 'presentationTime' : 'callback';
        if (t < notBefore) {
          skipped++;
          this.video.requestVideoFrameCallback(tick);
          return;
        }
        const r0 = performance.now();
        const w = this.width, h = this.height;
        if (this.canvas.width !== w || this.canvas.height !== h) {
          this.canvas.width = w;
          this.canvas.height = h;
        }
        this.ctx.drawImage(this.video, 0, 0, w, h);
        const img = this.ctx.getImageData(0, 0, w, h);
        const doneMs = performance.now();
        if (this.grabLog.length < 500)
          this.grabLog.push({
            askedMs, doneMs, skipped, readMs: doneMs - r0, ageMs: now - t, width: w, height: h,
            videoWidth: this.video.videoWidth, videoHeight: this.video.videoHeight,
          });
        resolve({ data: img.data, width: w, height: h, t });
      };
      this.video.requestVideoFrameCallback(tick);
    });
  }

  capabilities(): Record<string, unknown> {
    try {
      return (this.track?.getCapabilities?.() ?? {}) as Record<string, unknown>;
    } catch {
      return {};
    }
  }

  settings(): Record<string, unknown> {
    return (this.track?.getSettings?.() ?? {}) as Record<string, unknown>;
  }

  /** Exposure time auto exposure had chosen before we took over; the upper limit when dimming. */
  private autoExposureTime: number | null = null;
  /** Exposure time we last set. Tracked here because getSettings() can report stale values. */
  private exposureTime: number | null = null;
  exposureLocked = false;

  async scaleExposure(factor: number): Promise<boolean> {
    const caps = this.capabilities() as { exposureMode?: string[]; exposureTime?: { min: number; max: number }; whiteBalanceMode?: string[] };
    const st = this.settings() as { exposureTime?: number; iso?: number };
    const cur = this.exposureTime ?? st.exposureTime;
    if (!caps.exposureMode?.includes('manual') || !caps.exposureTime || cur == null) return false;
    if (this.autoExposureTime == null) this.autoExposureTime = cur;
    const t = Math.min(this.autoExposureTime, Math.max(caps.exposureTime.min, cur * factor));
    if (Math.abs(t - cur) < 0.03 * cur) return false;
    const c: Record<string, unknown> = { exposureMode: 'manual', exposureTime: t };
    if (st.iso != null) c.iso = st.iso;
    // also hold white balance, so the color calibration stays valid through the code frames
    if (caps.whiteBalanceMode?.includes('manual')) c.whiteBalanceMode = 'manual';
    if (!(await this.applyAdvanced(c))) return false;
    this.exposureTime = t;
    this.exposureLocked = true;
    return true;
  }

  async resetExposure() {
    const caps = this.capabilities() as { exposureMode?: string[]; whiteBalanceMode?: string[] };
    const c: Record<string, unknown> = {};
    if (caps.exposureMode?.includes('continuous')) c.exposureMode = 'continuous';
    if (caps.whiteBalanceMode?.includes('continuous')) c.whiteBalanceMode = 'continuous';
    if (Object.keys(c).length) await this.applyAdvanced(c);
    this.exposureTime = this.autoExposureTime = null;
    this.exposureLocked = false;
  }

  async applyAdvanced(c: Record<string, unknown>): Promise<boolean> {
    try {
      await this.track!.applyConstraints({ advanced: [c as MediaTrackConstraintSet] });
      return true;
    } catch (e) {
      console.warn('applyConstraints failed', c, e);
      return false;
    }
  }

  stop() {
    this.stream?.getTracks().forEach((t) => t.stop());
  }
}

/** Gravity from DeviceMotion, expressed as an "up" vector in the rear camera frame. */
export class DeviceMotionSource implements MotionSource {
  private g: Vec3 | null = null;
  private handler = (e: DeviceMotionEvent) => {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x == null || a.y == null || a.z == null) return;
    const k = 0.15;
    this.g = this.g ? [this.g[0] * (1 - k) + a.x * k, this.g[1] * (1 - k) + a.y * k, this.g[2] * (1 - k) + a.z * k] : [a.x, a.y, a.z];
  };

  static async start(): Promise<DeviceMotionSource> {
    const DM = DeviceMotionEvent as unknown as { requestPermission?: () => Promise<string> };
    if (DM.requestPermission) await DM.requestPermission();
    const s = new DeviceMotionSource();
    window.addEventListener('devicemotion', s.handler);
    return s;
  }

  upInCamera(): Vec3 | null {
    if (!this.g) return null;
    const n = Math.hypot(...this.g);
    if (n < 5) return null;
    const g = this.g.map((v) => v / n);
    const th = (((screen.orientation?.angle ?? 0) as number) * Math.PI) / 180;
    // screen axes in device coordinates
    const right = [Math.cos(th), -Math.sin(th)];
    const upS = [Math.sin(th), Math.cos(th)];
    const dRight = g[0] * right[0] + g[1] * right[1];
    const dUp = g[0] * upS[0] + g[1] * upS[1];
    return [dRight, -dUp, -g[2]];
  }

  stop() {
    window.removeEventListener('devicemotion', this.handler);
  }
}
