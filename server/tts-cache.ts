// 开发服务器（Node）侧的配音音频磁盘缓存，与桌面端 src-tauri/src/tts_cache.rs 行为一致：
// 工作区目录或配置目录下的 .tts-cache/ 保存 <sha256>.<mp3|wav> 与 manifest.json。
import fs from "node:fs";
import path from "node:path";
import { AppError } from "../src/shared";

export const TTS_CACHE_DIR = ".tts-cache";
const MANIFEST_NAME = "manifest.json";
export const MAX_CLIP_BYTES = 24 * 1024 * 1024;
export const MAX_LOAD_HASHES = 2000;

type Meta = { format: "mp3" | "wav"; mimeType: string; durationMs: number };
type Manifest = { version: number; clips: Record<string, Meta> };

export type TtsCacheClip = {
  hash: string;
  format: "mp3" | "wav";
  mimeType: string;
  durationMs: number;
  audioBase64: string;
};

export function isValidHash(hash: unknown): hash is string {
  return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash);
}

function readManifest(dir: string): Manifest {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST_NAME), "utf8")) as Partial<Manifest>;
    const clips = parsed && typeof parsed.clips === "object" && parsed.clips ? parsed.clips : {};
    return { version: 1, clips: clips as Record<string, Meta> };
  } catch {
    return { version: 1, clips: {} };
  }
}

function writeAtomic(file: string, data: Buffer | string): void {
  const tmp = file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

export function saveTtsCacheClip(base: string, body: Record<string, unknown>): { ok: true } {
  const hash = body.hash;
  if (!isValidHash(hash)) throw new AppError("配音缓存哈希不合法。", 400, "bad_hash");
  const format = body.format;
  if (format !== "mp3" && format !== "wav") throw new AppError("配音缓存格式不支持。", 400, "bad_format");
  const audioBase64 = typeof body.audioBase64 === "string" ? body.audioBase64.trim() : "";
  if (!audioBase64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(audioBase64)) {
    throw new AppError("配音缓存音频不合法。", 400, "bad_audio");
  }
  const audio = Buffer.from(audioBase64, "base64");
  if (audio.length === 0 || audio.length > MAX_CLIP_BYTES) {
    throw new AppError("配音缓存音频不合法。", 400, "bad_audio");
  }
  const durationMs =
    typeof body.durationMs === "number" && Number.isFinite(body.durationMs) ? Math.max(0, Math.round(body.durationMs)) : 0;
  const mimeRaw = typeof body.mimeType === "string" ? body.mimeType.trim().slice(0, 80) : "";
  const dir = path.join(base, TTS_CACHE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  writeAtomic(path.join(dir, hash + "." + format), audio);
  const manifest = readManifest(dir);
  manifest.clips[hash] = {
    format,
    mimeType: mimeRaw || (format === "wav" ? "audio/wav" : "audio/mpeg"),
    durationMs,
  };
  writeAtomic(path.join(dir, MANIFEST_NAME), JSON.stringify(manifest, null, 2));
  return { ok: true };
}

export function loadTtsCacheClips(base: string, body: Record<string, unknown>): { clips: TtsCacheClip[] } {
  const hashes = Array.isArray(body.hashes) ? body.hashes.slice(0, MAX_LOAD_HASHES) : [];
  const dir = path.join(base, TTS_CACHE_DIR);
  const manifest = readManifest(dir);
  const clips: TtsCacheClip[] = [];
  for (const hash of hashes) {
    if (!isValidHash(hash)) continue;
    const meta = manifest.clips[hash];
    if (!meta || (meta.format !== "mp3" && meta.format !== "wav")) continue;
    let audio: Buffer;
    try {
      audio = fs.readFileSync(path.join(dir, hash + "." + meta.format));
    } catch {
      continue;
    }
    if (audio.length === 0 || audio.length > MAX_CLIP_BYTES) continue;
    clips.push({
      hash,
      format: meta.format,
      mimeType: typeof meta.mimeType === "string" && meta.mimeType ? meta.mimeType : meta.format === "wav" ? "audio/wav" : "audio/mpeg",
      durationMs: typeof meta.durationMs === "number" ? meta.durationMs : 0,
      audioBase64: audio.toString("base64"),
    });
  }
  return { clips };
}
