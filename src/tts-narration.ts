// TTS 旁白合成引擎、缓存、音画时间轴对齐与预览同步播放器。
import { synthesizeTts, type TtsProviderInfo } from "./api";
import { invokeCommand, isDesktop } from "./tauri";
import { setDuration, setScenes, setSubtitles } from "./model";
import { MAX_DURATION_MS, MAX_SCENE_DURATION_MS } from "./shared";
import {
  estimateSpeechDurationMs,
  isMultiScene,
  resolveSceneAt,
  sceneTimeOffsets,
} from "./subtitles";
import type { Project, ProjectScene, SubtitleLine } from "./types";

export type TtsClip = {
  id: string;
  sceneId?: string;
  text: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  format: "mp3" | "wav";
  mimeType: string;
  audioBase64: string;
};

export type TtsExportClip = {
  startMs: number;
  durationMs: number;
  format: "mp3" | "wav";
  audioBase64: string;
};

export type TtsSynthesisResult = {
  providerId: string;
  project: Project;
  clips: TtsClip[];
  cachedCount: number;
  synthesizedCount: number;
};

type CacheEntry = {
  audioBase64: string;
  mimeType: string;
  format: "mp3" | "wav";
  durationMs: number;
};

const MAX_CACHE_ENTRIES = 500;
const SYNTH_CONCURRENCY = 3;
const LINE_GAP_MS = 280;
const SCENE_LEAD_MS = 120;
const SCENE_TRAILING_GAP_MS = 300;
const MIN_CLIP_DURATION_MS = 200;

const clipCache = new Map<string, CacheEntry>();

function cacheKey(provider: TtsProviderInfo, text: string): string {
  return JSON.stringify([
    provider.id,
    provider.baseUrl,
    provider.model,
    provider.voice,
    provider.speed,
    provider.responseFormat,
    text,
  ]);
}

function putCache(key: string, entry: CacheEntry) {
  if (clipCache.has(key)) clipCache.delete(key);
  clipCache.set(key, entry);
  while (clipCache.size > MAX_CACHE_ENTRIES) {
    const oldest = clipCache.keys().next().value;
    if (oldest !== undefined) clipCache.delete(oldest);
    else break;
  }
}

export function base64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const comma = base64.indexOf(",");
  const raw = comma >= 0 ? base64.slice(comma + 1) : base64;
  const binary = atob(raw);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/** 快速解析标准 PCM WAV (RIFF/WAVE) 头计算精确毫秒时长，避免不必要的解码开销。 */
export function parseWavDurationMs(bytes: Uint8Array): number | null {
  if (bytes.length < 44) return null;
  if (
    bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 || bytes[9] !== 0x41 || bytes[10] !== 0x56 || bytes[11] !== 0x45
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let byteRate = 0;
  let dataSize = 0;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    const size = view.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    if (id === "fmt " && chunkStart + 16 <= bytes.length) {
      byteRate = view.getUint32(chunkStart + 8, true);
    } else if (id === "data") {
      dataSize = Math.min(size, bytes.length - chunkStart);
      break;
    }
    offset = chunkStart + size + (size % 2);
  }
  if (byteRate <= 0 || dataSize <= 0) return null;
  return Math.max(MIN_CLIP_DURATION_MS, Math.round((dataSize / byteRate) * 1000));
}

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    try {
      sharedAudioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  return sharedAudioCtx;
}

async function measureWithAudioElement(bytes: Uint8Array<ArrayBuffer>, mimeType: string): Promise<number | null> {
  if (typeof document === "undefined" || typeof URL === "undefined") return null;
  const blob = new Blob([bytes], { type: mimeType || "audio/mpeg" });
  const url = URL.createObjectURL(blob);
  const audio = new Audio();
  audio.preload = "metadata";
  try {
    const durationSec = await new Promise<number | null>((resolve) => {
      let done = false;
      const finish = (val: number | null) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        resolve(val);
      };
      const timer = window.setTimeout(() => finish(null), 4000);
      audio.addEventListener("loadedmetadata", () => {
        finish(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null);
      }, { once: true });
      audio.addEventListener("error", () => finish(null), { once: true });
      audio.src = url;
    });
    if (durationSec === null) return null;
    return Math.max(MIN_CLIP_DURATION_MS, Math.round(durationSec * 1000));
  } finally {
    audio.src = "";
    URL.revokeObjectURL(url);
  }
}

export async function measureAudioDurationMs(
  audioBase64: string,
  mimeType: string,
  fallbackText: string,
): Promise<number> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = base64ToUint8Array(audioBase64);
  } catch {
    return estimateSpeechDurationMs(fallbackText);
  }

  const wavMs = parseWavDurationMs(bytes);
  if (wavMs !== null) return wavMs;

  const ctx = getAudioContext();
  if (ctx) {
    try {
      const copy = bytes.slice().buffer;
      const decoded = await ctx.decodeAudioData(copy);
      if (Number.isFinite(decoded.duration) && decoded.duration > 0) {
        return Math.max(MIN_CLIP_DURATION_MS, Math.round(decoded.duration * 1000));
      }
    } catch {
      // fall through to <audio>
    }
  }

  const elemMs = await measureWithAudioElement(bytes, mimeType);
  if (elemMs !== null) return elemMs;

  return estimateSpeechDurationMs(fallbackText);
}

/**
 * 按真实配音时长重排场景时长与字幕时间轴：
 * - 多幕项目：逐幕顺序排布句间气口，若真实旁白超出该幕原定长则自动平滑拉长该幕，避免截断或串幕。
 * - 单幕项目：顺序排布每句起止时间，若超出原总时长则自动扩展项目时长。
 */
export function alignProjectToTtsClips(
  project: Project,
  synthesizedById: ReadonlyMap<string, CacheEntry>,
): { project: Project; clips: TtsClip[] } {
  const subs = (project.subtitles ?? []).filter((line) => line.text.trim().length > 0);
  if (subs.length === 0) return { project, clips: [] };

  const alignedSubs: SubtitleLine[] = [];
  const clips: TtsClip[] = [];

  if (isMultiScene(project)) {
    const scenes = project.scenes!;
    const offsets = sceneTimeOffsets(scenes);
    const byScene = new Map<string, SubtitleLine[]>();
    for (const s of scenes) byScene.set(s.id, []);

    for (const line of subs) {
      let targetSceneId = line.sceneId && byScene.has(line.sceneId) ? line.sceneId : undefined;
      if (!targetSceneId) {
        const resolved = resolveSceneAt(scenes, line.startMs);
        targetSceneId = resolved?.scene.id ?? scenes[0]!.id;
      }
      byScene.get(targetSceneId)!.push(line);
    }

    let cursorMs = 0;
    const nextScenes: ProjectScene[] = [];
    for (let i = 0; i < scenes.length; i += 1) {
      const scene = scenes[i]!;
      const sceneSubs = byScene.get(scene.id) ?? [];
      const sceneStartMs = cursorMs;
      let localCursorMs = sceneSubs.length > 0 ? SCENE_LEAD_MS : 0;

      for (let j = 0; j < sceneSubs.length; j += 1) {
        const line = sceneSubs[j]!;
        const entry = synthesizedById.get(line.id);
        const durMs = entry ? entry.durationMs : Math.max(MIN_CLIP_DURATION_MS, line.endMs - line.startMs);
        const startMs = sceneStartMs + localCursorMs;
        const endMs = startMs + durMs;
        alignedSubs.push({
          ...line,
          sceneId: scene.id,
          startMs,
          endMs,
        });
        if (entry) {
          clips.push({
            id: line.id,
            sceneId: scene.id,
            text: line.text.trim(),
            startMs,
            endMs,
            durationMs: durMs,
            format: entry.format,
            mimeType: entry.mimeType,
            audioBase64: entry.audioBase64,
          });
        }
        localCursorMs += durMs + (j + 1 < sceneSubs.length ? LINE_GAP_MS : 0);
      }

      const neededDur = sceneSubs.length > 0 ? localCursorMs + SCENE_TRAILING_GAP_MS : scene.durationMs;
      const origDur = offsets[i]?.scene.durationMs ?? scene.durationMs;
      const durationMs = Math.min(MAX_SCENE_DURATION_MS, Math.max(origDur, Math.round(neededDur)));
      nextScenes.push({ ...scene, durationMs });
      cursorMs += durationMs;
    }

    let nextProject = setScenes(project, nextScenes, true);
    nextProject = setSubtitles(nextProject, alignedSubs);
    return { project: nextProject, clips };
  }

  // 单幕模式
  let cursorMs = Math.min(Math.max(0, subs[0]!.startMs), SCENE_LEAD_MS);
  for (let i = 0; i < subs.length; i += 1) {
    const line = subs[i]!;
    const entry = synthesizedById.get(line.id);
    const durMs = entry ? entry.durationMs : Math.max(MIN_CLIP_DURATION_MS, line.endMs - line.startMs);
    const startMs = cursorMs;
    const endMs = startMs + durMs;
    alignedSubs.push({
      ...line,
      startMs,
      endMs,
    });
    if (entry) {
      clips.push({
        id: line.id,
        ...(line.sceneId ? { sceneId: line.sceneId } : {}),
        text: line.text.trim(),
        startMs,
        endMs,
        durationMs: durMs,
        format: entry.format,
        mimeType: entry.mimeType,
        audioBase64: entry.audioBase64,
      });
    }
    cursorMs = endMs + (i + 1 < subs.length ? LINE_GAP_MS : 0);
  }

  const neededTotalMs = Math.min(MAX_DURATION_MS, Math.max(project.durationMs, cursorMs + SCENE_TRAILING_GAP_MS));
  let nextProject = project;
  if (neededTotalMs > project.durationMs) {
    const res = setDuration(nextProject, neededTotalMs);
    if (res.ok) nextProject = res.project;
  }
  nextProject = setSubtitles(nextProject, alignedSubs);
  return { project: nextProject, clips };
}

export async function synthesizeProjectNarration(
  project: Project,
  provider: TtsProviderInfo,
  options: {
    signal?: AbortSignal;
    onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<TtsSynthesisResult> {
  const cues = (project.subtitles ?? []).filter((line) => line.text.trim().length > 0);
  if (cues.length === 0) {
    return {
      providerId: provider.id,
      project,
      clips: [],
      cachedCount: 0,
      synthesizedCount: 0,
    };
  }

  const results = new Map<string, CacheEntry>();
  let done = 0;
  let cachedCount = 0;
  let synthesizedCount = 0;
  let nextIndex = 0;
  let firstError: unknown = null;

  options.onProgress?.(0, cues.length);

  const worker = async () => {
    while (!firstError && !options.signal?.aborted) {
      const idx = nextIndex;
      if (idx >= cues.length) return;
      nextIndex += 1;
      const cue = cues[idx]!;
      const text = cue.text.trim();
      const key = cacheKey(provider, text);
      const cached = clipCache.get(key);
      if (cached) {
        results.set(cue.id, cached);
        cachedCount += 1;
        done += 1;
        options.onProgress?.(done, cues.length);
        continue;
      }
      try {
        const res = await synthesizeTts({ text, providerId: provider.id });
        if (options.signal?.aborted) return;
        const durationMs = await measureAudioDurationMs(res.audioBase64, res.mimeType, text);
        const entry: CacheEntry = {
          audioBase64: res.audioBase64,
          mimeType: res.mimeType,
          format: res.format,
          durationMs,
        };
        putCache(key, entry);
        results.set(cue.id, entry);
        synthesizedCount += 1;
        done += 1;
        options.onProgress?.(done, cues.length);
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  };

  const workerCount = Math.min(SYNTH_CONCURRENCY, cues.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (options.signal?.aborted) {
    throw new DOMException("已取消配音", "AbortError");
  }
  if (firstError) throw firstError;

  const aligned = alignProjectToTtsClips(project, results);
  return {
    providerId: provider.id,
    project: aligned.project,
    clips: aligned.clips,
    cachedCount,
    synthesizedCount,
  };
}

export function toExportAudioClips(clips: readonly TtsClip[]): TtsExportClip[] {
  return clips.map((c) => ({
    startMs: Math.max(0, Math.round(c.startMs)),
    durationMs: Math.max(MIN_CLIP_DURATION_MS, Math.round(c.durationMs)),
    format: c.format,
    audioBase64: c.audioBase64,
  }));
}

type LoadedClip = TtsClip & { blobUrl: string };

/** 预览区同步旁白播放器：跟随时间轴 playheadMs 播放、暂停、拖拽重同步与静音，自动清理 Blob URL。 */
export class TtsAudioPlayer {
  private clips: LoadedClip[] = [];
  private audio: HTMLAudioElement | null = null;
  private activeClipId: string | null = null;
  private muted = false;
  private rate = 1;

  private ensureAudio(): HTMLAudioElement | null {
    if (typeof Audio === "undefined") return null;
    if (!this.audio) {
      this.audio = new Audio();
      this.audio.preload = "auto";
    }
    return this.audio;
  }

  hasClips(): boolean {
    return this.clips.length > 0;
  }

  getClips(): readonly TtsClip[] {
    return this.clips;
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    if (this.audio) {
      this.audio.muted = muted;
      if (muted && !this.audio.paused) this.audio.pause();
    }
  }

  setRate(rate: number) {
    this.rate = Number.isFinite(rate) && rate > 0 ? rate : 1;
    if (this.audio) this.audio.playbackRate = this.rate;
  }

  setClips(clips: readonly TtsClip[]) {
    this.clear();
    if (typeof URL === "undefined" || typeof Blob === "undefined") return;
    this.clips = clips.map((clip) => {
      const bytes = base64ToUint8Array(clip.audioBase64);
      const blob = new Blob([bytes], { type: clip.mimeType || (clip.format === "wav" ? "audio/wav" : "audio/mpeg") });
      return { ...clip, blobUrl: URL.createObjectURL(blob) };
    });
  }

  pause() {
    if (this.audio && !this.audio.paused) this.audio.pause();
  }

  clear() {
    if (this.audio) {
      this.audio.pause();
      this.audio.removeAttribute("src");
      this.audio.load();
    }
    this.activeClipId = null;
    for (const clip of this.clips) {
      try {
        URL.revokeObjectURL(clip.blobUrl);
      } catch {
        // ignore
      }
    }
    this.clips = [];
  }

  dispose() {
    this.clear();
    this.audio = null;
  }

  sync(timeMs: number, playing: boolean) {
    if (!playing || this.muted || this.clips.length === 0) {
      this.pause();
      return;
    }
    const audio = this.ensureAudio();
    if (!audio) return;

    const target = this.clips.find((c) => timeMs >= c.startMs && timeMs < c.endMs) ?? null;
    if (!target) {
      if (!audio.paused) audio.pause();
      this.activeClipId = null;
      return;
    }

    const expectedSec = Math.max(0, (timeMs - target.startMs) / 1000);
    if (this.activeClipId !== target.id) {
      this.activeClipId = target.id;
      audio.src = target.blobUrl;
      audio.muted = this.muted;
      audio.playbackRate = this.rate;
      try {
        audio.currentTime = expectedSec;
      } catch {
        // metadata not yet loaded; sync on next tick
      }
      void audio.play().catch(() => undefined);
      return;
    }

    audio.playbackRate = this.rate;
    const drift = Math.abs((audio.currentTime || 0) - expectedSec);
    if (drift > 0.25 && audio.readyState >= 1) {
      try {
        audio.currentTime = expectedSec;
      } catch {
        // ignore
      }
    }
    if (audio.paused && expectedSec < target.durationMs / 1000 - 0.06) {
      void audio.play().catch(() => undefined);
    }
  }
}

export type TtsDiskClip = {
  hash: string;
  format: "mp3" | "wav";
  mimeType: string;
  durationMs: number;
  audioBase64: string;
};

export type TtsDiskClipInput = Omit<TtsDiskClip, "hash"> & { hash: string };

/** 配音缓存键：TTS 配置（厂商、地址、模型、音色、语速、格式）+ 文本。 */
export function ttsCacheKey(provider: TtsProviderInfo, text: string): string {
  return cacheKey(provider, text);
}

export async function ttsClipHash(provider: TtsProviderInfo, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(ttsCacheKey(provider, text.trim()));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function saveDiskClip(input: TtsDiskClipInput): Promise<void> {
  if (isDesktop()) {
    await invokeCommand("save_tts_cache", { input });
    return;
  }
  const res = await fetch("/api/tts-cache/save", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) throw new Error("配音缓存写入失败");
}

async function loadDiskClips(hashes: string[]): Promise<TtsDiskClip[]> {
  if (hashes.length === 0) return [];
  let payload: unknown;
  if (isDesktop()) {
    payload = await invokeCommand<unknown>("load_tts_cache", { input: { hashes } });
  } else {
    const res = await fetch("/api/tts-cache/load", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hashes }),
    });
    if (!res.ok) return [];
    payload = await res.json().catch(() => null);
  }
  // 桌面端 load_tts_cache 与开发服务器 /api/tts-cache/load 都返回 { clips }；兼容旧版桌面端直接返回数组的情况。
  const clips = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? (payload as { clips?: unknown }).clips
      : null;
  if (!Array.isArray(clips)) return [];
  return clips.filter(
    (clip): clip is TtsDiskClip =>
      Boolean(clip) &&
      typeof clip === "object" &&
      typeof (clip as TtsDiskClip).hash === "string" &&
      typeof (clip as TtsDiskClip).audioBase64 === "string" &&
      ((clip as TtsDiskClip).format === "mp3" || (clip as TtsDiskClip).format === "wav"),
  );
}

/** 把刚配好的旁白写入磁盘缓存；失败不影响本次配音结果。 */
export async function saveNarrationToDisk(provider: TtsProviderInfo, clips: readonly TtsClip[]): Promise<void> {
  for (const clip of clips) {
    try {
      const hash = await ttsClipHash(provider, clip.text);
      await saveDiskClip({
        hash,
        format: clip.format,
        mimeType: clip.mimeType,
        durationMs: clip.durationMs,
        audioBase64: clip.audioBase64,
      });
    } catch {
      // 磁盘缓存失败时仍保留内存缓存
    }
  }
}

/**
 * 从磁盘缓存恢复项目旁白：按当前 TTS 配置 + 字幕文本计算哈希，命中的句子直接用已保存的音频，
 * 时间沿用项目里已对齐的字幕起止时间，不重新调用 TTS 接口。
 */
export async function restoreProjectNarration(project: Project, provider: TtsProviderInfo): Promise<TtsClip[]> {
  const subs = (project.subtitles ?? []).filter((line) => line.text.trim().length > 0);
  if (subs.length === 0) return [];
  const hashes = new Map<string, string>();
  for (const line of subs) {
    try {
      hashes.set(line.id, await ttsClipHash(provider, line.text));
    } catch {
      return [];
    }
  }
  let stored: TtsDiskClip[];
  try {
    stored = await loadDiskClips([...new Set(hashes.values())]);
  } catch {
    return [];
  }
  const byHash = new Map(stored.map((clip) => [clip.hash, clip]));
  const clips: TtsClip[] = [];
  for (const line of subs) {
    const hash = hashes.get(line.id);
    const hit = hash ? byHash.get(hash) : undefined;
    if (!hit) continue;
    const entry: CacheEntry = {
      audioBase64: hit.audioBase64,
      mimeType: hit.mimeType,
      format: hit.format,
      durationMs: hit.durationMs,
    };
    putCache(cacheKey(provider, line.text.trim()), entry);
    clips.push({
      id: line.id,
      ...(line.sceneId ? { sceneId: line.sceneId } : {}),
      text: line.text.trim(),
      startMs: line.startMs,
      endMs: line.endMs,
      durationMs: Math.max(MIN_CLIP_DURATION_MS, hit.durationMs || line.endMs - line.startMs),
      format: hit.format,
      mimeType: hit.mimeType,
      audioBase64: hit.audioBase64,
    });
  }
  return clips;
}
