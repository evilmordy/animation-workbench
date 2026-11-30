import type { GenerateRequest } from "./types";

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

function failureMessage(payload: unknown, fallback: string): ApiError {
  if (!payload || typeof payload !== "object") return new ApiError(fallback, "upstream");
  const body = payload as { message?: unknown; error?: unknown };
  const message = typeof body.message === "string" && body.message.trim() ? body.message : fallback;
  const errorCode = typeof body.error === "string" && body.error ? body.error : "upstream";
  return new ApiError(message, errorCode);
}

export async function fetchStatus(): Promise<KeyStatus> {
  const response = await fetch("/api/status");
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok || !payload || typeof payload !== "object") {
    throw new ApiError("无法检查 API 密钥。", "status");
  }
  const body = payload as { hasApiKey?: unknown; model?: unknown };
  return {
    hasApiKey: body.hasApiKey === true,
    model: typeof body.model === "string" ? body.model : "",
  };
}

export async function requestSegment(input: GenerateRequest): Promise<string> {
  let response: Response;
  try {
    response = await fetch("/api/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
  } catch {
    throw new ApiError("无法连接生成服务。请确认 pnpm dev 仍在运行。", "network");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, "生成失败。");
  if (!payload || typeof payload !== "object" || typeof (payload as { segmentCode?: unknown }).segmentCode !== "string") {
    throw new ApiError("生成服务没有返回代码。", "bad_response");
  }
  return (payload as { segmentCode: string }).segmentCode;
}
