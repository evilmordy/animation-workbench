// 浏览器开发/预览模式下的 MP4 并发分段流式导出（image2pipe JPEG/PNG + 静止帧复用 → 多段并行 libx264 veryfast → ffmpeg concat 无损拼接）。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AppError } from "../src/shared";

export const MISSING_FFMPEG_MESSAGE = "未找到 ffmpeg，请先安装后重试（Ubuntu: sudo apt install ffmpeg）";
const MAX_FPS = 60;
const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1080;
export const MAX_SEGMENT_FRAMES = 10_800; // 单段上限：6 分钟 @ 30fps
export const MAX_TOTAL_FRAMES = 108_000; // 总片上限：60 分钟 @ 30fps（支持 10–40 分钟长片分段拼接）
const MAX_SEGMENTS = 120;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_BATCH = 64;
const MAX_SESSIONS = 2;
const MAX_AUDIO_CLIPS = 240;
const MAX_AUDIO_CLIP_BYTES = 16 * 1024 * 1024;

type AudioClipInput = {
  startMs: number;
  format: string;
  audioBase64: string;
};
const SESSION_IDLE_MS = 10 * 60_000;

type FrameFormat = "png" | "jpeg";

type ActiveEncoder = {
  proc: ChildProcessWithoutNullStreams;
  stderr: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; spawnErr?: NodeJS.ErrnoException }>;
};

type SegmentState = {
  expected: number;
  written: number;
  path: string;
  encoder: ActiveEncoder | null;
  lastFrame: Buffer | null;
  completed: boolean;
};

type Mp4Session = {
  id: string;
  dir: string;
  outPath: string;
  fps: number;
  width: number;
  height: number;
  format: FrameFormat;
  segments: SegmentState[];
  totalFrames: number;
  writtenFrames: number;
  lastTouch: number;
  closed: boolean;
};

type FrameOp = { kind: "image"; buf: Buffer } | { kind: "repeat"; count: number };

const sessions = new Map<string, Mp4Session>();

function abortEncoder(enc: ActiveEncoder | null) {
  if (!enc) return;
  try {
    enc.proc.stdin.destroy();
    enc.proc.kill("SIGKILL");
  } catch {
    // ignore
  }
}

function cleanup(session: Mp4Session, kill = false) {
  if (session.closed) return;
  session.closed = true;
  sessions.delete(session.id);
  for (const seg of session.segments) {
    if (kill) abortEncoder(seg.encoder);
    seg.encoder = null;
    seg.lastFrame = null;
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

function parseFormat(raw: unknown): FrameFormat {
  if (raw === undefined || raw === null || raw === "png") return "png";
  if (raw === "jpeg" || raw === "jpg") return "jpeg";
  throw new AppError("不支持的帧图像格式（仅支持 png / jpeg）。", 400, "bad_request");
}

export function normalizeSegmentFrames(totalFrames: number, rawSegments: unknown): number[] {
  if (rawSegments === undefined || rawSegments === null) {
    if (totalFrames > MAX_SEGMENT_FRAMES) {
      throw new AppError(`单段帧数超过上限（${MAX_SEGMENT_FRAMES}），请启用分段导出。`, 400, "bad_request");
    }
    return [totalFrames];
  }
  if (!Array.isArray(rawSegments) || rawSegments.length === 0 || rawSegments.length > MAX_SEGMENTS) {
    throw new AppError(`分段数量超出允许范围（1–${MAX_SEGMENTS}）。`, 400, "bad_request");
  }
  const segments: number[] = [];
  let sum = 0;
  for (const item of rawSegments) {
    const n = readInt(item, 1, MAX_SEGMENT_FRAMES, "segmentFrames");
    segments.push(n);
    sum += n;
  }
  if (sum !== totalFrames) {
    throw new AppError("分段帧数之和与总帧数不一致。", 400, "bad_request");
  }
  return segments;
}

async function checkFfmpegAvailable(): Promise<void> {
  const proc = spawn("ffmpeg", ["-version"], { stdio: ["ignore", "ignore", "ignore"] });
  const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
    proc.once("error", (e: NodeJS.ErrnoException) => resolve(e));
    proc.once("close", () => resolve(null));
  });
  if (err) {
    if (err.code === "ENOENT") throw new AppError(MISSING_FFMPEG_MESSAGE, 503, "missing_ffmpeg");
    throw new AppError(`无法启动 ffmpeg：${err.message}`, 500, "ffmpeg_error");
  }
}

async function spawnSegmentEncoder(
  outPath: string,
  fps: number,
  width: number,
  height: number,
  format: FrameFormat,
): Promise<ActiveEncoder> {
  const vcodec = format === "jpeg" ? "mjpeg" : "png";
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "image2pipe",
    "-vcodec",
    vcodec,
    "-framerate",
    String(fps),
    "-i",
    "pipe:0",
    "-vf",
    `scale=${width}:${height}:out_range=tv:flags=lanczos,format=yuv420p`,
    "-r",
    String(fps),
    "-video_track_timescale",
    "90000",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-preset",
    "veryfast",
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
    if (spawnErr.code === "ENOENT") {
      throw new AppError(MISSING_FFMPEG_MESSAGE, 503, "missing_ffmpeg");
    }
    throw new AppError(`无法启动 ffmpeg：${spawnErr.message}`, 500, "ffmpeg_error");
  }
  proc.stdin.on("error", () => undefined);
  return { proc, stderr, exited };
}

async function closeSegmentEncoder(seg: SegmentState): Promise<void> {
  const enc = seg.encoder;
  if (!enc) return;
  seg.encoder = null;
  seg.lastFrame = null;
  enc.proc.stdin.end();
  const exit = await enc.exited;
  if (exit.code !== 0) {
    const detail = enc.stderr.join("").trim();
    throw new AppError(
      detail ? `MP4 编码失败：${detail}` : `ffmpeg 退出异常（${exit.code ?? exit.signal ?? "unknown"}）`,
      500,
      "ffmpeg_error",
    );
  }
}

async function concatSegments(dir: string, segmentPaths: string[], outPath: string): Promise<void> {
  const listPath = path.join(dir, "concat.txt");
  const lines = segmentPaths.map((segPath) => {
    const rel = path.basename(segPath).replace(/'/g, "'\\''");
    return `file '${rel}'`;
  });
  writeFileSync(listPath, lines.join("\n") + "\n", "utf8");

  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    listPath,
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    outPath,
  ];
  const proc = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
  const stderr: string[] = [];
  proc.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 20) stderr.push(chunk.toString("utf8").slice(0, 400));
  });
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; err?: NodeJS.ErrnoException }>((resolve) => {
    proc.once("error", (err: NodeJS.ErrnoException) => resolve({ code: null, signal: null, err }));
    proc.once("close", (code, signal) => resolve({ code, signal }));
  });
  if (exit.err) {
    if (exit.err.code === "ENOENT") throw new AppError(MISSING_FFMPEG_MESSAGE, 503, "missing_ffmpeg");
    throw new AppError(`无法启动 ffmpeg 拼接：${exit.err.message}`, 500, "ffmpeg_error");
  }
  if (exit.code !== 0) {
    const detail = stderr.join("").trim();
    throw new AppError(detail ? `MP4 拼接失败：${detail}` : `ffmpeg 拼接退出异常（${exit.code ?? exit.signal ?? "unknown"}）`, 500, "ffmpeg_error");
  }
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
  const format = parseFormat(body.format);
  const segmentFrames = normalizeSegmentFrames(totalFrames, body.segmentFrames);

  await checkFfmpegAvailable();

  const dir = mkdtempSync(path.join(tmpdir(), "awb-mp4-"));
  const outPath = path.join(dir, "animation.mp4");
  const segments: SegmentState[] = segmentFrames.map((expected, idx) => ({
    expected,
    written: 0,
    path: path.join(dir, `seg-${String(idx).padStart(3, "0")}.mp4`),
    encoder: null,
    lastFrame: null,
    completed: false,
  }));

  const id = randomUUID();
  sessions.set(id, {
    id,
    dir,
    outPath,
    fps,
    width,
    height,
    format,
    segments,
    totalFrames,
    writtenFrames: 0,
    lastTouch: Date.now(),
    closed: false,
  });
  return { sessionId: id };
}

function parseFrameOp(raw: unknown, format: FrameFormat): FrameOp {
  if (typeof raw !== "string" || !raw) throw new AppError("帧数据格式不对。", 400, "bad_request");
  if (raw === "repeat") return { kind: "repeat", count: 1 };
  if (raw.startsWith("repeat:")) {
    const n = Number(raw.slice(7));
    if (!Number.isInteger(n) || n < 1 || n > MAX_SEGMENT_FRAMES) {
      throw new AppError("重复帧数量超出允许范围。", 400, "bad_request");
    }
    return { kind: "repeat", count: n };
  }
  const comma = raw.indexOf(",");
  const b64 = comma >= 0 ? raw.slice(comma + 1) : raw;
  const buf = Buffer.from(b64, "base64");
  if (format === "jpeg") {
    if (buf.length < 16 || buf.length > MAX_FRAME_BYTES) {
      throw new AppError("单帧 JPEG 大小超出限制。", 400, "bad_request");
    }
    if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      throw new AppError("帧数据不是有效的 JPEG。", 400, "bad_request");
    }
    return { kind: "image", buf };
  }
  if (buf.length < 24 || buf.length > MAX_FRAME_BYTES) {
    throw new AppError("单帧 PNG 大小超出限制。", 400, "bad_request");
  }
  if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
    throw new AppError("帧数据不是有效的 PNG。", 400, "bad_request");
  }
  return { kind: "image", buf };
}

async function writeChunk(encoder: ActiveEncoder, buf: Buffer): Promise<void> {
  if (encoder.proc.stdin.destroyed) throw new AppError("ffmpeg 编码进程已提前退出。", 500, "ffmpeg_error");
  if (!encoder.proc.stdin.write(buf)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        encoder.proc.stdin.off("error", onErr);
        encoder.proc.stdin.off("close", onClose);
        resolve();
      };
      const onErr = (err: Error) => {
        encoder.proc.stdin.off("drain", onDrain);
        encoder.proc.stdin.off("close", onClose);
        reject(err);
      };
      const onClose = () => {
        encoder.proc.stdin.off("drain", onDrain);
        encoder.proc.stdin.off("error", onErr);
        resolve();
      };
      encoder.proc.stdin.once("drain", onDrain);
      encoder.proc.stdin.once("error", onErr);
      encoder.proc.stdin.once("close", onClose);
    });
  }
}

export async function appendMp4Frames(body: Record<string, unknown>): Promise<{ ok: true; written: number }> {
  const id = typeof body.sessionId === "string" ? body.sessionId : "";
  const session = sessions.get(id);
  if (!session || session.closed) throw new AppError("导出会话不存在或已取消。", 404, "not_found");
  const frames = body.frames;
  if (!Array.isArray(frames) || frames.length === 0 || frames.length > MAX_BATCH) {
    throw new AppError("帧批次数量不对。", 400, "bad_request");
  }

  let segIdx: number;
  if (body.segmentIndex !== undefined && body.segmentIndex !== null) {
    segIdx = readInt(body.segmentIndex, 0, session.segments.length - 1, "segmentIndex");
  } else {
    segIdx = session.segments.findIndex((s) => !s.completed);
    if (segIdx < 0) throw new AppError("写入帧数超出分段总数。", 400, "bad_request");
  }
  const seg = session.segments[segIdx]!;
  if (seg.completed) throw new AppError("该分段已完成写入。", 400, "bad_request");

  const ops = frames.map((item) => parseFrameOp(item, session.format));
  const batchCount = ops.reduce((sum, op) => sum + (op.kind === "repeat" ? op.count : 1), 0);
  if (seg.written + batchCount > seg.expected) {
    throw new AppError("写入帧数超出当前分段帧数。", 400, "bad_request");
  }
  if (session.writtenFrames + batchCount > session.totalFrames) {
    throw new AppError("写入帧数超出预设总帧数。", 400, "bad_request");
  }

  session.lastTouch = Date.now();
  try {
    if (!seg.encoder) {
      seg.encoder = await spawnSegmentEncoder(seg.path, session.fps, session.width, session.height, session.format);
    }
    for (const op of ops) {
      if (op.kind === "image") {
        await writeChunk(seg.encoder, op.buf);
        seg.lastFrame = op.buf;
        seg.written += 1;
        session.writtenFrames += 1;
      } else {
        if (!seg.lastFrame) throw new AppError("分段首帧不能为重复帧。", 400, "bad_request");
        for (let i = 0; i < op.count; i += 1) {
          await writeChunk(seg.encoder, seg.lastFrame);
        }
        seg.written += op.count;
        session.writtenFrames += op.count;
      }
    }
    if (seg.written >= seg.expected) {
      await closeSegmentEncoder(seg);
      seg.completed = true;
    }
  } catch (error) {
    const detail = seg.encoder?.stderr.join("").trim() ?? "";
    cleanup(session, true);
    if (error instanceof AppError) throw error;
    throw new AppError(detail ? `MP4 编码失败：${detail}` : "MP4 编码写入失败。", 500, "ffmpeg_error");
  }
  return { ok: true, written: session.writtenFrames };
}

function parseAudioClips(raw: unknown): AudioClipInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AppError("audioClips 参数格式不对。", 400, "bad_request");
  if (raw.length > MAX_AUDIO_CLIPS) {
    throw new AppError(`配音片段数量超过上限（${MAX_AUDIO_CLIPS}）。`, 400, "bad_request");
  }
  const out: AudioClipInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") throw new AppError("配音片段格式不对。", 400, "bad_request");
    const rec = item as Record<string, unknown>;
    const startMs = typeof rec.startMs === "number" && Number.isFinite(rec.startMs) && rec.startMs >= 0
      ? Math.round(rec.startMs)
      : -1;
    if (startMs < 0) throw new AppError("配音片段起始时间无效。", 400, "bad_request");
    const audioBase64 = typeof rec.audioBase64 === "string" ? rec.audioBase64 : "";
    if (!audioBase64) throw new AppError("配音音频数据为空。", 400, "bad_request");
    const format = typeof rec.format === "string" ? rec.format : "";
    out.push({ startMs, format, audioBase64 });
  }
  return out;
}

export function buildAudioFilterScript(startMsList: number[]): string {
  const lines: string[] = [];
  for (let i = 0; i < startMsList.length; i += 1) {
    const startMs = Math.max(0, Math.round(startMsList[i]!));
    const inputIdx = i + 1;
    if (startMs > 0) {
      lines.push(
        `[${inputIdx}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,adelay=${startMs}|${startMs}[a${i}]`,
      );
    } else {
      lines.push(
        `[${inputIdx}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a${i}]`,
      );
    }
  }
  if (startMsList.length === 1) {
    lines.push("[a0]apad[aout]");
  } else {
    const inputs = startMsList.map((_, i) => `[a${i}]`).join("");
    lines.push(
      `${inputs}amix=inputs=${startMsList.length}:duration=longest:dropout_transition=0:normalize=0,apad[aout]`,
    );
  }
  return lines.join(";\n");
}

async function muxAudioIntoMp4(
  dir: string,
  videoPath: string,
  clips: AudioClipInput[],
  outPath: string,
): Promise<void> {
  const sorted = [...clips].sort((a, b) => a.startMs - b.startMs);
  const clipPaths: string[] = [];
  const startMsList: number[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const clip = sorted[i]!;
    const comma = clip.audioBase64.indexOf(",");
    const b64 = comma >= 0 ? clip.audioBase64.slice(comma + 1) : clip.audioBase64;
    const buf = Buffer.from(b64, "base64");
    if (buf.length === 0 || buf.length > MAX_AUDIO_CLIP_BYTES) {
      throw new AppError("配音音频片段大小异常。", 400, "bad_request");
    }
    const isWav =
      clip.format.toLowerCase() === "wav" ||
      (buf.length >= 4 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46);
    const ext = isWav ? "wav" : "mp3";
    const clipPath = path.join(dir, `tts-${String(i).padStart(4, "0")}.${ext}`);
    writeFileSync(clipPath, buf);
    clipPaths.push(clipPath);
    startMsList.push(clip.startMs);
  }

  const filterPath = path.join(dir, "audio-filter.txt");
  writeFileSync(filterPath, buildAudioFilterScript(startMsList), "utf8");

  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error", "-i", videoPath];
  for (const clipPath of clipPaths) {
    args.push("-i", clipPath);
  }
  args.push(
    "-filter_complex_script",
    filterPath,
    "-map",
    "0:v:0",
    "-map",
    "[aout]",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "44100",
    "-ac",
    "2",
    "-shortest",
    "-movflags",
    "+faststart",
    outPath,
  );

  const proc = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
  const stderr: string[] = [];
  proc.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 20) stderr.push(chunk.toString("utf8").slice(0, 400));
  });
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; err?: NodeJS.ErrnoException }>((resolve) => {
    proc.once("error", (err: NodeJS.ErrnoException) => resolve({ code: null, signal: null, err }));
    proc.once("close", (code, signal) => resolve({ code, signal }));
  });
  if (exit.err) {
    if (exit.err.code === "ENOENT") throw new AppError(MISSING_FFMPEG_MESSAGE, 503, "missing_ffmpeg");
    throw new AppError(`无法启动 ffmpeg 混音：${exit.err.message}`, 500, "ffmpeg_error");
  }
  if (exit.code !== 0) {
    const detail = stderr.join("").trim();
    throw new AppError(
      detail ? `MP4 音频封装失败：${detail}` : `ffmpeg 混音退出异常（${exit.code ?? exit.signal ?? "unknown"}）`,
      500,
      "ffmpeg_error",
    );
  }
}

export async function finishMp4Session(body: Record<string, unknown>): Promise<Buffer> {
  const id = typeof body.sessionId === "string" ? body.sessionId : "";
  const session = sessions.get(id);
  if (!session || session.closed) throw new AppError("导出会话不存在或已取消。", 404, "not_found");
  session.lastTouch = Date.now();
  try {
    const audioClips = parseAudioClips(body.audioClips);
    await Promise.all(session.segments.map((seg) => closeSegmentEncoder(seg)));
    const completedSegments = session.segments.filter((seg) => seg.written > 0).map((seg) => seg.path);
    if (completedSegments.length === 0) {
      throw new AppError("没有可封装的视频帧。", 400, "bad_request");
    }
    let videoPath: string;
    if (completedSegments.length === 1) {
      videoPath = completedSegments[0]!;
    } else {
      await concatSegments(session.dir, completedSegments, session.outPath);
      videoPath = session.outPath;
    }
    if (audioClips.length === 0) {
      return readFileSync(videoPath);
    }
    const muxedPath = path.join(session.dir, "muxed.mp4");
    await muxAudioIntoMp4(session.dir, videoPath, audioClips, muxedPath);
    return readFileSync(muxedPath);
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
