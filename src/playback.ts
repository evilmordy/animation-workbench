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
