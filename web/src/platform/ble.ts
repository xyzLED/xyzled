// Web Bluetooth link to the controller firmware (mapping mode).
import type { LedLink, Segment } from '../core/types';

export const SERVICE_UUID = '8f6b0001-5a1e-4c1b-9a43-6c0f7c1ad001';
const RX_UUID = '8f6b0002-5a1e-4c1b-9a43-6c0f7c1ad001';
const TX_UUID = '8f6b0003-5a1e-4c1b-9a43-6c0f7c1ad001';

const CMD = { INFO: 1, CONFIG: 2, BRIGHT: 3, FILL: 4, PALETTE: 5, FRAME: 6, SHOWFRAME: 7, PIXELS: 8, SHOW: 9, HIGHLIGHT: 10, SEGMENTS: 11, MAPDATA: 12, MAPCOMMIT: 13, END: 14, PREVIEW: 15 };
const CHUNK = 240;

export class BleLink implements LedLink {
  maxFrames = 0;
  /** Mapping protocol version reported by the controller (1 = no segments or map upload). */
  protocol = 1;
  segments: Segment[] = [];
  strings: { pin: number; count: number; max: number }[] = [];
  private rx!: BluetoothRemoteGATTCharacteristic;
  private queue: Promise<unknown> = Promise.resolve();
  private seq = 0;
  private acks = new Map<number, () => void>();
  private infoWaiter: (() => void) | null = null;
  private segWaiter: (() => void) | null = null;
  private errWaiter: ((code: number) => void) | null = null;
  onDisconnect: (() => void) | null = null;

  private constructor(private device: BluetoothDevice) {}

  static async connect(): Promise<BleLink> {
    if (!navigator.bluetooth) throw new Error('Web Bluetooth is not available. Use Chrome on Android (or desktop) over HTTPS or localhost.');
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'xyzLED' }, { namePrefix: 'LEDMap' }], // LEDMap: firmware from before the rename
      optionalServices: [SERVICE_UUID],
    });
    const link = new BleLink(device);
    await link.init();
    return link;
  }

  private async init() {
    this.device.addEventListener('gattserverdisconnected', () => this.onDisconnect?.());
    const server = await this.device.gatt!.connect();
    const svc = await server.getPrimaryService(SERVICE_UUID);
    this.rx = await svc.getCharacteristic(RX_UUID);
    const tx = await svc.getCharacteristic(TX_UUID);
    tx.addEventListener('characteristicvaluechanged', (e) => this.onNotify((e.target as BluetoothRemoteGATTCharacteristic).value!));
    await tx.startNotifications();
    await this.requestInfo();
    if (this.protocol >= 2) await this.requestSegments();
  }

  get name() {
    return this.device.name ?? 'xyzLED';
  }

  get ledCount() {
    return this.strings.reduce((s, x) => s + x.count, 0);
  }

  private onNotify(v: DataView) {
    const type = v.getUint8(0);
    if (type === 0xa0) {
      const seq = v.getUint8(1);
      this.acks.get(seq)?.();
      this.acks.delete(seq);
    } else if (type === 0x81) {
      this.protocol = v.getUint8(1);
      const nStrings = v.getUint8(2);
      this.maxFrames = v.getUint8(3);
      this.strings = [];
      for (let s = 0; s < nStrings; s++) {
        const o = 6 + s * 5;
        this.strings.push({ pin: v.getUint8(o), count: v.getUint16(o + 1, true), max: v.getUint16(o + 3, true) });
      }
      this.infoWaiter?.();
      this.infoWaiter = null;
    } else if (type === 0x82) {
      const n = v.getUint8(1);
      this.segments = [];
      for (let k = 0; k < n && 2 + k * 9 + 9 <= v.byteLength; k++) {
        const o = 2 + k * 9;
        const spacing = v.getUint16(o + 4, true);
        this.segments.push({
          start: v.getUint16(o, true),
          stop: v.getUint16(o + 2, true),
          spacingM: spacing ? spacing / 10000 : null, // 0.1 mm units
          leadM: v.getUint16(o + 6, true) / 10000,
          maxBri: v.getUint8(o + 8),
        });
      }
      this.segWaiter?.();
      this.segWaiter = null;
    } else if (type === 0xe0) {
      const code = v.getUint8(1);
      console.warn('Controller error', code);
      this.errWaiter?.(code);
    }
  }

  private write(bytes: Uint8Array): Promise<void> {
    const p = this.queue.then(() => this.rx.writeValueWithResponse(bytes as BufferSource));
    this.queue = p.catch(() => undefined);
    return p;
  }

  private async writeAndAck(build: (seq: number) => Uint8Array, timeoutMs = 3000) {
    const seq = (this.seq = (this.seq + 1) & 0xff);
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.acks.delete(seq);
        reject(new Error('Controller did not acknowledge (timeout)'));
      }, timeoutMs);
      this.acks.set(seq, () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await this.write(build(seq));
    await done;
  }

  async requestInfo() {
    const got = new Promise<void>((r) => (this.infoWaiter = r));
    await this.write(Uint8Array.of(CMD.INFO));
    await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error('No INFO response')), 3000))]);
  }

  async requestSegments() {
    const got = new Promise<void>((r) => (this.segWaiter = r));
    await this.write(Uint8Array.of(CMD.SEGMENTS));
    await Promise.race([got, new Promise((_, rej) => setTimeout(() => rej(new Error('No SEGMENTS response')), 3000))]);
  }

  async uploadMap(pts: ({ x: number; y: number; z: number } | null)[], units: 'm' | 'relative', onProgress?: (f: number) => void) {
    if (this.protocol < 2) throw new Error('This controller firmware cannot store a map (needs the ESP-IDF firmware).');
    await this.sendMapData(pts, onProgress);
    const failed = new Promise<never>((_, rej) => (this.errWaiter = (c) => c === 4 && rej(new Error('Controller could not store the map'))));
    try {
      await Promise.race([
        this.writeAndAck((s) => Uint8Array.of(CMD.MAPCOMMIT, pts.length & 0xff, pts.length >> 8, units === 'm' ? 1 : 0, s), 15000),
        failed,
      ]);
    } finally {
      this.errWaiter = null;
    }
  }

  /** Controller can run its own effects on a map that hasn't been stored (protocol v3). */
  get canPreview() {
    return this.protocol >= 3;
  }

  /** Send the map without storing it and run effect `fx` on it (protocol v3). */
  async previewEffect(pts: ({ x: number; y: number; z: number } | null)[], fx: number, speed: number, intensity: number, rgb: [number, number, number]) {
    if (!this.canPreview) throw new Error('Update the controller firmware to preview effects.');
    await this.sendMapData(pts);
    await this.writeAndAck((s) => Uint8Array.of(CMD.PREVIEW, fx, speed, intensity, ...rgb, s));
  }

  async stopPreview() {
    if (!this.canPreview) return;
    await this.writeAndAck((s) => Uint8Array.of(CMD.PREVIEW, 0xff, 0, 0, 0, 0, 0, s));
  }

  private async sendMapData(pts: ({ x: number; y: number; z: number } | null)[], onProgress?: (f: number) => void) {
    // int16: millimeters (metric) or relative units x1000; INT16_MIN = no position
    const q = (v: number) => Math.max(-32767, Math.min(32767, Math.round(v * 1000)));
    const PER = 40; // 3 + 40*6 = 243 bytes per write
    for (let off = 0; off < pts.length; off += PER) {
      const part = pts.slice(off, off + PER);
      const msg = new DataView(new ArrayBuffer(3 + part.length * 6));
      msg.setUint8(0, CMD.MAPDATA);
      msg.setUint16(1, off, true);
      part.forEach((p, k) => {
        const o = 3 + k * 6;
        if (!p) {
          msg.setInt16(o, -32768, true);
          msg.setInt16(o + 2, -32768, true);
          msg.setInt16(o + 4, -32768, true);
        } else {
          msg.setInt16(o, q(p.x), true);
          msg.setInt16(o + 2, q(p.y), true);
          msg.setInt16(o + 4, q(p.z), true);
        }
      });
      await this.write(new Uint8Array(msg.buffer));
      onProgress?.((off + part.length) / pts.length);
    }
  }

  async endMapping() {
    if (this.protocol < 2) return;
    await this.writeAndAck((s) => Uint8Array.of(CMD.END, s));
  }

  fill(r: number, g: number, b: number) {
    return this.writeAndAck((s) => Uint8Array.of(CMD.FILL, r, g, b, s));
  }
  async setPalette(colors: [number, number, number][]) {
    await this.write(Uint8Array.of(CMD.PALETTE, ...colors.flat()));
  }
  async uploadFrame(index: number, packed: Uint8Array) {
    for (let off = 0; off < packed.length; off += CHUNK) {
      const part = packed.subarray(off, off + CHUNK);
      const msg = new Uint8Array(4 + part.length);
      msg.set([CMD.FRAME, index, off & 0xff, off >> 8]);
      msg.set(part, 4);
      await this.write(msg);
    }
  }
  showFrame(index: number) {
    return this.writeAndAck((s) => Uint8Array.of(CMD.SHOWFRAME, index, s));
  }
  async setBrightness(b: number) {
    await this.write(Uint8Array.of(CMD.BRIGHT, b));
  }
  highlight(index: number, rgb: [number, number, number]) {
    return this.writeAndAck((s) => Uint8Array.of(CMD.HIGHLIGHT, index & 0xff, index >> 8, ...rgb, s));
  }
  async configure(counts: number[]) {
    const msg = [CMD.CONFIG, counts.length];
    for (const c of counts) msg.push(c & 0xff, c >> 8);
    const got = new Promise<void>((r) => (this.infoWaiter = r));
    await this.write(Uint8Array.from(msg));
    await got;
  }
  disconnect() {
    this.device.gatt?.disconnect();
  }
}
