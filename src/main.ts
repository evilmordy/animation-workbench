import { ApiError, clearApiKey, fetchStatus, requestFilm, saveApiKey } from "./api";
import { finalizeModelCode } from "./code";
import { MAX_CUE_TITLE, MAX_PROMPT_CHARS, STAGE_WIDTH } from "./constants";
import { finishedStatus, MISSING_API_KEY_MESSAGE } from "./messages";
import {
  addBreakpoint,
  createDefaultProject,
  moveBreakpoint,
  moveCue,
  removeBreakpoint,
  removeCue,
  renameCue,
  replaceCues,
  setBreakpointPrompt,
  setCode,
  setDuration,
  setPrompt,
} from "./model";
import {
  clearDesktopProject,
  clearStoredProject,
  loadDesktopProject,
  loadProject,
  openDesktopFile,
  saveDesktopFile,
  saveDesktopProject,
  saveProject,
} from "./storage";
import { isDesktop } from "./tauri";
import { formatTime } from "./time";
import type { CueDraft, HostToPreview, PreviewToHost, Project } from "./types";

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
const promptInput = byId<HTMLTextAreaElement>("prompt");
const pointPrompt = byId<HTMLTextAreaElement>("point-prompt");
const pointTime = byId<HTMLSpanElement>("point-time");
const generateButton = byId<HTMLButtonElement>("generate");
const reviseButton = byId<HTMLButtonElement>("revise");
const showFilmButton = byId<HTMLButtonElement>("show-film");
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
const playhead = byId<HTMLDivElement>("playhead");
const addButton = byId<HTMLButtonElement>("add-breakpoint");
const deleteButton = byId<HTMLButtonElement>("delete-breakpoint");
const durationInput = byId<HTMLInputElement>("duration");
const resetButton = byId<HTMLButtonElement>("reset");
const statusEl = byId<HTMLParagraphElement>("status");
const apiSlot = byId<HTMLDivElement>("api-slot");
const apiChip = byId<HTMLButtonElement>("api-chip");
const apiLabel = byId<HTMLSpanElement>("api-chip-label");
const apiPop = byId<HTMLDivElement>("api-pop");
const apiPopText = byId<HTMLParagraphElement>("api-pop-text");
const apiKeyForm = byId<HTMLFormElement>("api-key-form");
const apiKeyInput = byId<HTMLInputElement>("api-key-input");
const apiKeyClear = byId<HTMLButtonElement>("api-key-clear");
const fileSlot = byId<HTMLDivElement>("file-slot");
const openButton = byId<HTMLButtonElement>("open-project");
const saveButton = byId<HTMLButtonElement>("save-project");
const saveAsButton = byId<HTMLButtonElement>("save-project-as");

const desktop = isDesktop();
let desktopReady = !desktop;
let project: Project = desktop ? createDefaultProject() : loadProject();
let breakpointId: string | null = null;
let cueId: string | null = null;
let playheadMs = 0;
let playing = false;
let pendingKind: "create" | "revise" | null = null;
let requestToken = 0;
let hasApiKey: boolean | null = null;
let apiUnreachable = false;
let holdApiPop = false;
let builtCueKey = "";
let builtPointKey = "";
let shownPointId = "";
let filmPromptReady = false;
let revision = 0;
let lastFilm = "";
let raf = 0;
let lastTick = 0;

function setStatus(message: string, tone: "info" | "ok" | "error") {
  statusEl.textContent = surfaceMessage(message);
  statusEl.dataset.tone = tone;
}

function closeApiPop() {
  apiPop.hidden = true;
  apiChip.setAttribute("aria-expanded", "false");
}

function setApiNote(text: string) {
  apiPopText.textContent = text;
  apiPopText.hidden = text.length === 0;
}

function openApiPop() {
  if (apiChip.hidden) return;
  if (!desktop && !apiPopText.textContent) return;
  apiPop.hidden = false;
  apiChip.setAttribute("aria-expanded", "true");
  holdApiPop = true;
  queueMicrotask(() => {
    holdApiPop = false;
  });
  if (desktop) apiKeyInput.focus();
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
  breakpointId = null;
  cueId = null;
  shownPointId = "";
  filmPromptReady = false;
  playheadMs = 0;
  playing = false;
  pendingKind = null;
  requestToken += 1;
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
  target.postMessage(message, window.location.origin);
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

function paintInspector() {
  const point = project.breakpoints.find((item) => item.id === breakpointId) ?? null;
  if (!point) breakpointId = null;
  if (cueId && !project.cues.some((cue) => cue.id === cueId)) cueId = null;
  filmPanel.hidden = breakpointId !== null;
  pointPanel.hidden = breakpointId === null;
  generateButton.hidden = breakpointId !== null;
  reviseButton.hidden = breakpointId === null;
  deleteButton.hidden = breakpointId === null;
  if (!filmPromptReady) {
    promptInput.value = project.prompt;
    filmPromptReady = true;
  }
  if (point && shownPointId !== point.id) {
    pointPrompt.value = point.prompt;
    shownPointId = point.id;
  }
  if (!point) shownPointId = "";
  pointTime.textContent = point ? formatTime(point.timeMs) : "";
  const pending = pendingKind !== null;
  generateButton.disabled = pending || project.prompt.trim().length === 0;
  generateButton.textContent = pendingKind === "create" ? "生成中" : project.code.trim() ? "重新生成" : "生成";
  reviseButton.disabled = pending || !point || point.prompt.trim().length === 0;
  reviseButton.textContent = pendingKind === "revise" ? "修改中" : "修改";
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

function syncProject() {
  if (idKey(project.cues.map((cue) => cue.id)) !== builtCueKey) buildCues();
  if (idKey(project.breakpoints.map((point) => point.id)) !== builtPointKey) buildPoints();
  if (document.activeElement !== durationInput) {
    durationInput.value = String(project.durationMs / 1000);
  }
  paintRuler();
  paintCues();
  paintPoints();
  paintInspector();
  sendFilm();
  syncPlayhead();
}

function selectBreakpoint(id: string) {
  breakpointId = id;
  cueId = null;
  const point = project.breakpoints.find((item) => item.id === id);
  if (point) playheadMs = point.timeMs;
  playing = false;
  lastTick = 0;
  paintCues();
  paintPoints();
  paintInspector();
  syncPlayhead();
}

function showFilm() {
  breakpointId = null;
  shownPointId = "";
  paintPoints();
  paintInspector();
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

function onTrackPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest(".marker, .cue")) return;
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
  breakpointId = result.id;
  cueId = null;
  const point = project.breakpoints.find((item) => item.id === result.id);
  if (point) playheadMs = point.timeMs;
  playing = false;
  lastTick = 0;
  persist();
  syncProject();
  pointPrompt.focus();
}

function deleteBreakpoint(id: string) {
  const result = removeBreakpoint(project, id);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  project = result.project;
  if (breakpointId === id) showFilm();
  persist();
  syncProject();
}

function deleteCue(id: string) {
  project = removeCue(project, id);
  if (cueId === id) cueId = null;
  persist();
  syncProject();
}

function tick(now: number) {
  raf = 0;
  if (!playing) return;
  if (lastTick) playheadMs = Math.min(project.durationMs, playheadMs + (now - lastTick));
  lastTick = now;
  if (playheadMs >= project.durationMs) {
    playheadMs = project.durationMs;
    playing = false;
  }
  syncPlayhead();
  if (playing) raf = requestAnimationFrame(tick);
}

function startPlaying() {
  if (playheadMs >= project.durationMs) playheadMs = 0;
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
    setStatus("未配置 API", "error");
    openApiPop();
    return;
  }
  pendingKind = "create";
  const token = ++requestToken;
  setStatus("生成中", "info");
  paintInspector();
  try {
    const result = await requestFilm({
      mode: "create",
      prompt: project.prompt.trim(),
      durationMs: project.durationMs,
    });
    if (token !== requestToken) return;
    applyFilmResult(result.code, result.cues);
    setStatus(finishedStatus(result.mode, result.steps), "ok");
  } catch (error) {
    if (token !== requestToken) return;
    if (error instanceof ApiError && error.errorCode === "missing_api_key") {
      hasApiKey = false;
      apiUnreachable = false;
      paintApiState();
      setStatus("未配置 API", "error");
      openApiPop();
      return;
    }
    setStatus(error instanceof Error ? error.message : "生成失败", "error");
  } finally {
    if (token === requestToken) {
      pendingKind = null;
      paintInspector();
    }
  }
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
  if (hasApiKey === false) {
    setStatus("未配置 API", "error");
    openApiPop();
    return;
  }
  pendingKind = "revise";
  const token = ++requestToken;
  setStatus("修改中", "info");
  paintInspector();
  try {
    const result = await requestFilm({
      mode: "revise",
      prompt: current.prompt.trim(),
      timeMs: current.timeMs,
      durationMs: project.durationMs,
      code: project.code,
      cues: project.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title })),
    });
    if (token !== requestToken) return;
    applyFilmResult(result.code, result.cues);
    setStatus(finishedStatus(result.mode, result.steps), "ok");
  } catch (error) {
    if (token !== requestToken) return;
    if (error instanceof ApiError && error.errorCode === "missing_api_key") {
      hasApiKey = false;
      apiUnreachable = false;
      paintApiState();
      setStatus("未配置 API", "error");
      openApiPop();
      return;
    }
    setStatus(error instanceof Error ? error.message : "修改失败", "error");
  } finally {
    if (token === requestToken) {
      pendingKind = null;
      paintInspector();
    }
  }
}

function paintApiState() {
  apiKeyForm.hidden = !desktop;
  apiPop.classList.toggle("has-form", desktop);
  if (hasApiKey === false) {
    apiChip.hidden = false;
    apiChip.classList.remove("is-ready");
    apiLabel.textContent = "未配置 API";
    setApiNote(desktop ? "" : "未配置 API 密钥，暂不可生成。");
    return;
  }
  if (apiUnreachable) {
    apiChip.hidden = false;
    apiChip.classList.remove("is-ready");
    apiLabel.textContent = "无法检查";
    setApiNote("稍后再试。");
    return;
  }
  if (desktop && hasApiKey) {
    apiChip.hidden = false;
    apiChip.classList.add("is-ready");
    apiLabel.textContent = "已配置 API";
    setApiNote("");
    return;
  }
  apiChip.hidden = true;
  apiChip.classList.remove("is-ready");
  setApiNote("");
  closeApiPop();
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
deleteButton.addEventListener("click", () => {
  if (breakpointId) deleteBreakpoint(breakpointId);
});
showFilmButton.addEventListener("click", showFilm);
track.addEventListener("pointerdown", onTrackPointerDown);
track.addEventListener("dblclick", (event) => {
  const target = event.target;
  if (target instanceof Element && target.closest(".marker, .cue")) return;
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

durationInput.addEventListener("change", () => {
  const result = setDuration(project, Number(durationInput.value) * 1000);
  if (!result.ok) {
    durationInput.value = String(project.durationMs / 1000);
    setStatus(result.message, "error");
    return;
  }
  project = result.project;
  if (playheadMs > project.durationMs) playheadMs = project.durationMs;
  persist();
  syncProject();
});

resetButton.addEventListener("click", () => {
  if (!window.confirm("确定清空本地项目吗？代码、断点和参考分割都会删掉。")) return;
  void (async () => {
    if (desktop) {
      window.clearTimeout(desktopTimer);
      desktopTimer = 0;
      try {
        await desktopChain;
        await clearDesktopProject();
      } catch {
        setStatus("无法保存", "error");
        return;
      }
      adoptProject(createDefaultProject());
      return;
    }
    clearStoredProject();
    adoptProject(loadProject());
  })();
});

async function onOpenProject() {
  if (!desktop || openButton.disabled) return;
  await flushDesktopSave();
  try {
    const opened = await openDesktopFile();
    if (!opened) return;
    adoptProject(opened);
    await flushDesktopSave();
    setStatus("已打开", "ok");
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
    if (saved) setStatus("已保存", "ok");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法保存", "error");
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

apiKeyForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!desktop) return;
  const key = apiKeyInput.value.trim();
  if (!key) {
    setApiNote("需要密钥");
    return;
  }
  void saveApiKey(key)
    .then((status) => {
      apiKeyInput.value = "";
      hasApiKey = status.hasApiKey;
      apiUnreachable = false;
      paintApiState();
      closeApiPop();
    })
    .catch((error: unknown) => {
      setApiNote(error instanceof Error ? error.message : "钥匙串不可用");
    });
});

apiKeyClear.addEventListener("click", () => {
  if (!desktop) return;
  if (!window.confirm("清除已保存的密钥？")) return;
  void clearApiKey()
    .then((status) => {
      apiKeyInput.value = "";
      hasApiKey = status.hasApiKey;
      apiUnreachable = false;
      paintApiState();
      if (status.hasApiKey) setApiNote("环境变量仍可用");
      else closeApiPop();
    })
    .catch((error: unknown) => {
      setApiNote(error instanceof Error ? error.message : "钥匙串不可用");
    });
});

apiChip.addEventListener("click", (event) => {
  event.stopPropagation();
  if (apiPop.hidden) openApiPop();
  else closeApiPop();
});

document.addEventListener("click", (event) => {
  if (holdApiPop) return;
  if (event.target instanceof Node && apiSlot.contains(event.target)) return;
  closeApiPop();
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeApiPop();
    if (breakpointId || cueId) {
      breakpointId = null;
      cueId = null;
      shownPointId = "";
      paintCues();
      paintPoints();
      paintInspector();
    }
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
    if (breakpointId) deleteBreakpoint(breakpointId);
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
  if (event.origin !== window.location.origin || event.source !== iframe.contentWindow) return;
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
}

async function refreshKeyStatus() {
  try {
    const status = await fetchStatus();
    hasApiKey = status.hasApiKey;
    apiUnreachable = false;
    paintApiState();
  } catch {
    apiUnreachable = hasApiKey === null;
    paintApiState();
  }
}

fitFrame();
if (desktop) {
  fileSlot.hidden = false;
  void (async () => {
    try {
      const loaded = await loadDesktopProject();
      project = loaded.project;
      if (loaded.corrupt) setStatus("无法读取", "error");
    } catch {
      setStatus("无法读取", "error");
    } finally {
      desktopReady = true;
      enableFileButtons();
    }
    syncProject();
    await refreshKeyStatus();
  })();
} else {
  syncProject();
  void refreshKeyStatus();
}

generateButton.addEventListener("click", () => {
  void onGenerate();
});
reviseButton.addEventListener("click", () => {
  void onRevise();
});
