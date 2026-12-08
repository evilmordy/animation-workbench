import path from "node:path";
import { AppError } from "../src/errors";
import { runHarness, type HarnessResult, type ModelTurn } from "../src/harness";
import { MISSING_API_KEY_MESSAGE } from "../src/messages";
import {
  MAX_CODE_CHARS,
  MAX_CUE_TITLE,
  MAX_CUES,
  DEFAULT_DURATION_MS,
  MAX_DURATION_MS,
  MAX_PROMPT_CHARS,
  MIN_CLIP_MS,
  MIN_DURATION_MS,
} from "../src/constants";
import { codePointSlice } from "../src/text";
import { PRESET_BASE_INPUT, PRESET_MODEL, buildChatBody, normalizeBaseUrl, scrubText } from "../src/providers";
import { readSkillSlugs } from "../src/skills";
import type { CueDraft, GenerateRequest } from "../src/types";
import { loadSkillTexts } from "./skills";

// deepseek-chat 已于 2026-07-24 停用。官方文档当前默认模型是 deepseek-flash。
export const DEEPSEEK_MODEL = PRESET_MODEL;
export const DEEPSEEK_URL = normalizeBaseUrl(PRESET_BASE_INPUT).chatUrl;

export type ChatTarget = {
  key: string;
  model: string;
  chatUrl: string;
  local: boolean;
  thinking: boolean;
};

export function resolveApiKey(fileEnv: Record<string, string>): string {
  const candidates = [
    process.env.DEEPSEEK_API_KEY,
    fileEnv.DEEPSEEK_API_KEY,
    process.env.AWB_VISION_API_KEY,
    fileEnv.AWB_VISION_API_KEY,
  ];
  for (const value of candidates) {
    const trimmed = value?.trim() ?? "";
    if (trimmed) return trimmed;
  }
  return "";
}

function contentToString(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string") return part.text;
      return "";
    })
    .join("\n");
}

export function extractMessageContent(payload: unknown): string {
  if (!payload || typeof payload !== "object") {
    throw new AppError("返回内容无法识别", 502, "upstream");
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== "object") {
    throw new AppError("没有返回内容", 502, "upstream");
  }
  const message = (choices[0] as { message?: unknown }).message;
  if (!message || typeof message !== "object") {
    throw new AppError("没有返回内容", 502, "upstream");
  }
  const content = contentToString((message as { content?: unknown }).content).trim();
  if (content) return content;
  const reasoning = (message as { reasoning_content?: unknown }).reasoning_content;
  if (typeof reasoning === "string" && reasoning.trim()) {
    throw new AppError("没有返回代码", 502, "upstream");
  }
  throw new AppError("没有返回代码", 422, "empty_code");
}

function readPrompt(value: unknown): string {
  const prompt = typeof value === "string" ? value.trim() : "";
  if (!prompt) throw new AppError("需要 Prompt", 400, "bad_request");
  if (prompt.length > MAX_PROMPT_CHARS) throw new AppError("Prompt 太长", 400, "bad_request");
  return prompt;
}

function readDuration(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_DURATION_MS || value > MAX_DURATION_MS) {
    throw new AppError("时长不对", 400, "bad_request");
  }
  return value;
}

function readCues(value: unknown): CueDraft[] {
  if (!Array.isArray(value)) return [];
  const cues: CueDraft[] = [];
  for (const item of value) {
    if (cues.length >= MAX_CUES) break;
    if (!item || typeof item !== "object") continue;
    const record = item as { timeMs?: unknown; title?: unknown };
    if (typeof record.timeMs !== "number" || !Number.isFinite(record.timeMs)) continue;
    if (typeof record.title !== "string") continue;
    const title = codePointSlice(record.title.trim(), MAX_CUE_TITLE);
    if (!title) continue;
    cues.push({ timeMs: Math.round(record.timeMs), title });
  }
  return cues;
}

function readCreateDuration(body: Record<string, unknown>): { durationMs: number; durationAuto: boolean } {
  const durationAuto = body.durationAuto === true;
  if (durationAuto) {
    if (body.durationMs === undefined || body.durationMs === null) {
      return { durationMs: DEFAULT_DURATION_MS, durationAuto: true };
    }
    return { durationMs: readDuration(body.durationMs), durationAuto: true };
  }
  return { durationMs: readDuration(body.durationMs), durationAuto: false };
}

export function parseGenerateRequest(value: unknown): GenerateRequest {
  if (!value || typeof value !== "object") {
    throw new AppError("请求格式不对", 400, "bad_request");
  }
  const body = value as Record<string, unknown>;
  const prompt = readPrompt(body.prompt);
  const skills = readSkillSlugs(body.skills);
  if (!skills.ok) throw new AppError(skills.message, 400, "bad_request");
  if (body.mode === "create") {
    const { durationMs, durationAuto } = readCreateDuration(body);
    return {
      mode: "create",
      prompt,
      durationMs,
      ...(durationAuto ? { durationAuto: true } : {}),
      skills: skills.skills,
    };
  }
  const durationMs = readDuration(body.durationMs);
  if (body.mode !== "revise" && body.mode !== "revise-clip") throw new AppError("请求格式不对", 400, "bad_request");
  if (typeof body.code !== "string" || body.code.length > MAX_CODE_CHARS) {
    throw new AppError("代码太长", 400, "bad_request");
  }
  const cues = readCues(body.cues);
  if (body.mode === "revise-clip") {
    if (
      typeof body.startMs !== "number" ||
      !Number.isInteger(body.startMs) ||
      typeof body.endMs !== "number" ||
      !Number.isInteger(body.endMs) ||
      body.startMs < 0 ||
      body.endMs > durationMs ||
      body.endMs - body.startMs < MIN_CLIP_MS
    ) {
      throw new AppError("时间区间不对", 400, "bad_request");
    }
    return {
      mode: "revise-clip",
      prompt,
      startMs: body.startMs,
      endMs: body.endMs,
      durationMs,
      code: body.code,
      cues,
      skills: skills.skills,
    };
  }
  if (typeof body.timeMs !== "number" || !Number.isInteger(body.timeMs) || body.timeMs < 0 || body.timeMs > durationMs) {
    throw new AppError("时间点不对", 400, "bad_request");
  }
  return {
    mode: "revise",
    prompt,
    timeMs: body.timeMs,
    durationMs,
    code: body.code,
    cues,
    skills: skills.skills,
  };
}

const MAX_MESSAGE_CHARS = 4_000_000;

export async function completeChat(target: ChatTarget, messages: ModelTurn[], secrets: string[] = []): Promise<string> {
  if (messages.length === 0 || messages.some((message) => !message.content.trim())) {
    throw new AppError("请求格式不对", 400, "bad_request");
  }
  const total = messages.reduce((sum, message) => sum + message.content.length, 0);
  if (total > MAX_MESSAGE_CHARS) throw new AppError("请求太大了", 400, "bad_request");
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (target.key) headers.authorization = `Bearer ${target.key}`;
  let response: Response;
  try {
    response = await fetch(target.chatUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(
        buildChatBody(
          target.model,
          messages.map((message) => ({ role: message.role, content: message.content })),
          target.thinking,
        ),
      ),
      signal: AbortSignal.timeout(1_200_000),
      redirect: "manual",
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new AppError("请求超时", 504, "timeout");
    }
    throw new AppError("无法连接", 502, "upstream");
  }

  if (!response.ok) {
    let detail = "";
    try {
      const payload = (await response.json()) as { error?: { message?: unknown } };
      detail = typeof payload.error?.message === "string" ? payload.error.message : "";
    } catch {
      detail = "";
    }
    detail = scrubText(detail, [target.key, ...secrets]);
    if (response.status === 401 || response.status === 403) {
      throw new AppError("密钥被拒绝", 502, "upstream");
    }
    if (response.status === 429) {
      throw new AppError("请求过于频繁", 502, "upstream");
    }
    throw new AppError(detail ? `请求失败：${detail}` : `请求失败（${response.status}）`, 502, "upstream");
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AppError("返回内容无法识别", 502, "upstream");
  }
  return extractMessageContent(payload);
}

export function repoSkillsDir(): string {
  return path.join(process.cwd(), "skills");
}

export async function generateFilm(
  target: ChatTarget,
  input: GenerateRequest,
  secrets: string[] = [],
  builtinDir = repoSkillsDir(),
  userDir: string | null = null,
): Promise<HarnessResult> {
  if (!target.model.trim()) throw new AppError("未配置模型", 400, "missing_api_key");
  if (!target.key.trim() && !target.local) throw new AppError(MISSING_API_KEY_MESSAGE, 400, "missing_api_key");
  const loaded = await loadSkillTexts(builtinDir, userDir, input.skills ?? []);
  if (!loaded.ok) throw new AppError(loaded.message, 400, "bad_request");
  return runHarness(input, (messages) => completeChat(target, messages, secrets), loaded.skills);
}
