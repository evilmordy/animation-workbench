import type {
  CapturedFrame,
  LayoutFrameReport,
  LayoutOverflow,
  LayoutOverlap,
  LayoutZeroSvg,
} from "./agent-protocol";
import { STAGE_HEIGHT, STAGE_WIDTH } from "./shared";
import { mountStageFilm, type MountedStage } from "./stage-runtime";
import { getActiveSubtitle } from "./subtitles";
import type { SubtitleLine } from "./types";

// 隐藏隔离页：sandbox="allow-scripts"（无 allow-same-origin，拿不到主界面的存储和密钥）。
// 负责三项隔离操作：capture（截 PNG）、trial（试跑草稿捕获运行时错误）、inspect（量化布局检查）。

const stageElement = document.querySelector<HTMLElement>("#stage");
if (!stageElement) throw new Error("截图页缺少舞台。");
const stage: HTMLElement = stageElement;
stage.style.width = STAGE_WIDTH + "px";
stage.style.height = STAGE_HEIGHT + "px";

function post(message: unknown) {
  window.parent.postMessage(message, "*");
}

function mount(code: string, durationMs: number): MountedStage {
  stage.replaceChildren();
  const mounted = mountStageFilm(code, durationMs);
  stage.append(mounted.host);
  return mounted;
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

type RenderImageFormat = "png" | "jpeg";
const xmlSerializer = new XMLSerializer();
let reusableCanvas: HTMLCanvasElement | null = null;
let reusableCtx: CanvasRenderingContext2D | null = null;

function getRenderCanvas(outW: number, outH: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  if (!reusableCanvas) {
    reusableCanvas = document.createElement("canvas");
    reusableCtx = reusableCanvas.getContext("2d", { alpha: false });
  }
  if (!reusableCtx) throw new Error("无法创建画布");
  if (reusableCanvas.width !== outW || reusableCanvas.height !== outH) {
    reusableCanvas.width = outW;
    reusableCanvas.height = outH;
  }
  return { canvas: reusableCanvas, ctx: reusableCtx };
}

async function serializeShadowXhtml(shadow: ShadowRoot): Promise<string> {
  const parts: string[] = [];
  const hasExternalMedia = shadow.querySelector("img, canvas") !== null;
  if (!hasExternalMedia) {
    shadow.childNodes.forEach((node) => {
      if (node instanceof Element) parts.push(xmlSerializer.serializeToString(node));
    });
  } else {
    const clone = document.createElement("div");
    shadow.childNodes.forEach((node) => clone.append(node.cloneNode(true)));
    await inlineImages(shadow as unknown as Element, clone);
    clone.childNodes.forEach((node) => {
      if (node instanceof Element) parts.push(xmlSerializer.serializeToString(node));
    });
  }
  return (
    '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' +
    STAGE_WIDTH +
    "px;height:" +
    STAGE_HEIGHT +
    'px;background:#050505;position:relative;overflow:hidden">' +
    parts.join("") +
    "</div>"
  );
}


type EncodeTask = { resolve: (dataUrl: string) => void; reject: (err: Error) => void };
class FrameEncoderPool {
  private workers: Worker[] = [];
  private workerUrl: string | null = null;
  private pending = new Map<number, EncodeTask>();
  private nextId = 1;
  private cursor = 0;
  private broken = false;

  private ensure(): boolean {
    if (this.broken) return false;
    if (this.workers.length > 0) return true;
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
      this.broken = true;
      return false;
    }
    try {
      const src = [
        "let c = null, ctx = null;",
        "self.onmessage = async (e) => {",
        "  const { id, bitmap, w, h, mime, quality } = e.data;",
        "  try {",
        "    if (!c || c.width !== w || c.height !== h) {",
        "      c = new OffscreenCanvas(w, h);",
        '      ctx = c.getContext("2d", { alpha: false });',
        "    }",
        "    ctx.drawImage(bitmap, 0, 0, w, h);",
        "    bitmap.close();",
        "    const blob = await c.convertToBlob({ type: mime, quality });",
        "    const dataUrl = new FileReaderSync().readAsDataURL(blob);",
        "    self.postMessage({ id, dataUrl });",
        "  } catch (err) {",
        '    self.postMessage({ id, error: err && err.message ? err.message : "encode failed" });',
        "  }",
        "};",
      ].join("\n");
      this.workerUrl = URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
      const count = 2;
      for (let i = 0; i < count; i += 1) {
        const w = new Worker(this.workerUrl);
        w.onmessage = (ev: MessageEvent) => {
          const { id, dataUrl, error } = ev.data as { id: number; dataUrl?: string; error?: string };
          const task = this.pending.get(id);
          if (!task) return;
          this.pending.delete(id);
          if (typeof dataUrl === "string") task.resolve(dataUrl);
          else task.reject(new Error(error || "帧编码失败"));
        };
        w.onerror = () => {
          this.broken = true;
          this.dispose();
        };
        this.workers.push(w);
      }
      return true;
    } catch {
      this.broken = true;
      this.dispose();
      return false;
    }
  }

  async snapshotAndEnqueue(canvas: HTMLCanvasElement, format: RenderImageFormat): Promise<string | Promise<string>> {
    if (!this.ensure()) {
      return format === "jpeg" ? canvas.toDataURL("image/jpeg", 0.92) : canvas.toDataURL("image/png");
    }
    let bitmap: ImageBitmap;
    try {
      // 必须在复用 canvas 绘制下一帧前先冻结当前帧像素快照，防止帧间撕裂
      bitmap = await createImageBitmap(canvas);
    } catch {
      this.broken = true;
      this.dispose();
      return format === "jpeg" ? canvas.toDataURL("image/jpeg", 0.92) : canvas.toDataURL("image/png");
    }
    const id = this.nextId++;
    const worker = this.workers[this.cursor++ % this.workers.length]!;
    return new Promise<string>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage(
        {
          id,
          bitmap,
          w: canvas.width,
          h: canvas.height,
          mime: format === "jpeg" ? "image/jpeg" : "image/png",
          quality: format === "jpeg" ? 0.92 : undefined,
        },
        [bitmap],
      );
    });
  }

  dispose() {
    for (const w of this.workers) {
      try { w.terminate(); } catch { /* ignore */ }
    }
    this.workers = [];
    if (this.workerUrl) {
      URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = null;
    }
    for (const task of this.pending.values()) task.reject(new Error("编码器已关闭"));
    this.pending.clear();
  }
}

const encoderPool = new FrameEncoderPool();

async function drawXhtmlToCanvas(xhtml: string, scale: number): Promise<HTMLCanvasElement> {
  const k = scale === 2 ? 2 : 1;
  const outW = STAGE_WIDTH * k;
  const outH = STAGE_HEIGHT * k;
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    outW +
    '" height="' +
    outH +
    '" viewBox="0 0 ' +
    STAGE_WIDTH +
    " " +
    STAGE_HEIGHT +
    '"><foreignObject width="' +
    STAGE_WIDTH +
    '" height="' +
    STAGE_HEIGHT +
    '">' +
    xhtml +
    "</foreignObject></svg>";
  const img = new Image();
  const encodedSvg = svg.replace(/[%#\r\n]/g, (ch) =>
    ch === "%" ? "%25" : ch === "#" ? "%23" : ch === "\r" ? "%0D" : "%0A",
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("截图超时")), 10_000);
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("截图渲染失败"));
      img.src = "data:image/svg+xml;charset=utf-8," + encodedSvg;
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const { canvas, ctx } = getRenderCanvas(outW, outH);
  ctx.fillStyle = "#050505";
  ctx.fillRect(0, 0, outW, outH);
  ctx.drawImage(img, 0, 0, outW, outH);
  return canvas;
}

async function rasterizeXhtml(xhtml: string, scale: number, format: RenderImageFormat): Promise<string> {
  const canvas = await drawXhtmlToCanvas(xhtml, scale);
  return format === "jpeg" ? canvas.toDataURL("image/jpeg", 0.92) : canvas.toDataURL("image/png");
}

async function snapshot(shadow: ShadowRoot, scale = 1): Promise<string> {
  const xhtml = await serializeShadowXhtml(shadow);
  return rasterizeXhtml(xhtml, scale, "png");
}

const SKIP_TAGS = new Set([
  "style", "script", "defs", "clippath", "mask", "lineargradient",
  "radialgradient", "stop", "pattern", "marker", "title", "desc", "metadata",
]);
const SVG_BOX_TAGS = new Set(["svg", "rect", "circle", "ellipse", "polygon", "image"]);
const SVG_STROKE_TAGS = new Set(["line", "path", "polyline", "text"]);
const SVG_GRAPHIC_TAGS = new Set([...SVG_BOX_TAGS, ...SVG_STROKE_TAGS, "use"]);

function describeElement(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const id = el.id ? "#" + el.id : "";
  const cls = typeof el.className === "string" && el.className.trim()
    ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
    : "";
  return tag + id + cls;
}

function directText(el: Element): string {
  let out = "";
  for (const node of el.childNodes) {
    if (node.nodeType === Node.TEXT_NODE && node.nodeValue) out += node.nodeValue;
  }
  return out.replace(/\s+/g, " ").trim();
}

function snippet(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > 28 ? clean.slice(0, 28) + "…" : clean;
}

function effectiveVisibility(el: Element, root: HTMLElement): { visible: boolean; opacity: number } {
  let opacity = 1;
  let cur: Element | null = el;
  while (cur && cur !== root) {
    const style = window.getComputedStyle(cur);
    if (style.display === "none" || style.visibility === "hidden") return { visible: false, opacity: 0 };
    const op = parseFloat(style.opacity);
    if (Number.isFinite(op)) opacity *= op;
    if (opacity <= 0.02) return { visible: false, opacity };
    cur = cur.parentElement;
  }
  return { visible: opacity > 0.02, opacity };
}

function hasVisiblePaint(el: Element, tag: string): boolean {
  if (SVG_GRAPHIC_TAGS.has(tag)) return true;
  if (tag === "img" || tag === "canvas" || tag === "video" || tag === "hr") return true;
  const style = window.getComputedStyle(el);
  const bg = style.backgroundColor;
  const hasBg = Boolean(bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent");
  const hasBorder =
    parseFloat(style.borderTopWidth) > 0 ||
    parseFloat(style.borderRightWidth) > 0 ||
    parseFloat(style.borderBottomWidth) > 0 ||
    parseFloat(style.borderLeftWidth) > 0;
  return hasBg || hasBorder || style.backgroundImage !== "none";
}


function fnv1a(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function gridCell(cx: number, cy: number): string {
  const col = Math.max(0, Math.min(5, Math.floor((cx / STAGE_WIDTH) * 6)));
  const row = Math.max(0, Math.min(5, Math.floor((cy / STAGE_HEIGHT) * 6)));
  return String.fromCharCode(65 + col) + String(row + 1);
}

function inspectFrame(root: HTMLElement, timeMs: number): LayoutFrameReport {
  const stageRect = root.getBoundingClientRect();
  const overflows: LayoutOverflow[] = [];
  const zeroSizeSvgs: LayoutZeroSvg[] = [];
  const textBlocks: { el: Element; element: string; text: string; grid: string; left: number; top: number; right: number; bottom: number }[] = [];
  const coveredCells = new Set<number>();
  let visibleCount = 0;
  let graphicCount = 0;
  const sceneTokens: string[] = [];
  const graphicTokens: string[] = [];

  const elements = [...root.querySelectorAll("*")];
  for (const el of elements) {
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) continue;
    const vis = effectiveVisibility(el, root);
    if (!vis.visible) continue;

    const r = el.getBoundingClientRect();
    const left = r.left - stageRect.left;
    const top = r.top - stageRect.top;
    const right = r.right - stageRect.left;
    const bottom = r.bottom - stageRect.top;
    const width = r.width;
    const height = r.height;

    if (SVG_BOX_TAGS.has(tag) && (width <= 0.5 || height <= 0.5)) {
      if (zeroSizeSvgs.length < 12) {
        zeroSizeSvgs.push({ element: describeElement(el), width: Math.round(width), height: Math.round(height) });
      }
      continue;
    }
    if (SVG_STROKE_TAGS.has(tag) && width <= 0.5 && height <= 0.5) {
      if (zeroSizeSvgs.length < 12) {
        zeroSizeSvgs.push({ element: describeElement(el), width: Math.round(width), height: Math.round(height) });
      }
      continue;
    }
    if (width <= 0.5 || height <= 0.5) continue;

    const dText = directText(el);
    const fullText = (el.textContent ?? "").replace(/\s+/g, " ").trim();
    const isBackdrop =
      !dText &&
      !SVG_GRAPHIC_TAGS.has(tag) &&
      width >= STAGE_WIDTH * 0.95 &&
      height >= STAGE_HEIGHT * 0.95;

    if (!isBackdrop && (dText.length > 0 || hasVisiblePaint(el, tag))) {
      visibleCount += 1;
      const quant = `${tag}:${Math.round(left / 4)},${Math.round(top / 4)},${Math.round(width / 4)},${Math.round(height / 4)}:${Math.round(vis.opacity * 10)}`;
      sceneTokens.push(dText ? `${quant}:${snippet(dText)}` : quant);
      if (SVG_GRAPHIC_TAGS.has(tag) && tag !== "text" && tag !== "svg") {
        graphicCount += 1;
        graphicTokens.push(quant);
      }
      // 16×9 采样网格估算舞台占用率（coverageRatio），跳过超大容器防失真
      if (width < STAGE_WIDTH * 0.9 || height < STAGE_HEIGHT * 0.9) {
        const c0 = Math.max(0, Math.min(15, Math.floor((left / STAGE_WIDTH) * 16)));
        const c1 = Math.max(0, Math.min(15, Math.floor((right / STAGE_WIDTH) * 16)));
        const r0 = Math.max(0, Math.min(8, Math.floor((top / STAGE_HEIGHT) * 9)));
        const r1 = Math.max(0, Math.min(8, Math.floor((bottom / STAGE_HEIGHT) * 9)));
        for (let r = r0; r <= r1; r += 1) {
          for (let c = c0; c <= c1; c += 1) coveredCells.add(r * 16 + c);
        }
      }
    }

    const cell = gridCell((left + right) / 2, (top + bottom) / 2);

    // 越界检查（2px 容差；跳过纯布局包装器，只报可见内容块/图形/文本）
    const outLeft = left < -2 ? Math.round(-left) : 0;
    const outTop = top < -2 ? Math.round(-top) : 0;
    const outRight = right > STAGE_WIDTH + 2 ? Math.round(right - STAGE_WIDTH) : 0;
    const outBottom = bottom > STAGE_HEIGHT + 2 ? Math.round(bottom - STAGE_HEIGHT) : 0;
    if ((outLeft || outTop || outRight || outBottom) && !isBackdrop && (dText.length > 0 || hasVisiblePaint(el, tag))) {
      if (overflows.length < 12) {
        overflows.push({
          element: describeElement(el),
          text: snippet(dText || fullText),
          grid: cell,
          outPx: { left: outLeft, top: outTop, right: outRight, bottom: outBottom },
          rect: { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) },
        });
      }
    }

    // 可见文本块收集：SVG <text>、含直接文本节点的块、或叶子文本元素
    const isTextLeaf =
      tag === "text"
        ? fullText.length > 0
        : dText.length > 0 ||
          (fullText.length > 0 && ![...el.children].some((child) => (child.textContent ?? "").trim().length > 0));
    if (isTextLeaf) {
      textBlocks.push({
        el,
        element: describeElement(el),
        text: snippet(dText || fullText),
        grid: cell,
        left,
        top,
        right,
        bottom,
      });
    }
  }

  const overlaps: LayoutOverlap[] = [];
  for (let i = 0; i < textBlocks.length && overlaps.length < 12; i += 1) {
    const a = textBlocks[i];
    for (let j = i + 1; j < textBlocks.length && overlaps.length < 12; j += 1) {
      const b = textBlocks[j];
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ix > 4 && iy > 4 && ix * iy > 40) {
        overlaps.push({
          a: { element: a.element, text: a.text, grid: a.grid },
          b: { element: b.element, text: b.text, grid: b.grid },
          overlapWidth: Math.round(ix),
          overlapHeight: Math.round(iy),
          overlapArea: Math.round(ix * iy),
        });
      }
    }
  }

  return {
    timeMs,
    emptyStage: visibleCount === 0,
    visibleCount,
    coverageRatio: Math.round((coveredCells.size / 144) * 100) / 100,
    graphicCount,
    graphicHash: graphicTokens.length ? fnv1a(graphicTokens.join("|")) : "",
    sceneHash: sceneTokens.length ? fnv1a(sceneTokens.join("|")) : "",
    overflows,
    overlaps,
    zeroSizeSvgs,
  };
}

let chain: Promise<void> = Promise.resolve();
let renderSession: {
  mounted: MountedStage;
  scale: number;
  format: RenderImageFormat;
  subtitleOffsetMs: number;
  subtitles: SubtitleLine[];
  showSubtitles: boolean;
  lastXhtml: string | null;
} | null = null;

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window.parent) return;
  const data = event.data as {
    type?: unknown;
    id?: unknown;
    code?: unknown;
    durationMs?: unknown;
    timesMs?: unknown;
    timeMs?: unknown;
    scale?: unknown;
    format?: unknown;
    subtitleOffsetMs?: unknown;
    subtitles?: unknown;
    showSubtitles?: unknown;
  } | null;
  if (!data || typeof data.id !== "number") return;
  const id = data.id;
  const code = typeof data.code === "string" ? data.code : "";
  const durationMs = Number(data.durationMs) || 0;
  const times = Array.isArray(data.timesMs) ? data.timesMs.map((item) => Number(item) || 0) : [];

  if (data.type === "render-open") {
    const scale = data.scale === 2 ? 2 : 1;
    const format: RenderImageFormat = data.format === "jpeg" ? "jpeg" : "png";
    const subtitleOffsetMs = Number(data.subtitleOffsetMs) || 0;
    const subtitles = Array.isArray(data.subtitles) ? (data.subtitles as SubtitleLine[]) : [];
    const showSubtitles = data.showSubtitles !== false;
    chain = chain.then(async () => {
      renderSession = null;
      try {
        const mounted = mount(code, durationMs);
        if (mounted.error) {
          post({ type: "render-opened", id, ok: false, error: mounted.error });
          return;
        }
        renderSession = { mounted, scale, format, subtitleOffsetMs, subtitles, showSubtitles, lastXhtml: null };
        post({ type: "render-opened", id, ok: true });
      } catch (err) {
        post({ type: "render-opened", id, ok: false, error: err instanceof Error ? err.message : "渲染初始化失败" });
      }
    });
    return;
  }

  if (data.type === "render-frames") {
    chain = chain.then(async () => {
      if (!renderSession) {
        post({ type: "render-frames-ok", id, error: "渲染会话未打开" });
        return;
      }
      try {
        const slots: Array<string | Promise<string>> = [];
        let pendingRepeats = 0;
        const flushRepeats = () => {
          if (pendingRepeats <= 0) return;
          slots.push(pendingRepeats === 1 ? "repeat" : `repeat:${pendingRepeats}`);
          pendingRepeats = 0;
        };
        for (const timeMs of times) {
          renderSession.mounted.seek(timeMs);
          const subText = renderSession.showSubtitles
            ? getActiveSubtitle(renderSession.subtitles, renderSession.subtitleOffsetMs + timeMs)?.text ?? null
            : null;
          renderSession.mounted.setSubtitle(subText);
          const xhtml = await serializeShadowXhtml(renderSession.mounted.shadow);
          if (renderSession.lastXhtml !== null && xhtml === renderSession.lastXhtml) {
            pendingRepeats += 1;
            continue;
          }
          flushRepeats();
          const canvas = await drawXhtmlToCanvas(xhtml, renderSession.scale);
          renderSession.lastXhtml = xhtml;
          // 先同步冻结像素快照，再异步派发到 Web Worker 池并行编码 JPEG
          slots.push(await encoderPool.snapshotAndEnqueue(canvas, renderSession.format));
        }
        flushRepeats();
        const frames = await Promise.all(slots);
        post({ type: "render-frames-ok", id, frames });
      } catch (err) {
        post({ type: "render-frames-ok", id, error: err instanceof Error ? err.message : "逐帧渲染失败" });
      }
    });
    return;
  }

  if (data.type === "render-close") {
    chain = chain.then(async () => {
      renderSession = null;
      encoderPool.dispose();
      stage.replaceChildren();
      post({ type: "render-closed", id });
    });
    return;
  }

  if (data.type === "capture") {
    chain = chain.then(async () => {
      const frames: CapturedFrame[] = [];
      let mounted: MountedStage | null = null;
      try {
        mounted = mount(code, durationMs);
      } catch (err) {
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
            await new Promise((resolve) => setTimeout(resolve, 40));
            frames.push({ timeMs, png: await snapshot(mounted.shadow) });
          } catch (err) {
            frames.push({ timeMs, error: err instanceof Error ? err.message : "截图失败" });
          }
        }
      }
      post({ type: "captured", id, frames });
    });
    return;
  }

  if (data.type === "trial") {
    chain = chain.then(async () => {
      const runtimeErrors: string[] = [];
      const onError = (ev: ErrorEvent) => {
        if (ev.message) runtimeErrors.push(ev.message);
      };
      const onReject = (ev: PromiseRejectionEvent) => {
        runtimeErrors.push(ev.reason instanceof Error ? ev.reason.message : String(ev.reason ?? "未处理的 Promise 异常"));
      };
      window.addEventListener("error", onError);
      window.addEventListener("unhandledrejection", onReject);
      try {
        const mounted = mount(code, durationMs);
        if (mounted.error) {
          runtimeErrors.push(mounted.error);
        } else {
          for (const timeMs of times) {
            try {
              mounted.seek(timeMs);
              await new Promise((resolve) => setTimeout(resolve, 20));
            } catch (err) {
              runtimeErrors.push(`${timeMs}ms: ${err instanceof Error ? err.message : "运行失败"}`);
            }
          }
        }
      } catch (err) {
        runtimeErrors.push(err instanceof Error ? err.message : "运行失败");
      } finally {
        window.removeEventListener("error", onError);
        window.removeEventListener("unhandledrejection", onReject);
      }
      post({ type: "trial-done", id, ok: runtimeErrors.length === 0, runtimeErrors });
    });
    return;
  }

  if (data.type === "inspect") {
    chain = chain.then(async () => {
      const frames: LayoutFrameReport[] = [];
      let mounted: MountedStage | null = null;
      try {
        mounted = mount(code, durationMs);
      } catch (err) {
        const message = err instanceof Error ? err.message : "运行失败";
        for (const timeMs of times) {
          frames.push({ timeMs, emptyStage: true, visibleCount: 0, overflows: [], overlaps: [], zeroSizeSvgs: [], error: message });
        }
      }
      if (mounted) {
        for (const timeMs of times) {
          if (mounted.error) {
            frames.push({ timeMs, emptyStage: true, visibleCount: 0, overflows: [], overlaps: [], zeroSizeSvgs: [], error: mounted.error });
            continue;
          }
          try {
            mounted.seek(timeMs);
            await new Promise((resolve) => setTimeout(resolve, 30));
            frames.push(inspectFrame(mounted.root, timeMs));
          } catch (err) {
            frames.push({
              timeMs,
              emptyStage: true,
              visibleCount: 0,
              overflows: [],
              overlaps: [],
              zeroSizeSvgs: [],
              error: err instanceof Error ? err.message : "布局检查失败",
            });
          }
        }
      }
      post({ type: "inspected", id, frames });
    });
  }
});

post({ type: "capture-ready" });

