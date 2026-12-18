import type { Vec3 } from './linalg';
import type { Frame } from './vision';

/** A range of LEDs with physical properties, as configured on the controller. */
export interface Segment {
  start: number; // inclusive
  stop: number; // exclusive
  spacingM: number | null; // wire length between neighboring LEDs
  leadM: number; // extra wire before the first LED (jumper)
  maxBri: number;
}

export interface LedLink {
  readonly ledCount: number;
  /** Controller segments (protocol v2), if any. */
  readonly segments?: Segment[];
  /** Store the 3D map on the controller (protocol v2). Coordinates in meters or relative units. */
  uploadMap?(pts: ({ x: number; y: number; z: number } | null)[], units: 'm' | 'relative', onProgress?: (f: number) => void): Promise<void>;
  /** True if the controller can run its own effects on an unsaved map (protocol v3). */
  readonly canPreview?: boolean;
  /** Send the map (not stored) and run controller effect `fx` on it, color 1 = rgb. */
  previewEffect?(pts: ({ x: number; y: number; z: number } | null)[], fx: number, speed: number, intensity: number, rgb: [number, number, number]): Promise<void>;
  stopPreview?(): Promise<void>;
  /** Tell the controller mapping is done (it turns Bluetooth off). */
  endMapping?(): Promise<void>;
  readonly maxFrames: number;
  readonly strings: { pin: number; count: number; max: number }[];
  fill(r: number, g: number, b: number): Promise<void>;
  setPalette(colors: [number, number, number][]): Promise<void>;
  uploadFrame(index: number, packed: Uint8Array): Promise<void>;
  showFrame(index: number): Promise<void>;
  setBrightness(b: number): Promise<void>;
  highlight(index: number, rgb: [number, number, number]): Promise<void>;
  configure(counts: number[]): Promise<void>;
  disconnect(): void;
}

export interface GrabLog {
  /** performance.now() when the grab was requested and when it resolved */
  askedMs: number;
  doneMs: number;
  /** frame callbacks skipped because the frame was older than requested */
  skipped: number;
  /** time spent drawing the video frame and reading its pixels */
  readMs: number;
  /** callback time minus the frame's timestamp (large values mean a different clock) */
  ageMs: number;
  width: number;
  height: number;
  videoWidth: number;
  videoHeight: number;
}

export interface FrameSource {
  readonly width: number;
  readonly height: number;
  /** Resolve with the first frame captured at or after `notBefore` (performance.now() ms). */
  grab(notBefore: number): Promise<Frame>;
  /** Current time in the frames' time base (defaults to performance.now()). */
  now?(): number;
  /** Per-grab timing since the last call, for diagnostics. */
  takeGrabLog?(): GrabLog[];
  /**
   * Multiply the exposure by `factor` (manual exposure, never brighter than auto exposure chose).
   * Resolves true if the exposure changed. Optional: cameras without manual exposure omit it.
   */
  scaleExposure?(factor: number): Promise<boolean>;
  /** True once the exposure has been set for this scan (it is then left alone). */
  readonly exposureLocked?: boolean;
  /** Hand exposure and white balance back to the camera's automatic control. */
  resetExposure?(): Promise<void>;
  /** Deliver frames scaled by `s` (e.g. 0.5 for faster processing). Optional. */
  setScale?(s: number): void;
}

export interface MotionSource {
  /** Unit "up" vector in the camera frame (x right, y down, z forward), or null if unknown. */
  upInCamera(): Vec3 | null;
}

export interface Observation {
  id: number;
  u: number;
  v: number;
  conf: number; // 1 exact decode, 0.5 corrected
}

export interface CapturedView {
  id: string;
  t: number;
  width: number;
  height: number;
  upCam: Vec3 | null;
  obs: Observation[];
  stats: {
    blobs: number;
    decoded: number;
    corrected: number;
    /** lowest share of the lights found in the reference frame that were found again in a later frame */
    trackRate: number;
    /** how far the picture moved from the reference frame during the capture, at most (pixels); missing in
     * views captured before it was recorded */
    motionPx?: number;
    /** the phone moved too much for the LEDs to be followed reliably (see captureView) */
    tooMuchMotion?: boolean;
    durationMs: number;
  };
}

export type StringType = 'fairy' | 'strip' | 'unknown';

export interface SolveOptions {
  ledCount: number;
  chainBreaks: number[]; // index i means no chain link between i-1 and i
  stringType: StringType;
  pitchM: number | null;
  /** Optional per-link wire length in meters: [i] = between LED i-1 and i (null = unknown, use pitchM). */
  linkLengthM?: (number | null)[];
  /** Reprojection tolerance scale (default 3; 1 = ideal sharp LEDs). */
  noisePx?: number;
  fInit: number | null;
}

export type LedStatus = 'located' | 'interpolated' | 'suspect' | 'missing';

export interface SolvedLed {
  i: number;
  x: number;
  y: number;
  z: number;
  status: LedStatus;
  views: number;
}

export interface SolveResult {
  ok: boolean;
  message: string;
  units: 'm' | 'relative';
  intrinsics: { f: number; cx: number; cy: number; k1: number } | null;
  cameras: { view: string; center: Vec3; R: number[] }[];
  leds: SolvedLed[];
  stats: {
    viewsRegistered: number;
    viewsTotal: number;
    located: number;
    interpolated: number;
    missing: number;
    suspect: number;
    rmsPx: number;
    scaleSource: string;
  };
  log: string[];
}
