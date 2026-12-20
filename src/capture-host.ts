import type { CapturedFrame, DraftTrialResult, LayoutFrameReport } from "./agent-protocol";
import type { SubtitleLine } from "./types";

// 主界面一侧：把隔离试跑、布局检查、截图请求交给隐藏的 sandbox 页，并记录预览运行错误。

let frame: HTMLIFrameElement | null = null;
let ready: Promise<void> | null = null;
let nextId = 1;
const waiting = new Map<number, (payload: Record<string, unknown>) => void>();
let previewError = "";

export function notePreviewError(message: string) {
  previewError = message;
}

export function clearPreviewError() {
  previewError = "";
}

export function previewErrors(): string[] {
  return previewError ? [previewError] : [];
}

function ensureFrame(): Promise<void> {
  if (ready) return ready;
  ready = new Promise<void>((resolve) => {
    const iframe = document.createElement("iframe");
    iframe.id = "capture-frame";
    iframe.title = "截图";
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("aria-hidden", "true");
    iframe.tabIndex = -1;
    iframe.style.cssText = "position:fixed;left:-10000px;top:0;width:960px;height:540px;border:0;pointer-events:none;";
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "capture-ready") {
        resolve();
        return;
      }
      if (typeof data.id === "number") {
        const done = waiting.get(data.id);
        if (!done) return;
        waiting.delete(data.id);
        done(data);
      }
    };
    window.addEventListener("message", onMessage);
    iframe.src = "/capture.html";
    document.body.append(iframe);
    frame = iframe;
  });
  return ready;
}

async function sendSandbox(
  payload: Record<string, unknown>,
  timeoutMs = 20_000,
): Promise<Record<string, unknown> | null> {
  await ensureFrame();
  const target = frame?.contentWindow;
  if (!target) return null;
  const id = nextId++;
  return new Promise<Record<string, unknown> | null>((resolve) => {
    const timer = window.setTimeout(() => {
      waiting.delete(id);
      resolve(null);
    }, timeoutMs);
    waiting.set(id, (data) => {
      window.clearTimeout(timer);
      resolve(data);
    });
    target.postMessage({ ...payload, id }, "*");
  });
}

export async function captureFrames(code: string, durationMs: number, timesMs: number[]): Promise<CapturedFrame[]> {
  const data = await sendSandbox({ type: "capture", code, durationMs, timesMs });
  if (!data) return timesMs.map((timeMs) => ({ timeMs, error: "截图超时或不可用" }));
  return Array.isArray(data.frames) ? (data.frames as CapturedFrame[]) : [];
}

export async function trialDraft(code: string, durationMs: number, timesMs: number[]): Promise<DraftTrialResult> {
  const data = await sendSandbox({ type: "trial", code, durationMs, timesMs }, 15_000);
  if (!data) return { ok: false, runtimeErrors: ["试跑超时或隔离环境不可用"] };
  const runtimeErrors = Array.isArray(data.runtimeErrors)
    ? data.runtimeErrors.filter((item): item is string => typeof item === "string")
    : [];
  return { ok: data.ok === true && runtimeErrors.length === 0, runtimeErrors };
}

export async function inspectLayout(code: string, durationMs: number, timesMs: number[]): Promise<LayoutFrameReport[]> {
  const data = await sendSandbox({ type: "inspect", code, durationMs, timesMs }, 15_000);
  if (!data) {
    return timesMs.map((timeMs) => ({
      timeMs,
      emptyStage: true,
      visibleCount: 0,
      overflows: [],
      overlaps: [],
      zeroSizeSvgs: [],
      error: "布局检查超时或不可用",
    }));
  }
  return Array.isArray(data.frames) ? (data.frames as LayoutFrameReport[]) : [];
}

export async function openRenderSession(
  code: string,
  durationMs: number,
  scale: 1 | 2,
  options?: { subtitleOffsetMs?: number; subtitles?: SubtitleLine[]; showSubtitles?: boolean },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const data = await sendSandbox(
    {
      type: "render-open",
      code,
      durationMs,
      scale,
      subtitleOffsetMs: options?.subtitleOffsetMs ?? 0,
      subtitles: options?.subtitles ?? [],
      showSubtitles: options?.showSubtitles !== false,
    },
    15_000,
  );
  if (!data) return { ok: false, error: "渲染页超时或不可用" };
  if (data.ok === true) return { ok: true };
  return { ok: false, error: typeof data.error === "string" ? data.error : "渲染初始化失败" };
}

export async function renderSessionFrame(timeMs: number): Promise<string> {
  const data = await sendSandbox({ type: "render-frame", timeMs }, 15_000);
  if (!data) throw new Error("单帧渲染超时");
  if (typeof data.png === "string" && data.png) return data.png;
  throw new Error(typeof data.error === "string" ? data.error : "单帧渲染失败");
}

export async function closeRenderSession(): Promise<void> {
  await sendSandbox({ type: "render-close" }, 5_000);
}
