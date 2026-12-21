import type { CapturedFrame, DraftTrialResult, LayoutFrameReport } from "./agent-protocol";
import type { SubtitleLine } from "./types";

// 主界面一侧：把隔离试跑、布局检查、截图请求交给隐藏的 sandbox 页，并记录预览运行错误。

export type RenderFrameFormat = "png" | "jpeg";
export type RenderSessionOptions = {
  format?: RenderFrameFormat;
  subtitleOffsetMs?: number;
  subtitles?: SubtitleLine[];
  showSubtitles?: boolean;
};
export type RenderedFrameResult = { repeat: true } | { repeat: false; data: string };

export interface RenderWorker {
  open(
    code: string,
    durationMs: number,
    scale: 1 | 2,
    options?: RenderSessionOptions,
  ): Promise<{ ok: true } | { ok: false; error: string }>;
  renderFrame(timeMs: number): Promise<RenderedFrameResult>;
  close(): Promise<void>;
  dispose(): void;
}

class SandboxFrameClient {
  private iframe: HTMLIFrameElement | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  private waiting = new Map<number, (payload: Record<string, unknown>) => void>();
  private listener: ((event: MessageEvent) => void) | null = null;
  private disposed = false;

  constructor(private readonly domId?: string) {}

  private ensureFrame(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("渲染工作页已释放"));
    if (this.ready) return this.ready;
    this.ready = new Promise<void>((resolve) => {
      const iframe = document.createElement("iframe");
      if (this.domId) iframe.id = this.domId;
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
          const done = this.waiting.get(data.id);
          if (!done) return;
          this.waiting.delete(data.id);
          done(data);
        }
      };
      this.listener = onMessage;
      window.addEventListener("message", onMessage);
      iframe.src = "/capture.html";
      document.body.append(iframe);
      this.iframe = iframe;
    });
    return this.ready;
  }

  async send(
    payload: Record<string, unknown>,
    timeoutMs = 20_000,
  ): Promise<Record<string, unknown> | null> {
    if (this.disposed) return null;
    await this.ensureFrame();
    const target = this.iframe?.contentWindow;
    if (!target || this.disposed) return null;
    const id = this.nextId++;
    return new Promise<Record<string, unknown> | null>((resolve) => {
      const timer = window.setTimeout(() => {
        this.waiting.delete(id);
        resolve(null);
      }, timeoutMs);
      this.waiting.set(id, (data) => {
        window.clearTimeout(timer);
        resolve(data);
      });
      target.postMessage({ ...payload, id }, "*");
    });
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const done of this.waiting.values()) done({ error: "渲染工作页已关闭" });
    this.waiting.clear();
    if (this.listener) {
      window.removeEventListener("message", this.listener);
      this.listener = null;
    }
    this.iframe?.remove();
    this.iframe = null;
    this.ready = null;
  }
}

const defaultClient = new SandboxFrameClient("capture-frame");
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

export async function captureFrames(code: string, durationMs: number, timesMs: number[]): Promise<CapturedFrame[]> {
  const data = await defaultClient.send({ type: "capture", code, durationMs, timesMs });
  if (!data) return timesMs.map((timeMs) => ({ timeMs, error: "截图超时或不可用" }));
  return Array.isArray(data.frames) ? (data.frames as CapturedFrame[]) : [];
}

export async function trialDraft(code: string, durationMs: number, timesMs: number[]): Promise<DraftTrialResult> {
  const data = await defaultClient.send({ type: "trial", code, durationMs, timesMs }, 15_000);
  if (!data) return { ok: false, runtimeErrors: ["试跑超时或隔离环境不可用"] };
  const runtimeErrors = Array.isArray(data.runtimeErrors)
    ? data.runtimeErrors.filter((item): item is string => typeof item === "string")
    : [];
  return { ok: data.ok === true && runtimeErrors.length === 0, runtimeErrors };
}

export async function inspectLayout(code: string, durationMs: number, timesMs: number[]): Promise<LayoutFrameReport[]> {
  const data = await defaultClient.send({ type: "inspect", code, durationMs, timesMs }, 15_000);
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

function wrapRenderWorker(client: SandboxFrameClient, disposable: boolean): RenderWorker {
  return {
    async open(code, durationMs, scale, options) {
      const data = await client.send(
        {
          type: "render-open",
          code,
          durationMs,
          scale,
          format: options?.format ?? "png",
          subtitleOffsetMs: options?.subtitleOffsetMs ?? 0,
          subtitles: options?.subtitles ?? [],
          showSubtitles: options?.showSubtitles !== false,
        },
        15_000,
      );
      if (!data) return { ok: false, error: "渲染页超时或不可用" };
      if (data.ok === true) return { ok: true };
      return { ok: false, error: typeof data.error === "string" ? data.error : "渲染初始化失败" };
    },
    async renderFrame(timeMs) {
      const data = await client.send({ type: "render-frame", timeMs }, 15_000);
      if (!data) throw new Error("单帧渲染超时");
      if (data.repeat === true) return { repeat: true };
      if (typeof data.png === "string" && data.png) return { repeat: false, data: data.png };
      throw new Error(typeof data.error === "string" ? data.error : "单帧渲染失败");
    },
    async close() {
      await client.send({ type: "render-close" }, 5_000);
    },
    dispose() {
      if (disposable) client.dispose();
    },
  };
}

export function createRenderWorker(): RenderWorker {
  return wrapRenderWorker(new SandboxFrameClient(), true);
}

const defaultRenderWorker = wrapRenderWorker(defaultClient, false);

export async function openRenderSession(
  code: string,
  durationMs: number,
  scale: 1 | 2,
  options?: RenderSessionOptions,
): Promise<{ ok: true } | { ok: false; error: string }> {
  return defaultRenderWorker.open(code, durationMs, scale, options);
}

export async function renderSessionFrame(timeMs: number): Promise<string> {
  const res = await defaultRenderWorker.renderFrame(timeMs);
  if (res.repeat) return "repeat";
  return res.data;
}

export async function closeRenderSession(): Promise<void> {
  await defaultRenderWorker.close();
}
