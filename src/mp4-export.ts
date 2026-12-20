// 前端 MP4 分段导出控制器：按幕/分块在 capture.html 逐帧渲染 1920×1080 @ 30fps，每段结束释放内存，后端 ffmpeg concat 无损拼接。
import { closeRenderSession, openRenderSession, renderSessionFrame } from "./capture-host";
import { STAGE_HEIGHT, STAGE_WIDTH } from "./shared";
import { isMultiScene, sceneTimeOffsets } from "./subtitles";
import { invokeCommand, isDesktop, readFailure } from "./tauri";
import type { Project } from "./types";

export const MP4_FPS = 30;
export const MP4_SCALE = 2 as const;
export const MP4_WIDTH = STAGE_WIDTH * MP4_SCALE;
export const MP4_HEIGHT = STAGE_HEIGHT * MP4_SCALE;
const BATCH_SIZE = 6;
const MAX_CHUNK_FRAMES = 3_600; // 单块最多 2 分钟 @ 30fps，避免长片单会话内存膨胀

export type Mp4ExportSegment = {
  index: number;
  title: string;
  code: string;
  durationMs: number;
  globalStartMs: number;
  localOffsetFrames: number;
  frameCount: number;
};

export type Mp4ExportProgress = {
  segmentIndex: number;
  segmentCount: number;
  segmentTitle: string;
};

export type Mp4ExportResult =
  | { kind: "cancelled" }
  | { kind: "downloaded"; filename: string; bytes: number }
  | { kind: "saved"; path: string };

/** 将单幕或多幕工程切分为分段渲染计划。 */
export function buildMp4ExportPlan(project: Project, fps: number): Mp4ExportSegment[] {
  const segments: Mp4ExportSegment[] = [];
  if (isMultiScene(project)) {
    const offsets = sceneTimeOffsets(project.scenes!);
    for (const entry of offsets) {
      const totalSegFrames = Math.max(1, Math.round((entry.scene.durationMs / 1000) * fps));
      for (let startF = 0; startF < totalSegFrames; startF += MAX_CHUNK_FRAMES) {
        const frameCount = Math.min(MAX_CHUNK_FRAMES, totalSegFrames - startF);
        segments.push({
          index: segments.length,
          title: entry.scene.title,
          code: entry.scene.code,
          durationMs: entry.scene.durationMs,
          globalStartMs: entry.startMs,
          localOffsetFrames: startF,
          frameCount,
        });
      }
    }
    return segments;
  }
  const durationMs = Math.max(0, Math.round(project.durationMs));
  const totalFrames = Math.max(1, Math.round((durationMs / 1000) * fps));
  for (let startF = 0; startF < totalFrames; startF += MAX_CHUNK_FRAMES) {
    const frameCount = Math.min(MAX_CHUNK_FRAMES, totalFrames - startF);
    segments.push({
      index: segments.length,
      title: "整片",
      code: project.code,
      durationMs,
      globalStartMs: 0,
      localOffsetFrames: startF,
      frameCount,
    });
  }
  return segments;
}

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
    onProgress?: (percent: number, frame: number, total: number, detail?: Mp4ExportProgress) => void;
  } = {},
): Promise<Mp4ExportResult> {
  const fps = options.fps ?? MP4_FPS;
  const scale = options.scale ?? MP4_SCALE;
  const width = STAGE_WIDTH * scale;
  const height = STAGE_HEIGHT * scale;
  const plan = buildMp4ExportPlan(project, fps);
  const segmentFrames = plan.map((seg) => seg.frameCount);
  const totalFrames = segmentFrames.reduce((sum, n) => sum + n, 0);
  const desktop = isDesktop();

  let sessionId = "";
  let renderOpened = false;

  const cancelRemote = async () => {
    if (!sessionId) return;
    const id = sessionId;
    sessionId = "";
    try {
      if (desktop) await invokeCommand("export_mp4_cancel", { sessionId: id });
      else
        await fetch("/api/export/mp4/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: id }),
        });
    } catch {
      // ignore
    }
  };

  try {
    // 1. 向后端申请分段编码会话
    if (desktop) {
      let started: { sessionId: string } | null;
      try {
        started = await invokeCommand<{ sessionId: string } | null>("export_mp4_start", {
          fps,
          width,
          height,
          totalFrames,
          segmentFrames,
        });
      } catch (error) {
        throw new Error(errMsg(error, "无法启动 MP4 导出"));
      }
      if (!started) return { kind: "cancelled" };
      sessionId = started.sessionId;
    } else {
      const started = await postJson("/api/export/mp4/start", { fps, width, height, totalFrames, segmentFrames });
      sessionId = typeof started.sessionId === "string" ? started.sessionId : "";
      if (!sessionId) throw new Error("无法创建 MP4 导出会话");
    }

    if (options.signal?.aborted) {
      await cancelRemote();
      return { kind: "cancelled" };
    }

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

    // 2. 逐段在隔离 capture.html 中挂载单幕、逐帧 seek + 渲染，段末释放内存
    let globalDone = 0;
    for (let s = 0; s < plan.length; s += 1) {
      const seg = plan[s];
      const opened = await openRenderSession(seg.code, seg.durationMs, scale, {
        subtitleOffsetMs: seg.globalStartMs,
        subtitles: project.subtitles ?? [],
        showSubtitles: project.showSubtitles !== false,
      });
      if (!opened.ok) throw new Error(`第 ${s + 1} 段（${seg.title}）渲染初始化失败：${opened.error}`);
      renderOpened = true;

      for (let f = 0; f < seg.frameCount; f += 1) {
        if (options.signal?.aborted) {
          await cancelRemote();
          return { kind: "cancelled" };
        }
        const localTimeMs = Math.min(seg.durationMs, ((seg.localOffsetFrames + f) / fps) * 1000);
        const png = await renderSessionFrame(localTimeMs);
        batch.push(png);
        if (batch.length >= BATCH_SIZE || f === seg.frameCount - 1) {
          await flushBatch();
        }
        globalDone += 1;
        const pct = Math.min(99, Math.floor((globalDone / totalFrames) * 100));
        options.onProgress?.(pct, globalDone, totalFrames, {
          segmentIndex: s + 1,
          segmentCount: plan.length,
          segmentTitle: seg.title,
        });
      }

      await closeRenderSession().catch(() => undefined);
      renderOpened = false;
    }

    if (options.signal?.aborted) {
      await cancelRemote();
      return { kind: "cancelled" };
    }

    // 3. 通知后端封装并无损 concat 拼接
    const activeId = sessionId;
    sessionId = "";
    if (desktop) {
      let savedPath: string;
      try {
        savedPath = await invokeCommand<string>("export_mp4_finish", { sessionId: activeId });
      } catch (error) {
        throw new Error(errMsg(error, "完成 MP4 封装失败"));
      }
      options.onProgress?.(100, totalFrames, totalFrames);
      return { kind: "saved", path: savedPath };
    }

    const res = await fetch("/api/export/mp4/finish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: activeId }),
    });
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const msg = typeof payload?.message === "string" && payload.message ? payload.message : `导出失败（${res.status}）`;
      throw new Error(msg);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "animation.mp4";
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    options.onProgress?.(100, totalFrames, totalFrames);
    return { kind: "downloaded", filename: "animation.mp4", bytes: blob.size };
  } catch (error) {
    await cancelRemote();
    throw error;
  } finally {
    if (renderOpened) {
      await closeRenderSession().catch(() => undefined);
    }
  }
}
