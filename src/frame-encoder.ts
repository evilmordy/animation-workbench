// MP4 导出逐帧编码：优先 Web Worker + OffscreenCanvas 并行编码 JPEG；Worker 被 CSP 拦截、启动失败或运行出错时，
// 用保留的像素快照在主线程 canvas 上补编码，避免导出整体失败。

export type RenderImageFormat = "png" | "jpeg";

/**
 * 构造用于光栅化到 Canvas 的 SVG + foreignObject 包装。
 * WebKit（Linux WebKitGTK / macOS WKWebView）不会把 SVG viewBox 缩放应用到 foreignObject 内的 HTML，
 * 导致 scale=2 时画面挤在 1920×1080 左上角的 960×540 区域。
 * 因此保持 SVG 与 foreignObject 1:1 使用目标像素尺寸，改用 CSS transform:scale(k) 放大舞台内容。
 */
export function buildRasterSvg(xhtml: string, scale: number, stageWidth: number, stageHeight: number): string {
  const k = scale === 2 ? 2 : 1;
  const outW = stageWidth * k;
  const outH = stageHeight * k;
  const body =
    k === 1
      ? xhtml
      : '<div xmlns="http://www.w3.org/1999/xhtml" style="width:' +
        outW +
        "px;height:" +
        outH +
        'px;overflow:hidden;background:#050505;position:relative"><div style="width:' +
        stageWidth +
        "px;height:" +
        stageHeight +
        "px;transform:scale(" +
        k +
        ');transform-origin:0 0;position:relative">' +
        xhtml +
        "</div></div>";
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    outW +
    '" height="' +
    outH +
    '" viewBox="0 0 ' +
    outW +
    " " +
    outH +
    '"><foreignObject width="' +
    outW +
    '" height="' +
    outH +
    '">' +
    body +
    "</foreignObject></svg>"
  );
}

type EncodeTask = {
  resolve: (dataUrl: string) => void;
  reject: (err: Error) => void;
  /** 保留一份未转移的像素快照，Worker 失败时用它在主线程补编码 */
  bitmap: ImageBitmap | null;
  canvas: HTMLCanvasElement;
  format: RenderImageFormat;
};

function mainThreadEncode(canvas: HTMLCanvasElement, format: RenderImageFormat): string {
  return format === "jpeg" ? canvas.toDataURL("image/jpeg", 0.92) : canvas.toDataURL("image/png");
}

/** 把保留的像素快照画回主线程 canvas 再编码；快照不可用时退回当前 canvas。 */
function fallbackEncode(task: Pick<EncodeTask, "bitmap" | "canvas" | "format">): string {
  const { bitmap, canvas, format } = task;
  if (bitmap && typeof document !== "undefined") {
    try {
      const copy = document.createElement("canvas");
      copy.width = bitmap.width;
      copy.height = bitmap.height;
      const ctx = copy.getContext("2d", { alpha: format !== "jpeg" });
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0);
        return mainThreadEncode(copy, format);
      }
    } catch {
      // 落到下面用原 canvas
    } finally {
      try { bitmap.close(); } catch { /* ignore */ }
    }
  }
  return mainThreadEncode(canvas, format);
}

export class FrameEncoderPool {
  private workers: Worker[] = [];
  private workerUrl: string | null = null;
  private pending = new Map<number, EncodeTask>();
  private nextId = 1;
  private cursor = 0;
  private broken = false;
  private ready: Promise<boolean> | null = null;

  /** 仅供测试/诊断：是否已经退回主线程编码 */
  get usingMainThread(): boolean {
    return this.broken;
  }

  private spawn(): boolean {
    if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
      return false;
    }
    try {
      const src = [
        "let c = null, ctx = null;",
        "self.onmessage = async (e) => {",
        "  const { id, bitmap, w, h, mime, quality, probe } = e.data;",
        "  if (probe) {",
        "    try {",
        "      if (typeof OffscreenCanvas === 'undefined' || typeof FileReaderSync === 'undefined') throw new Error('unsupported');",
        "      const p = new OffscreenCanvas(2, 2);",
        "      if (!p.getContext('2d') || typeof p.convertToBlob !== 'function') throw new Error('unsupported');",
        "      new FileReaderSync().readAsDataURL(await p.convertToBlob({ type: 'image/jpeg', quality: 0.9 }));",
        "      self.postMessage({ probe: true, ok: true });",
        "    } catch (err) {",
        "      self.postMessage({ probe: true, ok: false });",
        "    }",
        "    return;",
        "  }",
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
      for (let i = 0; i < 1; i += 1) {
        const w = new Worker(this.workerUrl);
        w.onmessage = (ev: MessageEvent) => this.onWorkerMessage(ev);
        w.onerror = () => this.degrade();
        this.workers.push(w);
      }
      return true;
    } catch {
      this.stopWorkers();
      return false;
    }
  }

  private onWorkerMessage(ev: MessageEvent) {
    const { id, dataUrl, error } = ev.data as { id?: number; dataUrl?: string; error?: string };
    if (typeof id !== "number") return;
    const task = this.pending.get(id);
    if (!task) return;
    this.pending.delete(id);
    if (typeof dataUrl === "string" && !error) {
      if (task.bitmap) { try { task.bitmap.close(); } catch { /* ignore */ } }
      task.bitmap = null;
      task.resolve(dataUrl);
      return;
    }
    // Worker 内编码失败（如 OffscreenCanvas 不可用）：这一帧改在主线程编码
    try { task.resolve(fallbackEncode(task)); } catch (err) { task.reject(err instanceof Error ? err : new Error("帧编码失败")); }
  }

  /** 先探测 Worker 能否真正启动并完成一次编码；CSP 拦截 blob: Worker 等错误是异步触发的，必须等结果。 */
  private probe(): Promise<boolean> {
    if (!this.spawn()) return Promise.resolve(false);
    const worker = this.workers[0]!;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 4000);
      const prevMessage = worker.onmessage;
      const prevError = worker.onerror;
      worker.onmessage = (ev: MessageEvent) => {
        const data = ev.data as { probe?: boolean; ok?: boolean };
        if (data && data.probe) {
          worker.onmessage = prevMessage;
          worker.onerror = prevError;
          finish(data.ok === true);
          return;
        }
        this.onWorkerMessage(ev);
      };
      worker.onerror = () => finish(false);
      try {
        worker.postMessage({ probe: true });
      } catch {
        finish(false);
      }
    });
  }

  private ensure(): Promise<boolean> {
    if (this.broken) return Promise.resolve(false);
    if (!this.ready) {
      this.ready = this.probe().then((ok) => {
        if (!ok) this.degrade();
        return !this.broken;
      });
    }
    return this.ready;
  }

  private stopWorkers() {
    for (const w of this.workers) {
      try { w.terminate(); } catch { /* ignore */ }
    }
    this.workers = [];
    if (this.workerUrl) {
      URL.revokeObjectURL(this.workerUrl);
      this.workerUrl = null;
    }
  }

  /** Worker 不可用或中途出错：停掉 Worker，已排队的帧用保留的快照在主线程补编码，后续帧直接走主线程。 */
  private degrade() {
    this.broken = true;
    this.stopWorkers();
    const tasks = [...this.pending.values()];
    this.pending.clear();
    for (const task of tasks) {
      try { task.resolve(fallbackEncode(task)); } catch (err) { task.reject(err instanceof Error ? err : new Error("帧编码失败")); }
    }
  }

  async snapshotAndEnqueue(canvas: HTMLCanvasElement, format: RenderImageFormat): Promise<string | Promise<string>> {
    if (!(await this.ensure())) return mainThreadEncode(canvas, format);
    let bitmap: ImageBitmap;
    try {
      // 必须在复用 canvas 绘制下一帧前先冻结当前帧像素快照，防止帧间撕裂
      bitmap = await createImageBitmap(canvas);
    } catch {
      this.degrade();
      return mainThreadEncode(canvas, format);
    }
    if (this.broken || this.workers.length === 0) {
      return fallbackEncode({ bitmap, canvas, format });
    }
    const id = this.nextId++;
    const worker = this.workers[this.cursor++ % this.workers.length]!;
    return new Promise<string>((resolve, reject) => {
      // 不转移 bitmap 所有权：Worker 通过结构化克隆拿到副本，主线程保留原件以便失败时补编码
      this.pending.set(id, { resolve, reject, bitmap, canvas, format });
      try {
        worker.postMessage({
          id,
          bitmap,
          w: canvas.width,
          h: canvas.height,
          mime: format === "jpeg" ? "image/jpeg" : "image/png",
          quality: format === "jpeg" ? 0.92 : undefined,
        });
      } catch {
        const task = this.pending.get(id);
        this.pending.delete(id);
        if (task) {
          try { resolve(fallbackEncode(task)); } catch (err) { reject(err instanceof Error ? err : new Error("帧编码失败")); }
        }
      }
    });
  }

  dispose() {
    const tasks = [...this.pending.values()];
    this.pending.clear();
    this.stopWorkers();
    // 会话结束时若仍有排队帧，也用保留快照补编码，不让导出因为「编码器已关闭」整体失败
    for (const task of tasks) {
      try { task.resolve(fallbackEncode(task)); } catch (err) { task.reject(err instanceof Error ? err : new Error("帧编码失败")); }
    }
    this.ready = null;
    this.broken = false;
  }
}
