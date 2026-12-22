import path from "node:path";
import { AppError } from "../src/shared";
import { runHarness, type HarnessResult, type ModelTurn } from "../src/harness";
import { MISSING_API_KEY_MESSAGE } from "../src/shared";
import {
  MAX_CODE_CHARS,
  MAX_CUE_TITLE,
  MAX_CUES,
  DEFAULT_DURATION_MS,
  MAX_DURATION_MS,
  MAX_PROMPT_CHARS,
  MIN_CLIP_MS,
  MIN_DURATION_MS,
} from "../src/shared";
import { codePointSlice } from "../src/shared";
import {
  AGENT_TOOLS,
  WEB_TOOLS,
  hasImageParts,
  hasReasoning,
  hasToolImageParts,
  moveToolImagesToUser,
  readModelReply,
  stripImages,
  stripReasoning,
  type ChatMessage,
  type ContentPart,
  type TurnResult,
} from "../src/agent-protocol";
import { PRESET_BASE_INPUT, PRESET_MODEL, buildChatBody, normalizeBaseUrl, parseReasoningEffort, scrubText, type ReasoningEffort } from "../src/providers";
import { readSkillSlugs } from "../src/skills";
import type { CueDraft, GenerateRequest, ReferenceAttachment } from "../src/types";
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

const MAX_REFERENCES = 6;
const MAX_REF_TEXT_TOTAL = 60_000;
const MAX_REF_IMAGE_URL = 4_500_000;

function readReferences(value: unknown): ReferenceAttachment[] {
  if (!Array.isArray(value)) return [];
  const out: ReferenceAttachment[] = [];
  let totalText = 0;
  for (const item of value) {
    if (out.length >= MAX_REFERENCES) break;
    if (!item || typeof item !== "object") continue;
    const record = item as { name?: unknown; kind?: unknown; text?: unknown; imageUrl?: unknown };
    const name = typeof record.name === "string" ? record.name.trim().slice(0, 160) : "";
    const kind = record.kind;
    if (!name || (kind !== "image" && kind !== "pdf" && kind !== "docx" && kind !== "text")) continue;
    if (kind === "image") {
      const url = typeof record.imageUrl === "string" ? record.imageUrl.trim() : "";
      if (!url.startsWith("data:image/") || url.length > MAX_REF_IMAGE_URL) continue;
      out.push({ name, kind, imageUrl: url });
    } else {
      const raw = typeof record.text === "string" ? record.text.trim() : "";
      if (!raw) continue;
      const budget = Math.max(0, MAX_REF_TEXT_TOTAL - totalText);
      if (budget === 0) continue;
      const text = raw.length > budget ? raw.slice(0, budget) : raw;
      totalText += text.length;
      out.push({ name, kind, text });
    }
  }
  return out;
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
  const references = readReferences(body.references);
  const workspaceFiles = Array.isArray(body.workspaceFiles)
    ? body.workspaceFiles
        .filter((item): item is string => typeof item === "string")
        .map((s) => s.trim().replace(/\\/g, "/"))
        .filter((s) => s.length > 0 && s.length <= 260)
        .slice(0, 40)
    : [];
  const refsField = {
    ...(references.length > 0 ? { references } : {}),
    ...(workspaceFiles.length > 0 ? { workspaceFiles } : {}),
  };
  if (body.mode === "create") {
    const { durationMs, durationAuto } = readCreateDuration(body);
    return {
      mode: "create",
      prompt,
      durationMs,
      ...(durationAuto ? { durationAuto: true } : {}),
      skills: skills.skills,
      ...refsField,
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
      ...refsField,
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
    ...refsField,
  };
}

const MAX_MESSAGE_CHARS = 4_000_000;

export async function completeChat(target: ChatTarget, messages: ModelTurn[], secrets: string[] = []): Promise<string> {
  if (messages.length === 0 || messages.some((message) => !message.content.trim())) {
    throw new AppError("请求格式不对", 400, "bad_request");
  }
  const total = messages.reduce((sum, message) => sum + message.content.length, 0);
  if (total > MAX_MESSAGE_CHARS) throw new AppError("请求太大了", 400, "bad_request");
  const body = buildChatBody(
    target.model,
    messages.map((message) => ({ role: message.role, content: message.content })),
    target.thinking,
  );
  const attempt = await postChat(target, body, secrets);
  if (attempt.status < 200 || attempt.status >= 300) raiseAttempt(attempt);
  if (attempt.payload === null) throw new AppError("返回内容无法识别", 502, "upstream");
  return extractMessageContent(attempt.payload);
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

// ---- 单轮对话：前端 agent 循环逐轮调用，工具由前端执行 ----

const TURN_MESSAGE_CHARS = 24_000_000;

function readTurnMessages(value: unknown): ChatMessage[] {
  if (!Array.isArray(value) || value.length === 0) throw new AppError("请求格式不对", 400, "bad_request");
  const out: ChatMessage[] = [];
  let total = 0;
  for (const item of value) {
    if (!item || typeof item !== "object") throw new AppError("请求格式不对", 400, "bad_request");
    const record = item as Record<string, unknown>;
    const role = record.role;
    if (role !== "system" && role !== "user" && role !== "assistant" && role !== "tool") {
      throw new AppError("请求格式不对", 400, "bad_request");
    }
    const message: ChatMessage = { role, content: null };
    if (typeof record.content === "string" || record.content === null || record.content === undefined) {
      message.content = typeof record.content === "string" ? record.content : null;
    } else if (Array.isArray(record.content)) {
      const parts: ContentPart[] = [];
      for (const part of record.content) {
        if (!part || typeof part !== "object") continue;
        const p = part as { type?: unknown; text?: unknown; image_url?: { url?: unknown } };
        if (p.type === "text" && typeof p.text === "string") parts.push({ type: "text", text: p.text });
        if (p.type === "image_url" && typeof p.image_url?.url === "string" && p.image_url.url.startsWith("data:image/")) {
          parts.push({ type: "image_url", image_url: { url: p.image_url.url } });
        }
      }
      message.content = parts;
    } else {
      throw new AppError("请求格式不对", 400, "bad_request");
    }
    if (typeof record.reasoning_content === "string") message.reasoning_content = record.reasoning_content;
    if (role === "tool" && typeof record.tool_call_id === "string") message.tool_call_id = record.tool_call_id;
    if (role === "assistant" && Array.isArray(record.tool_calls)) {
      message.tool_calls = record.tool_calls as ChatMessage["tool_calls"];
    }
    total += JSON.stringify(message.content ?? "").length;
    out.push(message);
  }
  if (total > TURN_MESSAGE_CHARS) throw new AppError("请求太大了", 400, "bad_request");
  return out;
}

export function parseTurnRequest(value: unknown): { messages: ChatMessage[]; tools: boolean; reasoningEffort: ReasoningEffort; webTools: boolean } {
  const body = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    messages: readTurnMessages(body.messages),
    tools: body.tools === true,
    reasoningEffort: parseReasoningEffort(body.reasoningEffort),
    webTools: body.webTools === true,
  };
}

type Attempt = { status: number; payload: unknown; detail: string };

// 上游偶发瞬断（非 JSON 响应、5xx、断连）短退避重试；401/403/429、余额不足与超时不重试。
const TRANSIENT_RETRY_DELAYS_MS = [1_500, 3_000];

function isBalanceError(detail: string): boolean {
  return /insufficient|balance|quota|余额|欠费/i.test(detail);
}

function isTransientAttempt(attempt: Attempt): boolean {
  if (isBalanceError(attempt.detail)) return false;
  if (attempt.status >= 500) return true;
  return attempt.status >= 200 && attempt.status < 300 && attempt.payload === null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function postChatRetrying(target: ChatTarget, body: Record<string, unknown>, secrets: string[]): Promise<Attempt> {
  for (let retry = 0; ; retry += 1) {
    let attempt: Attempt | null = null;
    let failure: unknown = null;
    try {
      attempt = await postChat(target, body, secrets);
    } catch (error) {
      if (!(error instanceof AppError) || error.message !== "无法连接") throw error;
      failure = error;
    }
    const transient = attempt ? isTransientAttempt(attempt) : true;
    if (!transient || retry >= TRANSIENT_RETRY_DELAYS_MS.length) {
      if (attempt) return attempt;
      throw failure;
    }
    await sleep(TRANSIENT_RETRY_DELAYS_MS[retry]!);
  }
}

async function postChat(target: ChatTarget, body: Record<string, unknown>, secrets: string[]): Promise<Attempt> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (target.key) headers.authorization = `Bearer ${target.key}`;
  let response: Response;
  try {
    response = await fetch(target.chatUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(1_200_000),
      redirect: "manual",
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") throw new AppError("请求超时", 504, "timeout");
    throw new AppError("无法连接", 502, "upstream");
  }
  const text = await response.text().catch(() => "");
  let payload: unknown = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  let detail = "";
  if (payload && typeof payload === "object") {
    const err = (payload as { error?: unknown }).error;
    if (typeof err === "string") detail = err;
    else if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
      detail = (err as { message: string }).message;
    } else if (typeof (payload as { message?: unknown }).message === "string") {
      detail = (payload as { message: string }).message;
    }
  }
  return { status: response.status, payload, detail: scrubText(detail, [target.key, ...secrets]) };
}

function raiseAttempt(attempt: Attempt): never {
  if (attempt.status === 401 || attempt.status === 403) throw new AppError("密钥被拒绝", 502, "upstream");
  if (attempt.status === 429) throw new AppError("请求过于频繁", 502, "upstream");
  throw new AppError(
    attempt.detail ? `请求失败：${attempt.detail}` : `请求失败（${attempt.status}）`,
    502,
    "upstream",
  );
}

function shortDetail(detail: string): string {
  return detail ? `（${detail.slice(0, 120)}）` : "";
}

export async function completeTurn(
  target: ChatTarget,
  input: { messages: ChatMessage[]; tools: boolean; reasoningEffort?: ReasoningEffort; webTools?: boolean },
  secrets: string[] = [],
): Promise<TurnResult> {
  if (!target.model.trim()) throw new AppError("未配置模型", 400, "missing_api_key");
  if (!target.key.trim() && !target.local) throw new AppError(MISSING_API_KEY_MESSAGE, 400, "missing_api_key");
  const notes: string[] = [];
  let messages = input.messages;
  const effort = parseReasoningEffort(input.reasoningEffort);
  let thinking = true;
  let tools = input.tools;
  let toolsDisabled = false;
  let imagesDisabled = false;
  let movedImages = false;
  let droppedReasoning = false;
  for (let attemptIndex = 0; attemptIndex < 7; attemptIndex += 1) {
    const body = thinking
      ? buildChatBody(target.model, messages as unknown as { role: string; content: string }[], target.thinking, undefined, effort)
      : buildChatBody(target.model, messages as unknown as { role: string; content: string }[], false, undefined, "off");
    if (tools) {
      body.tools = input.webTools ? [...AGENT_TOOLS, ...WEB_TOOLS] : AGENT_TOOLS;
      body.tool_choice = "auto";
    }
    const attempt = await postChatRetrying(target, body, secrets);
    if (attempt.status >= 200 && attempt.status < 300) {
      if (attempt.payload === null) throw new AppError("返回内容无法识别", 502, "upstream");
      const usage = attempt.payload && typeof attempt.payload === "object" ? (attempt.payload as { usage?: unknown }).usage : undefined;
      return {
        ...readModelReply(attempt.payload),
        notes,
        toolsDisabled,
        imagesDisabled,
        ...(usage && typeof usage === "object" ? { usage } : {}),
      };
    }
    if (attempt.status === 401 || attempt.status === 403 || attempt.status === 429) raiseAttempt(attempt);
    const why = shortDetail(attempt.detail);
    // 拒绝原因没提图片，但请求里带着放在 tool 消息里的截图时，先试着把截图挪到 user 消息。
    const mentionsImages =
      /image|vision|multimodal|图片|图像/i.test(attempt.detail) ||
      (!movedImages && hasToolImageParts(messages) && !/reasoning/i.test(attempt.detail) && !thinking);
    const mentionsReasoning = /reasoning/i.test(attempt.detail);
    if (thinking && !/image|vision|multimodal|图片|图像/i.test(attempt.detail) && !mentionsReasoning) {
      thinking = false;
      notes.push(`服务商拒绝了带 thinking 的请求${why}，已去掉 thinking 重试。`);
      continue;
    }
    if (!droppedReasoning && hasReasoning(messages) && (mentionsReasoning || (!mentionsImages && !tools))) {
      droppedReasoning = true;
      messages = stripReasoning(messages);
      notes.push(`回传思考内容被拒绝${why}，已去掉回传的思考内容重试。`);
      continue;
    }
    if (tools && !mentionsImages) {
      tools = false;
      toolsDisabled = true;
      notes.push(`当前模型或服务商不接受工具调用${why}，已退回纯文字流程。`);
      continue;
    }
    if (!movedImages && hasToolImageParts(messages)) {
      movedImages = true;
      messages = moveToolImagesToUser(messages);
      notes.push(`截图放在工具消息里被拒绝${why}，已改放到随后的 user 消息重试。`);
      continue;
    }
    if (!imagesDisabled && hasImageParts(messages)) {
      imagesDisabled = true;
      messages = stripImages(messages);
      notes.push(`当前模型或服务商不接受图片${why}，已退回纯文字，截图不再发送。`);
      continue;
    }
    raiseAttempt(attempt);
  }
  throw new AppError("请求失败", 502, "upstream");
}
