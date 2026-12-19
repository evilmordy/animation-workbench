// 前端 MP4 导出控制器：通过 capture.html 逐帧渲染 1920×1080 @ 30fps，流式喂给浏览器插件或 Tauri ffmpeg。
import { closeRenderSession, openRenderSession, renderSessionFrame } from "./capture-host";
import { STAGE_HEIGHT, STAGE_WIDTH } from "./shared";
import { invokeCommand, isDesktop, readFailure } from "./tauri";
import type { Project } from "./types";

export const MP4_FPS = 30;
export const MP4_SCALE = 2 as const;
export const MP4_WIDTH = STAGE_WIDTH * MP4_SCALE;
export const MP4_HEIGHT = STAGE_HEIGHT * MP4_SCALE;
const BATCH_SIZE = 6;

export type Mp4ExportResult =
  | { kind: "cancelled" }
  | { kind: "downloaded"; filename: string; bytes: number }
  | { kind: "saved"; path: string };

function errMsg(error: unknown, fallback: string): string {
  const failure = readFailure(error);
  if (failure?.message) return failure.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

async function postJson(url: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const msg = typeof payload?.message === "string" && payload.message ? payload.message : `导出失败（${res.status}）`;
    throw new Error(msg);
  }
  return payload ?? {};
}

export async function exportProjectMp4(
  project: Project,
  options: {
    fps?: number;
    scale?: 1 | 2;
    signal?: AbortSignal;
    onProgress?: (percent: number, frame: number, total: number) => void;
  } = {},
): Promise<Mp4ExportResult> {
  const fps = options.fps ?? MP4_FPS;
  const scale = options.scale ?? MP4_SCALE;
  const width = STAGE_WIDTH * scale;
  const height = STAGE_HEIGHT * scale;
  const durationMs = Math.max(0, Math.round(project.durationMs));
  const totalFrames = Math.max(1, Math.round((durationMs / 1000) * fps));
  const desktop = isDesktop();

  let sessionId = "";
  let renderOpened = false;

  const cancelRemote = async () => {
    if (!sessionId) return;
    const id = sessionId;
    sessionId = "";
    try {
      if (desktop) await invokeCommand("export_mp4_cancel", { sessionId: id });
      else await fetch("/api/export/mp4/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: id }) });
    } catch {
      // ignore
    }
  };

  try {
    // 1. 先向后端申请编码会话（桌面端若未打开工作区会在此弹出保存对话框）
    if (desktop) {
      let started: { sessionId: string } | null;
      try {
        started = await invokeCommand<{ sessionId: string } | null>("export_mp4_start", {
          fps,
          width,
          height,
          totalFrames,
        });
      } catch (error) {
        throw new Error(errMsg(error, "无法启动 MP4 导出"));
      }
      if (!started) return { kind: "cancelled" };
      sessionId = started.sessionId;
    } else {
      const started = await postJson("/api/export/mp4/start", { fps, width, height, totalFrames });
      sessionId = typeof started.sessionId === "string" ? started.sessionId : "";
      if (!sessionId) throw new Error("无法创建 MP4 导出会话");
    }

    if (options.signal?.aborted) {
      await cancelRemote();
      return { kind: "cancelled" };
    }

    // 2. 在隔离的 capture.html 里挂起一次动画
    const opened = await openRenderSession(project.code, durationMs, scale);
    if (!opened.ok) throw new Error(opened.error);
    renderOpened = true;

    // 3. 确定性逐帧 seek + 批量管道写入 ffmpeg
    const batch: string[] = [];
    const flushBatch = async () => {
      if (batch.length === 0) return;
      const frames = batch.splice(0, batch.length);
      if (desktop) {
        try {
          await invokeCommand("export_mp4_frames", { sessionId, frames });
        } catch (error) {
          throw new Error(errMsg(error, "写入视频帧失败"));
        }
      } else {
        await postJson("/api/export/mp4/frames", { sessionId, frames });
      }
    };

    for (let i = 0; i < totalFrames; i += 1) {
      if (options.signal?.aborted) {
        await cancelRemote();
        return { kind: "cancelled" };
      }
      const timeMs = Math.min(durationMs, (i * 1000) / fps);
      const png = await renderSessionFrame(timeMs);
      batch.push(png);
      if (batch.length >= BATCH_SIZE || i === totalFrames - 1) {
        await flushBatch();
      }
      const pct = Math.min(99, Math.round(((i + 1) / totalFrames) * 98));
      options.onProgress?.(pct, i + 1, totalFrames);
    }

    if (options.signal?.aborted) {
      await cancelRemote();
      return { kind: "cancelled" };
    }

    // 4. 封装并输出 MP4
    const finalId = sessionId;
    sessionId = "";
    if (desktop) {
      let savedPath: string;
      try {
        savedPath = await invokeCommand<string>("export_mp4_finish", { sessionId: finalId });
      } catch (error) {
        throw new Error(errMsg(error, "封装 MP4 失败"));
      }
      options.onProgress?.(100, totalFrames, totalFrames);
      return { kind: "saved", path: savedPath };
    }

    const res = await fetch("/api/export/mp4/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: finalId }),
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { message?: unknown } | null;
      throw new Error(typeof payload?.message === "string" ? payload.message : `封装 MP4 失败（${res.status}）`);
    }
    const blob = await res.blob();
    const filename = "animation.mp4";
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    options.onProgress?.(100, totalFrames, totalFrames);
    return { kind: "downloaded", filename, bytes: blob.size };
  } catch (error) {
    await cancelRemote();
    throw error;
  } finally {
    if (renderOpened) await closeRenderSession().catch(() => undefined);
  }
}
