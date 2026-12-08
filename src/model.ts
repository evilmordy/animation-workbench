import {
  DEFAULT_CLIP_MS,
  DEFAULT_DURATION_MS,
  MAX_BREAKPOINTS,
  MAX_CLIPS,
  MAX_CODE_CHARS,
  MAX_CUE_TITLE,
  MAX_CUES,
  MAX_DURATION_MS,
  MAX_PROMPT_CHARS,
  MAX_SKILLS,
  MIN_CLIP_MS,
  MIN_DURATION_MS,
  MIN_GAP_MS,
} from "./constants";
import { codePointLength, codePointSlice } from "./text";
import { isSkillSlug } from "./skills";
import { clamp } from "./time";
import type { Breakpoint, Clip, Cue, CueDraft, Project } from "./types";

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
    prompt: "",
    code: "",
    cues: [],
    breakpoints: [],
    clips: [],
    skills: [],
  };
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

export function parseProject(value: unknown): Project | null {
  if (!value || typeof value !== "object") return null;
  const project = value as Partial<Project>;
  if (project.version !== 2) return null;
  if (
    typeof project.durationMs !== "number" ||
    !Number.isInteger(project.durationMs) ||
    project.durationMs < MIN_DURATION_MS ||
    project.durationMs > MAX_DURATION_MS
  ) {
    return null;
  }
  if (typeof project.prompt !== "string" || project.prompt.length > MAX_PROMPT_CHARS) return null;
  if (typeof project.code !== "string" || project.code.length > MAX_CODE_CHARS) return null;
  if (!Array.isArray(project.breakpoints) || project.breakpoints.length > MAX_BREAKPOINTS) return null;
  if (!Array.isArray(project.cues) || project.cues.length > MAX_CUES) return null;
  const rawClips = project.clips === undefined ? [] : project.clips;
  if (!Array.isArray(rawClips) || rawClips.length > MAX_CLIPS) return null;
  const skills = readSkills(project.skills);
  if (!skills) return null;
  if (!project.breakpoints.every((item) => isBreakpoint(item, project.durationMs as number))) return null;
  if (!project.cues.every((cue) => isCue(cue, project.durationMs as number))) return null;
  if (!rawClips.every((clip) => isClip(clip, project.durationMs as number))) return null;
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
  return {
    version: 2,
    durationMs: project.durationMs,
    prompt: project.prompt,
    code: project.code,
    cues,
    breakpoints,
    clips,
    skills,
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
