import type { Clip, Project } from "./types";

export type QueueJob =
  | { kind: "point"; id: string; timeMs: number; prompt: string }
  | { kind: "clip"; id: string; timeMs: number; startMs: number; endMs: number; prompt: string };

export function jobKey(job: QueueJob): string {
  return `${job.kind}:${job.id}`;
}

export function buildQueueJobs(project: Project): QueueJob[] {
  const points: QueueJob[] = project.breakpoints.map((point) => ({
    kind: "point",
    id: point.id,
    timeMs: point.timeMs,
    prompt: point.prompt,
  }));
  const clips: QueueJob[] = project.clips.map((clip: Clip) => ({
    kind: "clip",
    id: clip.id,
    timeMs: clip.startMs,
    startMs: clip.startMs,
    endMs: clip.endMs,
    prompt: clip.prompt,
  }));
  return [...points, ...clips].sort((a, b) => {
    if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
    if (a.kind !== b.kind) return a.kind === "point" ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

export function selectedQueueJobs(jobs: QueueJob[], selected: ReadonlySet<string>): QueueJob[] {
  return jobs.filter((job) => selected.has(jobKey(job)) && job.prompt.trim().length > 0);
}

export function jobLabel(job: QueueJob, formatTime: (ms: number) => string): string {
  if (job.kind === "point") return `断点 ${formatTime(job.timeMs)}`;
  return `片段 ${formatTime(job.startMs)}–${formatTime(job.endMs)}`;
}
