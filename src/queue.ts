import { formatTime } from "./time";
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

export function jobLabel(job: QueueJob, format: (ms: number) => string): string {
  if (job.kind === "point") return `断点 ${format(job.timeMs)}`;
  return `片段 ${format(job.startMs)}–${format(job.endMs)}`;
}

export type PromptQueuePaintHost = {
  project: Project;
  selectedJobs: Set<string>;
  pending: boolean;
  runningJobKey: string;
  breakpointId: string | null;
  clipId: string | null;
  onSelectPoint: (id: string) => void;
  onSelectClip: (id: string, startMs: number) => void;
  onSelectionChange: () => void;
};

export function pruneSelectedJobs(selectedJobs: Set<string>, project: Project): void {
  const alive = new Set(buildQueueJobs(project).map(jobKey));
  for (const key of [...selectedJobs]) {
    if (!alive.has(key)) selectedJobs.delete(key);
  }
}

export function selectReadyJobs(selectedJobs: Set<string>, project: Project): void {
  for (const job of buildQueueJobs(project)) {
    if (job.prompt.trim()) selectedJobs.add(jobKey(job));
  }
}

export function paintJobList(jobList: HTMLElement, host: PromptQueuePaintHost): void {
  pruneSelectedJobs(host.selectedJobs, host.project);
  const jobs = buildQueueJobs(host.project);
  jobList.replaceChildren();
  for (const job of jobs) {
    const key = jobKey(job);
    const row = document.createElement("div");
    row.className = "job-row";
    row.setAttribute("role", "listitem");
    if (
      (job.kind === "point" && job.id === host.breakpointId) ||
      (job.kind === "clip" && job.id === host.clipId)
    ) {
      row.classList.add("is-selected");
    }
    if (key === host.runningJobKey) row.classList.add("is-running");

    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "job-check";
    check.checked = host.selectedJobs.has(key);
    check.disabled = job.prompt.trim().length === 0 || host.pending;
    check.title = job.prompt.trim() ? "加入一并发" : "需要 Prompt";
    check.addEventListener("click", (event) => event.stopPropagation());
    check.addEventListener("change", () => {
      if (check.checked) host.selectedJobs.add(key);
      else host.selectedJobs.delete(key);
      host.onSelectionChange();
    });

    const meta = document.createElement("button");
    meta.type = "button";
    meta.className = "job-meta";
    const title = document.createElement("span");
    title.className = "job-title";
    const kind = document.createElement("span");
    kind.className = "job-kind";
    kind.textContent = job.kind === "point" ? "断点" : "片段";
    const time = document.createElement("span");
    time.className = "job-time";
    time.textContent =
      job.kind === "point"
        ? formatTime(job.timeMs)
        : `${formatTime(job.startMs)}–${formatTime(job.endMs)}`;
    title.append(kind, time);
    const prompt = document.createElement("span");
    prompt.className = job.prompt.trim() ? "job-prompt" : "job-prompt is-empty";
    prompt.textContent = job.prompt.trim() || "空 Prompt";
    meta.append(title, prompt);
    meta.addEventListener("click", () => {
      if (job.kind === "point") host.onSelectPoint(job.id);
      else host.onSelectClip(job.id, job.startMs);
    });

    row.append(check, meta);
    jobList.append(row);
  }
}
