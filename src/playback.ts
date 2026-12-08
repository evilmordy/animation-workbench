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

export type TimeMarker = { kind: "breakpoint" | "cue"; id: string; timeMs: number };

/** 断点与参考分割合成一列按时间排序；同一时刻两者都有时只留断点。 */
export function timeMarkers(
  breakpoints: readonly { id: string; timeMs: number }[],
  cues: readonly { id: string; timeMs: number }[],
): TimeMarker[] {
  const byTime = new Map<number, TimeMarker>();
  for (const cue of cues) {
    if (Number.isFinite(cue.timeMs) && !byTime.has(cue.timeMs)) {
      byTime.set(cue.timeMs, { kind: "cue", id: cue.id, timeMs: cue.timeMs });
    }
  }
  for (const point of breakpoints) {
    if (Number.isFinite(point.timeMs)) {
      byTime.set(point.timeMs, { kind: "breakpoint", id: point.id, timeMs: point.timeMs });
    }
  }
  return [...byTime.values()].sort((left, right) => left.timeMs - right.timeMs);
}

/** 播放头之后 / 之前最近的标记；没有则 null（不循环）。 */
export function adjacentMarker(
  markers: readonly TimeMarker[],
  playheadMs: number,
  direction: -1 | 1,
): TimeMarker | null {
  const at = Number.isFinite(playheadMs) ? playheadMs : 0;
  if (direction === 1) return markers.find((marker) => marker.timeMs > at) ?? null;
  for (let i = markers.length - 1; i >= 0; i -= 1) {
    if (markers[i].timeMs < at) return markers[i];
  }
  return null;
}

/** [ 上一个标记，] 下一个标记。按打出的字符判断，德式等布局上同一物理键是 ü / + 时不抢。 */
export function markerJumpDirection(key: string): -1 | 0 | 1 {
  if (key === "[") return -1;
  if (key === "]") return 1;
  return 0;
}

export const PREVIEW_RATES = [0.5, 1, 2] as const;
export type PreviewRate = (typeof PREVIEW_RATES)[number];

/** 预览倍速循环：0.5 → 1 → 2 → 0.5。 */
export function nextPreviewRate(rate: number): PreviewRate {
  const index = PREVIEW_RATES.indexOf(rate as PreviewRate);
  return PREVIEW_RATES[(index + 1) % PREVIEW_RATES.length];
}

export function previewRateLabel(rate: number): string {
  return `${rate}×`;
}

/** \ 键循环切换预览倍速；Shift 下打出的 | 不算，布局相关的变体也不抢。 */
export function isRateToggleKey(key: string): boolean {
  return key === "\\";
}
