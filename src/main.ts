import { fetchSkills, fetchSkillsDir } from "./api";
import { MAX_PROMPT_CHARS, MAX_SKILLS, STAGE_WIDTH } from "./constants";
import { mountModelPanel } from "./model-panel";
import {
  addBreakpoint,
  addClip,
  clipSpanAt,
  createDefaultProject,
  moveClipEdge,
  removeBreakpoint,
  removeClip,
  removeCue,
  setBreakpointPrompt,
  setClipPrompt,
  setDuration,
  setPrompt,
  setSkills,
} from "./model";
import { buildQueueJobs, selectedQueueJobs } from "./queue";
import type { SkillInfo } from "./skills";
import { buildFilmHtml } from "./export";
import {
  clearDesktopProject,
  clearStoredProject,
  exportDesktopFilm,
  loadDesktopProject,
  loadProject,
  openDesktopFile,
  openRecentWorkspace,
  restoreLastWorkspace,
  saveDesktopFile,
  saveDesktopProject,
  saveProject,
} from "./storage";
import { mountDesktopWorkspace, type DesktopWorkspace } from "./desktop-workspace";
import { createFilmRun, type FilmRun } from "./film-run";
import { paintJobList, selectReadyJobs } from "./prompt-queue";
import { createRunState } from "./run-state";
import { createTimelineUi, type TimelineUi } from "./timeline-ui";
import { byId, blocksShortcut, surfaceMessage } from "./dom";
import { advancePlayhead, playheadForStart } from "./playback";
import { isDesktop } from "./tauri";
import { formatTime, secondsField } from "./time";
import type { Clip, HostToPreview, PreviewToHost, Project } from "./types";

const frame = byId<HTMLDivElement>("frame");
const stageViewParent = frame.parentElement;
if (!stageViewParent) throw new Error("页面缺少预览区域");
const stageView: HTMLElement = stageViewParent;
const iframe = byId<HTMLIFrameElement>("preview");
const filmPanel = byId<HTMLDivElement>("film-panel");
const pointPanel = byId<HTMLDivElement>("point-panel");
const clipPanel = byId<HTMLDivElement>("clip-panel");
const modeFilmButton = byId<HTMLButtonElement>("mode-film");
const modePointButton = byId<HTMLButtonElement>("mode-point");
const modeClipButton = byId<HTMLButtonElement>("mode-clip");
const promptInput = byId<HTMLTextAreaElement>("prompt");
const pointPrompt = byId<HTMLTextAreaElement>("point-prompt");
const clipPrompt = byId<HTMLTextAreaElement>("clip-prompt");
const pointTime = byId<HTMLSpanElement>("point-time");
const clipStartInput = byId<HTMLInputElement>("clip-start");
const clipEndInput = byId<HTMLInputElement>("clip-end");
const generateButton = byId<HTMLButtonElement>("generate");
const reviseButton = byId<HTMLButtonElement>("revise");
const runQueueButton = byId<HTMLButtonElement>("run-queue");
const cancelRunButton = byId<HTMLButtonElement>("cancel-run");
const jobPanel = byId<HTMLDivElement>("job-panel");
const jobList = byId<HTMLDivElement>("job-list");
const jobSelectReady = byId<HTMLButtonElement>("job-select-ready");
const playButton = byId<HTMLButtonElement>("play");
const playIcon = playButton.querySelector<Element>(".icon-play");
const pauseIcon = playButton.querySelector<Element>(".icon-pause");
const nowEl = byId<HTMLSpanElement>("now");
const totalEl = byId<HTMLSpanElement>("total");
const monitorTime = byId<HTMLSpanElement>("monitor-time");
const seekInput = byId<HTMLInputElement>("seek");
const track = byId<HTMLDivElement>("track");
const ruler = byId<HTMLDivElement>("ruler");
const cueLayer = byId<HTMLDivElement>("cues");
const pointLayer = byId<HTMLDivElement>("breakpoints");
const clipLayer = byId<HTMLDivElement>("clips");
const rangeDraft = byId<HTMLDivElement>("range-draft");
const playhead = byId<HTMLDivElement>("playhead");
const addButton = byId<HTMLButtonElement>("add-breakpoint");
const addClipButton = byId<HTMLButtonElement>("add-clip");
const loopButton = byId<HTMLButtonElement>("loop-clip");
const deleteButton = byId<HTMLButtonElement>("delete-breakpoint");
const durationInput = byId<HTMLInputElement>("duration");
const resetButton = byId<HTMLButtonElement>("reset");
const statusEl = byId<HTMLParagraphElement>("status");
const apiChip = byId<HTMLButtonElement>("api-chip");
const apiLabel = byId<HTMLSpanElement>("api-chip-label");
const fileSlot = byId<HTMLDivElement>("file-slot");
const openButton = byId<HTMLButtonElement>("open-project");
const saveButton = byId<HTMLButtonElement>("save-project");
const saveAsButton = byId<HTMLButtonElement>("save-project-as");
const exportButton = byId<HTMLButtonElement>("export-film");
const skillList = byId<HTMLDivElement>("skill-list");
const skillsRefresh = byId<HTMLButtonElement>("skills-refresh");
const skillsPath = byId<HTMLParagraphElement>("skills-path");

const desktop = isDesktop();
let desktopReady = !desktop;
let project: Project = desktop ? createDefaultProject() : loadProject();
let panel: "film" | "point" | "clip" = "film";
let breakpointId: string | null = null;
let clipId: string | null = null;
let cueId: string | null = null;
let playheadMs = 0;
let playing = false;
let looping = false;
let clearing = false;
const selectedJobs = new Set<string>();
const runState = createRunState();

function startPendingWatch(label: string) {
  runState.startWatch(label, setStatus);
}

function stopPendingWatch() {
  runState.stopWatch();
}

function invalidateRequests() {
  runState.invalidate();
}

function cancelPendingWork() {
  runState.cancel({ desktop, setStatus, onPaint: paintInspector });
}

let workspace: DesktopWorkspace;

let hasApiKey: boolean | null = null;
let modelLabel = "";
let apiUnreachable = false;
let shownPointId = "";
let shownClipId = "";
let filmPromptReady = false;
let timeline!: TimelineUi;
let filmRun!: FilmRun;
let skillCatalog: SkillInfo[] = [];
let skillsDir = "";
let skillsLoaded = false;
let revision = 0;
let lastFilm = "";
let raf = 0;
let lastTick = 0;

function setStatus(message: string, tone: "info" | "ok" | "error") {
  statusEl.textContent = surfaceMessage(message);
  statusEl.dataset.tone = tone;
}

function paintApiState() {
  if (hasApiKey === null && !apiUnreachable) {
    apiChip.hidden = true;
    return;
  }
  apiChip.hidden = false;
  if (apiUnreachable && hasApiKey === null) {
    apiChip.classList.remove("is-ready");
    apiLabel.textContent = "无法检查";
    return;
  }
  apiLabel.textContent = modelLabel || "未配置模型";
  apiChip.classList.toggle("is-ready", hasApiKey === true);
}

const modelPanel = mountModelPanel(
  (gate) => {
    hasApiKey = gate.ready;
    modelLabel = gate.label;
    apiUnreachable = false;
    paintApiState();
  },
  () => {
    apiUnreachable = hasApiKey === null;
    paintApiState();
  },
);

function closeApiPop() {
  modelPanel.close();
}

function openApiPop() {
  if (apiChip.hidden) return;
  modelPanel.open();
  void workspace.refreshBrowser();
}

let desktopTimer = 0;
let desktopChain: Promise<void> = Promise.resolve();

function queueDesktopSave(snapshot: Project): Promise<void> {
  desktopChain = desktopChain
    .then(() => saveDesktopProject(snapshot))
    .catch(() => {
      setStatus("无法保存", "error");
    });
  return desktopChain;
}

function persist() {
  if (clearing) return;
  if (desktop) {
    if (!desktopReady) return;
    window.clearTimeout(desktopTimer);
    desktopTimer = window.setTimeout(() => {
      void queueDesktopSave(project);
    }, 200);
    return;
  }
  try {
    saveProject(project);
  } catch {
    setStatus("无法保存", "error");
  }
}

async function flushDesktopSave() {
  window.clearTimeout(desktopTimer);
  desktopTimer = 0;
  await queueDesktopSave(project);
}

function adoptProject(next: Project) {
  project = next;
  panel = "film";
  breakpointId = null;
  clipId = null;
  cueId = null;
  looping = false;
  shownPointId = "";
  shownClipId = "";
  filmPromptReady = false;
  playheadMs = 0;
  playing = false;
  invalidateRequests();
  selectedJobs.clear();
  syncProject();
}

function fitFrame() {
  const style = getComputedStyle(stageView);
  const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const availW = stageView.clientWidth - padX;
  const availH = stageView.clientHeight - padY;
  if (availW <= 0 || availH <= 0) return;
  const width = Math.min(availW, (availH * 16) / 9);
  frame.style.width = `${width}px`;
  frame.style.height = `${(width * 9) / 16}px`;
  iframe.style.transform = `scale(${width / STAGE_WIDTH})`;
}

function post(message: HostToPreview): boolean {
  const target = iframe.contentWindow;
  if (!target) return false;
  target.postMessage(message, "*");
  return true;
}

function sendFilm(force = false) {
  const payload = JSON.stringify({ code: project.code, durationMs: project.durationMs });
  if (!force && payload === lastFilm) return;
  const nextRevision = revision + 1;
  const sent = post({
    type: "film",
    revision: nextRevision,
    timeMs: playheadMs,
    durationMs: project.durationMs,
    code: project.code,
  });
  if (!sent) return;
  revision = nextRevision;
  lastFilm = payload;
}

function sendTime() {
  post({ type: "time", timeMs: playheadMs });
}

function selectedClip(): Clip | null {
  return project.clips.find((clip) => clip.id === clipId) ?? null;
}

function paintInspector() {
  const point = project.breakpoints.find((item) => item.id === breakpointId) ?? null;
  if (!point) breakpointId = null;
  const clip = selectedClip();
  if (!clip) {
    clipId = null;
    looping = false;
  }
  if (cueId && !project.cues.some((item) => item.id === cueId)) cueId = null;
  filmPanel.hidden = panel !== "film";
  pointPanel.hidden = panel !== "point";
  clipPanel.hidden = panel !== "clip";
  modeFilmButton.setAttribute("aria-selected", panel === "film" ? "true" : "false");
  modePointButton.setAttribute("aria-selected", panel === "point" ? "true" : "false");
  modeClipButton.setAttribute("aria-selected", panel === "clip" ? "true" : "false");
  generateButton.hidden = panel !== "film";
  reviseButton.hidden = panel === "film";
  runQueueButton.hidden = panel === "film";
  deleteButton.hidden = panel === "film";
  jobPanel.hidden = panel === "film";
  loopButton.hidden = !clip;
  loopButton.setAttribute("aria-pressed", looping ? "true" : "false");
  if (!filmPromptReady) {
    promptInput.value = project.prompt;
    filmPromptReady = true;
  }
  if (point && shownPointId !== point.id) {
    pointPrompt.value = point.prompt;
    shownPointId = point.id;
  }
  if (!point) shownPointId = "";
  pointPrompt.disabled = !point;
  pointTime.textContent = point ? formatTime(point.timeMs) : "—";
  if (clip && shownClipId !== clip.id) {
    clipPrompt.value = clip.prompt;
    shownClipId = clip.id;
  }
  if (!clip) shownClipId = "";
  clipPrompt.disabled = !clip;
  clipStartInput.disabled = !clip;
  clipEndInput.disabled = !clip;
  const limit = String(project.durationMs / 1000);
  clipStartInput.max = limit;
  clipEndInput.max = limit;
  if (clip && document.activeElement !== clipStartInput) clipStartInput.value = secondsField(clip.startMs);
  if (clip && document.activeElement !== clipEndInput) clipEndInput.value = secondsField(clip.endMs);
  if (!clip) {
    clipStartInput.value = "";
    clipEndInput.value = "";
  }
  const pendingKind = runState.kind();
  const pending = pendingKind !== null;
  generateButton.disabled = pending || project.prompt.trim().length === 0;
  generateButton.textContent = pendingKind === "create" ? "生成中" : project.code.trim() ? "重新生成" : "生成";
  const clipEdit = panel === "clip";
  reviseButton.disabled = pending || (clipEdit ? !clip || clip.prompt.trim().length === 0 : !point || point.prompt.trim().length === 0);
  reviseButton.textContent =
    pendingKind === "revise" || pendingKind === "revise-clip" || pendingKind === "queue"
      ? "修改中"
      : clipEdit
        ? "修改片段"
        : "修改";
  const queueable = selectedQueueJobs(buildQueueJobs(project), selectedJobs);
  runQueueButton.disabled = pending || queueable.length === 0;
  runQueueButton.textContent = pendingKind === "queue" ? "排队中" : "一并发";
  cancelRunButton.hidden = !pending;
  cancelRunButton.disabled = !pending;
  deleteButton.disabled = pending || (clipEdit ? !clip : !point);
  if (panel !== "film") {
    paintJobList(jobList, {
      project,
      selectedJobs,
      pending,
      runningJobKey: runState.runningJobKey(),
      breakpointId,
      clipId,
      onSelectPoint: selectBreakpoint,
      onSelectClip: focusClip,
      onSelectionChange: paintInspector,
    });
  }
}

function syncPlayhead() {
  playheadMs = Math.min(Math.max(0, playheadMs), project.durationMs);
  seekInput.max = String(project.durationMs);
  seekInput.value = String(Math.round(playheadMs));
  const label = formatTime(playheadMs);
  nowEl.textContent = label;
  monitorTime.textContent = label;
  totalEl.textContent = formatTime(project.durationMs);
  playhead.style.left = `${(playheadMs / project.durationMs) * 100}%`;
  playIcon?.toggleAttribute("hidden", playing);
  pauseIcon?.toggleAttribute("hidden", !playing);
  playButton.setAttribute("aria-label", playing ? "暂停" : "播放");
  playButton.setAttribute("aria-pressed", playing ? "true" : "false");
  playButton.dataset.tip = playing ? "暂停（空格）" : "播放（空格）";
  sendTime();
}

function syncProject() {
  timeline.syncLayers();
  if (document.activeElement !== durationInput) {
    durationInput.value = String(project.durationMs / 1000);
  }
  timeline.paintRuler();
  timeline.paintCues();
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  paintSkills();
  sendFilm();
  syncPlayhead();
}

function showFilm() {
  panel = "film";
  breakpointId = null;
  clipId = null;
  looping = false;
  shownPointId = "";
  shownClipId = "";
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
}

function showPoint() {
  panel = "point";
  clipId = null;
  looping = false;
  shownClipId = "";
  playing = false;
  lastTick = 0;
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  syncPlayhead();
}

function showClip() {
  panel = "clip";
  breakpointId = null;
  shownPointId = "";
  playing = false;
  lastTick = 0;
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  syncPlayhead();
}

function selectBreakpoint(id: string) {
  panel = "point";
  breakpointId = id;
  clipId = null;
  looping = false;
  cueId = null;
  const point = project.breakpoints.find((item) => item.id === id);
  if (point) playheadMs = point.timeMs;
  playing = false;
  lastTick = 0;
  timeline.paintCues();
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  syncPlayhead();
}

function selectCue(id: string) {
  cueId = id;
  const cue = project.cues.find((item) => item.id === id);
  if (cue) playheadMs = cue.timeMs;
  playing = false;
  lastTick = 0;
  timeline.paintCues();
  syncPlayhead();
}

function focusClip(id: string, timeMs: number | null) {
  panel = "clip";
  clipId = id;
  breakpointId = null;
  shownPointId = "";
  cueId = null;
  if (timeMs !== null) playheadMs = timeMs;
  playing = false;
  lastTick = 0;
  timeline.paintCues();
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  syncPlayhead();
}

function applyAdd(timeMs: number) {
  const result = addBreakpoint(project, timeMs);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  project = result.project;
  panel = "point";
  breakpointId = result.id;
  clipId = null;
  looping = false;
  cueId = null;
  const point = project.breakpoints.find((item) => item.id === result.id);
  if (point) playheadMs = point.timeMs;
  playing = false;
  lastTick = 0;
  persist();
  syncProject();
  pointPrompt.focus();
}

function applyAddClip(startMs: number, endMs: number) {
  const result = addClip(project, startMs, endMs);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  project = result.project;
  const clip = project.clips.find((item) => item.id === result.id);
  focusClip(result.id, clip?.startMs ?? null);
  persist();
  syncProject();
  clipPrompt.focus();
}

function deleteBreakpoint(id: string) {
  const result = removeBreakpoint(project, id);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  if (runState.kind() === "revise" || runState.kind() === "revise-clip" || runState.kind() === "queue") {
    invalidateRequests();
    setStatus("已取消进行中的修改（断点已变）", "info");
  }
  project = result.project;
  if (breakpointId === id) showFilm();
  persist();
  syncProject();
}

function deleteClip(id: string) {
  const result = removeClip(project, id);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  if (runState.kind() === "revise" || runState.kind() === "revise-clip" || runState.kind() === "queue") {
    invalidateRequests();
    setStatus("已取消进行中的修改（片段已变）", "info");
  }
  project = result.project;
  if (clipId === id) showFilm();
  persist();
  syncProject();
}

function deleteCue(id: string) {
  project = removeCue(project, id);
  if (cueId === id) cueId = null;
  persist();
  syncProject();
}


timeline = createTimelineUi({
  getProject: () => project,
  setProject: (next) => {
    project = next;
  },
  getBreakpointId: () => breakpointId,
  getClipId: () => clipId,
  getCueId: () => cueId,
  setCueId: (id) => {
    cueId = id;
  },
  getPlayheadMs: () => playheadMs,
  setPlayheadMs: (ms) => {
    playheadMs = ms;
  },
  track,
  ruler,
  cueLayer,
  pointLayer,
  clipLayer,
  rangeDraft,
  persist,
  setStatus,
  syncPlayhead,
  paintInspector,
  showFilm,
  selectBreakpoint,
  selectCue,
  focusClip,
  applyAddClip,
  deleteCue,
});

function activeRange(): { startMs: number; endMs: number } | null {
  const clip = selectedClip();
  return clip ? { startMs: clip.startMs, endMs: clip.endMs } : null;
}

function tick(now: number) {
  raf = 0;
  if (!playing) return;
  const range = activeRange();
  const delta = lastTick ? now - lastTick : 0;
  lastTick = now;
  const advanced = advancePlayhead(playheadMs, delta, project.durationMs, range, looping);
  playheadMs = advanced.playheadMs;
  playing = advanced.playing;
  syncPlayhead();
  if (playing) raf = requestAnimationFrame(tick);
}

function startPlaying() {
  playheadMs = playheadForStart(playheadMs, project.durationMs, activeRange());
  playing = true;
  lastTick = 0;
  if (!raf) raf = requestAnimationFrame(tick);
  syncPlayhead();
}

function stopPlaying() {
  playing = false;
  lastTick = 0;
  syncPlayhead();
}

function skillButton(skill: SkillInfo): HTMLButtonElement {
  const selected = project.skills.includes(skill.slug);
  const button = document.createElement("button");
  button.type = "button";
  button.className = selected ? "skill-pill is-on" : "skill-pill";
  button.setAttribute("aria-pressed", selected ? "true" : "false");
  button.title = skill.description;
  const name = document.createElement("span");
  name.className = "skill-name";
  name.textContent = skill.name;
  const note = document.createElement("span");
  note.className = "skill-note";
  note.textContent = skill.source === "user" ? `本地 · ${skill.description}` : skill.description;
  button.append(name, note);
  button.addEventListener("click", () => {
    const next = selected ? project.skills.filter((slug) => slug !== skill.slug) : [...project.skills, skill.slug];
    if (!selected && project.skills.length >= MAX_SKILLS) {
      setStatus(`最多 ${MAX_SKILLS} 个风格`, "error");
      return;
    }
    project = setSkills(project, next);
    persist();
    paintSkills();
  });
  return button;
}

function paintSkills() {
  skillList.replaceChildren();
  if (!skillsLoaded) {
    const note = document.createElement("p");
    note.className = "skills-empty";
    note.textContent = "读取中";
    skillList.append(note);
    return;
  }
  const known = new Set(skillCatalog.map((skill) => skill.slug));
  for (const skill of skillCatalog) skillList.append(skillButton(skill));
  for (const slug of project.skills) {
    if (known.has(slug)) continue;
    skillList.append(skillButton({ slug, name: slug, description: "不在列表中", source: "builtin" }));
  }
  if (skillList.childElementCount === 0) {
    const note = document.createElement("p");
    note.className = "skills-empty";
    note.textContent = "没有风格 Skill";
    skillList.append(note);
  }
  if (desktop && skillsDir) {
    skillsPath.hidden = false;
    skillsPath.textContent = skillsDir;
  } else {
    skillsPath.hidden = true;
    skillsPath.textContent = "";
  }
}

async function refreshSkills() {
  try {
    const catalog = await fetchSkills();
    skillCatalog = catalog.skills;
    skillsLoaded = true;
    if (desktop) {
      try {
        skillsDir = await fetchSkillsDir();
      } catch {
        skillsDir = "";
      }
    }
    if (catalog.errors.length) {
      const first = catalog.errors[0];
      const label = first.slug ? `${first.slug}：${first.message}` : first.message;
      const extra = catalog.errors.length > 1 ? ` 等 ${catalog.errors.length} 项` : "";
      setStatus(`风格读取有问题：${label}${extra}`, "error");
    }
  } catch {
    skillsLoaded = true;
    setStatus("无法读取风格", "error");
  }
  paintSkills();
}


filmRun = createFilmRun({
  getProject: () => project,
  setProject: (next) => {
    project = next;
  },
  getBreakpointId: () => breakpointId,
  getClipId: () => clipId,
  getCueId: () => cueId,
  setCueId: (id) => {
    cueId = id;
  },
  promptInput,
  pointPrompt,
  clipPrompt,
  selectedJobs,
  runState,
  getHasApiKey: () => hasApiKey,
  setHasApiKey: (value) => {
    hasApiKey = value;
  },
  getModelLabel: () => modelLabel,
  setApiUnreachable: (value) => {
    apiUnreachable = value;
  },
  paintApiState,
  openApiPop,
  setStatus,
  persist,
  syncProject,
  paintInspector,
  startPendingWatch,
  stopPendingWatch,
  selectBreakpoint,
  focusClip,
});

playButton.addEventListener("click", () => {
  if (playing) stopPlaying();
  else startPlaying();
});

seekInput.addEventListener("input", () => {
  playheadMs = Number(seekInput.value);
  syncPlayhead();
});

addButton.addEventListener("click", () => applyAdd(playheadMs));
addClipButton.addEventListener("click", () => {
  const span = clipSpanAt(project.durationMs, playheadMs);
  if (!span) {
    setStatus("片段太短", "error");
    return;
  }
  applyAddClip(span.startMs, span.endMs);
});
loopButton.addEventListener("click", () => {
  if (!clipId) return;
  looping = !looping;
  if (!looping) {
    paintInspector();
    return;
  }
  const clip = selectedClip();
  if (clip) playheadMs = clip.startMs;
  paintInspector();
  startPlaying();
});
deleteButton.addEventListener("click", () => {
  if (panel === "clip" && clipId) deleteClip(clipId);
  else if (breakpointId) deleteBreakpoint(breakpointId);
});
modeFilmButton.addEventListener("click", showFilm);
modePointButton.addEventListener("click", showPoint);
modeClipButton.addEventListener("click", showClip);
track.addEventListener("pointerdown", timeline.onTrackPointerDown);
track.addEventListener("dblclick", (event) => {
  const target = event.target;
  if (target instanceof Element && target.closest(".marker, .cue, .range")) return;
  applyAdd(timeline.timeFromClientX(event.clientX));
});

promptInput.addEventListener("input", () => {
  if (promptInput.value.length > MAX_PROMPT_CHARS) promptInput.value = promptInput.value.slice(0, MAX_PROMPT_CHARS);
  project = setPrompt(project, promptInput.value);
  persist();
  paintInspector();
});

pointPrompt.addEventListener("input", () => {
  if (!breakpointId) return;
  if (pointPrompt.value.length > MAX_PROMPT_CHARS) pointPrompt.value = pointPrompt.value.slice(0, MAX_PROMPT_CHARS);
  project = setBreakpointPrompt(project, breakpointId, pointPrompt.value);
  persist();
  paintInspector();
});

clipPrompt.addEventListener("input", () => {
  if (!clipId) return;
  if (clipPrompt.value.length > MAX_PROMPT_CHARS) clipPrompt.value = clipPrompt.value.slice(0, MAX_PROMPT_CHARS);
  project = setClipPrompt(project, clipId, clipPrompt.value);
  persist();
  paintInspector();
});

function commitClipEdge(edge: "start" | "end", input: HTMLInputElement) {
  if (!clipId) return;
  const timeMs = Math.round(Number(input.value) * 1000);
  if (runState.kind() === "revise-clip" || runState.kind() === "queue") {
    invalidateRequests();
    setStatus("已取消进行中的修改（片段区间已变）", "info");
  }
  project = moveClipEdge(project, clipId, edge, timeMs);
  const clip = selectedClip();
  if (clip) {
    input.value = secondsField(edge === "start" ? clip.startMs : clip.endMs);
    playheadMs = edge === "start" ? clip.startMs : clip.endMs;
  }
  persist();
  syncProject();
}

clipStartInput.addEventListener("change", () => commitClipEdge("start", clipStartInput));
clipEndInput.addEventListener("change", () => commitClipEdge("end", clipEndInput));

durationInput.addEventListener("change", () => {
  const result = setDuration(project, Number(durationInput.value) * 1000);
  if (!result.ok) {
    durationInput.value = String(project.durationMs / 1000);
    setStatus(result.message, "error");
    return;
  }
  if (runState.kind()) {
    invalidateRequests();
    setStatus("已取消进行中的修改（时长已变）", "info");
  }
  project = result.project;
  if (playheadMs > project.durationMs) playheadMs = project.durationMs;
  persist();
  syncProject();
});

resetButton.addEventListener("click", () => {
  if (!window.confirm("确定清空本地项目吗？代码、断点、片段和参考分割都会删掉。")) return;
  void (async () => {
    // 先作废进行中的生成，避免 200ms autosave / 生成回写与清空打架。
    invalidateRequests();
    clearing = true;
    window.clearTimeout(desktopTimer);
    desktopTimer = 0;
    try {
      if (desktop) {
        try {
          await desktopChain;
          await clearDesktopProject();
        } catch {
          setStatus("无法保存", "error");
          return;
        }
        workspace.clear();
        adoptProject(createDefaultProject());
        return;
      }
      clearStoredProject();
      adoptProject(loadProject());
    } finally {
      clearing = false;
      paintInspector();
    }
  })();
});

function activePromptField(): HTMLTextAreaElement {
  if (panel === "point") return pointPrompt;
  if (panel === "clip") return clipPrompt;
  return promptInput;
}

workspace = mountDesktopWorkspace({
  desktop,
  activePromptField,
  onOpenRecent: (path) => {
    void onOpenRecentWorkspace(path);
  },
  onStatus: setStatus,
});

async function onOpenRecentWorkspace(path: string) {
  if (!desktop || openButton.disabled) return;
  await flushDesktopSave();
  try {
    const opened = await openRecentWorkspace(path);
    adoptProject(opened.project);
    workspace.adopt(opened.path, opened.name);
    await flushDesktopSave();
    await workspace.refreshBrowser();
    setStatus(`已打开工作区：${opened.path}`, "ok");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法打开最近工作区", "error");
    void workspace.refreshBrowser();
  }
}

async function onOpenProject() {
  if (!desktop || openButton.disabled) return;
  await flushDesktopSave();
  try {
    const opened = await openDesktopFile();
    if (!opened) return;
    adoptProject(opened);
    await flushDesktopSave();
    await workspace.refreshPath();
    await workspace.refreshBrowser();
    setStatus(workspace.path() ? `已打开工作区：${workspace.path()}` : "已打开", "ok");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法打开", "error");
  }
}

async function onSaveProject(saveAs: boolean) {
  const button = saveAs ? saveAsButton : saveButton;
  if (!desktop || button.disabled) return;
  await flushDesktopSave();
  try {
    const saved = await saveDesktopFile(project, saveAs);
    if (saved) {
      await workspace.refreshPath();
      setStatus(workspace.path() ? `已保存：${workspace.path()}` : "已保存", "ok");
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法保存", "error");
  }
}

async function onExportFilm() {
  if (!desktop || exportButton.disabled) return;
  if (!project.code.trim()) {
    setStatus("还没有成片代码", "error");
    return;
  }
  await flushDesktopSave();
  try {
    const path = await exportDesktopFilm(buildFilmHtml(project));
    if (path) {
      workspace.setRelDir("");
      await workspace.refreshPath();
      await workspace.refreshBrowser();
      setStatus(`已导出成片：${path}`, "ok");
      workspace.note(`已导出：${path}\n设置里可点「打开成片」或点击 film.html`, "ok");
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法导出", "error");
  }
}

openButton.addEventListener("click", () => {
  void onOpenProject();
});
saveButton.addEventListener("click", () => {
  void onSaveProject(false);
});
saveAsButton.addEventListener("click", () => {
  void onSaveProject(true);
});
exportButton.addEventListener("click", () => {
  void onExportFilm();
});
workspace.bind();

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    const settingsOpen = !document.getElementById("settings-layer")?.hasAttribute("hidden");
    closeApiPop();
    if (settingsOpen) return;
    if (runState.kind()) {
      cancelPendingWork();
      return;
    }
    if (breakpointId || clipId || cueId || panel !== "film") {
      cueId = null;
      showFilm();
      timeline.paintCues();
    }
    return;
  }
  if ((event.key === "s" || event.key === "S") && (event.ctrlKey || event.metaKey)) {
    if (!desktop || !desktopReady) return;
    event.preventDefault();
    void onSaveProject(false);
    return;
  }
  if ((event.key === "o" || event.key === "O") && (event.ctrlKey || event.metaKey)) {
    if (!desktop || !desktopReady) return;
    event.preventDefault();
    void onOpenProject();
    return;
  }
  if (event.key === " " || event.code === "Space") {
    if (blocksShortcut(event.target)) return;
    event.preventDefault();
    if (playing) stopPlaying();
    else startPlaying();
    return;
  }
  if (blocksShortcut(event.target)) return;
  if (event.key === "Delete") {
    if (clipId) deleteClip(clipId);
    else if (breakpointId) deleteBreakpoint(breakpointId);
    else if (cueId) deleteCue(cueId);
    return;
  }
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    event.preventDefault();
    const step = event.shiftKey ? 1000 : 100;
    playheadMs += (event.key === "ArrowRight" ? 1 : -1) * step;
    syncPlayhead();
    return;
  }
  if (event.key === "Home") {
    playheadMs = 0;
    syncPlayhead();
  } else if (event.key === "End") {
    playheadMs = project.durationMs;
    syncPlayhead();
  }
});

window.addEventListener("message", (event: MessageEvent) => {
  // sandbox 无 allow-same-origin 时 origin 为 "null"；只认来源窗口。
  if (event.source !== iframe.contentWindow) return;
  if (event.origin !== window.location.origin && event.origin !== "null") return;
  const data = event.data as Partial<PreviewToHost> | null;
  if (!data || typeof data !== "object") return;
  if (data.type === "ready") {
    sendFilm(true);
    return;
  }
  if (data.type === "error" && data.revision === revision && typeof data.message === "string") {
    setStatus(data.message, "error");
  }
});

iframe.addEventListener("load", () => sendFilm(true));
new ResizeObserver(() => {
  fitFrame();
  timeline.paintRuler();
}).observe(stageView);
new ResizeObserver(() => timeline.paintRuler()).observe(track);
function enableFileButtons() {
  openButton.disabled = false;
  saveButton.disabled = false;
  saveAsButton.disabled = false;
  exportButton.disabled = false;
}

function refreshKeyStatus(): Promise<void> {
  return modelPanel.refresh();
}

skillsRefresh.addEventListener("click", () => {
  void refreshSkills();
});

fitFrame();
if (desktop) {
  fileSlot.hidden = false;
  void (async () => {
    let bootMessage = "";
    let bootTone: "info" | "ok" | "error" | "" = "";
    try {
      try {
        const restored = await restoreLastWorkspace();
        if (restored) {
          project = restored.project;
          workspace.adopt(restored.path, restored.name);
          bootMessage = `已恢复工作区：${restored.name}`;
          bootTone = "ok";
        } else {
          const loaded = await loadDesktopProject();
          project = loaded.project;
          if (loaded.corrupt) {
            bootMessage = "无法读取自动保存";
            bootTone = "error";
          }
        }
      } catch (error) {
        // 路径失效或坏文件：Rust 已清记忆；退回自动保存，不崩。
        bootMessage = error instanceof Error ? error.message : "无法恢复上次工作区";
        bootTone = "error";
        try {
          const loaded = await loadDesktopProject();
          project = loaded.project;
        } catch {
          project = createDefaultProject();
        }
      }
    } finally {
      desktopReady = true;
      enableFileButtons();
    }
    await workspace.refreshPath();
    syncProject();
    // 恢复后立刻落盘，空目录也会写出 project.json，并与应用数据备份对齐。
    await flushDesktopSave();
    if (bootMessage) setStatus(bootMessage, bootTone === "ok" ? "ok" : "error");
    await refreshKeyStatus();
    await refreshSkills();
  })();
} else {
  syncProject();
  void refreshKeyStatus();
  void refreshSkills();
}

generateButton.addEventListener("click", () => {
  void filmRun.onGenerate();
});
reviseButton.addEventListener("click", () => {
  if (panel === "clip") void filmRun.onReviseClip();
  else void filmRun.onRevise();
});
runQueueButton.addEventListener("click", () => {
  void filmRun.onRunQueue();
});
cancelRunButton.addEventListener("click", () => {
  cancelPendingWork();
});
jobSelectReady.addEventListener("click", () => {
  selectReadyJobs(selectedJobs, project);
  paintInspector();
});
