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

/** 播放头之后 / 之前最近的断点；只看断点，不含参考分割。没有则 null（按钮据此禁用）。 */
export function adjacentBreakpoint(
  breakpoints: readonly { id: string; timeMs: number }[],
  playheadMs: number,
  direction: -1 | 1,
): { id: string; timeMs: number } | null {
  const at = Number.isFinite(playheadMs) ? playheadMs : 0;
  let best: { id: string; timeMs: number } | null = null;
  if (direction === 1) {
    const limit = at + 0.5;
    for (const point of breakpoints) {
      if (Number.isFinite(point.timeMs) && point.timeMs > limit && (!best || point.timeMs < best.timeMs)) {
        best = point;
      }
    }
    return best;
  }
  const limit = at - 0.5;
  for (const point of breakpoints) {
    if (Number.isFinite(point.timeMs) && point.timeMs < limit && (!best || point.timeMs > best.timeMs)) {
      best = point;
    }
  }
  return best;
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

export const SNAP_MIN_MS = 400;
export const SNAP_RATIO = 0.01;

/** Alt 吸附阈值：max(400ms, 整片时长的 1%)。 */
export function snapThresholdMs(durationMs: number): number {
  const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  return Math.max(SNAP_MIN_MS, duration * SNAP_RATIO);
}

/**
 * 按住 Alt 定位播放头时吸附到最近的时间标记（传 timeMarkers 的结果，同刻已是断点优先）。
 * 距离 ≤ 阈值才吸附；没有落在阈值内的标记则原样返回。等距时取较早的标记。
 */
export function snapPlayhead(
  timeMs: number,
  markers: readonly TimeMarker[],
  durationMs: number,
): number {
  const at = Number.isFinite(timeMs) ? timeMs : 0;
  const threshold = snapThresholdMs(durationMs);
  let best: TimeMarker | null = null;
  let bestDist = Infinity;
  for (const marker of markers) {
    if (!Number.isFinite(marker.timeMs)) continue;
    const dist = Math.abs(marker.timeMs - at);
    if (dist <= threshold && dist < bestDist) {
      best = marker;
      bestDist = dist;
    }
  }
  return best ? best.timeMs : timeMs;
}

export type NudgePanel = "film" | "point" | "clip";
export type NudgeMarker = { kind: "breakpoint" | "cue"; id: string };

/**
 * Alt + 方向键要微调的标记：
 * - 断点模式且选中了断点：微调该断点；
 * - 其余情况：选中了参考分割就微调参考分割；
 * - 片段不微调（避免和改片段时长混淆）；没有可选标记返回 null。
 */
export function nudgeMarkerTarget(input: {
  panel: NudgePanel;
  breakpointId: string | null;
  cueId: string | null;
}): NudgeMarker | null {
  if (input.panel === "point" && input.breakpointId) return { kind: "breakpoint", id: input.breakpointId };
  if (input.cueId) return { kind: "cue", id: input.cueId };
  return null;
}

/**
 * 标记微调后的时间：基于标记自身时间 ±步长（默认 STEP_MS，Shift 为 STEP_LARGE_MS），
 * 夹到 [0, durationMs]。
 */
export function nudgeMarkerTime(markerMs: number, direction: -1 | 1, large: boolean, durationMs: number): number {
  return stepPlayhead(markerMs, direction, large, durationMs);
}
