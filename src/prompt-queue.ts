import { buildQueueJobs, jobKey, type QueueJob } from "./queue";
import { formatTime } from "./time";
import type { Project } from "./types";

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

export type { QueueJob };
