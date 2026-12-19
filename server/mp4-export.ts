// 浏览器开发/预览模式下的 MP4 流式导出会话（image2pipe PNG → ffmpeg libx264 yuv420p +faststart）。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AppError } from "../src/shared";

export const MISSING_FFMPEG_MESSAGE = "未找到 ffmpeg，请先安装后重试（Ubuntu: sudo apt install ffmpeg）";
const MAX_FPS = 60;
const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1080;
const MAX_TOTAL_FRAMES = 10_800; // 6 分钟 @ 30fps
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_SESSIONS = 2;
const SESSION_IDLE_MS = 5 * 60_000;

type Mp4Session = {
  id: string;
  dir: string;
  outPath: string;
  proc: ChildProcessWithoutNullStreams;
  stderr: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnErr?: NodeJS.ErrnoException }>;
  totalFrames: number;
  writtenFrames: number;
  lastTouch: number;
  closed: boolean;
};

const sessions = new Map<string, Mp4Session>();

function cleanup(session: Mp4Session, kill = false) {
  if (session.closed) return;
  session.closed = true;
  sessions.delete(session.id);
  if (kill) {
    try {
      session.proc.stdin.destroy();
      session.proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
  try {
    rmSync(session.dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function reapStale() {
  const now = Date.now();
  for (const session of [...sessions.values()]) {
    if (now - session.lastTouch > SESSION_IDLE_MS) cleanup(session, true);
  }
}

function readInt(value: unknown, min: number, max: number, label: string): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new AppError(`${label} 参数超出允许范围（${min}–${max}）`, 400, "bad_request");
  }
  return n;
}

export async function startMp4Session(body: Record<string, unknown>): Promise<{ sessionId: string }> {
  reapStale();
  if (sessions.size >= MAX_SESSIONS) {
    throw new AppError("当前已有导出任务正在进行，请稍候或先取消。", 429, "busy");
  }
  const fps = readInt(body.fps ?? 30, 1, MAX_FPS, "fps");
  const width = readInt(body.width ?? 1920, 160, MAX_WIDTH, "width");
  const height = readInt(body.height ?? 1080, 90, MAX_HEIGHT, "height");
  const totalFrames = readInt(body.totalFrames, 1, MAX_TOTAL_FRAMES, "totalFrames");
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new AppError("视频宽高必须为偶数。", 400, "bad_request");
  }

  const dir = mkdtempSync(path.join(tmpdir(), "awb-mp4-"));
  const outPath = path.join(dir, "animation.mp4");
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "image2pipe",
    "-vcodec",
    "png",
    "-framerate",
    String(fps),
    "-i",
    "pipe:0",
    "-vf",
    `scale=${width}:${height}:flags=lanczos,format=yuv420p`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "medium",
    "-crf",
    "18",
    "-movflags",
    "+faststart",
    outPath,
  ];

  const proc = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
  const stderr: string[] = [];
  proc.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 20) stderr.push(chunk.toString("utf8").slice(0, 400));
  });

  let resolveSpawn!: (err: NodeJS.ErrnoException | null) => void;
  const spawned = new Promise<NodeJS.ErrnoException | null>((resolve) => {
    resolveSpawn = resolve;
  });

  let settledExit = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnErr?: NodeJS.ErrnoException }>((resolve) => {
    proc.once("error", (err: NodeJS.ErrnoException) => {
      resolveSpawn(err);
      if (!settledExit) {
        settledExit = true;
        resolve({ code: null, signal: null, spawnErr: err });
      }
    });
    proc.once("spawn", () => resolveSpawn(null));
    proc.once("close", (code, signal) => {
      if (!settledExit) {
        settledExit = true;
        resolve({ code, signal });
      }
    });
  });

  const spawnErr = await spawned;
  if (spawnErr) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    if (spawnErr.code === "ENOENT") {
      throw new AppError(MISSING_FFMPEG_MESSAGE, 503, "missing_ffmpeg");
    }
    throw new AppError(`无法启动 ffmpeg：${spawnErr.message}`, 500, "ffmpeg_error");
  }

  // 防止 stdin 意外断开导致未捕获 EPIPE
  proc.stdin.on("error", () => undefined);

  const id = randomUUID();
  sessions.set(id, {
    id,
    dir,
    outPath,
    proc,
    stderr,
    exited,
    totalFrames,
    writtenFrames: 0,
    lastTouch: Date.now(),
    closed: false,
  });
  return { sessionId: id };
}

function decodePngBase64(raw: unknown): Buffer {
  if (typeof raw !== "string" || !raw) throw new AppError("帧数据格式不对。", 400, "bad_request");
  const comma = raw.indexOf(",");
  const b64 = comma >= 0 ? raw.slice(comma + 1) : raw;
  const buf = Buffer.from(b64, "base64");
  if (buf.length < 24 || buf.length > MAX_FRAME_BYTES) {
    throw new AppError("单帧 PNG 大小超出限制。", 400, "bad_request");
  }
  // PNG 魔数 89 50 4E 47
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new AppError("帧数据不是有效的 PNG。", 400, "bad_request");
  }
  return buf;
}

async function writeChunk(session: Mp4Session, buf: Buffer): Promise<void> {
  if (session.proc.stdin.destroyed) throw new AppError("ffmpeg 编码进程已提前退出。", 500, "ffmpeg_error");
  if (!session.proc.stdin.write(buf)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        session.proc.stdin.off("error", onErr);
        session.proc.stdin.off("close", onClose);
        resolve();
      };
      const onErr = (err: Error) => {
        session.proc.stdin.off("drain", onDrain);
        session.proc.stdin.off("close", onClose);
        reject(err);
      };
      const onClose = () => {
        session.proc.stdin.off("drain", onDrain);
        session.proc.stdin.off("error", onErr);
        resolve();
      };
      session.proc.stdin.once("drain", onDrain);
      session.proc.stdin.once("error", onErr);
      session.proc.stdin.once("close", onClose);
    });
  }
}

export async function appendMp4Frames(body: Record<string, unknown>): Promise<{ ok: true; written: number }> {
  const id = typeof body.sessionId === "string" ? body.sessionId : "";
  const session = sessions.get(id);
  if (!session || session.closed) throw new AppError("导出会话不存在或已取消。", 404, "not_found");
  const frames = body.frames;
  if (!Array.isArray(frames) || frames.length === 0 || frames.length > 32) {
    throw new AppError("帧批次数量不对。", 400, "bad_request");
  }
  if (session.writtenFrames + frames.length > session.totalFrames) {
    throw new AppError("写入帧数超出预设总帧数。", 400, "bad_request");
  }
  session.lastTouch = Date.now();
  try {
    for (const item of frames) {
      await writeChunk(session, decodePngBase64(item));
      session.writtenFrames += 1;
    }
  } catch (error) {
    cleanup(session, true);
    if (error instanceof AppError) throw error;
    const detail = session.stderr.join("").trim();
    throw new AppError(detail ? `MP4 编码失败：${detail}` : "MP4 编码写入失败。", 500, "ffmpeg_error");
  }
  return { ok: true, written: session.writtenFrames };
}

export async function finishMp4Session(body: Record<string, unknown>): Promise<Buffer> {
  const id = typeof body.sessionId === "string" ? body.sessionId : "";
  const session = sessions.get(id);
  if (!session || session.closed) throw new AppError("导出会话不存在或已取消。", 404, "not_found");
  session.lastTouch = Date.now();
  try {
    session.proc.stdin.end();
    const exit = await session.exited;
    if (exit.code !== 0) {
      const detail = session.stderr.join("").trim();
      throw new AppError(detail ? `MP4 编码失败：${detail}` : `ffmpeg 退出异常（${exit.code ?? exit.signal ?? "unknown"}）`, 500, "ffmpeg_error");
    }
    return readFileSync(session.outPath);
  } finally {
    cleanup(session, false);
  }
}

export function cancelMp4Session(body: Record<string, unknown>): { ok: true } {
  const id = typeof body.sessionId === "string" ? body.sessionId : "";
  const session = sessions.get(id);
  if (session) cleanup(session, true);
  return { ok: true };
}
