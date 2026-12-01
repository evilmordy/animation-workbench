import type { CueDraft, GenerateRequest } from "./types";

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
  if (!payload || typeof payload !== "object") return new ApiError(fallback, "upstream");
  const body = payload as { message?: unknown; error?: unknown };
  const message = typeof body.message === "string" && body.message.trim() ? body.message : fallback;
  const errorCode = typeof body.error === "string" && body.error ? body.error : "upstream";
  return new ApiError(message, errorCode);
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

export async function fetchStatus(): Promise<KeyStatus> {
  const response = await fetch("/api/status");
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok || !payload || typeof payload !== "object") {
    throw new ApiError("无法检查", "status");
  }
  const body = payload as { hasApiKey?: unknown; model?: unknown };
  return {
    hasApiKey: body.hasApiKey === true,
    model: typeof body.model === "string" ? body.model : "",
  };
}

export async function requestFilm(input: GenerateRequest): Promise<FilmResult> {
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
