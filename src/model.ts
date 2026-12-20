import {
  DEFAULT_CLIP_MS,
  DEFAULT_DURATION_MS,
  MAX_BREAKPOINTS,
  MAX_CLIPS,
  MAX_CODE_CHARS,
  MAX_CUE_TITLE,
  MAX_CUES,
  MAX_DURATION_MS,
  MAX_PROJECT_DURATION_MS,
  MAX_PROMPT_CHARS,
  MAX_SCENE_DURATION_MS,
  MAX_SCENE_TITLE,
  MAX_SCENES,
  MAX_SUBTITLE_TEXT,
  MAX_SUBTITLES,
  MAX_SKILLS,
  MIN_CLIP_MS,
  MIN_DURATION_MS,
  MIN_GAP_MS,
} from "./shared";
import { codePointLength, codePointSlice } from "./shared";
import { isSkillSlug } from "./skills";
import { clamp } from "./time";
import { sceneTimeOffsets, totalScenesDurationMs } from "./subtitles";
import type { Breakpoint, Clip, Cue, CueDraft, Project, ProjectScene, SubtitleLine } from "./types";

export type Ok<T> = { ok: true } & T;
export type Err = { ok: false; message: string };

export function createId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createDefaultProject(): Project {
  return {
    version: 2,
    durationMs: DEFAULT_DURATION_MS,
    durationAuto: false,
    prompt: "",
    code: "",
    cues: [],
    breakpoints: [],
    clips: [],
    skills: [],
  };
}

export function setDurationAuto(project: Project, durationAuto: boolean): Project {
  if (project.durationAuto === durationAuto) return project;
  return { ...project, durationAuto };
}

export function setSkills(project: Project, skills: readonly string[]): Project {
  const next: string[] = [];
  for (const slug of skills) {
    if (next.length >= MAX_SKILLS) break;
    if (!isSkillSlug(slug) || next.includes(slug)) continue;
    next.push(slug);
  }
  if (next.length === project.skills.length && next.every((slug, index) => slug === project.skills[index])) {
    return project;
  }
  return { ...project, skills: next };
}

export function setPrompt(project: Project, prompt: string): Project {
  return { ...project, prompt: prompt.slice(0, MAX_PROMPT_CHARS) };
}

export function setCode(project: Project, code: string): Project {
  return { ...project, code };
}

export function setBreakpointPrompt(project: Project, id: string, prompt: string): Project {
  return {
    ...project,
    breakpoints: project.breakpoints.map((item) =>
      item.id === id ? { ...item, prompt: prompt.slice(0, MAX_PROMPT_CHARS) } : item,
    ),
  };
}

export function addBreakpoint(project: Project, timeMs: number): Ok<{ project: Project; id: string }> | Err {
  if (project.breakpoints.length >= MAX_BREAKPOINTS) {
    return { ok: false, message: `最多 ${MAX_BREAKPOINTS} 个断点` };
  }
  const time = clamp(Math.round(timeMs), 0, project.durationMs);
  for (const item of project.breakpoints) {
    if (Math.abs(item.timeMs - time) < MIN_GAP_MS) {
      return { ok: false, message: "离已有断点太近" };
    }
  }
  const id = createId();
  const breakpoints = [...project.breakpoints, { id, timeMs: time, prompt: "" }].sort(
    (left, right) => left.timeMs - right.timeMs,
  );
  return { ok: true, project: { ...project, breakpoints }, id };
}

export function moveBreakpoint(project: Project, id: string, timeMs: number): Project {
  const index = project.breakpoints.findIndex((item) => item.id === id);
  if (index < 0) return project;
  const previous = index > 0 ? project.breakpoints[index - 1].timeMs : -MIN_GAP_MS;
  const next =
    index + 1 < project.breakpoints.length
      ? project.breakpoints[index + 1].timeMs
      : project.durationMs + MIN_GAP_MS;
  const min = Math.max(0, previous + MIN_GAP_MS);
  const max = Math.min(project.durationMs, next - MIN_GAP_MS);
  if (min > max) return project;
  const nextTime = clamp(Math.round(timeMs), min, max);
  if (nextTime === project.breakpoints[index].timeMs) return project;
  return {
    ...project,
    breakpoints: project.breakpoints.map((item, cursor) =>
      cursor === index ? { ...item, timeMs: nextTime } : item,
    ),
  };
}

export function removeBreakpoint(project: Project, id: string): Ok<{ project: Project }> | Err {
  if (!project.breakpoints.some((item) => item.id === id)) {
    return { ok: false, message: "找不到断点" };
  }
  return {
    ok: true,
    project: {
      ...project,
      breakpoints: project.breakpoints.filter((item) => item.id !== id),
    },
  };
}

function sortClips(clips: Clip[]): Clip[] {
  return [...clips].sort(
    (left, right) => left.startMs - right.startMs || left.endMs - right.endMs || left.id.localeCompare(right.id),
  );
}

function withClip(project: Project, id: string, patch: Partial<Clip>): Project {
  return {
    ...project,
    clips: sortClips(project.clips.map((clip) => (clip.id === id ? { ...clip, ...patch } : clip))),
  };
}

export function clipSpanAt(
  durationMs: number,
  timeMs: number,
  spanMs = DEFAULT_CLIP_MS,
): { startMs: number; endMs: number } | null {
  if (!Number.isFinite(durationMs) || durationMs < MIN_CLIP_MS) return null;
  const span = Math.min(durationMs, Math.max(MIN_CLIP_MS, Math.round(spanMs)));
  let start = Math.round(timeMs) - Math.floor(span / 2);
  if (start < 0) start = 0;
  if (start + span > durationMs) start = durationMs - span;
  return { startMs: start, endMs: start + span };
}

export function addClip(
  project: Project,
  startMs: number,
  endMs: number,
): Ok<{ project: Project; id: string }> | Err {
  if (project.clips.length >= MAX_CLIPS) return { ok: false, message: `最多 ${MAX_CLIPS} 个片段` };
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return { ok: false, message: "片段太短" };
  let start = clamp(Math.round(Math.min(startMs, endMs)), 0, project.durationMs);
  let end = clamp(Math.round(Math.max(startMs, endMs)), 0, project.durationMs);
  if (end - start < MIN_CLIP_MS) return { ok: false, message: "片段太短" };
  const id = createId();
  return {
    ok: true,
    id,
    project: {
      ...project,
      clips: sortClips([...project.clips, { id, startMs: start, endMs: end, prompt: "" }]),
    },
  };
}

export function moveClipEdge(project: Project, id: string, edge: "start" | "end", timeMs: number): Project {
  const clip = project.clips.find((item) => item.id === id);
  if (!clip || !Number.isFinite(timeMs)) return project;
  const time = Math.round(timeMs);
  if (edge === "start") {
    const startMs = clamp(time, 0, clip.endMs - MIN_CLIP_MS);
    if (startMs === clip.startMs) return project;
    return withClip(project, id, { startMs });
  }
  const endMs = clamp(time, clip.startMs + MIN_CLIP_MS, project.durationMs);
  if (endMs === clip.endMs) return project;
  return withClip(project, id, { endMs });
}

export function setClipPrompt(project: Project, id: string, prompt: string): Project {
  return {
    ...project,
    clips: project.clips.map((clip) =>
      clip.id === id ? { ...clip, prompt: prompt.slice(0, MAX_PROMPT_CHARS) } : clip,
    ),
  };
}

export function removeClip(project: Project, id: string): Ok<{ project: Project }> | Err {
  if (!project.clips.some((clip) => clip.id === id)) return { ok: false, message: "找不到片段" };
  return { ok: true, project: { ...project, clips: project.clips.filter((clip) => clip.id !== id) } };
}

/** 复制选中断点 / 片段时整体右移的偏移：1 秒（大于断点最小间距 250ms）。 */
export const DUPLICATE_OFFSET_MS = 1_000;

/**
 * 在 [0, durationMs] 里找离 preferred 最近、且与所有已有断点相距 ≥ MIN_GAP_MS 的整数毫秒；
 * 同距优先右侧。没有空位返回 null。
 * 最近点只会是 preferred 本身、片头片尾，或某个已有断点 ± MIN_GAP_MS，所以只查这些候选。
 */
function nearestFreeBreakpointTime(project: Project, preferred: number): number | null {
  const duration = project.durationMs;
  const wanted = clamp(Math.round(preferred), 0, duration);
  const candidates = [wanted, 0, duration];
  for (const item of project.breakpoints) {
    candidates.push(item.timeMs + MIN_GAP_MS, item.timeMs - MIN_GAP_MS);
  }
  let best: number | null = null;
  for (const time of candidates) {
    if (time < 0 || time > duration) continue;
    if (project.breakpoints.some((item) => Math.abs(item.timeMs - time) < MIN_GAP_MS)) continue;
    if (best === null) {
      best = time;
      continue;
    }
    const dist = Math.abs(time - wanted);
    const bestDist = Math.abs(best - wanted);
    if (dist < bestDist || (dist === bestDist && time > best)) best = time;
  }
  return best;
}

/**
 * 复制断点：新断点放在源断点 + DUPLICATE_OFFSET_MS，超出片尾则往回夹到片尾；
 * 落点离已有断点太近时取最近的空位（同距优先右侧）。prompt 一并复制。
 */
export function duplicateBreakpoint(project: Project, id: string): Ok<{ project: Project; id: string }> | Err {
  const source = project.breakpoints.find((item) => item.id === id);
  if (!source) return { ok: false, message: "找不到断点" };
  if (project.breakpoints.length >= MAX_BREAKPOINTS) {
    return { ok: false, message: `最多 ${MAX_BREAKPOINTS} 个断点` };
  }
  const time = nearestFreeBreakpointTime(project, source.timeMs + DUPLICATE_OFFSET_MS);
  if (time === null) return { ok: false, message: "没有空位复制断点" };
  const newId = createId();
  const breakpoints = [...project.breakpoints, { id: newId, timeMs: time, prompt: source.prompt }].sort(
    (left, right) => left.timeMs - right.timeMs,
  );
  return { ok: true, project: { ...project, breakpoints }, id: newId };
}

/**
 * 复制片段：整体右移 DUPLICATE_OFFSET_MS，保持时长；终点超出片尾则整体往回夹到片尾对齐。
 * prompt 一并复制。片段之间允许重叠。
 */
export function duplicateClip(project: Project, id: string): Ok<{ project: Project; id: string }> | Err {
  const source = project.clips.find((clip) => clip.id === id);
  if (!source) return { ok: false, message: "找不到片段" };
  if (project.clips.length >= MAX_CLIPS) return { ok: false, message: `最多 ${MAX_CLIPS} 个片段` };
  const length = source.endMs - source.startMs;
  const startMs = clamp(source.startMs + DUPLICATE_OFFSET_MS, 0, Math.max(0, project.durationMs - length));
  const newId = createId();
  return {
    ok: true,
    id: newId,
    project: {
      ...project,
      clips: sortClips([...project.clips, { id: newId, startMs, endMs: startMs + length, prompt: source.prompt }]),
    },
  };
}

function fitClips(clips: Clip[], durationMs: number): Clip[] {
  const fitted: Clip[] = [];
  for (const clip of clips) {
    const startMs = clamp(clip.startMs, 0, durationMs);
    const endMs = clamp(clip.endMs, 0, durationMs);
    if (endMs - startMs < MIN_CLIP_MS) continue;
    fitted.push(startMs === clip.startMs && endMs === clip.endMs ? clip : { ...clip, startMs, endMs });
  }
  return sortClips(fitted);
}

export function replaceCues(project: Project, drafts: CueDraft[]): Project {
  const cues: Cue[] = [];
  const sorted = [...drafts].sort((left, right) => left.timeMs - right.timeMs);
  for (const draft of sorted) {
    if (cues.length >= MAX_CUES) break;
    const title = codePointSlice(draft.title.trim(), MAX_CUE_TITLE);
    const timeMs = Math.round(draft.timeMs);
    if (!title || !Number.isFinite(timeMs) || timeMs < 0 || timeMs > project.durationMs) continue;
    cues.push({ id: createId(), timeMs, title });
  }
  return { ...project, cues };
}

export function renameCue(project: Project, id: string, title: string): Project {
  const next = codePointSlice(title.trim(), MAX_CUE_TITLE);
  if (!next) return project;
  const current = project.cues.find((cue) => cue.id === id);
  if (!current || current.title === next) return project;
  return {
    ...project,
    cues: project.cues.map((cue) => (cue.id === id ? { ...cue, title: next } : cue)),
  };
}

export function moveCue(project: Project, id: string, timeMs: number): Project {
  const current = project.cues.find((cue) => cue.id === id);
  if (!current) return project;
  const nextTime = clamp(Math.round(timeMs), 0, project.durationMs);
  if (nextTime === current.timeMs) return project;
  return {
    ...project,
    cues: project.cues
      .map((cue) => (cue.id === id ? { ...cue, timeMs: nextTime } : cue))
      .sort((left, right) => left.timeMs - right.timeMs || left.id.localeCompare(right.id)),
  };
}

export function removeCue(project: Project, id: string): Project {
  if (!project.cues.some((cue) => cue.id === id)) return project;
  return { ...project, cues: project.cues.filter((cue) => cue.id !== id) };
}

export function setDuration(project: Project, durationMs: number): Ok<{ project: Project }> | Err {
  if (!Number.isFinite(durationMs)) return { ok: false, message: "时长需要是数字" };
  const duration = Math.round(durationMs);
  if (duration > MAX_DURATION_MS) return { ok: false, message: "最长 180 秒" };
  if (duration < MIN_DURATION_MS) return { ok: false, message: "最短 2 秒" };
  if (duration === project.durationMs) return { ok: true, project };
  return {
    ok: true,
    project: {
      ...project,
      durationMs: duration,
      breakpoints: project.breakpoints.filter((item) => item.timeMs <= duration),
      cues: project.cues.filter((cue) => cue.timeMs <= duration),
      clips: fitClips(project.clips, duration),
    },
  };
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 80;
}

function isBreakpoint(value: unknown, durationMs: number): value is Breakpoint {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<Breakpoint>;
  return (
    isId(item.id) &&
    typeof item.timeMs === "number" &&
    Number.isInteger(item.timeMs) &&
    item.timeMs >= 0 &&
    item.timeMs <= durationMs &&
    typeof item.prompt === "string" &&
    item.prompt.length <= MAX_PROMPT_CHARS
  );
}

function isClip(value: unknown, durationMs: number): value is Clip {
  if (!value || typeof value !== "object") return false;
  const clip = value as Partial<Clip>;
  return (
    isId(clip.id) &&
    typeof clip.startMs === "number" &&
    Number.isInteger(clip.startMs) &&
    typeof clip.endMs === "number" &&
    Number.isInteger(clip.endMs) &&
    clip.startMs >= 0 &&
    clip.endMs <= durationMs &&
    clip.endMs - clip.startMs >= MIN_CLIP_MS &&
    typeof clip.prompt === "string" &&
    clip.prompt.length <= MAX_PROMPT_CHARS
  );
}

function isCue(value: unknown, durationMs: number): value is Cue {
  if (!value || typeof value !== "object") return false;
  const cue = value as Partial<Cue>;
  return (
    isId(cue.id) &&
    typeof cue.timeMs === "number" &&
    Number.isInteger(cue.timeMs) &&
    cue.timeMs >= 0 &&
    cue.timeMs <= durationMs &&
    typeof cue.title === "string" &&
    cue.title.trim().length > 0 &&
    codePointLength(cue.title) <= MAX_CUE_TITLE
  );
}

function isScene(value: unknown): value is ProjectScene {
  if (!value || typeof value !== "object") return false;
  const scene = value as Partial<ProjectScene>;
  return (
    isId(scene.id) &&
    typeof scene.title === "string" &&
    scene.title.trim().length > 0 &&
    codePointLength(scene.title) <= MAX_SCENE_TITLE &&
    typeof scene.durationMs === "number" &&
    Number.isInteger(scene.durationMs) &&
    scene.durationMs >= MIN_DURATION_MS &&
    scene.durationMs <= MAX_SCENE_DURATION_MS &&
    typeof scene.code === "string" &&
    scene.code.length <= MAX_CODE_CHARS
  );
}

function isSubtitleLine(value: unknown, durationMs: number): value is SubtitleLine {
  if (!value || typeof value !== "object") return false;
  const line = value as Partial<SubtitleLine>;
  return (
    isId(line.id) &&
    (line.sceneId === undefined || isId(line.sceneId)) &&
    typeof line.startMs === "number" &&
    Number.isInteger(line.startMs) &&
    typeof line.endMs === "number" &&
    Number.isInteger(line.endMs) &&
    line.startMs >= 0 &&
    line.endMs > line.startMs &&
    line.endMs <= durationMs + 5_000 &&
    typeof line.text === "string" &&
    line.text.trim().length > 0 &&
    codePointLength(line.text) <= MAX_SUBTITLE_TEXT
  );
}

export function setScenes(project: Project, scenes: readonly ProjectScene[], syncCues = true): Project {
  const clean = scenes.slice(0, MAX_SCENES).map((scene, idx) => ({
    id: scene.id.trim() || `scene-${idx + 1}`,
    title: codePointSlice(scene.title.trim() || `第 ${idx + 1} 幕`, MAX_SCENE_TITLE),
    durationMs: clamp(Math.round(scene.durationMs), MIN_DURATION_MS, MAX_SCENE_DURATION_MS),
    code: scene.code,
  }));
  if (clean.length === 0) {
    const { scenes: _drop, ...rest } = project;
    return rest;
  }
  const durationMs = Math.min(MAX_PROJECT_DURATION_MS, Math.max(MIN_DURATION_MS, totalScenesDurationMs(clean)));
  const offsets = sceneTimeOffsets(clean);
  const cues: Cue[] = syncCues
    ? offsets.map((entry) => ({
        id: createId(),
        timeMs: entry.startMs,
        title: codePointSlice(entry.scene.title, MAX_CUE_TITLE),
      }))
    : project.cues.filter((cue) => cue.timeMs <= durationMs);
  return {
    ...project,
    durationMs,
    scenes: clean,
    cues,
    breakpoints: project.breakpoints.filter((item) => item.timeMs <= durationMs),
    clips: fitClips(project.clips, durationMs),
  };
}

export function updateScene(
  project: Project,
  sceneId: string,
  patch: Partial<Pick<ProjectScene, "title" | "durationMs" | "code">>,
): Project {
  const current = project.scenes;
  if (!current || current.length === 0) return project;
  const nextScenes = current.map((scene) => {
    if (scene.id !== sceneId) return scene;
    return {
      ...scene,
      ...(patch.title !== undefined
        ? { title: codePointSlice(patch.title.trim() || scene.title, MAX_SCENE_TITLE) }
        : {}),
      ...(patch.durationMs !== undefined
        ? { durationMs: clamp(Math.round(patch.durationMs), MIN_DURATION_MS, MAX_SCENE_DURATION_MS) }
        : {}),
      ...(patch.code !== undefined ? { code: patch.code } : {}),
    };
  });
  return setScenes(project, nextScenes, patch.durationMs !== undefined || patch.title !== undefined);
}

export function addScene(project: Project, title?: string, durationMs = DEFAULT_DURATION_MS, code = ""): Project {
  const baseScenes: ProjectScene[] =
    project.scenes && project.scenes.length > 0
      ? project.scenes
      : project.code.trim()
        ? [{ id: "scene-1", title: "第 1 幕", durationMs: clamp(project.durationMs, MIN_DURATION_MS, MAX_SCENE_DURATION_MS), code: project.code }]
        : [];
  if (baseScenes.length >= MAX_SCENES) return project;
  const used = new Set(baseScenes.map((s) => s.id));
  let idx = baseScenes.length + 1;
  while (used.has(`scene-${idx}`)) idx += 1;
  const nextScene: ProjectScene = {
    id: `scene-${idx}`,
    title: codePointSlice((title ?? "").trim() || `第 ${baseScenes.length + 1} 幕`, MAX_SCENE_TITLE),
    durationMs: clamp(Math.round(durationMs), MIN_DURATION_MS, MAX_SCENE_DURATION_MS),
    code,
  };
  return setScenes(project, [...baseScenes, nextScene], true);
}

export function removeScene(project: Project, sceneId: string): Project {
  const current = project.scenes;
  if (!current || current.length === 0) return project;
  const remaining = current.filter((scene) => scene.id !== sceneId);
  if (remaining.length === current.length) return project;
  const nextSubtitles = project.subtitles?.filter((line) => line.sceneId !== sceneId);
  const updated = setScenes(project, remaining, true);
  return nextSubtitles ? { ...updated, subtitles: nextSubtitles } : updated;
}

export function setSubtitles(project: Project, subtitles: readonly SubtitleLine[]): Project {
  const clean = subtitles
    .slice(0, MAX_SUBTITLES)
    .filter((line) => line.text.trim().length > 0 && line.endMs > line.startMs)
    .map((line, idx) => ({
      id: line.id.trim() || `sub-${String(idx + 1).padStart(4, "0")}`,
      ...(line.sceneId ? { sceneId: line.sceneId } : {}),
      startMs: Math.max(0, Math.round(line.startMs)),
      endMs: Math.max(Math.round(line.startMs) + 100, Math.round(line.endMs)),
      text: codePointSlice(line.text.trim(), MAX_SUBTITLE_TEXT),
    }))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return {
    ...project,
    subtitles: clean,
    showSubtitles: project.showSubtitles ?? true,
  };
}

export function setShowSubtitles(project: Project, showSubtitles: boolean): Project {
  if ((project.showSubtitles ?? true) === showSubtitles) return project;
  return { ...project, showSubtitles };
}

export function parseProject(value: unknown): Project | null {
  if (!value || typeof value !== "object") return null;
  const project = value as Partial<Project>;
  if (project.version !== 2) return null;

  const rawScenes = project.scenes;
  let scenes: ProjectScene[] | undefined;
  if (rawScenes !== undefined) {
    if (!Array.isArray(rawScenes) || rawScenes.length > MAX_SCENES) return null;
    if (rawScenes.length > 0) {
      if (!rawScenes.every((scene) => isScene(scene))) return null;
      const sceneIds = new Set<string>();
      for (const scene of rawScenes) {
        if (sceneIds.has(scene.id)) return null;
        sceneIds.add(scene.id);
      }
      scenes = rawScenes;
    }
  }

  const maxDuration = scenes ? MAX_PROJECT_DURATION_MS : MAX_DURATION_MS;
  if (
    typeof project.durationMs !== "number" ||
    !Number.isInteger(project.durationMs) ||
    project.durationMs < MIN_DURATION_MS ||
    project.durationMs > maxDuration
  ) {
    return null;
  }
  if (typeof project.prompt !== "string" || project.prompt.length > MAX_PROMPT_CHARS) return null;
  if (typeof project.code !== "string" || project.code.length > MAX_CODE_CHARS) return null;
  if (!Array.isArray(project.breakpoints) || project.breakpoints.length > MAX_BREAKPOINTS) return null;
  const maxCues = scenes ? Math.max(MAX_CUES, MAX_SCENES) : MAX_CUES;
  if (!Array.isArray(project.cues) || project.cues.length > maxCues) return null;
  const rawClips = project.clips === undefined ? [] : project.clips;
  if (!Array.isArray(rawClips) || rawClips.length > MAX_CLIPS) return null;
  const skills = readSkills(project.skills);
  if (!skills) return null;
  if (!project.breakpoints.every((item) => isBreakpoint(item, project.durationMs as number))) return null;
  if (!project.cues.every((cue) => isCue(cue, project.durationMs as number))) return null;
  if (!rawClips.every((clip) => isClip(clip, project.durationMs as number))) return null;

  const rawSubtitles = project.subtitles;
  let subtitles: SubtitleLine[] | undefined;
  if (rawSubtitles !== undefined) {
    if (!Array.isArray(rawSubtitles) || rawSubtitles.length > MAX_SUBTITLES) return null;
    if (!rawSubtitles.every((line) => isSubtitleLine(line, project.durationMs as number))) return null;
    subtitles = rawSubtitles;
  }
  const showSubtitles =
    project.showSubtitles === undefined ? undefined : typeof project.showSubtitles === "boolean" ? project.showSubtitles : null;
  if (showSubtitles === null) return null;

  const breakpoints = project.breakpoints as Breakpoint[];
  const cues = project.cues as Cue[];
  const clips = rawClips as Clip[];
  const breakpointIds = new Set<string>();
  for (let index = 0; index < breakpoints.length; index += 1) {
    if (breakpointIds.has(breakpoints[index].id)) return null;
    breakpointIds.add(breakpoints[index].id);
    if (index > 0 && breakpoints[index].timeMs < breakpoints[index - 1].timeMs) return null;
    if (index > 0 && breakpoints[index].timeMs - breakpoints[index - 1].timeMs < MIN_GAP_MS) return null;
  }
  const cueIds = new Set<string>();
  for (let index = 0; index < cues.length; index += 1) {
    if (cueIds.has(cues[index].id)) return null;
    cueIds.add(cues[index].id);
    if (index > 0 && cues[index].timeMs < cues[index - 1].timeMs) return null;
  }
  const clipIds = new Set<string>();
  for (let index = 0; index < clips.length; index += 1) {
    if (clipIds.has(clips[index].id)) return null;
    clipIds.add(clips[index].id);
    if (index > 0 && clips[index].startMs < clips[index - 1].startMs) return null;
  }
  const durationAuto = (value as { durationAuto?: unknown }).durationAuto === true;
  return {
    version: 2,
    durationMs: project.durationMs,
    durationAuto,
    prompt: project.prompt,
    code: project.code,
    cues,
    breakpoints,
    clips,
    skills,
    ...(scenes ? { scenes } : {}),
    ...(subtitles ? { subtitles } : {}),
    ...(showSubtitles !== undefined ? { showSubtitles } : {}),
  };
}

function readSkills(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SKILLS) return null;
  const skills: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !isSkillSlug(item) || skills.includes(item)) return null;
    skills.push(item);
  }
  return skills;
}
