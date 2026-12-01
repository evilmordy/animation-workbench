import { invoke, isTauri } from "@tauri-apps/api/core";

export function isDesktop(): boolean {
  return isTauri();
}

export function readFailure(error: unknown): { message: string; code: string } | null {
  if (typeof error === "string" && error.trim()) {
    return { message: error.trim(), code: "upstream" };
  }
  if (!error || typeof error !== "object") return null;
  const body = error as { message?: unknown; error?: unknown };
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const code = typeof body.error === "string" && body.error ? body.error : "";
  if (!message && !code) return null;
  return { message: message || "无法完成", code: code || "upstream" };
}

export function invokeCommand<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(name, args);
}
