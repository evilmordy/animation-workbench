import { parseFilmResponse } from "./film";
import { AppError } from "./errors";
import { SYSTEM_PROMPT, buildUserMessage } from "../server/prompt";
import type { CueDraft, GenerateRequest } from "./types";
import { invokeCommand, isDesktop, readFailure } from "./tauri";

export class ApiError extends Error {
  readonly errorCode: string;

  constructor(message: string, errorCode: string) {
    super(message);
    this.name = "ApiError";
    this.errorCode = errorCode;
  }
}

export type KeyStatus = {
  hasApiKey: boolean;
  model: string;
};

export type FilmResult = {
  code: string;
  cues: CueDraft[] | null;
};

function failureMessage(payload: unknown, fallback: string): ApiError {
  const failure = readFailure(payload);
  if (!failure) return new ApiError(fallback, "upstream");
  return new ApiError(failure.message, failure.code);
}

function readResultCues(value: unknown): CueDraft[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  const cues: CueDraft[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as { timeMs?: unknown; title?: unknown };
    if (typeof record.timeMs !== "number" || typeof record.title !== "string") continue;
    cues.push({ timeMs: record.timeMs, title: record.title });
  }
  return cues;
}

function readKeyStatus(payload: unknown): KeyStatus {
  if (!payload || typeof payload !== "object") throw new ApiError("无法检查", "status");
  const body = payload as { hasApiKey?: unknown; model?: unknown };
  return {
    hasApiKey: body.hasApiKey === true,
    model: typeof body.model === "string" ? body.model : "",
  };
}

export async function fetchStatus(): Promise<KeyStatus> {
  if (isDesktop()) {
    try {
      return readKeyStatus(await invokeCommand<unknown>("api_key_status"));
    } catch (error) {
      throw failureMessage(error, "无法检查");
    }
  }
  const response = await fetch("/api/status");
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, "无法检查");
  return readKeyStatus(payload);
}

export async function saveApiKey(key: string): Promise<KeyStatus> {
  try {
    return readKeyStatus(await invokeCommand<unknown>("save_api_key", { key }));
  } catch (error) {
    throw failureMessage(error, "钥匙串不可用");
  }
}

export async function clearApiKey(): Promise<KeyStatus> {
  try {
    return readKeyStatus(await invokeCommand<unknown>("clear_api_key"));
  } catch (error) {
    throw failureMessage(error, "钥匙串不可用");
  }
}

async function requestFilmDesktop(input: GenerateRequest): Promise<FilmResult> {
  let content: string;
  try {
    content = await invokeCommand<string>("generate", {
      system: SYSTEM_PROMPT,
      user: buildUserMessage(input),
    });
  } catch (error) {
    throw failureMessage(error, "无法连接生成服务");
  }
  try {
    return parseFilmResponse(content);
  } catch (error) {
    if (error instanceof AppError) throw new ApiError(error.message, error.errorCode);
    throw error;
  }
}

export async function requestFilm(input: GenerateRequest): Promise<FilmResult> {
  if (isDesktop()) return requestFilmDesktop(input);
  let response: Response;
  try {
    response = await fetch("/api/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch {
    throw new ApiError("无法连接生成服务", "network");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, "生成失败");
  if (!payload || typeof payload !== "object" || typeof (payload as { code?: unknown }).code !== "string") {
    throw new ApiError("没有返回代码", "bad_response");
  }
  const body = payload as { code: string; cues?: unknown };
  return { code: body.code, cues: readResultCues(body.cues) };
}
