import type { CueDraft } from "./types";

/** 最后参考分割 / 最晚时间轴时刻至少到整片时长的这一比例。 */
export const MIN_COVERAGE_RATIO = 0.8;

/** 单段 duration 达到整片此时长比例，视为瞬时铺满，硬拒。 */
export const MAX_SINGLE_DURATION_RATIO = 0.8;

/** 有参考分割且片长足够时，大约每这么多毫秒至少一条。 */
export const CUE_DENSITY_MS = 30_000;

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

type Position =
  | { kind: "abs"; value: number }
  | { kind: "rel"; delta: number }
  | { kind: "unknown" };

function parsePositionLiteral(raw: string): Position {
  const text = raw.trim();
  if (!text) return { kind: "unknown" };
  if (/^\d{2,}$/.test(text)) return { kind: "abs", value: Number(text) };
  const rel = /^(['"`])\s*([+-]=)\s*(\d{2,})\s*\1$/.exec(text);
  if (rel) {
    const amount = Number(rel[3]);
    if (!Number.isFinite(amount)) return { kind: "unknown" };
    return { kind: "rel", delta: rel[2] === "-=" ? -amount : amount };
  }
  // 去壳后的字符串内容：+=1200 / -=300
  const bare = /^([+-]=)\s*(\d{2,})$/.exec(text);
  if (bare) {
    const amount = Number(bare[2]);
    if (!Number.isFinite(amount)) return { kind: "unknown" };
    return { kind: "rel", delta: bare[1] === "-=" ? -amount : amount };
  }
  return { kind: "unknown" };
}

function durationInArgs(args: string): number {
  const match = /\bduration\s*:\s*(\d{2,})/.exec(args);
  if (!match) return 0;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : 0;
}

/** 按调用顺序拆出 `.add(...)` 的参数文本；括号不平衡则返回 null。 */
function extractAddArgLists(text: string): string[] | null {
  const args: string[] = [];
  let index = 0;
  while (index < text.length) {
    const at = text.indexOf(".add", index);
    if (at < 0) break;
    let cursor = at + 4;
    while (cursor < text.length && /\s/.test(text[cursor] ?? "")) cursor += 1;
    if (text[cursor] !== "(") {
      index = at + 4;
      continue;
    }
    cursor += 1;
    const start = cursor;
    let depth = 1;
    let mode: "code" | "single" | "double" | "template" = "code";
    while (cursor < text.length && depth > 0) {
      const char = text[cursor];
      if (mode === "single" || mode === "double") {
        const quote = mode === "single" ? "'" : '"';
        if (char === "\\") {
          cursor += 2;
          continue;
        }
        if (char === quote) mode = "code";
        cursor += 1;
        continue;
      }
      if (mode === "template") {
        if (char === "\\") {
          cursor += 2;
          continue;
        }
        if (char === "`") {
          mode = "code";
          cursor += 1;
          continue;
        }
        cursor += 1;
        continue;
      }
      if (char === "'" || char === '"' || char === "`") {
        mode = char === "'" ? "single" : char === '"' ? "double" : "template";
        cursor += 1;
        continue;
      }
      if (char === "(" || char === "{" || char === "[") {
        depth += 1;
        cursor += 1;
        continue;
      }
      if (char === ")" || char === "}" || char === "]") {
        depth -= 1;
        cursor += 1;
        continue;
      }
      cursor += 1;
    }
    if (depth !== 0) return null;
    args.push(text.slice(start, cursor - 1));
    index = cursor;
  }
  return args;
}

/**
 * 末尾顶层参数视为位置；拿不准（变量、`<`、缺参）标 unknown。
 * 字符串字面量在 strip 后会变成空格，所以相对时间要在 strip 前的源码上扫，
 * 这里改为：不剥字符串地找 `.add`，但注释仍去掉以免干扰。
 */
function stripCommentsOnly(code: string): string {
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
      out += char;
      index += 1;
      while (index < code.length && code[index] !== quote) {
        if (code[index] === "\\") {
          out += code[index] + (code[index + 1] ?? "");
          index += 2;
          continue;
        }
        out += code[index];
        index += 1;
      }
      if (index < code.length) {
        out += code[index];
        index += 1;
      }
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function splitTopLevelArgs(args: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let mode: "code" | "single" | "double" | "template" = "code";
  for (let index = 0; index < args.length; index += 1) {
    const char = args[index];
    if (mode === "single" || mode === "double") {
      const quote = mode === "single" ? "'" : '"';
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === quote) mode = "code";
      continue;
    }
    if (mode === "template") {
      if (char === "\\") {
        index += 1;
        continue;
      }
      if (char === "`") mode = "code";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      mode = char === "'" ? "single" : char === '"' ? "double" : "template";
      continue;
    }
    if (char === "(" || char === "{" || char === "[") {
      depth += 1;
      continue;
    }
    if (char === ")" || char === "}" || char === "]") {
      depth -= 1;
      if (depth < 0) return null;
      continue;
    }
    if (char === "," && depth === 0) {
      parts.push(args.slice(start, index));
      start = index + 1;
    }
  }
  if (depth !== 0) return null;
  parts.push(args.slice(start));
  return parts;
}

/**
 * 顺序走 `.add`：绝对位置与 `+=` / `-=` 可累计；任一位置读不出来就放弃（返回 null，不误杀）。
 */
function scanRelativeExtentMs(code: string): number | null {
  if (!/\bcreateTimeline\b|\.add\s*\(/.test(code)) return null;
  const text = stripCommentsOnly(code);
  const lists = extractAddArgLists(text);
  if (!lists) return null;
  if (lists.length === 0) return null;

  let cursor = 0;
  let maxEnd = 0;
  let saw = false;
  for (const list of lists) {
    const parts = splitTopLevelArgs(list);
    if (!parts || parts.length === 0) return null;
    const duration = durationInArgs(list);
    const positionRaw = parts.length >= 3 ? parts[parts.length - 1] : "";
    const position = parsePositionLiteral(positionRaw ?? "");
    if (position.kind === "unknown") return null;
    if (position.kind === "abs") cursor = position.value;
    else cursor = Math.max(0, cursor + position.delta);
    const end = cursor + duration;
    if (end > maxEnd) maxEnd = end;
    saw = true;
  }
  return saw ? maxEnd : null;
}

function scanAbsoluteExtentMs(code: string): number | null {
  const text = stripCommentsAndStrings(code);
  if (!/\bcreateTimeline\b|\.add\s*\(/.test(text)) return null;

  const positions: number[] = [];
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
  // 只有 duration、没有绝对位置时，不能用 maxDur 冒充跨度（相对时间片会被误杀）。
  if (positions.length === 0) return null;
  const maxPos = Math.max(...positions);
  const maxDur = durations.length ? Math.max(...durations) : 0;
  return maxPos + maxDur;
}

/**
 * 从 createTimeline / .add 估计最晚时刻。
 * 优先顺序走绝对 / `+=` / `-=`；拿不准返回 null（不做硬拒）。
 */
export function scanTimelineExtentMs(code: string): number | null {
  const relative = scanRelativeExtentMs(code);
  if (relative !== null) return relative;
  return scanAbsoluteExtentMs(code);
}

function minRequiredMs(durationMs: number): number {
  return Math.floor(Math.max(0, durationMs) * MIN_COVERAGE_RATIO);
}

function maxSingleDurationMs(durationMs: number): number {
  return Math.floor(Math.max(0, durationMs) * MAX_SINGLE_DURATION_RATIO);
}

/** 片长 ≥ 30s 且有参考分割时，至少需要的条数。 */
export function minCueCount(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs < CUE_DENSITY_MS) return 0;
  return Math.max(2, Math.floor(durationMs / CUE_DENSITY_MS));
}

function scanLiteralDurations(code: string): number[] {
  const text = stripCommentsAndStrings(code);
  const values: number[] = [];
  for (const match of text.matchAll(/\bduration\s*:\s*(\d{2,})/g)) {
    const value = Number(match[1]);
    if (Number.isFinite(value)) values.push(value);
  }
  return values;
}

function createTimelineProblem(code: string): string | null {
  const text = stripCommentsAndStrings(code);
  if (/\bcreateTimeline\b/.test(text)) return null;
  return "代码里必须出现 createTimeline（并 return 该时间轴）；当前没有扫到 createTimeline。";
}

function singleDurationBlanketProblem(durationMs: number, code: string): string | null {
  if (!Number.isFinite(durationMs) || durationMs < 5_000) return null;
  const limit = maxSingleDurationMs(durationMs);
  if (limit <= 0) return null;
  const values = scanLiteralDurations(code);
  let worst = 0;
  for (const value of values) {
    if (value >= limit && value > worst) worst = value;
  }
  if (worst <= 0) return null;
  return `单段 duration 字面量 ${worst}ms，整片 ${durationMs}ms（上限约 ${limit}ms）；不要用一段动画瞬时铺满全时长，请拆成多步并在时间轴上铺开。`;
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

function cueDensityProblem(durationMs: number, cues: readonly CueDraft[] | null | undefined): string | null {
  const need = minCueCount(durationMs);
  if (need <= 0) return null;
  const count = cues?.length ?? 0;
  if (count >= need) return null;
  if (count === 0) {
    return `参考分割为空，整片 ${durationMs}ms；长片至少需要 ${need} 条（大约每 ${CUE_DENSITY_MS}ms 一条），请按推导步骤写出 json 参考分割，不要省略。`;
  }
  return `参考分割只有 ${count} 条，整片 ${durationMs}ms；长片至少需要 ${need} 条（大约每 ${CUE_DENSITY_MS}ms 一条），请按推导步骤拆开，不要过稀。`;
}

function codeCoverageProblem(durationMs: number, code: string): string | null {
  const extent = scanTimelineExtentMs(code);
  if (extent === null) return null;
  const need = minRequiredMs(durationMs);
  if (extent >= need) return null;
  return `时间轴里扫到的最晚时刻约 ${extent}ms，整片 ${durationMs}ms；请把 createTimeline / add 的位置铺开到至少 ${need}ms（接近片尾），不要把后半段留空。`;
}

/** 断点「附近」半径：窗外时间轴时刻应守恒。 */
export const REVISE_NEAR_MS = 8_000;

/**
 * 收集 `.add(..., 绝对毫秒)` 的位置字面量。
 * 括号扫不清时返回 null（调用方不误杀）；没有绝对位置则返回 []。
 */
export function collectAbsoluteAddTimes(code: string): number[] | null {
  if (!/\bcreateTimeline\b|\.add\s*\(/.test(code)) return [];
  const text = stripCommentsOnly(code);
  const lists = extractAddArgLists(text);
  if (!lists) return null;
  const times: number[] = [];
  for (const list of lists) {
    const parts = splitTopLevelArgs(list);
    if (!parts) return null;
    if (parts.length < 3) continue;
    const position = parsePositionLiteral(parts[parts.length - 1] ?? "");
    if (position.kind === "abs") times.push(position.value);
  }
  return times;
}

/**
 * 顺序走整条 `.add` 链，算出每步的绝对时刻（含 `+=` / `-=`）。
 * 任一位置读不出 → null（整段放弃，不误杀）；没有 .add → []。
 */
export function collectResolvedAddTimes(code: string): number[] | null {
  if (!/\bcreateTimeline\b|\.add\s*\(/.test(code)) return [];
  const text = stripCommentsOnly(code);
  const lists = extractAddArgLists(text);
  if (!lists) return null;
  if (lists.length === 0) return [];

  let cursor = 0;
  const times: number[] = [];
  for (const list of lists) {
    const parts = splitTopLevelArgs(list);
    if (!parts || parts.length === 0) return null;
    const positionRaw = parts.length >= 3 ? parts[parts.length - 1] : "";
    const position = parsePositionLiteral(positionRaw ?? "");
    if (position.kind === "unknown") return null;
    if (position.kind === "abs") cursor = position.value;
    else cursor = Math.max(0, cursor + position.delta);
    times.push(cursor);
  }
  return times;
}

function missingOutsideTimes(
  beforeTimes: readonly number[],
  afterTimes: readonly number[],
  startMs: number,
  endMs: number,
): string | null {
  const outside = beforeTimes.filter((time) => time < startMs || time > endMs);
  if (outside.length === 0) return null;
  const afterSet = new Set(afterTimes);
  const missing = [...new Set(outside)].filter((time) => !afterSet.has(time)).sort((a, b) => a - b);
  if (missing.length === 0) return null;
  const shown = missing.slice(0, 6).join("、");
  return `圈定范围外的时间轴时刻被删掉了（缺 ${shown}ms）。请只改 ${startMs}–${endMs}ms 内的逻辑，保留范围外仍应存在的 tl.add 时刻。`;
}

/**
 * 改写后：圈定窗外原先存在的时间轴时刻必须仍出现。
 * 优先用整条可解析的相对链绝对位置；链扫不清则退回绝对字面量；仍不稳 → null（不误杀）。
 */
export function outsideWindowTimelineProblem(
  before: string,
  after: string,
  startMs: number,
  endMs: number,
): string | null {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;

  const beforeResolved = collectResolvedAddTimes(before);
  const afterResolved = collectResolvedAddTimes(after);
  if (beforeResolved !== null && afterResolved !== null) {
    return missingOutsideTimes(beforeResolved, afterResolved, startMs, endMs);
  }

  const beforeTimes = collectAbsoluteAddTimes(before);
  const afterTimes = collectAbsoluteAddTimes(after);
  if (beforeTimes === null || afterTimes === null) return null;
  return missingOutsideTimes(beforeTimes, afterTimes, startMs, endMs);
}

/** 定稿硬校验：结构与时间铺开。返回可动手改的中文原因（带具体数字），或 null。 */
export function timelineCoverageProblem(
  durationMs: number,
  code: string,
  cues: readonly CueDraft[] | null | undefined,
): string | null {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  return (
    createTimelineProblem(code) ??
    singleDurationBlanketProblem(durationMs, code) ??
    cueCoverageProblem(durationMs, cues) ??
    cueDensityProblem(durationMs, cues) ??
    codeCoverageProblem(durationMs, code)
  );
}
