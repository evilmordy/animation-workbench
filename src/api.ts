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
  steps: number;
  mode: "create" | "revise";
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

function readFilmResult(payload: unknown): FilmResult {
  if (!payload || typeof payload !== "object") throw new ApiError("没有返回代码", "bad_response");
  const body = payload as {
    ok?: unknown;
    code?: unknown;
    cues?: unknown;
    steps?: unknown;
    mode?: unknown;
    message?: unknown;
  };
  if (body.ok === false) {
    const message = typeof body.message === "string" && body.message.trim() ? body.message : "生成失败";
    throw new ApiError(message, "harness");
  }
  if (typeof body.code !== "string") throw new ApiError("没有返回代码", "bad_response");
  const steps = typeof body.steps === "number" && Number.isFinite(body.steps) && body.steps > 0 ? Math.round(body.steps) : 1;
  const mode = body.mode === "revise" ? "revise" : "create";
  return { code: body.code, cues: readResultCues(body.cues), steps, mode };
}

async function requestFilmDesktop(input: GenerateRequest): Promise<FilmResult> {
  try {
    return readFilmResult(await invokeCommand<unknown>("generate", { request: input }));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw failureMessage(error, "无法连接生成服务");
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
  return readFilmResult(payload);
}
