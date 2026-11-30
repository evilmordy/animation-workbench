import { finalizeModelCode } from "../src/code";
import { AppError } from "../src/errors";
import { MISSING_API_KEY_MESSAGE } from "../src/messages";
import type { GenerateRequest } from "../src/types";
import { buildUserMessage, SYSTEM_PROMPT } from "./prompt";

// deepseek-chat 已于 2026-07-24 停用。官方文档当前默认模型是 deepseek-flash。
export const DEEPSEEK_MODEL = "deepseek-flash";
export const DEEPSEEK_URL = "https://api.deepseek.com/chat/completions";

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
    throw new AppError("DeepSeek 返回了无法识别的内容。", 502, "upstream");
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || !choices[0] || typeof choices[0] !== "object") {
    throw new AppError("DeepSeek 没有返回内容。", 502, "upstream");
  }
  const message = (choices[0] as { message?: unknown }).message;
  if (!message || typeof message !== "object") {
    throw new AppError("DeepSeek 没有返回内容。", 502, "upstream");
  }
  const content = contentToString((message as { content?: unknown }).content).trim();
  if (content) return content;
  const reasoning = (message as { reasoning_content?: unknown }).reasoning_content;
  if (typeof reasoning === "string" && reasoning.trim()) {
    throw new AppError("模型只返回了思考过程，没有返回代码。请再试一次。", 502, "upstream");
  }
  throw new AppError("模型没有返回动画代码。", 422, "empty_code");
}

function isMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 180_000;
}

export function parseGenerateRequest(value: unknown): GenerateRequest {
  if (!value || typeof value !== "object") {
    throw new AppError("请求格式不对。", 400, "bad_request");
  }
  const body = value as Record<string, unknown>;
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) throw new AppError("这一段的 prompt 是空的。", 400, "bad_request");
  if (prompt.length > 4_000) throw new AppError("prompt 太长了（最多 4000 字）。", 400, "bad_request");
  if (!isMs(body.startMs) || !isMs(body.endMs) || !isMs(body.durationMs) || body.endMs <= body.startMs) {
    throw new AppError("这一段的时间范围不对。", 400, "bad_request");
  }
  if (Math.abs(body.durationMs - (body.endMs - body.startMs)) > 1) {
    throw new AppError("这一段的时间范围不对。", 400, "bad_request");
  }
  const previousPrompt = typeof body.previousPrompt === "string" ? body.previousPrompt.trim().slice(0, 4_000) : "";
  const nextPrompt = typeof body.nextPrompt === "string" ? body.nextPrompt.trim().slice(0, 4_000) : "";
  return {
    prompt,
    startMs: Math.round(body.startMs),
    endMs: Math.round(body.endMs),
    durationMs: Math.round(body.endMs - body.startMs),
    previousPrompt,
    nextPrompt,
  };
}

function scrub(text: string, key: string): string {
  const hidden = key ? text.replaceAll(key, "…") : text;
  return hidden.replace(/\s+/g, " ").trim().slice(0, 180);
}

export async function generateSegment(key: string, input: GenerateRequest): Promise<string> {
  if (!key.trim()) throw new AppError(MISSING_API_KEY_MESSAGE, 400, "missing_api_key");
  let response: Response;
  try {
    response = await fetch(DEEPSEEK_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserMessage(input) },
        ],
        thinking: { type: "disabled" },
        stream: false,
        max_tokens: 4096,
      }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new AppError("DeepSeek 请求超时，请再试一次。", 504, "timeout");
    }
    throw new AppError("无法连接 DeepSeek。请检查网络后再试。", 502, "upstream");
  }

  if (!response.ok) {
    let detail = "";
    try {
      const payload = (await response.json()) as { error?: { message?: unknown } };
      detail = typeof payload.error?.message === "string" ? payload.error.message : "";
    } catch {
      detail = "";
    }
    detail = scrub(detail, key);
    if (response.status === 401 || response.status === 403) {
      throw new AppError(
        "DeepSeek 拒绝了这个密钥。请检查 DEEPSEEK_API_KEY 或 AWB_VISION_API_KEY。",
        502,
        "upstream",
      );
    }
    if (response.status === 429) {
      throw new AppError("DeepSeek 请求过于频繁，请稍后再试。", 502, "upstream");
    }
    throw new AppError(
      detail ? `DeepSeek 请求失败：${detail}` : `DeepSeek 请求失败（${response.status}）。`,
      502,
      "upstream",
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new AppError("DeepSeek 返回了无法识别的内容。", 502, "upstream");
  }
  return finalizeModelCode(extractMessageContent(payload));
}
