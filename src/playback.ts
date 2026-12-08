export type PlayRange = { startMs: number; endMs: number };

export function advancePlayhead(
  playheadMs: number,
  deltaMs: number,
  durationMs: number,
  range: PlayRange | null,
  looping: boolean,
): { playheadMs: number; playing: boolean } {
  let next = playheadMs + deltaMs;
  let playing = true;
  if (range) {
    if (next >= range.endMs) {
      if (looping) next = range.startMs;
      else {
        next = range.endMs;
        playing = false;
      }
    } else if (next < range.startMs) {
      next = range.startMs;
    }
  } else if (next >= durationMs) {
    next = durationMs;
    playing = false;
  }
  return { playheadMs: next, playing };
}

export function playheadForStart(
  playheadMs: number,
  durationMs: number,
  range: PlayRange | null,
): number {
  if (range) {
    if (playheadMs < range.startMs || playheadMs >= range.endMs) return range.startMs;
    return playheadMs;
  }
  if (playheadMs >= durationMs) return 0;
  return playheadMs;
}

export const STEP_MS = 100;
export const STEP_LARGE_MS = 1000;

/** ← / , 后退，→ / . 前进；用 code 判断 , . 键，Shift 下变成 < > 也认。 */
export function stepDirection(key: string, code: string): -1 | 0 | 1 {
  if (key === "ArrowLeft" || code === "Comma") return -1;
  if (key === "ArrowRight" || code === "Period") return 1;
  return 0;
}

export function stepPlayhead(
  playheadMs: number,
  direction: -1 | 1,
  large: boolean,
  durationMs: number,
): number {
  const step = large ? STEP_LARGE_MS : STEP_MS;
  const base = Number.isFinite(playheadMs) ? playheadMs : 0;
  const next = base + direction * step;
  const limit = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  return Math.min(limit, Math.max(0, next));
}
