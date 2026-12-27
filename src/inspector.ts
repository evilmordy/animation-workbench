import { MAX_PROMPT_CHARS } from "./shared";
import {
  moveClipEdge,
  setBreakpointPrompt,
  setClipPrompt,
  setPrompt,
} from "./model";
import { buildQueueJobs, selectedQueueJobs } from "./queue";
import { paintJobList } from "./queue";
import type { RunState } from "./editor-state";
import { formatTime, secondsField } from "./time";
import type { Clip, Project } from "./types";

export type InspectorPanel = "film" | "point" | "clip";
export type InspectorTone = "info" | "ok" | "error";

export type InspectorHost = {
  getProject: () => Project;
  setProject: (project: Project) => void;
  getPanel: () => InspectorPanel;
  getBreakpointId: () => string | null;
  setBreakpointId: (id: string | null) => void;
  getClipId: () => string | null;
  setClipId: (id: string | null) => void;
  getCueId: () => string | null;
  setCueId: (id: string | null) => void;
  getLooping: () => boolean;
  setLooping: (value: boolean) => void;
  getPlayheadMs: () => number;
  setPlayheadMs: (ms: number) => void;
  selectedJobs: Set<string>;
  runState: RunState;
  filmPanel: HTMLElement;
  pointPanel: HTMLElement;
  clipPanel: HTMLElement;
  modeFilmButton: HTMLElement;
  modePointButton: HTMLElement;
  modeClipButton: HTMLElement;
  promptInput: HTMLTextAreaElement;
  pointPrompt: HTMLTextAreaElement;
  clipPrompt: HTMLTextAreaElement;
  pointTime: HTMLElement;
  clipStartInput: HTMLInputElement;
  clipEndInput: HTMLInputElement;
  generateButton: HTMLButtonElement;
  reviseButton: HTMLButtonElement;
  runQueueButton: HTMLButtonElement;
  cancelRunButton: HTMLButtonElement;
  cancelQueueButton: HTMLButtonElement;
  pointQueueCheck: HTMLInputElement;
  clipQueueCheck: HTMLInputElement;
  jobSelectReady: HTMLButtonElement;
  jobClearSelect: HTMLButtonElement;
  queueSummary: HTMLElement;
  deleteButton: HTMLButtonElement;
  loopButton: HTMLButtonElement;
  jobPanel: HTMLElement;
  jobList: HTMLElement;
  persist: () => void;
  syncProject: () => void;
  setStatus: (message: string, tone: InspectorTone) => void;
  invalidateRequests: () => void;
  showFilm: () => void;
  showPoint: () => void;
  showClip: () => void;
  selectBreakpoint: (id: string) => void;
  focusClip: (id: string, timeMs: number | null) => void;
  deleteBreakpoint: (id: string) => void;
  deleteClip: (id: string) => void;
  startPlaying: () => void;
};

export type Inspector = {
  paint: () => void;
  resetPromptCache: () => void;
  bind: () => void;
};

export function createInspector(host: InspectorHost): Inspector {
  let filmPromptReady = false;
  let shownPointId = "";
  let shownClipId = "";

  function selectedClip(): Clip | null {
    const clipId = host.getClipId();
    return host.getProject().clips.find((clip) => clip.id === clipId) ?? null;
  }

  function paint() {
    const project = host.getProject();
    const panel = host.getPanel();
    let breakpointId = host.getBreakpointId();
    let clipId = host.getClipId();
    let cueId = host.getCueId();
    let looping = host.getLooping();

    const point = project.breakpoints.find((item) => item.id === breakpointId) ?? null;
    if (!point) {
      breakpointId = null;
      host.setBreakpointId(null);
    }
    const clip = selectedClip();
    if (!clip) {
      clipId = null;
      looping = false;
      host.setClipId(null);
      host.setLooping(false);
    }
    if (cueId && !project.cues.some((item) => item.id === cueId)) {
      cueId = null;
      host.setCueId(null);
    }

    host.filmPanel.hidden = panel !== "film";
    host.pointPanel.hidden = panel !== "point";
    host.clipPanel.hidden = panel !== "clip";
    host.modeFilmButton.setAttribute("aria-selected", panel === "film" ? "true" : "false");
    host.modePointButton.setAttribute("aria-selected", panel === "point" ? "true" : "false");
    host.modeClipButton.setAttribute("aria-selected", panel === "clip" ? "true" : "false");
    host.generateButton.hidden = panel !== "film";
    host.reviseButton.hidden = panel === "film";
    host.runQueueButton.hidden = panel === "film";
    host.deleteButton.hidden = panel === "film";
    host.jobPanel.hidden = panel === "film";
    host.loopButton.hidden = !clip;
    host.loopButton.setAttribute("aria-pressed", looping ? "true" : "false");

    if (!filmPromptReady) {
      host.promptInput.value = project.prompt;
      filmPromptReady = true;
    }
    if (point && shownPointId !== point.id) {
      host.pointPrompt.value = point.prompt;
      shownPointId = point.id;
    }
    if (!point) shownPointId = "";
    host.pointPrompt.disabled = !point;
    host.pointTime.textContent = point ? formatTime(point.timeMs) : "—";

    if (clip && shownClipId !== clip.id) {
      host.clipPrompt.value = clip.prompt;
      shownClipId = clip.id;
    }
    if (!clip) shownClipId = "";
    host.clipPrompt.disabled = !clip;
    host.clipStartInput.disabled = !clip;
    host.clipEndInput.disabled = !clip;
    const limit = String(project.durationMs / 1000);
    host.clipStartInput.max = limit;
    host.clipEndInput.max = limit;
    if (clip && document.activeElement !== host.clipStartInput) {
      host.clipStartInput.value = secondsField(clip.startMs);
    }
    if (clip && document.activeElement !== host.clipEndInput) {
      host.clipEndInput.value = secondsField(clip.endMs);
    }
    if (!clip) {
      host.clipStartInput.value = "";
      host.clipEndInput.value = "";
    }

    const pendingKind = host.runState.kind();
    const pending = pendingKind !== null;
    const jobs = buildQueueJobs(project);
    const queueable = selectedQueueJobs(jobs, host.selectedJobs);
    const readyCount = jobs.filter((job) => job.prompt.trim().length > 0).length;

    const paintQueueToggle = (check: HTMLInputElement, key: string | null, prompt: string) => {
      const hasPrompt = prompt.trim().length > 0;
      check.checked = key !== null && hasPrompt && host.selectedJobs.has(key);
      check.disabled = pending || key === null || !hasPrompt;
      const label = check.parentElement;
      if (label) {
        label.classList.toggle("is-disabled", check.disabled);
        label.title = key === null ? "先在时间轴选中" : hasPrompt ? "把这一项加入一并发" : "先写 Prompt 才能加入队列";
      }
    };
    paintQueueToggle(host.pointQueueCheck, point ? `point:${point.id}` : null, point?.prompt ?? "");
    paintQueueToggle(host.clipQueueCheck, clip ? `clip:${clip.id}` : null, clip?.prompt ?? "");
    host.generateButton.hidden = false;
    host.generateButton.disabled = pending ? false : host.promptInput.value.trim().length === 0;
    host.generateButton.classList.toggle("is-stop", pending);
    host.generateButton.title = pending ? "停止当前生成或修改" : "发送消息（Ctrl+Enter）";
    const genText = pending ? "停止" : "发送";
    const genLabel = host.generateButton.querySelector<HTMLElement>(".btn-label");
    if (genLabel) genLabel.textContent = genText;
    else host.generateButton.textContent = genText;
    const sendIco = host.generateButton.querySelector<HTMLElement>(".btn-ico-send");
    const stopIco = host.generateButton.querySelector<HTMLElement>(".btn-ico-stop");
    const genKbd = host.generateButton.querySelector<HTMLElement>(".gen-kbd");
    if (sendIco) sendIco.hidden = pending;
    if (stopIco) stopIco.hidden = !pending;
    if (genKbd) genKbd.hidden = pending;
    const clipEdit = panel === "clip";
    host.reviseButton.disabled =
      pending ||
      (clipEdit
        ? !clip || clip.prompt.trim().length === 0
        : !point || point.prompt.trim().length === 0);
    host.reviseButton.textContent =
      pendingKind === "revise" || pendingKind === "revise-clip" || pendingKind === "queue"
        ? "修改中"
        : clipEdit
          ? "修改片段"
          : "修改";
    const queueRunning = pendingKind === "queue";
    host.runQueueButton.disabled = pending || queueable.length === 0;
    host.runQueueButton.textContent = queueRunning
      ? "排队中"
      : queueable.length > 0
        ? `一并发 ${queueable.length} 项`
        : "一并发";
    host.runQueueButton.title =
      queueable.length > 0 || pending
        ? "按时间顺序依次修改勾选项"
        : readyCount > 0
          ? "先勾选要修改的项，或点「全选」"
          : "先给断点或片段写 Prompt";
    host.cancelQueueButton.hidden = !queueRunning;
    host.cancelRunButton.hidden = !pending || queueRunning;
    host.cancelRunButton.disabled = !pending;
    host.jobSelectReady.disabled = pending || readyCount === 0 || queueable.length === readyCount;
    host.jobClearSelect.disabled = pending || queueable.length === 0;
    host.queueSummary.textContent =
      jobs.length === 0
        ? "还没有断点或片段"
        : queueable.length > 0
          ? `已勾选 ${queueable.length} / ${readyCount} 项`
          : readyCount > 0
            ? `未勾选 · ${readyCount} 项可排队`
            : "各项都还没有 Prompt";
    host.deleteButton.disabled = pending || (clipEdit ? !clip : !point);

    if (panel !== "film") {
      paintJobList(host.jobList, {
        project,
        selectedJobs: host.selectedJobs,
        pending,
        runningJobKey: host.runState.runningJobKey(),
        breakpointId,
        clipId,
        onSelectPoint: host.selectBreakpoint,
        onSelectClip: host.focusClip,
        onSelectionChange: paint,
      });
    }
  }

  function commitClipEdge(edge: "start" | "end", input: HTMLInputElement) {
    const clipId = host.getClipId();
    if (!clipId) return;
    const timeMs = Math.round(Number(input.value) * 1000);
    if (host.runState.kind() === "revise-clip" || host.runState.kind() === "queue") {
      host.invalidateRequests();
      host.setStatus("已取消进行中的修改（片段区间已变）", "info");
    }
    host.setProject(moveClipEdge(host.getProject(), clipId, edge, timeMs));
    const clip = selectedClip();
    if (clip) {
      input.value = secondsField(edge === "start" ? clip.startMs : clip.endMs);
      host.setPlayheadMs(edge === "start" ? clip.startMs : clip.endMs);
    }
    host.persist();
    host.syncProject();
  }

  function bind() {
    host.modeFilmButton.addEventListener("click", host.showFilm);
    host.modePointButton.addEventListener("click", host.showPoint);
    host.modeClipButton.addEventListener("click", host.showClip);

    host.loopButton.addEventListener("click", () => {
      if (!host.getClipId()) return;
      const next = !host.getLooping();
      host.setLooping(next);
      if (!next) {
        paint();
        return;
      }
      const clip = selectedClip();
      if (clip) {
        const cur = host.getPlayheadMs();
        if (cur < clip.startMs || cur >= clip.endMs) {
          host.setPlayheadMs(clip.startMs);
        }
      }
      paint();
      host.startPlaying();
    });

    host.deleteButton.addEventListener("click", () => {
      const clipId = host.getClipId();
      const breakpointId = host.getBreakpointId();
      if (host.getPanel() === "clip" && clipId) host.deleteClip(clipId);
      else if (breakpointId) host.deleteBreakpoint(breakpointId);
    });

    host.promptInput.addEventListener("input", () => {
      if (host.promptInput.value.length > MAX_PROMPT_CHARS) {
        host.promptInput.value = host.promptInput.value.slice(0, MAX_PROMPT_CHARS);
      }
      host.setProject(setPrompt(host.getProject(), host.promptInput.value));
      host.persist();
      paint();
    });

    host.pointPrompt.addEventListener("input", () => {
      const breakpointId = host.getBreakpointId();
      if (!breakpointId) return;
      if (host.pointPrompt.value.length > MAX_PROMPT_CHARS) {
        host.pointPrompt.value = host.pointPrompt.value.slice(0, MAX_PROMPT_CHARS);
      }
      host.setProject(setBreakpointPrompt(host.getProject(), breakpointId, host.pointPrompt.value));
      host.persist();
      paint();
    });

    host.clipPrompt.addEventListener("input", () => {
      const clipId = host.getClipId();
      if (!clipId) return;
      if (host.clipPrompt.value.length > MAX_PROMPT_CHARS) {
        host.clipPrompt.value = host.clipPrompt.value.slice(0, MAX_PROMPT_CHARS);
      }
      host.setProject(setClipPrompt(host.getProject(), clipId, host.clipPrompt.value));
      host.persist();
      paint();
    });

    host.clipStartInput.addEventListener("change", () => commitClipEdge("start", host.clipStartInput));
    host.clipEndInput.addEventListener("change", () => commitClipEdge("end", host.clipEndInput));

    const bindQueueToggle = (check: HTMLInputElement, key: () => string | null) => {
      check.addEventListener("change", () => {
        const k = key();
        if (!k) return;
        if (check.checked) host.selectedJobs.add(k);
        else host.selectedJobs.delete(k);
        paint();
      });
    };
    bindQueueToggle(host.pointQueueCheck, () => {
      const id = host.getBreakpointId();
      return id ? `point:${id}` : null;
    });
    bindQueueToggle(host.clipQueueCheck, () => {
      const id = host.getClipId();
      return id ? `clip:${id}` : null;
    });
  }

  return {
    paint,
    resetPromptCache() {
      filmPromptReady = false;
      shownPointId = "";
      shownClipId = "";
    },
    bind,
  };
}
