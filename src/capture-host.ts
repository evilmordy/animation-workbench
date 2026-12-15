import type { CapturedFrame } from "./agent";

// 主界面一侧：把截图请求交给隐藏的 sandbox 截图页，并记录预览运行错误。

let frame: HTMLIFrameElement | null = null;
let ready: Promise<void> | null = null;
let nextId = 1;
const waiting = new Map<number, (frames: CapturedFrame[]) => void>();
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
      const data = event.data as { type?: unknown; id?: unknown; frames?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "capture-ready") {
        resolve();
        return;
      }
      if (data.type === "captured" && typeof data.id === "number") {
        const done = waiting.get(data.id);
        if (!done) return;
        waiting.delete(data.id);
        done(Array.isArray(data.frames) ? (data.frames as CapturedFrame[]) : []);
      }
    };
    window.addEventListener("message", onMessage);
    iframe.src = "/capture.html";
    document.body.append(iframe);
    frame = iframe;
  });
  return ready;
}

export async function captureFrames(code: string, durationMs: number, timesMs: number[]): Promise<CapturedFrame[]> {
  await ensureFrame();
  const target = frame?.contentWindow;
  if (!target) return timesMs.map((timeMs) => ({ timeMs, error: "截图页不可用" }));
  const id = nextId++;
  return new Promise<CapturedFrame[]>((resolve) => {
    const timer = window.setTimeout(() => {
      waiting.delete(id);
      resolve(timesMs.map((timeMs) => ({ timeMs, error: "截图超时" })));
    }, 20_000);
    waiting.set(id, (frames) => {
      window.clearTimeout(timer);
      resolve(frames);
    });
    target.postMessage({ type: "capture", id, code, durationMs, timesMs }, "*");
  });
}
