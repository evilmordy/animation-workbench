import type { CueDraft } from "./types";

/** 最后参考分割 / 最晚时间轴时刻至少到整片时长的这一比例。 */
export const MIN_COVERAGE_RATIO = 0.8;

function stripCommentsAndStrings(code: string): string {
  let out = "";
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    const next = code[index + 1];
    if (char === "/" && next === "/") {
      index += 2;
      while (index < code.length && code[index] !== "\n") index += 1;
      out += " ";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < code.length && !(code[index] === "*" && code[index + 1] === "/")) index += 1;
      index = Math.min(code.length, index + 2);
      out += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      index += 1;
      while (index < code.length && code[index] !== quote) {
        index += code[index] === "\\" ? 2 : 1;
      }
      index += 1;
      out += " ";
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

/**
 * 从 createTimeline / .add 的绝对位置字面量与 duration 字面量估计最晚时刻。
 * 找不到可扫的数字时返回 null（不做硬拒）。
 */
export function scanTimelineExtentMs(code: string): number | null {
  const text = stripCommentsAndStrings(code);
  if (!/\bcreateTimeline\b|\.add\s*\(/.test(text)) return null;

  const positions: number[] = [];
  // tl.add(target, { ... }, 12345) / .add(..., 12345)
  for (const match of text.matchAll(/,\s*(\d{2,})\s*\)/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) positions.push(value);
  }
  const durations: number[] = [];
  for (const match of text.matchAll(/\bduration\s*:\s*(\d{2,})/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) durations.push(value);
  }
  if (positions.length === 0 && durations.length === 0) return null;
  const maxPos = positions.length ? Math.max(...positions) : 0;
  const maxDur = durations.length ? Math.max(...durations) : 0;
  return maxPos + maxDur;
}

function minRequiredMs(durationMs: number): number {
  return Math.floor(Math.max(0, durationMs) * MIN_COVERAGE_RATIO);
}

function cueCoverageProblem(durationMs: number, cues: readonly CueDraft[] | null | undefined): string | null {
  if (!cues || cues.length === 0) return null;
  let last = Number.NEGATIVE_INFINITY;
  for (const cue of cues) {
    if (Number.isFinite(cue.timeMs) && cue.timeMs > last) last = cue.timeMs;
  }
  if (!Number.isFinite(last)) return null;
  const need = minRequiredMs(durationMs);
  if (last >= need) return null;
  return `参考分割最后一处只有 ${Math.round(last)}ms，整片 ${durationMs}ms；请把参考分割铺到至少 ${need}ms 附近，不要把后半段留空。`;
}

function codeCoverageProblem(durationMs: number, code: string): string | null {
  const extent = scanTimelineExtentMs(code);
  if (extent === null) return null;
  const need = minRequiredMs(durationMs);
  if (extent >= need) return null;
  return `时间轴里扫到的最晚时刻约 ${extent}ms，整片 ${durationMs}ms；请把 createTimeline / add 的位置铺开到至少 ${need}ms，不要把后半段留空。`;
}

/** 定稿硬校验：参考分割与时间轴字面量必须铺满整片。返回可动手改的中文原因，或 null。 */
export function timelineCoverageProblem(
  durationMs: number,
  code: string,
  cues: readonly CueDraft[] | null | undefined,
): string | null {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return cueCoverageProblem(durationMs, cues) ?? codeCoverageProblem(durationMs, code);
}
