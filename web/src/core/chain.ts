// Wire lengths between neighboring LEDs from controller segments.
import type { Segment } from './types';

/**
 * [i] = wire length (m) between LED i-1 and LED i, or null if unknown.
 * Inside a segment: its spacing. At a segment's first LED: its lead-in plus the larger of the two
 * spacings (the connector sits between the last LED of one part and the first of the next).
 */
export function linkLengthsFromSegments(ledCount: number, segments: Segment[], chainBreaks: number[]): (number | null)[] {
  const segOf = new Array<Segment | undefined>(ledCount);
  for (const s of segments) for (let i = Math.max(0, s.start); i < Math.min(ledCount, s.stop); i++) segOf[i] = s;
  const breaks = new Set(chainBreaks);
  const out: (number | null)[] = new Array(ledCount).fill(null);
  for (let i = 1; i < ledCount; i++) {
    if (breaks.has(i)) continue;
    const cur = segOf[i], prev = segOf[i - 1];
    if (cur && cur === prev) {
      out[i] = cur.spacingM;
      continue;
    }
    const a = prev?.spacingM ?? null, b = cur?.spacingM ?? null;
    const base = a != null && b != null ? Math.max(a, b) : (a ?? b);
    if (base == null) continue;
    out[i] = base + (cur && cur.start === i ? cur.leadM : 0);
  }
  return out;
}
