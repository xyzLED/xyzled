// The background's max filter (MovingBackground) against a straightforward reference implementation.
import { it, expect } from 'vitest';
import { MovingBackground } from '../src/core/vision';

function reference(src: Float32Array, w: number, h: number, r: number) {
  const out = new Float32Array(src.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let c = 0; c < 3; c++) {
        let m = 0;
        for (let j = Math.max(0, y - r); j <= Math.min(h - 1, y + r); j++)
          for (let i = Math.max(0, x - r); i <= Math.min(w - 1, x + r); i++) m = Math.max(m, src[(j * w + i) * 3 + c]);
        out[(y * w + x) * 3 + c] = m;
      }
  return out;
}

it('dilates the background by a (2r+1)² max filter', () => {
  const w = 37, h = 23, data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 2654435761) % 251;
  const bg = new Float32Array(w * h * 3);
  for (let p = 0; p < w * h; p++) for (let c = 0; c < 3; c++) bg[p * 3 + c] = data[p * 4 + c];
  for (const r of [1, 2, 3]) {
    const bgm = new MovingBackground([{ data, width: w, height: h, t: 0 }], r);
    expect(Array.from(bgm.shifted(0, 0))).toEqual(Array.from(reference(bg, w, h, r)));
  }
});
