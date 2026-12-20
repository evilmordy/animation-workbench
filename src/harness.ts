import { SYSTEM_PROMPT, buildUserContent, buildUserMessage } from "../server/prompt";
import type { ChatMessage } from "./agent-protocol";
import { finalizeModelCode } from "./film-code";
import { AppError } from "./shared";
import { extractCues, extractFilmJson, parseFilmResponse } from "./film-code";
import { applyPatches, hasPatchMarker, parsePatches, scopeProblem, shellProblem } from "./patch";
import { composeSystemPrompt, type SkillText } from "./skills";
import {
  outsideWindowTimelineProblem,
  REVISE_NEAR_MS,
  timelineCoverageProblem,
} from "./timeline";
import type { CueDraft, GenerateRequest, ProjectScene, SubtitleLine } from "./types";

export const MAX_HARNESS_STEPS = 4;

export type ModelTurn = {
  role: "system" | "user" | "assistant";
  content: string;
};

export type ModelComplete = (messages: ModelTurn[]) => Promise<string>;

export type HarnessResult =
  | {
      ok: true;
      code: string;
      cues: CueDraft[] | null;
      steps: number;
      mode: GenerateRequest["mode"];
      durationMs?: number;
      scenes?: ProjectScene[];
      subtitles?: SubtitleLine[];
    }
  | {
      ok: false;
      message: string;
      steps: number;
      mode: GenerateRequest["mode"];
    };

type Interpreted =
  | { ok: true; code: string; cues: CueDraft[] | null; durationMs?: number }
  | { ok: false; problem: string };


type ReviseWindow = { startMs: number; endMs: number };

export function reviseWindowOf(input: GenerateRequest): ReviseWindow | null {
  if (input.mode === "revise-clip") {
    return { startMs: input.startMs, endMs: input.endMs };
  }
  if (input.mode === "revise") {
    return {
      startMs: Math.max(0, input.timeMs - REVISE_NEAR_MS),
      endMs: Math.min(input.durationMs, input.timeMs + REVISE_NEAR_MS),
    };
  }
  return null;
}

function problemOf(error: unknown): string {
  if (error instanceof AppError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "没有返回代码";
}

function createDurationAuto(input: GenerateRequest): boolean {
  return input.mode === "create" && input.durationAuto === true;
}

function resolveCoverageDuration(
  input: GenerateRequest,
  modelDurationMs: number | null,
): { ok: true; durationMs: number; reportDuration: boolean } | { ok: false; problem: string } {
  if (createDurationAuto(input)) {
    if (modelDurationMs === null) {
      return { ok: false, problem: "请在 json 中给出 2000–180000 的 durationMs" };
    }
    return { ok: true, durationMs: modelDurationMs, reportDuration: true };
  }
  // 手填 / revise：以用户（或当前项目）时长为准，忽略模型乱写的 durationMs。
  return { ok: true, durationMs: input.durationMs, reportDuration: false };
}

function interpretFull(
  raw: string,
  original: string | null,
  input: GenerateRequest,
  window: ReviseWindow | null,
): Interpreted {
  try {
    const film = parseFilmResponse(raw);
    if (original !== null) {
      const shell = shellProblem(original, film.code);
      if (shell) return { ok: false, problem: shell };
      if (window) {
        const outside = outsideWindowTimelineProblem(
          original,
          film.code,
          window.startMs,
          window.endMs,
        );
        if (outside) return { ok: false, problem: outside };
      }
    }
    const resolved = resolveCoverageDuration(input, film.durationMs);
    if (!resolved.ok) return { ok: false, problem: resolved.problem };
    const coverage = timelineCoverageProblem(resolved.durationMs, film.code, film.cues);
    if (coverage) return { ok: false, problem: coverage };
    return {
      ok: true,
      code: film.code,
      cues: film.cues,
      durationMs: resolved.reportDuration ? resolved.durationMs : undefined,
    };
  } catch (error) {
    return { ok: false, problem: problemOf(error) };
  }
}

function interpretPatch(
  original: string,
  raw: string,
  input: GenerateRequest,
  window: ReviseWindow | null,
): Interpreted {
  const parsed = parsePatches(raw);
  if (!parsed.ok) return parsed;
  const applied = applyPatches(original, parsed.patches);
  if (!applied.ok) return applied;
  const scope = scopeProblem(original, parsed.patches);
  if (scope) return { ok: false, problem: scope };
  try {
    const code = finalizeModelCode(applied.code);
    const shell = shellProblem(original, code);
    if (shell) return { ok: false, problem: shell };
    if (window) {
      const outside = outsideWindowTimelineProblem(original, code, window.startMs, window.endMs);
      if (outside) return { ok: false, problem: outside };
    }
    const meta = extractFilmJson(raw);
    const resolved = resolveCoverageDuration(input, meta.durationMs);
    if (!resolved.ok) return { ok: false, problem: resolved.problem };
    const cues = meta.cues ?? extractCues(raw);
    const coverage = timelineCoverageProblem(resolved.durationMs, code, cues);
    if (coverage) return { ok: false, problem: coverage };
    return {
      ok: true,
      code,
      cues,
      durationMs: resolved.reportDuration ? resolved.durationMs : undefined,
    };
  } catch (error) {
    return { ok: false, problem: problemOf(error) };
  }
}

export function interpret(input: GenerateRequest, raw: string): Interpreted {
  const text = raw.replace(/^\uFEFF/, "");
  const window = reviseWindowOf(input);
  if (input.mode === "create") {
    if (hasPatchMarker(text)) {
      return { ok: false, problem: "请输出完整的 js 代码块，不要使用 SEARCH/REPLACE。" };
    }
    return interpretFull(text, null, input, null);
  }
  if (!input.code.trim()) {
    if (hasPatchMarker(text)) {
      return { ok: false, problem: "当前还没有代码，请输出完整的 js 代码块。" };
    }
    return interpretFull(text, input.code, input, window);
  }
  if (hasPatchMarker(text)) return interpretPatch(input.code, text, input, window);
  return interpretFull(text, input.code, input, window);
}

function observation(problem: string): string {
  return `校验没有通过，代码没有写入。请对照最初给出的当前代码重新输出，不要解释。按问题里的具体数字改（可用 SEARCH/REPLACE）。\n\n问题：${problem}`;
}

export function summarizeFailure(problem: string, steps: number): string {
  const retries = Math.max(0, steps - 1);
  const detail = problem.trim();
  if (!detail) return `已重试 ${retries} 次，${failureKind(problem)}，已保留原代码`;
  return `已重试 ${retries} 次，${failureKind(problem)}，已保留原代码。${detail}`;
}

function failureKind(problem: string): string {
  if (/没有命中|命中了|SEARCH 是空的|补丁不完整/.test(problem)) return "补丁仍未命中";
  if (/收窄|几乎是整片|覆盖了整片|删掉了|补丁太多|圈定范围外|范围外仍应存在/.test(problem)) return "改动仍超出局部";
  if (/禁止的库|旧版 anime/.test(problem)) return "仍含禁止的写法";
  if (/请在 json 中给出.*durationMs/.test(problem)) return "仍未给出时长";
  if (/参考分割|时间轴|后半段留空|铺开到至少|createTimeline|单段 duration|瞬时铺满|过稀/.test(problem)) return "时间轴仍未铺满";
  if (/无法解析|不完整|空函数|空壳|截断/.test(problem)) return "语法仍有错";
  return "仍未通过校验";
}

export function openingMessages(input: GenerateRequest, skills: readonly SkillText[] = []): ModelTurn[] {
  const composed = composeSystemPrompt(SYSTEM_PROMPT, skills);
  if (!composed.ok) throw new AppError(composed.message, 400, "bad_request");
  return [
    { role: "system", content: composed.prompt },
    { role: "user", content: buildUserMessage(input) },
  ];
}

export function openingChatMessages(input: GenerateRequest, skills: readonly SkillText[] = []): ChatMessage[] {
  const composed = composeSystemPrompt(SYSTEM_PROMPT, skills);
  if (!composed.ok) throw new AppError(composed.message, 400, "bad_request");
  return [
    { role: "system", content: composed.prompt },
    { role: "user", content: buildUserContent(input) },
  ];
}

export async function runHarness(
  input: GenerateRequest,
  complete: ModelComplete,
  skills: readonly SkillText[] = [],
): Promise<HarnessResult> {
  const messages: ModelTurn[] = openingMessages(input, skills);
  let lastProblem = "仍未通过校验";
  for (let step = 1; step <= MAX_HARNESS_STEPS; step += 1) {
    let raw = "";
    try {
      raw = await complete(messages);
    } catch (error) {
      if (error instanceof AppError && error.message === "没有返回代码") {
        raw = "";
      } else {
        throw error;
      }
    }
    const outcome = interpret(input, raw);
    if (outcome.ok) {
      return {
        ok: true,
        code: outcome.code,
        cues: outcome.cues,
        steps: step,
        mode: input.mode,
        durationMs: outcome.durationMs,
      };
    }
    lastProblem = outcome.problem;
    messages.push({ role: "assistant", content: raw });
    messages.push({ role: "user", content: observation(outcome.problem) });
  }
  return {
    ok: false,
    message: summarizeFailure(lastProblem, MAX_HARNESS_STEPS),
    steps: MAX_HARNESS_STEPS,
    mode: input.mode,
  };
}
