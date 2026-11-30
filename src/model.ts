import {
  DEFAULT_DURATION_MS,
  MAX_DURATION_MS,
  MAX_PROMPT_CHARS,
  MAX_SEGMENTS,
  MAX_CODE_CHARS,
  MIN_DURATION_MS,
  MIN_GAP_MS,
} from "./constants";
import { clamp, formatTime } from "./time";
import type { Project, Segment } from "./types";

export type SegmentSpan = Segment & { index: number; endMs: number };

export type Ok<T> = { ok: true } & T;
export type Err = { ok: false; message: string };

export function createId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `seg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function createDefaultProject(): Project {
  return {
    version: 1,
    durationMs: DEFAULT_DURATION_MS,
    segments: [{ id: createId(), startMs: 0, prompt: "", code: "" }],
  };
}

export function segmentSpans(project: Project): SegmentSpan[] {
  return project.segments.map((segment, index) => ({
    ...segment,
    index,
    endMs:
      index + 1 < project.segments.length
        ? project.segments[index + 1].startMs
        : project.durationMs,
  }));
}

export function indexAtTime(starts: number[], timeMs: number, durationMs: number): number {
  const time = clamp(timeMs, 0, durationMs);
  let index = 0;
  for (let cursor = 0; cursor < starts.length; cursor += 1) {
    if (starts[cursor] <= time) index = cursor;
  }
  return index;
}

export function setPrompt(project: Project, id: string, prompt: string): Project {
  return {
    ...project,
    segments: project.segments.map((segment) =>
      segment.id === id ? { ...segment, prompt: prompt.slice(0, MAX_PROMPT_CHARS) } : segment,
    ),
  };
}

export function setSegmentCode(project: Project, id: string, code: string): Project {
  return {
    ...project,
    segments: project.segments.map((segment) =>
      segment.id === id ? { ...segment, code } : segment,
    ),
  };
}

export function addBreakpoint(project: Project, timeMs: number): Ok<{ project: Project; id: string }> | Err {
  if (project.segments.length >= MAX_SEGMENTS) {
    return { ok: false, message: `断点最多 ${MAX_SEGMENTS} 个。` };
  }
  const time = Math.round(timeMs);
  if (time < MIN_GAP_MS || time > project.durationMs - MIN_GAP_MS) {
    return { ok: false, message: "把播放头移开两端一点，再添加断点。" };
  }
  for (const segment of project.segments) {
    if (Math.abs(segment.startMs - time) < MIN_GAP_MS) {
      return { ok: false, message: "这里离已有断点太近。" };
    }
  }
  const id = createId();
  const segments = [...project.segments, { id, startMs: time, prompt: "", code: "" }].sort(
    (left, right) => left.startMs - right.startMs,
  );
  return { ok: true, project: { ...project, segments }, id };
}

export function moveBreakpoint(project: Project, id: string, timeMs: number): Project {
  const index = project.segments.findIndex((segment) => segment.id === id);
  if (index <= 0) return project;
  const previous = project.segments[index - 1].startMs;
  const next =
    index + 1 < project.segments.length
      ? project.segments[index + 1].startMs
      : project.durationMs;
  const min = previous + MIN_GAP_MS;
  const max = next - MIN_GAP_MS;
  if (min > max) return project;
  const startMs = clamp(Math.round(timeMs), min, max);
  if (startMs === project.segments[index].startMs) return project;
  return {
    ...project,
    segments: project.segments.map((segment, cursor) =>
      cursor === index ? { ...segment, startMs } : segment,
    ),
  };
}

export function removeBreakpoint(
  project: Project,
  id: string,
): Ok<{ project: Project; selectedId: string }> | Err {
  const index = project.segments.findIndex((segment) => segment.id === id);
  if (index < 0) return { ok: false, message: "找不到这个断点。" };
  if (index === 0) return { ok: false, message: "开场断点固定在起点，不能删除。" };
  const segments = project.segments.filter((segment) => segment.id !== id);
  return {
    ok: true,
    project: { ...project, segments },
    selectedId: segments[index - 1].id,
  };
}

export function setDuration(project: Project, durationMs: number): Ok<{ project: Project }> | Err {
  if (!Number.isFinite(durationMs)) return { ok: false, message: "总时长需要是数字。" };
  const duration = Math.round(durationMs);
  if (duration > MAX_DURATION_MS) return { ok: false, message: "总时长最多 180 秒。" };
  const last = project.segments[project.segments.length - 1];
  const min = Math.max(MIN_DURATION_MS, last.startMs + MIN_GAP_MS);
  if (duration < min) {
    return {
      ok: false,
      message: `总时长至少要到 ${formatTime(min)}，先挪开靠后的断点。`,
    };
  }
  if (duration === project.durationMs) return { ok: true, project };
  return { ok: true, project: { ...project, durationMs: duration } };
}

function isSegment(value: unknown): value is Segment {
  if (!value || typeof value !== "object") return false;
  const segment = value as Partial<Segment>;
  return (
    typeof segment.id === "string" &&
    segment.id.length > 0 &&
    segment.id.length <= 80 &&
    typeof segment.startMs === "number" &&
    Number.isInteger(segment.startMs) &&
    segment.startMs >= 0 &&
    typeof segment.prompt === "string" &&
    segment.prompt.length <= MAX_PROMPT_CHARS &&
    typeof segment.code === "string" &&
    segment.code.length <= MAX_CODE_CHARS
  );
}

export function parseProject(value: unknown): Project | null {
  if (!value || typeof value !== "object") return null;
  const project = value as Partial<Project>;
  if (project.version !== 1) return null;
  if (
    typeof project.durationMs !== "number" ||
    !Number.isInteger(project.durationMs) ||
    project.durationMs < MIN_DURATION_MS ||
    project.durationMs > MAX_DURATION_MS
  ) {
    return null;
  }
  if (!Array.isArray(project.segments) || project.segments.length === 0 || project.segments.length > MAX_SEGMENTS) {
    return null;
  }
  if (!project.segments.every(isSegment)) return null;
  const segments = project.segments as Segment[];
  if (segments[0].startMs !== 0) return null;
  const ids = new Set<string>();
  for (let index = 0; index < segments.length; index += 1) {
    if (ids.has(segments[index].id)) return null;
    ids.add(segments[index].id);
    if (index > 0 && segments[index].startMs - segments[index - 1].startMs < MIN_GAP_MS) return null;
  }
  const last = segments[segments.length - 1];
  if (last.startMs > project.durationMs - MIN_GAP_MS) return null;
  return { version: 1, durationMs: project.durationMs, segments };
}
