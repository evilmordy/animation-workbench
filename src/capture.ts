import {
  animate,
  createTimeline,
  stagger,
  type AnimationParams,
  type TargetsParam,
  type TimelineParams,
} from "animejs";
import { finalizeModelCode } from "./code";
import { STAGE_HEIGHT, STAGE_WIDTH } from "./constants";
import { findBannedLibrary } from "./guard";

// 隐藏截图页：sandbox="allow-scripts"（与预览一样的隔离，拿不到主界面的存储和密钥）。
// 之前实验里 sandbox 下 foreignObject 截图失败，是因为用了 blob: 地址；换成 data: 地址后在 sandbox 里也能截。
// 页面自己运行成片代码并跳到指定时刻，所以截图不影响用户正在看的预览。

type Seekable = {
  pause: () => void;
  seek: (time: number, muteCallbacks?: boolean | number) => void;
};

const SHADOW_CSS = [
  ":host { display: block; width: 100%; height: 100%; }",
  "* { box-sizing: border-box; }",
  ".root { position: relative; width: 100%; height: 100%; overflow: hidden; color: #f3f4f6;",
  '  font-family: "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif; }',
  ".note { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;",
  "  padding: 28px; text-align: center; font-size: 14px; line-height: 1.4; color: #ffb4a2; }",
].join("\n");

const stageElement = document.querySelector<HTMLElement>("#stage");
if (!stageElement) throw new Error("截图页缺少舞台。");
const stage: HTMLElement = stageElement;
stage.style.width = STAGE_WIDTH + "px";
stage.style.height = STAGE_HEIGHT + "px";

function post(message: unknown) {
  window.parent.postMessage(message, "*");
}

function remember(created: Seekable[], value: unknown) {
  if (Array.isArray(value)) {
    value.forEach((item) => remember(created, item));
    return;
  }
  if (!value || typeof value !== "object") return;
  const candidate = value as Partial<Seekable>;
  if (typeof candidate.seek !== "function" || typeof candidate.pause !== "function") return;
  if (created.includes(candidate as Seekable)) return;
  candidate.pause();
  created.push(candidate as Seekable);
}

function runFilm(root: HTMLElement, duration: number, code: string): (ms: number) => void {
  const created: Seekable[] = [];
  const animateTracked = (targets: TargetsParam, parameters: AnimationParams) => {
    const animation = animate(targets, { ...parameters, autoplay: false });
    animation.pause();
    remember(created, animation);
    return animation;
  };
  const timelineTracked = (parameters?: TimelineParams) => {
    const timeline = createTimeline({ ...(parameters ?? {}), autoplay: false });
    timeline.pause();
    remember(created, timeline);
    return timeline;
  };
  const fn = new Function(
    "root",
    "duration",
    "animate",
    "createTimeline",
    "stagger",
    '"use strict";\n' + code,
  ) as (
    root: HTMLElement,
    duration: number,
    animateFn: typeof animateTracked,
    timelineFn: typeof timelineTracked,
    staggerFn: typeof stagger,
  ) => unknown;
  remember(created, fn(root, duration, animateTracked, timelineTracked, stagger));
  return (ms: number) => {
    const time = Math.max(0, Math.min(duration, ms));
    for (const item of created) item.seek(time, true);
  };
}

type Mounted = { seek: (ms: number) => void; shadow: ShadowRoot; error: string };

function mount(code: string, durationMs: number): Mounted {
  stage.replaceChildren();
  const host = document.createElement("div");
  host.className = "layer";
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = SHADOW_CSS;
  const root = document.createElement("div");
  root.className = "root";
  shadow.append(style, root);
  stage.append(host);
  let seek = (_ms: number) => {};
  let error = "";
  const source = code.trim();
  if (source) {
    const banned = findBannedLibrary(source);
    if (banned) {
      error = "已拒绝：" + banned;
    } else {
      try {
        seek = runFilm(root, durationMs, finalizeModelCode(source));
      } catch (err) {
        error = err instanceof Error ? err.message : "运行失败";
      }
    }
  }
  return { seek, shadow, error };
}

async function inlineImages(original: Element, clone: Element) {
  const srcImages = [...original.querySelectorAll("img")];
  const dstImages = [...clone.querySelectorAll("img")];
  for (let i = 0; i < srcImages.length; i += 1) {
    const img = srcImages[i];
    const dst = dstImages[i];
    if (!dst || img.src.startsWith("data:")) continue;
    try {
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      canvas.getContext("2d")?.drawImage(img, 0, 0);
      dst.setAttribute("src", canvas.toDataURL("image/png"));
    } catch {
      // 读不到的图片保持原样
    }
  }
  const srcCanvas = [...original.querySelectorAll("canvas")];
  const dstCanvas = [...clone.querySelectorAll("canvas")];
  srcCanvas.forEach((canvas, i) => {
    const dst = dstCanvas[i];
    if (!dst) return;
    try {
      const img = document.createElement("img");
      img.setAttribute("src", canvas.toDataURL("image/png"));
      img.setAttribute("style", canvas.getAttribute("style") ?? "");
      img.setAttribute("width", String(canvas.width));
      img.setAttribute("height", String(canvas.height));
      dst.replaceWith(img);
    } catch {
      // 被污染的画布跳过
    }
  });
}

async function snapshot(shadow: ShadowRoot): Promise<string> {
  // ShadowRoot 本身不能 cloneNode，逐个复制子节点。
  const clone = document.createElement("div");
  shadow.childNodes.forEach((node) => clone.append(node.cloneNode(true)));
  await inlineImages(shadow as unknown as Element, clone);
  const parts: string[] = [];
  clone.childNodes.forEach((node) => {
    parts.push(node instanceof Element ? new XMLSerializer().serializeToString(node) : "");
  });
  const xhtml =
    '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' +
    STAGE_WIDTH +
    "px;height:" +
    STAGE_HEIGHT +
    'px;background:#050505;position:relative;overflow:hidden">' +
    parts.join("") +
    "</div>";
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    STAGE_WIDTH +
    '" height="' +
    STAGE_HEIGHT +
    '"><foreignObject width="100%" height="100%">' +
    xhtml +
    "</foreignObject></svg>";
  const img = new Image();
  const loaded = new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error("截图渲染失败"));
  });
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  const timeout = new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error("截图超时")), 8000));
  await Promise.race([loaded, timeout]);
  const out = document.createElement("canvas");
  out.width = STAGE_WIDTH;
  out.height = STAGE_HEIGHT;
  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("无法创建画布");
  ctx.drawImage(img, 0, 0);
  return out.toDataURL("image/png");
}

let chain: Promise<void> = Promise.resolve();

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window.parent) return;
  const data = event.data as { type?: unknown; id?: unknown; code?: unknown; durationMs?: unknown; timesMs?: unknown } | null;
  if (!data || data.type !== "capture" || typeof data.id !== "number") return;
  const id = data.id;
  const code = typeof data.code === "string" ? data.code : "";
  const durationMs = Number(data.durationMs) || 0;
  const times = Array.isArray(data.timesMs) ? data.timesMs.map((item) => Number(item) || 0) : [];
  chain = chain.then(async () => {
    const frames: { timeMs: number; png?: string; error?: string }[] = [];
    let mounted: Mounted | null = null;
    try {
      mounted = mount(code, durationMs);
    } catch (err) {
      mounted = null;
      const message = err instanceof Error ? err.message : "运行失败";
      for (const timeMs of times) frames.push({ timeMs, error: message });
    }
    if (mounted) {
      for (const timeMs of times) {
        if (mounted.error) {
          frames.push({ timeMs, error: mounted.error });
          continue;
        }
        try {
          mounted.seek(timeMs);
          await new Promise((resolve) => setTimeout(resolve, 50));
          frames.push({ timeMs, png: await snapshot(mounted.shadow) });
        } catch (err) {
          frames.push({ timeMs, error: err instanceof Error ? err.message : "截图失败" });
        }
      }
    }
    post({ type: "captured", id, frames });
  });
});

post({ type: "capture-ready" });
