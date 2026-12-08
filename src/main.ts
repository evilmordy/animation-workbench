import { ApiError, abortFilmRequest, fetchSkills, fetchSkillsDir, requestFilm } from "./api";
import { finalizeModelCode } from "./code";
import { MAX_CUE_TITLE, MAX_PROMPT_CHARS, MAX_SKILLS, MIN_CLIP_MS, STAGE_WIDTH } from "./constants";
import { finishedStatus, MISSING_API_KEY_MESSAGE } from "./messages";
import { mountModelPanel } from "./model-panel";
import {
  addBreakpoint,
  addClip,
  clipSpanAt,
  createDefaultProject,
  moveBreakpoint,
  moveClipEdge,
  moveCue,
  removeBreakpoint,
  removeClip,
  removeCue,
  renameCue,
  replaceCues,
  setBreakpointPrompt,
  setClipPrompt,
  setCode,
  setDuration,
  setPrompt,
  setSkills,
} from "./model";
import { buildQueueJobs, jobKey, jobLabel, selectedQueueJobs } from "./queue";
import type { SkillInfo } from "./skills";
import { buildFilmHtml } from "./export";
import {
  clearDesktopProject,
  clearStoredProject,
  exportDesktopFilm,
  formatByteSize,
  getWorkspaceInfo,
  importWorkspaceBytes,
  importWorkspaceFile,
  listRecentWorkspaces,
  listWorkspaceFiles,
  loadDesktopProject,
  loadProject,
  openDesktopFile,
  openRecentWorkspace,
  openWorkspaceFile,
  openWorkspaceRoot,
  readWorkspaceFile,
  restoreLastWorkspace,
  saveDesktopFile,
  saveDesktopProject,
  saveProject,
  type RecentWorkspace,
  type WorkspaceEntry,
} from "./storage";
import { isDesktop } from "./tauri";
import { formatTime } from "./time";
import type { Clip, CueDraft, HostToPreview, PreviewToHost, Project } from "./types";

function byId<T extends HTMLElement>(id: string): T {
  const node = document.querySelector<T>(`#${id}`);
  if (!node) throw new Error(`页面缺少 #${id}`);
  return node;
}

function blocksShortcut(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest("button, a, select")) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLInputElement && target.type !== "range";
}

function surfaceMessage(message: string): string {
  if (
    message === MISSING_API_KEY_MESSAGE ||
    message.includes("DEEPSEEK_API_KEY") ||
    message.includes("AWB_VISION_API_KEY") ||
    message.includes("pnpm")
  ) {
    return "未配置 API";
  }
  return message;
}

function idKey(ids: string[]): string {
  return [...ids].sort().join("|");
}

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
const workspaceSettings = byId<HTMLElement>("workspace-settings");
const workspacePathEl = byId<HTMLParagraphElement>("workspace-path");
const recentWorkspacesEl = byId<HTMLDivElement>("recent-workspaces");
const workspaceFiles = byId<HTMLDivElement>("workspace-files");
const workspaceNote = byId<HTMLParagraphElement>("workspace-note");
const workspaceRefresh = byId<HTMLButtonElement>("workspace-refresh");
const workspaceUp = byId<HTMLButtonElement>("workspace-up");
const workspaceImport = byId<HTMLButtonElement>("workspace-import");
const workspaceOpenFolder = byId<HTMLButtonElement>("workspace-open-folder");
const workspaceOpenFilm = byId<HTMLButtonElement>("workspace-open-film");
const skillList = byId<HTMLDivElement>("skill-list");
const skillsRefresh = byId<HTMLButtonElement>("skills-refresh");
const skillsPath = byId<HTMLParagraphElement>("skills-path");

const workspaceChip = byId<HTMLSpanElement>("workspace-chip");

const desktop = isDesktop();
let desktopReady = !desktop;
let workspacePath: string | null = null;
let workspaceName: string | null = null;
let workspaceRelDir = "";
let project: Project = desktop ? createDefaultProject() : loadProject();
let panel: "film" | "point" | "clip" = "film";
let breakpointId: string | null = null;
let clipId: string | null = null;
let cueId: string | null = null;
let playheadMs = 0;
let playing = false;
let looping = false;
let pendingKind: "create" | "revise" | "revise-clip" | "queue" | null = null;
let requestToken = 0;
let clearing = false;
const selectedJobs = new Set<string>();
let runningJobKey = "";
let pendingLabel = "";
let pendingStartedAt = 0;
let pendingTimer = 0;

function stopPendingWatch() {
  window.clearInterval(pendingTimer);
  pendingTimer = 0;
  pendingLabel = "";
  pendingStartedAt = 0;
}

function startPendingWatch(label: string) {
  pendingLabel = label;
  pendingStartedAt = Date.now();
  setStatus(label, "info");
  window.clearInterval(pendingTimer);
  pendingTimer = window.setInterval(() => {
    if (!pendingKind || !pendingLabel) return;
    const sec = Math.max(1, Math.round((Date.now() - pendingStartedAt) / 1000));
    setStatus(`${pendingLabel}（已 ${sec} 秒，模型可能在思考）`, "info");
  }, 15000);
}

function invalidateRequests() {
  requestToken += 1;
  pendingKind = null;
  runningJobKey = "";
  stopPendingWatch();
}

function cancelPendingWork() {
  if (!pendingKind) return;
  const kind = pendingKind;
  const label = pendingLabel;
  abortFilmRequest();
  invalidateRequests();
  // 桌面端会尽量中止 HTTP；掐不断时上游可能仍跑完，结果已被 requestToken 作废。
  const tail = desktop ? "；上游请求可能仍在跑完" : "";
  if (kind === "queue" && label) setStatus(`已取消（${label}${tail}）`, "info");
  else setStatus(`已取消${tail}`, "info");
  paintInspector();
}
let hasApiKey: boolean | null = null;
let modelLabel = "";
let apiUnreachable = false;
let builtCueKey = "";
let builtPointKey = "";
let builtClipKey = "";
let shownPointId = "";
let shownClipId = "";
let filmPromptReady = false;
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
  void refreshWorkspaceBrowser();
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

function formatRulerMark(ms: number, major: number): string {
  if (major < 1000) return formatTime(ms);
  const totalSeconds = Math.round(ms / 1000);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function paintRuler() {
  const width = track.clientWidth;
  const duration = project.durationMs;
  if (width < 8 || duration <= 0) return;
  const pxPerMs = width / duration;
  const steps = [100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000];
  let major = steps[steps.length - 1];
  for (const step of steps) {
    if (step * pxPerMs >= 64) {
      major = step;
      break;
    }
  }
  const minor = major / 5;
  const fragment = document.createDocumentFragment();
  for (let ms = 0; ms <= duration + 0.01; ms += minor) {
    const at = Math.round(ms);
    if (at > duration) break;
    const majorTick = at % major === 0;
    const tick = document.createElement("div");
    tick.className = majorTick ? "tick major" : "tick";
    tick.style.left = `${(at / duration) * 100}%`;
    fragment.append(tick);
    if (!majorTick) continue;
    const label = document.createElement("div");
    label.className = "tick-label";
    if (at === 0) label.classList.add("is-start");
    else if (duration - at <= major * 0.45) label.classList.add("is-end");
    label.style.left = `${(at / duration) * 100}%`;
    label.textContent = formatRulerMark(at, major);
    fragment.append(label);
  }
  ruler.replaceChildren(fragment);
}

function paintCues() {
  for (const cue of project.cues) {
    const node = cueLayer.querySelector<HTMLElement>(`[data-id="${cue.id}"]`);
    const name = node?.querySelector<HTMLInputElement>(".cue-name");
    if (!node || !name) continue;
    node.style.left = `${(cue.timeMs / project.durationMs) * 100}%`;
    node.classList.toggle("is-selected", cue.id === cueId);
    node.classList.toggle("is-end", cue.timeMs > project.durationMs * 0.82);
    node.setAttribute("aria-label", cue.title);
    if (document.activeElement !== name) name.value = cue.title;
    name.readOnly = cue.id !== cueId;
  }
}

function paintPoints() {
  for (const point of project.breakpoints) {
    const node = pointLayer.querySelector<HTMLElement>(`[data-id="${point.id}"]`);
    if (!node) continue;
    node.style.left = `${(point.timeMs / project.durationMs) * 100}%`;
    node.classList.toggle("is-selected", point.id === breakpointId);
    node.setAttribute("aria-pressed", point.id === breakpointId ? "true" : "false");
    node.setAttribute("aria-label", `断点 ${formatTime(point.timeMs)}`);
  }
}

function secondsField(ms: number): string {
  return String(Math.round(ms) / 1000);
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
  if (panel !== "film") paintJobList();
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

function buildCues() {
  cueLayer.replaceChildren();
  for (const cue of project.cues) {
    const node = document.createElement("div");
    node.className = "cue";
    node.dataset.id = cue.id;
    node.role = "button";
    node.tabIndex = -1;
    const line = document.createElement("div");
    line.className = "cue-line";
    const name = document.createElement("input");
    name.className = "cue-name";
    name.type = "text";
    name.maxLength = MAX_CUE_TITLE;
    name.spellcheck = false;
    name.tabIndex = -1;
    name.value = cue.title;
    name.addEventListener("pointerdown", (event) => event.stopPropagation());
    name.addEventListener("input", () => {
      project = renameCue(project, cue.id, name.value);
      persist();
    });
    name.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") name.blur();
    });
    name.addEventListener("blur", () => {
      const current = project.cues.find((item) => item.id === cue.id);
      if (current && !name.value.trim()) name.value = current.title;
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "cue-x";
    remove.textContent = "×";
    remove.tabIndex = -1;
    remove.setAttribute("aria-label", "删除参考");
    remove.addEventListener("pointerdown", (event) => event.stopPropagation());
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteCue(cue.id);
    });
    node.append(line, name, remove);
    node.addEventListener("pointerdown", onCueDown);
    cueLayer.append(node);
  }
  builtCueKey = idKey(project.cues.map((cue) => cue.id));
}

function buildPoints() {
  pointLayer.replaceChildren();
  for (const point of project.breakpoints) {
    const node = document.createElement("div");
    node.className = "marker";
    node.dataset.id = point.id;
    node.role = "button";
    node.tabIndex = -1;
    node.addEventListener("pointerdown", onPointDown);
    pointLayer.append(node);
  }
  builtPointKey = idKey(project.breakpoints.map((point) => point.id));
}

function buildClips() {
  clipLayer.replaceChildren();
  for (const clip of project.clips) {
    const node = document.createElement("div");
    node.className = "range";
    node.dataset.id = clip.id;
    const start = document.createElement("div");
    start.className = "range-edge is-start";
    start.setAttribute("aria-label", "起点");
    start.addEventListener("pointerdown", (event) => onEdgeDown(event, clip.id, "start"));
    const body = document.createElement("div");
    body.className = "range-body";
    body.addEventListener("pointerdown", onClipDown);
    const end = document.createElement("div");
    end.className = "range-edge is-end";
    end.setAttribute("aria-label", "终点");
    end.addEventListener("pointerdown", (event) => onEdgeDown(event, clip.id, "end"));
    node.append(start, body, end);
    clipLayer.append(node);
  }
  builtClipKey = idKey(project.clips.map((clip) => clip.id));
}

function paintClips() {
  const duration = project.durationMs;
  for (const clip of project.clips) {
    const node = clipLayer.querySelector<HTMLElement>(`[data-id="${clip.id}"]`);
    if (!node) continue;
    node.style.left = `${(clip.startMs / duration) * 100}%`;
    node.style.width = `${((clip.endMs - clip.startMs) / duration) * 100}%`;
    node.classList.toggle("is-selected", clip.id === clipId);
    const label = `片段 ${formatTime(clip.startMs)}–${formatTime(clip.endMs)}`;
    node.setAttribute("aria-label", label);
    node.querySelector(".range-body")?.setAttribute("aria-label", label);
  }
}

function syncProject() {
  if (idKey(project.cues.map((cue) => cue.id)) !== builtCueKey) buildCues();
  if (idKey(project.breakpoints.map((point) => point.id)) !== builtPointKey) buildPoints();
  if (idKey(project.clips.map((clip) => clip.id)) !== builtClipKey) buildClips();
  if (document.activeElement !== durationInput) {
    durationInput.value = String(project.durationMs / 1000);
  }
  paintRuler();
  paintCues();
  paintPoints();
  paintClips();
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
  paintPoints();
  paintClips();
  paintInspector();
}

function showPoint() {
  panel = "point";
  clipId = null;
  looping = false;
  shownClipId = "";
  playing = false;
  lastTick = 0;
  paintPoints();
  paintClips();
  paintInspector();
  syncPlayhead();
}

function showClip() {
  panel = "clip";
  breakpointId = null;
  shownPointId = "";
  playing = false;
  lastTick = 0;
  paintPoints();
  paintClips();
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
  paintCues();
  paintPoints();
  paintClips();
  paintInspector();
  syncPlayhead();
}

function selectCue(id: string) {
  cueId = id;
  const cue = project.cues.find((item) => item.id === id);
  if (cue) playheadMs = cue.timeMs;
  playing = false;
  lastTick = 0;
  paintCues();
  syncPlayhead();
}

function timeFromClientX(clientX: number): number {
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  const ratio = (clientX - rect.left) / rect.width;
  return Math.round(Math.min(1, Math.max(0, ratio)) * project.durationMs);
}

function onPointDown(event: PointerEvent) {
  const marker = event.currentTarget as HTMLElement;
  const id = marker.dataset.id;
  if (!id) return;
  event.preventDefault();
  event.stopPropagation();
  const wasSelected = breakpointId === id;
  const originX = event.clientX;
  let dragged = false;
  selectBreakpoint(id);
  try {
    marker.setPointerCapture(event.pointerId);
  } catch {
    /* already released */
  }
  const move = (ev: PointerEvent) => {
    if (Math.abs(ev.clientX - originX) > 3) dragged = true;
    if (!dragged) return;
    project = moveBreakpoint(project, id, timeFromClientX(ev.clientX));
    const point = project.breakpoints.find((item) => item.id === id);
    if (point) playheadMs = point.timeMs;
    paintPoints();
    paintInspector();
    syncPlayhead();
  };
  const up = (ev: PointerEvent) => {
    marker.removeEventListener("pointermove", move);
    marker.removeEventListener("pointerup", up);
    marker.removeEventListener("pointercancel", up);
    if (!dragged && wasSelected) {
      showFilm();
      return;
    }
    if (!dragged) return;
    project = moveBreakpoint(project, id, timeFromClientX(ev.clientX));
    const point = project.breakpoints.find((item) => item.id === id);
    if (point) playheadMs = point.timeMs;
    persist();
    paintPoints();
    paintInspector();
    syncPlayhead();
  };
  marker.addEventListener("pointermove", move);
  marker.addEventListener("pointerup", up);
  marker.addEventListener("pointercancel", up);
}

function onCueDown(event: PointerEvent) {
  const node = event.currentTarget as HTMLElement;
  const id = node.dataset.id;
  if (!id) return;
  const target = event.target;
  if (target instanceof Element && target.closest(".cue-name, .cue-x")) return;
  event.preventDefault();
  event.stopPropagation();
  const wasSelected = cueId === id;
  const originX = event.clientX;
  let dragged = false;
  try {
    node.setPointerCapture(event.pointerId);
  } catch {
    /* already released */
  }
  const move = (ev: PointerEvent) => {
    if (Math.abs(ev.clientX - originX) > 3) dragged = true;
    if (!dragged) return;
    project = moveCue(project, id, timeFromClientX(ev.clientX));
    const cue = project.cues.find((item) => item.id === id);
    if (cue) playheadMs = cue.timeMs;
    cueId = id;
    paintCues();
    syncPlayhead();
  };
  const up = (ev: PointerEvent) => {
    node.removeEventListener("pointermove", move);
    node.removeEventListener("pointerup", up);
    node.removeEventListener("pointercancel", up);
    if (!dragged) {
      if (wasSelected) {
        cueId = null;
        paintCues();
        return;
      }
      selectCue(id);
      return;
    }
    project = moveCue(project, id, timeFromClientX(ev.clientX));
    const cue = project.cues.find((item) => item.id === id);
    if (cue) playheadMs = cue.timeMs;
    cueId = id;
    persist();
    paintCues();
    syncPlayhead();
  };
  node.addEventListener("pointermove", move);
  node.addEventListener("pointerup", up);
  node.addEventListener("pointercancel", up);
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
  paintCues();
  paintPoints();
  paintClips();
  paintInspector();
  syncPlayhead();
}

function onClipDown(event: PointerEvent) {
  const body = event.currentTarget as HTMLElement;
  const id = body.parentElement?.dataset.id;
  if (!id) return;
  event.preventDefault();
  event.stopPropagation();
  const wasSelected = clipId === id;
  focusClip(id, project.clips.find((clip) => clip.id === id)?.startMs ?? null);
  const up = () => {
    body.removeEventListener("pointerup", up);
    body.removeEventListener("pointercancel", up);
    if (wasSelected) showFilm();
  };
  body.addEventListener("pointerup", up);
  body.addEventListener("pointercancel", up);
}

function onEdgeDown(event: PointerEvent, id: string, edge: "start" | "end") {
  const handle = event.currentTarget as HTMLElement;
  event.preventDefault();
  event.stopPropagation();
  const clip = project.clips.find((item) => item.id === id);
  if (!clip) return;
  focusClip(id, edge === "start" ? clip.startMs : clip.endMs);
  try {
    handle.setPointerCapture(event.pointerId);
  } catch {
    /* already released */
  }
  const move = (ev: PointerEvent) => {
    project = moveClipEdge(project, id, edge, timeFromClientX(ev.clientX));
    const current = project.clips.find((item) => item.id === id);
    if (current) playheadMs = edge === "start" ? current.startMs : current.endMs;
    paintClips();
    paintInspector();
    syncPlayhead();
  };
  const up = (ev: PointerEvent) => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", up);
    handle.removeEventListener("pointercancel", up);
    project = moveClipEdge(project, id, edge, timeFromClientX(ev.clientX));
    const current = project.clips.find((item) => item.id === id);
    if (current) playheadMs = edge === "start" ? current.startMs : current.endMs;
    persist();
    paintClips();
    paintInspector();
    syncPlayhead();
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", up);
  handle.addEventListener("pointercancel", up);
}

function onRangeDraft(event: PointerEvent) {
  const originX = event.clientX;
  const origin = timeFromClientX(originX);
  let current = origin;
  let moved = false;
  try {
    track.setPointerCapture(event.pointerId);
  } catch {
    /* already released */
  }
  const paint = () => {
    const start = Math.min(origin, current);
    const end = Math.max(origin, current);
    rangeDraft.hidden = false;
    rangeDraft.style.left = `${(start / project.durationMs) * 100}%`;
    rangeDraft.style.width = `${((end - start) / project.durationMs) * 100}%`;
  };
  const move = (ev: PointerEvent) => {
    if (Math.abs(ev.clientX - originX) > 3) moved = true;
    current = timeFromClientX(ev.clientX);
    if (moved) paint();
  };
  const up = () => {
    track.removeEventListener("pointermove", move);
    track.removeEventListener("pointerup", up);
    track.removeEventListener("pointercancel", up);
    rangeDraft.hidden = true;
    if (!moved) {
      playheadMs = origin;
      syncPlayhead();
      return;
    }
    const start = Math.min(origin, current);
    const end = Math.max(origin, current);
    if (end - start < MIN_CLIP_MS) {
      setStatus("片段太短", "error");
      return;
    }
    applyAddClip(start, end);
  };
  track.addEventListener("pointermove", move);
  track.addEventListener("pointerup", up);
  track.addEventListener("pointercancel", up);
}

function onTrackPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest(".marker, .cue, .range")) return;
  if (target.closest(".lane")) {
    onRangeDraft(event);
    return;
  }
  const originX = event.clientX;
  let moved = false;
  try {
    track.setPointerCapture(event.pointerId);
  } catch {
    /* already released */
  }
  const apply = (clientX: number) => {
    playheadMs = timeFromClientX(clientX);
    syncPlayhead();
  };
  const move = (ev: PointerEvent) => {
    if (Math.abs(ev.clientX - originX) > 3) moved = true;
    if (moved) apply(ev.clientX);
  };
  const up = (ev: PointerEvent) => {
    track.removeEventListener("pointermove", move);
    track.removeEventListener("pointerup", up);
    track.removeEventListener("pointercancel", up);
    if (moved) apply(ev.clientX);
  };
  apply(event.clientX);
  track.addEventListener("pointermove", move);
  track.addEventListener("pointerup", up);
  track.addEventListener("pointercancel", up);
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
  if (pendingKind === "revise" || pendingKind === "revise-clip" || pendingKind === "queue") {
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
  if (pendingKind === "revise" || pendingKind === "revise-clip" || pendingKind === "queue") {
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

function activeRange(): { startMs: number; endMs: number } | null {
  const clip = selectedClip();
  return clip ? { startMs: clip.startMs, endMs: clip.endMs } : null;
}

function tick(now: number) {
  raf = 0;
  if (!playing) return;
  const range = activeRange();
  if (lastTick) playheadMs += now - lastTick;
  lastTick = now;
  if (range) {
    if (playheadMs >= range.endMs) {
      if (looping) playheadMs = range.startMs;
      else {
        playheadMs = range.endMs;
        playing = false;
      }
    } else if (playheadMs < range.startMs) {
      playheadMs = range.startMs;
    }
  } else if (playheadMs >= project.durationMs) {
    playheadMs = project.durationMs;
    playing = false;
  }
  syncPlayhead();
  if (playing) raf = requestAnimationFrame(tick);
}

function startPlaying() {
  const range = activeRange();
  if (range) {
    if (playheadMs < range.startMs || playheadMs >= range.endMs) playheadMs = range.startMs;
  } else if (playheadMs >= project.durationMs) {
    playheadMs = 0;
  }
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

function applyFilmResult(code: string, cues: CueDraft[] | null) {
  const prepared = finalizeModelCode(code);
  project = setCode(project, prepared);
  if (cues) project = replaceCues(project, cues);
  if (cueId && !project.cues.some((cue) => cue.id === cueId)) cueId = null;
  persist();
  syncProject();
}

async function onGenerate() {
  project = setPrompt(project, promptInput.value);
  persist();
  if (!project.prompt.trim()) {
    setStatus("需要 Prompt", "error");
    paintInspector();
    return;
  }
  if (pendingKind) return;
  if (hasApiKey === false) {
    setStatus(modelLabel ? "未配置 API" : "未配置模型", "error");
    openApiPop();
    return;
  }
  pendingKind = "create";
  const token = ++requestToken;
  startPendingWatch("整片生成中");
  paintInspector();
  try {
    const result = await requestFilm({
      mode: "create",
      prompt: project.prompt.trim(),
      durationMs: project.durationMs,
      skills: project.skills,
    });
    if (token !== requestToken) return;
    applyFilmResult(result.code, result.cues);
    setStatus(finishedStatus(result.mode, result.steps), "ok");
  } catch (error) {
    if (token !== requestToken) return;
    if (handleApiFailure(error)) return;
    setStatus(error instanceof Error ? error.message : "生成失败", "error");
  } finally {
    if (token === requestToken) {
      pendingKind = null;
      stopPendingWatch();
      paintInspector();
    }
  }
}

function flushSelectedPrompts() {
  if (breakpointId) project = setBreakpointPrompt(project, breakpointId, pointPrompt.value);
  if (clipId) project = setClipPrompt(project, clipId, clipPrompt.value);
}

function pruneSelectedJobs() {
  const alive = new Set(buildQueueJobs(project).map(jobKey));
  for (const key of [...selectedJobs]) {
    if (!alive.has(key)) selectedJobs.delete(key);
  }
}

function paintJobList() {
  pruneSelectedJobs();
  const jobs = buildQueueJobs(project);
  jobList.replaceChildren();
  for (const job of jobs) {
    const key = jobKey(job);
    const row = document.createElement("div");
    row.className = "job-row";
    row.setAttribute("role", "listitem");
    if ((job.kind === "point" && job.id === breakpointId) || (job.kind === "clip" && job.id === clipId)) {
      row.classList.add("is-selected");
    }
    if (key === runningJobKey) row.classList.add("is-running");

    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "job-check";
    check.checked = selectedJobs.has(key);
    check.disabled = job.prompt.trim().length === 0 || pendingKind !== null;
    check.title = job.prompt.trim() ? "加入一并发" : "需要 Prompt";
    check.addEventListener("click", (event) => event.stopPropagation());
    check.addEventListener("change", () => {
      if (check.checked) selectedJobs.add(key);
      else selectedJobs.delete(key);
      paintInspector();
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
      if (job.kind === "point") selectBreakpoint(job.id);
      else focusClip(job.id, job.startMs);
    });

    row.append(check, meta);
    jobList.append(row);
  }
}

function requireApiReady(): boolean {
  if (hasApiKey === false) {
    setStatus(modelLabel ? "未配置 API" : "未配置模型", "error");
    openApiPop();
    return false;
  }
  return true;
}

function handleApiFailure(error: unknown): boolean {
  if (error instanceof ApiError && error.errorCode === "cancelled") {
    setStatus("已取消", "info");
    return true;
  }
  if (error instanceof ApiError && error.errorCode === "missing_api_key") {
    hasApiKey = false;
    apiUnreachable = false;
    paintApiState();
    setStatus("未配置 API", "error");
    openApiPop();
    return true;
  }
  return false;
}

async function runPointJob(id: string): Promise<string> {
  const current = project.breakpoints.find((item) => item.id === id);
  if (!current || !current.prompt.trim()) throw new Error("需要 Prompt");
  const result = await requestFilm({
    mode: "revise",
    prompt: current.prompt.trim(),
    timeMs: current.timeMs,
    durationMs: project.durationMs,
    code: project.code,
    cues: project.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title })),
    skills: project.skills,
  });
  applyFilmResult(result.code, result.cues);
  return finishedStatus(result.mode, result.steps);
}

async function runClipJob(id: string): Promise<string> {
  const current = project.clips.find((item) => item.id === id);
  if (!current || !current.prompt.trim()) throw new Error("需要 Prompt");
  const result = await requestFilm({
    mode: "revise-clip",
    prompt: current.prompt.trim(),
    startMs: current.startMs,
    endMs: current.endMs,
    durationMs: project.durationMs,
    code: project.code,
    cues: project.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title })),
    skills: project.skills,
  });
  applyFilmResult(result.code, result.cues);
  return finishedStatus(result.mode, result.steps);
}

async function onRevise() {
  const id = breakpointId;
  const point = project.breakpoints.find((item) => item.id === id);
  if (!point) return;
  project = setBreakpointPrompt(project, point.id, pointPrompt.value);
  persist();
  const current = project.breakpoints.find((item) => item.id === point.id);
  if (!current || !current.prompt.trim()) {
    setStatus("需要 Prompt", "error");
    paintInspector();
    return;
  }
  if (pendingKind) return;
  if (!requireApiReady()) return;
  pendingKind = "revise";
  runningJobKey = `point:${current.id}`;
  const token = ++requestToken;
  startPendingWatch(`修改断点 ${formatTime(current.timeMs)}`);
  paintInspector();
  try {
    const message = await runPointJob(current.id);
    if (token !== requestToken) return;
    setStatus(message, "ok");
  } catch (error) {
    if (token !== requestToken) return;
    if (handleApiFailure(error)) return;
    setStatus(error instanceof Error ? error.message : "修改失败", "error");
  } finally {
    if (token === requestToken) {
      pendingKind = null;
      runningJobKey = "";
      stopPendingWatch();
      paintInspector();
    }
  }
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

async function onReviseClip() {
  const id = clipId;
  const clip = project.clips.find((item) => item.id === id);
  if (!clip) return;
  project = setClipPrompt(project, clip.id, clipPrompt.value);
  persist();
  const current = project.clips.find((item) => item.id === clip.id);
  if (!current || !current.prompt.trim()) {
    setStatus("需要 Prompt", "error");
    paintInspector();
    return;
  }
  if (pendingKind) return;
  if (!requireApiReady()) return;
  pendingKind = "revise-clip";
  runningJobKey = `clip:${current.id}`;
  const token = ++requestToken;
  startPendingWatch(`修改片段 ${formatTime(current.startMs)}–${formatTime(current.endMs)}`);
  paintInspector();
  try {
    const message = await runClipJob(current.id);
    if (token !== requestToken) return;
    setStatus(message, "ok");
  } catch (error) {
    if (token !== requestToken) return;
    if (handleApiFailure(error)) return;
    setStatus(error instanceof Error ? error.message : "修改失败", "error");
  } finally {
    if (token === requestToken) {
      pendingKind = null;
      runningJobKey = "";
      stopPendingWatch();
      paintInspector();
    }
  }
}

async function onRunQueue() {
  flushSelectedPrompts();
  persist();
  const jobs = selectedQueueJobs(buildQueueJobs(project), selectedJobs);
  if (!jobs.length) {
    setStatus("请勾选有 Prompt 的断点或片段", "error");
    paintInspector();
    return;
  }
  if (pendingKind) return;
  if (!requireApiReady()) return;
  pendingKind = "queue";
  const token = ++requestToken;
  let done = 0;
  paintInspector();
  try {
    for (const job of jobs) {
      if (token !== requestToken) return;
      runningJobKey = jobKey(job);
      const label = jobLabel(job, formatTime);
      startPendingWatch(`队列 ${done + 1}/${jobs.length}：${label}`);
      paintInspector();
      try {
        if (job.kind === "point") await runPointJob(job.id);
        else await runClipJob(job.id);
      } catch (error) {
        if (token !== requestToken) return;
        if (handleApiFailure(error)) return;
        stopPendingWatch();
        if (job.kind === "point") selectBreakpoint(job.id);
        else focusClip(job.id, job.startMs);
        setStatus(`停在 ${label}：${error instanceof Error ? error.message : "修改失败"}`, "error");
        return;
      }
      done += 1;
      selectedJobs.delete(jobKey(job));
    }
    if (token !== requestToken) return;
    stopPendingWatch();
    setStatus(done === 1 ? "一并发完成" : `一并发完成（${done}）`, "ok");
  } finally {
    if (token === requestToken) {
      pendingKind = null;
      runningJobKey = "";
      stopPendingWatch();
      paintInspector();
    }
  }
}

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
track.addEventListener("pointerdown", onTrackPointerDown);
track.addEventListener("dblclick", (event) => {
  const target = event.target;
  if (target instanceof Element && target.closest(".marker, .cue, .range")) return;
  applyAdd(timeFromClientX(event.clientX));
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
  if (pendingKind === "revise-clip" || pendingKind === "queue") {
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
  if (pendingKind) {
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
        workspacePath = null;
        workspaceName = null;
        workspaceRelDir = "";
        paintWorkspaceChip();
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

function setWorkspaceNote(message: string, tone: "info" | "ok" | "error" | "" = "") {
  workspaceNote.textContent = message;
  if (tone) workspaceNote.dataset.tone = tone;
  else delete workspaceNote.dataset.tone;
}

function parentWorkspaceDir(dir: string): string {
  const parts = dir.split('/').filter(Boolean);
  parts.pop();
  return parts.join('/');
}



function activePromptField(): HTMLTextAreaElement {
  if (panel === "point") return pointPrompt;
  if (panel === "clip") return clipPrompt;
  return promptInput;
}

function insertWorkspacePathIntoPrompt(relativePath: string) {
  const field = activePromptField();
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  const before = field.value.slice(0, start);
  const after = field.value.slice(end);
  const snippet = relativePath;
  field.value = `${before}${snippet}${after}`;
  const caret = start + snippet.length;
  field.focus();
  field.setSelectionRange(caret, caret);
  field.dispatchEvent(new Event("input", { bubbles: true }));
  setWorkspaceNote(`已插入到 Prompt：${snippet}`, "ok");
}

function workspaceKindLabel(entry: WorkspaceEntry): string {
  if (entry.kind === "dir") return "目录";
  const kind = entry.fileKind || "文件";
  if (entry.name === "film.html") return "成片";
  if (entry.name === "project.json") return "项目";
  if (kind === "image") return "图片";
  if (kind === "json") return "JSON";
  if (kind === "text") return "文本";
  return kind;
}

async function openExportedFilm() {
  if (!desktop || !workspacePath) {
    setWorkspaceNote("先打开工作区并导出成片", "error");
    return;
  }
  try {
    const opened = await openWorkspaceFile("film.html");
    setWorkspaceNote(`已打开成片：${opened}`, "ok");
    void refreshWorkspaceBrowser();
  } catch (error) {
    setWorkspaceNote(error instanceof Error ? error.message : "无法打开成片", "error");
  }
}

async function peekWorkspaceFile(entry: WorkspaceEntry) {
  try {
    if (entry.name === "film.html" || entry.path === "film.html") {
      try {
        const opened = await openWorkspaceFile(entry.path);
        setWorkspaceNote(`已打开成片：${opened}`, "ok");
        return;
      } catch (error) {
        setWorkspaceNote(
          `${entry.path}（${formatByteSize(entry.sizeBytes) || "成片"}）\n${error instanceof Error ? error.message : "无法打开"}；路径：${workspacePath ? `${workspacePath}/${entry.path}` : entry.path}`,
          "error",
        );
        return;
      }
    }
    const file = await readWorkspaceFile(entry.path);
    void navigator.clipboard.writeText(entry.path).catch(() => undefined);
    const size = formatByteSize(file.sizeBytes ?? entry.sizeBytes);
    if (typeof file.text === "string") {
      const raw = file.text.replace(/\r\n/g, "\n");
      const lines = raw.split("\n").slice(0, 8).join("\n");
      const clipped = lines.length > 480 ? `${lines.slice(0, 480)}…` : lines;
      const more = raw.length > clipped.length ? "\n…" : "";
      const meta = [file.kind, size].filter(Boolean).join(" · ");
      setWorkspaceNote(`${entry.path}（${meta}）\n${clipped}${more}`, "info");
      return;
    }
    if (file.base64) {
      const dims =
        typeof file.width === "number" && typeof file.height === "number" && file.width > 0 && file.height > 0
          ? `${file.width}×${file.height}`
          : "";
      const meta = [file.mime || file.kind, dims, size || undefined].filter(Boolean).join(" · ");
      setWorkspaceNote(`${entry.path}（${meta}，路径已复制）`, "ok");
      return;
    }
    setWorkspaceNote(`${entry.path}${size ? `（${size}）` : ""}（已复制路径）`, "ok");
  } catch (error) {
    setWorkspaceNote(error instanceof Error ? error.message : "无法读取", "error");
  }
}

function paintWorkspaceEntries(entries: WorkspaceEntry[]) {
  workspaceFiles.replaceChildren();
  let hasFilm = false;
  for (const entry of entries) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "workspace-file";
    row.setAttribute("role", "listitem");
    if (entry.name === "film.html") {
      row.classList.add("is-film");
      hasFilm = true;
    }
    const kind = document.createElement("span");
    kind.className = "workspace-file-kind";
    kind.textContent = workspaceKindLabel(entry);
    const name = document.createElement("span");
    name.className = "workspace-file-name";
    name.textContent = entry.name;
    const meta = document.createElement("span");
    meta.className = "workspace-file-meta";
    meta.textContent = entry.kind === "dir" ? "" : formatByteSize(entry.sizeBytes);
    row.title =
      entry.path === "film.html"
        ? "点击打开成片；Shift+点击插入路径到 Prompt"
        : `${entry.path}
Shift+点击插入路径到 Prompt`;
    row.append(kind, name, meta);
    row.addEventListener("click", (event) => {
      if (entry.kind === "dir") {
        workspaceRelDir = entry.path;
        void refreshWorkspaceBrowser();
        return;
      }
      if (event.shiftKey) {
        insertWorkspacePathIntoPrompt(entry.path);
        void navigator.clipboard.writeText(entry.path).catch(() => undefined);
        return;
      }
      void peekWorkspaceFile(entry);
    });
    workspaceFiles.append(row);
  }
  workspaceOpenFilm.hidden = !hasFilm || workspaceRelDir.length > 0;
}

async function paintRecentWorkspaces() {
  if (!desktop) {
    recentWorkspacesEl.hidden = true;
    recentWorkspacesEl.replaceChildren();
    return;
  }
  let rows: RecentWorkspace[] = [];
  try {
    rows = await listRecentWorkspaces();
  } catch {
    rows = [];
  }
  recentWorkspacesEl.replaceChildren();
  if (rows.length === 0) {
    recentWorkspacesEl.hidden = true;
    return;
  }
  recentWorkspacesEl.hidden = false;
  for (const row of rows) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "recent-workspace";
    button.textContent = row.name;
    button.title = row.path;
    button.addEventListener("click", () => {
      void onOpenRecentWorkspace(row.path);
    });
    recentWorkspacesEl.append(button);
  }
}

async function onOpenRecentWorkspace(path: string) {
  if (!desktop || openButton.disabled) return;
  await flushDesktopSave();
  try {
    const opened = await openRecentWorkspace(path);
    adoptProject(opened.project);
    workspacePath = opened.path;
    workspaceName = opened.name;
    workspaceRelDir = "";
    paintWorkspaceChip();
    await flushDesktopSave();
    await refreshWorkspaceBrowser();
    setStatus(`已打开工作区：${opened.path}`, "ok");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法打开最近工作区", "error");
    void paintRecentWorkspaces();
  }
}

async function refreshWorkspaceBrowser() {

  if (!desktop) {
    workspaceSettings.hidden = true;
    return;
  }
  workspaceSettings.hidden = false;
  void paintRecentWorkspaces();
  if (!workspacePath) {
    workspacePathEl.textContent = "未打开工作区";
    workspaceRelDir = "";
    workspaceUp.hidden = true;
    workspaceImport.hidden = true;
    workspaceOpenFolder.hidden = true;
    workspaceOpenFilm.hidden = true;
    workspaceFiles.replaceChildren();
    setWorkspaceNote("打开工作区后可浏览本地文件；也可把文件拖进列表导入", "info");
    return;
  }
  workspaceImport.hidden = false;
  workspaceOpenFolder.hidden = false;
  const suffix = workspaceRelDir ? ` / ${workspaceRelDir}` : "";
  workspacePathEl.textContent = `${workspacePath}${suffix}`;
  workspaceUp.hidden = workspaceRelDir.length === 0;
  try {
    const entries = await listWorkspaceFiles(workspaceRelDir);
    paintWorkspaceEntries(entries);
    setWorkspaceNote(
      entries.length
        ? "显示类型与大小；点击 film.html 可打开成片，图片会尽量显示尺寸"
        : "",
      entries.length ? "info" : "",
    );
  } catch (error) {
    workspaceFiles.replaceChildren();
    setWorkspaceNote(error instanceof Error ? error.message : "无法读取", "error");
  }
}

function paintWorkspaceChip() {
  if (!desktop) {
    workspaceChip.hidden = true;
    return;
  }
  if (!workspacePath) {
    workspaceChip.hidden = true;
    workspaceChip.textContent = "";
    workspaceChip.title = "";
    return;
  }
  const label = workspaceName || workspacePath.split(/[/\\]/).filter(Boolean).pop() || "工作区";
  workspaceChip.hidden = false;
  workspaceChip.textContent = label;
  workspaceChip.title = `${workspacePath}
点击复制路径`;
}

async function refreshWorkspacePath() {
  if (!desktop) {
    workspacePath = null;
    workspaceName = null;
    workspaceRelDir = "";
    paintWorkspaceChip();
    return;
  }
  const info = await getWorkspaceInfo();
  workspacePath = info.path;
  workspaceName = info.name;
  if (!workspacePath) {
    workspaceName = null;
    workspaceRelDir = "";
  }
  paintWorkspaceChip();
}

async function onOpenProject() {
  if (!desktop || openButton.disabled) return;
  await flushDesktopSave();
  try {
    const opened = await openDesktopFile();
    if (!opened) return;
    adoptProject(opened);
    await flushDesktopSave();
    await refreshWorkspacePath();
    await refreshWorkspaceBrowser();
    setStatus(workspacePath ? `已打开工作区：${workspacePath}` : "已打开", "ok");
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
      await refreshWorkspacePath();
      setStatus(workspacePath ? `已保存：${workspacePath}` : "已保存", "ok");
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
      workspaceRelDir = "";
      await refreshWorkspacePath();
      await refreshWorkspaceBrowser();
      setStatus(`已导出成片：${path}`, "ok");
      setWorkspaceNote(`已导出：${path}\n设置里可点「打开成片」或点击 film.html`, "ok");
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
workspaceRefresh.addEventListener("click", () => {
  void refreshWorkspaceBrowser();
});
workspaceUp.addEventListener("click", () => {
  workspaceRelDir = parentWorkspaceDir(workspaceRelDir);
  void refreshWorkspaceBrowser();
});
workspaceImport.addEventListener("click", () => {
  void (async () => {
    try {
      const imported = await importWorkspaceFile();
      if (!imported) return;
      workspaceRelDir = "";
      await refreshWorkspaceBrowser();
      setWorkspaceNote(`已导入：${imported.path}（${formatByteSize(imported.sizeBytes) || "文件"}）`, "ok");
      void navigator.clipboard.writeText(imported.path).catch(() => undefined);
    } catch (error) {
      setWorkspaceNote(error instanceof Error ? error.message : "无法导入", "error");
    }
  })();
});

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("无法读取拖入的文件"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

async function importDroppedFiles(fileList: FileList | File[]) {
  const files = [...fileList];
  if (files.length === 0) return;
  const importedNames: string[] = [];
  for (const file of files) {
    if (file.size > 4 * 1024 * 1024) {
      throw new Error(`${file.name} 太大（上限 4MB）`);
    }
    const base64 = await readFileAsBase64(file);
    const imported = await importWorkspaceBytes(file.name || "imported.bin", base64);
    importedNames.push(imported.path);
  }
  workspaceRelDir = "";
  await refreshWorkspaceBrowser();
  const summary = importedNames.join("、");
  setWorkspaceNote(`已导入：${summary}`, "ok");
  if (importedNames[0]) {
    void navigator.clipboard.writeText(importedNames[0]).catch(() => undefined);
  }
}

workspaceFiles.addEventListener("dragover", (event) => {
  if (!desktop || !workspacePath) return;
  event.preventDefault();
  workspaceFiles.dataset.drop = "1";
});
workspaceFiles.addEventListener("dragleave", () => {
  delete workspaceFiles.dataset.drop;
});
workspaceFiles.addEventListener("drop", (event) => {
  if (!desktop || !workspacePath) return;
  event.preventDefault();
  delete workspaceFiles.dataset.drop;
  const files = event.dataTransfer?.files;
  if (!files || files.length === 0) return;
  void (async () => {
    try {
      await importDroppedFiles(files);
    } catch (error) {
      setWorkspaceNote(error instanceof Error ? error.message : "无法导入", "error");
    }
  })();
});
workspaceOpenFolder.addEventListener("click", () => {
  void (async () => {
    try {
      const opened = await openWorkspaceRoot();
      setWorkspaceNote(`已打开文件夹：${opened}`, "ok");
    } catch (error) {
      setWorkspaceNote(error instanceof Error ? error.message : "无法打开工作区", "error");
    }
  })();
});
workspaceOpenFilm.addEventListener("click", () => {
  void openExportedFilm();
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    const settingsOpen = !document.getElementById("settings-layer")?.hasAttribute("hidden");
    closeApiPop();
    if (settingsOpen) return;
    if (pendingKind) {
      cancelPendingWork();
      return;
    }
    if (breakpointId || clipId || cueId || panel !== "film") {
      cueId = null;
      showFilm();
      paintCues();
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
  paintRuler();
}).observe(stageView);
new ResizeObserver(paintRuler).observe(track);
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
          workspacePath = restored.path;
          workspaceName = restored.name;
          paintWorkspaceChip();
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
    await refreshWorkspacePath();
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
  void onGenerate();
});
reviseButton.addEventListener("click", () => {
  if (panel === "clip") void onReviseClip();
  else void onRevise();
});
runQueueButton.addEventListener("click", () => {
  void onRunQueue();
});
cancelRunButton.addEventListener("click", () => {
  cancelPendingWork();
});
workspaceChip.addEventListener("click", () => {
  const path = workspacePath;
  if (!path) return;
  void navigator.clipboard.writeText(path).then(
    () => setStatus(`已复制工作区路径：${path}`, "ok"),
    () => setStatus(path, "info"),
  );
});
jobSelectReady.addEventListener("click", () => {
  for (const job of buildQueueJobs(project)) {
    if (job.prompt.trim()) selectedJobs.add(jobKey(job));
  }
  paintInspector();
});
