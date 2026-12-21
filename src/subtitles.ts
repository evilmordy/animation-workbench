// 独立字幕时间真值表、分幕时间路由与 .srt 格式化/解析（纯函数，无 DOM 依赖）。
import {
  MAX_CUE_TITLE,
  MAX_PROJECT_DURATION_MS,
  MAX_SCENE_DURATION_MS,
  MAX_SCENE_TITLE,
  MAX_SCENES,
  MAX_SUBTITLE_TEXT,
  MAX_SUBTITLES,
  MIN_DURATION_MS,
  codePointSlice,
} from "./shared";
import type { CueDraft, Project, ProjectScene, SubtitleLine } from "./types";

export const DEFAULT_LINE_GAP_MS = 450;
export const DEFAULT_SCENE_GAP_MS = 850;
const MIN_LINE_MS = 800;
const MAX_ESTIMATED_LINE_MS = 30_000;

export type ScriptLineInput = {
  id?: string;
  text: string;
  /** 若已有真实 TTS/ffprobe 时长（毫秒）则优先使用，否则按语速估算。 */
  durationMs?: number;
};

export type ScriptSceneInput = {
  id?: string;
  title: string;
  lines: ScriptLineInput[];
  minDurationMs?: number;
};

export type PlannedSceneTiming = {
  id: string;
  title: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  lineCount: number;
};

export type ScriptTimetable = {
  totalDurationMs: number;
  scenes: PlannedSceneTiming[];
  subtitles: SubtitleLine[];
  cues: CueDraft[];
};

export type SceneOffset = {
  index: number;
  scene: ProjectScene;
  startMs: number;
  endMs: number;
};

export type ResolvedScene = SceneOffset & {
  localMs: number;
};

/** 按中英文语速估算单句朗读时长（中文约 4.5 字/秒，英文约 2.6 词/秒）。 */
export function estimateSpeechDurationMs(text: string): number {
  const cleaned = text.trim();
  if (!cleaned) return MIN_LINE_MS;
  const cjkMatches = cleaned.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const withoutCjk = cleaned.replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, " ");
  const wordMatches = withoutCjk.match(/[A-Za-z0-9_]+(?:[.'-][A-Za-z0-9_]+)*/g);
  const wordCount = wordMatches ? wordMatches.length : 0;
  const punctMatches = cleaned.match(/[，,；;：:。！？!?]/g);
  const punctCount = punctMatches ? punctMatches.length : 0;
  const rawMs = (cjkCount / 4.5) * 1000 + (wordCount / 2.6) * 1000 + punctCount * 120 + 250;
  const clamped = Math.max(MIN_LINE_MS, Math.min(MAX_ESTIMATED_LINE_MS, rawMs));
  return Math.round(clamped / 10) * 10;
}

function sanitizeSceneId(raw: string | undefined, index: number, used: Set<string>): string {
  const candidate = (raw ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  let id = candidate || `scene-${index + 1}`;
  let suffix = 2;
  while (used.has(id)) {
    id = `${candidate || `scene-${index + 1}`}-${suffix}`;
    suffix += 1;
  }
  used.add(id);
  return id;
}

/**
 * 根据分幕讲稿计算唯一时间真值表：
 * - 有真实 durationMs（如 TTS ffprobe 时长）优先采用
 * - 否则按中英文语速自动估算
 * - 自动叠加句间停顿与幕间停顿，输出每幕起止、每句字幕时间与时间轴 cues
 */
export function buildScriptTimetable(
  scenesInput: readonly ScriptSceneInput[],
  options: { lineGapMs?: number; sceneGapMs?: number } = {},
): ScriptTimetable {
  if (!Array.isArray(scenesInput) || scenesInput.length === 0) {
    throw new Error("分幕讲稿至少需要 1 幕。");
  }
  if (scenesInput.length > MAX_SCENES) {
    throw new Error(`分幕数量不能超过 ${MAX_SCENES} 幕。`);
  }
  const lineGapMs = Math.max(0, Math.min(3_000, Math.round(options.lineGapMs ?? DEFAULT_LINE_GAP_MS)));
  const sceneGapMs = Math.max(0, Math.min(5_000, Math.round(options.sceneGapMs ?? DEFAULT_SCENE_GAP_MS)));

  const usedIds = new Set<string>();
  const scenes: PlannedSceneTiming[] = [];
  const subtitles: SubtitleLine[] = [];
  const cues: CueDraft[] = [];

  let cursorMs = 0;
  let lineSeq = 1;

  for (let i = 0; i < scenesInput.length; i += 1) {
    const rawScene = scenesInput[i];
    const id = sanitizeSceneId(rawScene.id, i, usedIds);
    const title = codePointSlice((rawScene.title ?? "").trim() || `第 ${i + 1} 幕`, MAX_SCENE_TITLE);
    const sceneStartMs = cursorMs;
    const rawLines: ScriptLineInput[] = Array.isArray(rawScene.lines) ? rawScene.lines : [];
    const validLines = rawLines
      .map((line) => ({
        id: typeof line.id === "string" && line.id.trim() ? line.id.trim().slice(0, 64) : undefined,
        text: codePointSlice(String(line.text ?? "").trim(), MAX_SUBTITLE_TEXT),
        durationMs:
          typeof line.durationMs === "number" && Number.isFinite(line.durationMs) && line.durationMs >= 200
            ? Math.round(line.durationMs)
            : undefined,
      }))
      .filter((line) => line.text.length > 0);

    let lineCursorMs = sceneStartMs;
    for (let j = 0; j < validLines.length; j += 1) {
      if (subtitles.length >= MAX_SUBTITLES) {
        throw new Error(`字幕总句数不能超过 ${MAX_SUBTITLES} 句。`);
      }
      const line = validLines[j];
      const durMs = line.durationMs ?? estimateSpeechDurationMs(line.text);
      const startMs = lineCursorMs;
      const endMs = startMs + durMs;
      subtitles.push({
        id: line.id ?? `sub-${String(lineSeq).padStart(4, "0")}`,
        sceneId: id,
        startMs,
        endMs,
        text: line.text,
      });
      lineSeq += 1;
      lineCursorMs = endMs + (j + 1 < validLines.length ? lineGapMs : 0);
    }

    const minDur = Math.max(
      MIN_DURATION_MS,
      typeof rawScene.minDurationMs === "number" && Number.isFinite(rawScene.minDurationMs)
        ? Math.round(rawScene.minDurationMs)
        : MIN_DURATION_MS,
    );
    const contentDur = Math.max(0, lineCursorMs - sceneStartMs);
    const trailingGap = i + 1 < scenesInput.length ? sceneGapMs : 0;
    const durationMs = Math.max(minDur, contentDur + trailingGap);
    if (durationMs > MAX_SCENE_DURATION_MS) {
      throw new Error(`第 ${i + 1} 幕「${title}」时长 ${Math.round(durationMs / 1000)}s 超过单幕上限 ${MAX_SCENE_DURATION_MS / 1000}s，请拆成多幕。`);
    }
    const endMs = sceneStartMs + durationMs;
    scenes.push({
      id,
      title,
      startMs: sceneStartMs,
      endMs,
      durationMs,
      lineCount: validLines.length,
    });
    cues.push({
      timeMs: sceneStartMs,
      title: codePointSlice(title, MAX_CUE_TITLE),
    });
    cursorMs = endMs;
  }

  if (cursorMs > MAX_PROJECT_DURATION_MS) {
    throw new Error(`整片总时长 ${Math.round(cursorMs / 1000)}s 超过上限 ${MAX_PROJECT_DURATION_MS / 1000}s。`);
  }

  return {
    totalDurationMs: cursorMs,
    scenes,
    subtitles,
    cues,
  };
}

/**
 * 解析带分幕标记的口播稿：
 * 支持 `<!-- step:1 标题 -->`、`<!-- scene:intro 开场 -->` 或 `## 标题`，其余非空行按一行一句解析。
 */
export function parseMarkedScript(markdown: string): ScriptSceneInput[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const scenes: ScriptSceneInput[] = [];
  let current: ScriptSceneInput | null = null;

  const ensureScene = (title: string, id?: string) => {
    current = { ...(id ? { id } : {}), title: title.trim() || `第 ${scenes.length + 1} 幕`, lines: [] };
    scenes.push(current);
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const commentMatch = line.match(/^<!--\s*(?:step|scene)\s*:\s*([^\s-]+)(?:\s+(.*?))?\s*-->$/i);
    if (commentMatch) {
      const tag = commentMatch[1];
      const label = (commentMatch[2] ?? "").trim() || `第 ${scenes.length + 1} 幕`;
      ensureScene(label, /^\d+$/.test(tag) ? `scene-${tag}` : tag);
      continue;
    }
    const headingMatch = line.match(/^#{1,3}\s+(.+)$/);
    if (headingMatch) {
      ensureScene(headingMatch[1].trim());
      continue;
    }
    if (!current) ensureScene("第 1 幕", "scene-1");
    current!.lines.push({ text: line });
  }

  return scenes.filter((scene) => scene.lines.length > 0 || scenes.length === 1);
}

export function sceneTimeOffsets(scenes: readonly ProjectScene[]): SceneOffset[] {
  const out: SceneOffset[] = [];
  let cursor = 0;
  for (let i = 0; i < scenes.length; i += 1) {
    const scene = scenes[i];
    const startMs = cursor;
    const endMs = startMs + Math.max(0, Math.round(scene.durationMs));
    out.push({ index: i, scene, startMs, endMs });
    cursor = endMs;
  }
  return out;
}

export function totalScenesDurationMs(scenes: readonly ProjectScene[]): number {
  let total = 0;
  for (const scene of scenes) total += Math.max(0, Math.round(scene.durationMs));
  return total;
}

/** 将总时间轴位置 t 路由到对应幕及幕内相对时间 localMs。 */
export function resolveSceneAt(scenes: readonly ProjectScene[], timeMs: number): ResolvedScene | null {
  if (!scenes.length) return null;
  const clamped = Math.max(0, Number.isFinite(timeMs) ? timeMs : 0);
  let startMs = 0;
  for (let i = 0; i < scenes.length; i += 1) {
    const scene = scenes[i]!;
    const endMs = startMs + Math.max(0, Math.round(scene.durationMs));
    if (clamped < endMs || i === scenes.length - 1) {
      const localMs = Math.max(0, Math.min(scene.durationMs, clamped - startMs));
      return { index: i, scene, startMs, endMs, localMs };
    }
    startMs = endMs;
  }
  return null;
}

/** 查询给定时刻（毫秒）应当显示的字幕句（二分查找，O(log N)）。 */
export function getActiveSubtitle(
  subtitles: readonly SubtitleLine[] | undefined,
  timeMs: number,
): SubtitleLine | null {
  if (!subtitles || subtitles.length === 0 || !Number.isFinite(timeMs)) return null;
  let lo = 0;
  let hi = subtitles.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = subtitles[mid];
    if (timeMs < item.startMs) {
      hi = mid - 1;
    } else if (timeMs >= item.endMs) {
      lo = mid + 1;
    } else {
      return item;
    }
  }
  return null;
}

function formatSrtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1_000);
  const millis = safe % 1_000;
  return (
    String(hours).padStart(2, "0") +
    ":" +
    String(minutes).padStart(2, "0") +
    ":" +
    String(seconds).padStart(2, "0") +
    "," +
    String(millis).padStart(3, "0")
  );
}

function parseSrtTimestamp(raw: string): number | null {
  const match = raw.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})[,.](\d{1,3})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number(match[4].padEnd(3, "0"));
  if (minutes >= 60 || seconds >= 60) return null;
  return hours * 3_600_000 + minutes * 60_000 + seconds * 1_000 + millis;
}

/** 格式化为标准 UTF-8 .srt 字幕文本。 */
export function formatSrt(subtitles: readonly SubtitleLine[]): string {
  const sorted = [...subtitles]
    .filter((item) => item.text.trim().length > 0 && item.endMs > item.startMs)
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return sorted
    .map((item, idx) => `${idx + 1}\n${formatSrtTimestamp(item.startMs)} --> ${formatSrtTimestamp(item.endMs)}\n${item.text.trim()}`)
    .join("\n\n") + (sorted.length > 0 ? "\n" : "");
}

/** 解析标准 .srt 字幕文本为 SubtitleLine[]。 */
export function parseSrt(srtText: string): SubtitleLine[] {
  const blocks = srtText.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim().split(/\n\s*\n+/);
  const out: SubtitleLine[] = [];
  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    let timeIdx = 0;
    if (/^\d+$/.test(lines[0]) && lines.length >= 3) timeIdx = 1;
    const timeLine = lines[timeIdx];
    const parts = timeLine.split(/\s*-->\s*/);
    if (parts.length !== 2) continue;
    const startMs = parseSrtTimestamp(parts[0]);
    const endMs = parseSrtTimestamp(parts[1]);
    if (startMs === null || endMs === null || endMs <= startMs) continue;
    const text = codePointSlice(lines.slice(timeIdx + 1).join("\n").trim(), MAX_SUBTITLE_TEXT);
    if (!text) continue;
    out.push({
      id: `sub-${String(out.length + 1).padStart(4, "0")}`,
      startMs,
      endMs,
      text,
    });
    if (out.length >= MAX_SUBTITLES) break;
  }
  return out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

export function isMultiScene(project: Pick<Project, "scenes">): boolean {
  return Array.isArray(project.scenes) && project.scenes.length > 0;
}

export function hasRenderableFilm(project: Pick<Project, "code" | "scenes">): boolean {
  if (isMultiScene(project)) {
    return project.scenes!.some((scene) => scene.code.trim().length > 0);
  }
  return project.code.trim().length > 0;
}
