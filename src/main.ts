import { ApiError, fetchStatus, requestSegment } from "./api";
import { finalizeModelCode } from "./code";
import { MAX_PROMPT_CHARS, STAGE_WIDTH } from "./constants";
import { MISSING_API_KEY_MESSAGE } from "./messages";
import {
  addBreakpoint,
  moveBreakpoint,
  removeBreakpoint,
  segmentSpans,
  setDuration,
  setPrompt,
  setSegmentCode,
} from "./model";
import { clearStoredProject, loadProject, saveProject } from "./storage";
import { formatTime } from "./time";
import type { HostToPreview, PreviewToHost, Project } from "./types";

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

const frame = byId<HTMLDivElement>("frame");
const stageViewParent = frame.parentElement;
if (!stageViewParent) throw new Error("页面缺少预览区域");
const stageView: HTMLElement = stageViewParent;
const iframe = byId<HTMLIFrameElement>("preview");
const promptInput = byId<HTMLTextAreaElement>("prompt");
const segmentTitle = byId<HTMLSpanElement>("segment-title");
const meta = byId<HTMLSpanElement>("segment-meta");
const codeView = byId<HTMLPreElement>("code-view");
const generateButton = byId<HTMLButtonElement>("generate");
const playButton = byId<HTMLButtonElement>("play");
const playIcon = playButton.querySelector<Element>(".icon-play");
const pauseIcon = playButton.querySelector<Element>(".icon-pause");
const nowEl = byId<HTMLSpanElement>("now");
const totalEl = byId<HTMLSpanElement>("total");
const monitorTime = byId<HTMLSpanElement>("monitor-time");
const seekInput = byId<HTMLInputElement>("seek");
const track = byId<HTMLDivElement>("track");
const ruler = byId<HTMLDivElement>("ruler");
const spanLayer = byId<HTMLDivElement>("spans");
const markerLayer = byId<HTMLDivElement>("markers");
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

let project: Project = loadProject();
let selectedId = project.segments[0].id;
let playheadMs = 0;
let playing = false;
let pendingId: string | null = null;
let requestToken = 0;
let hasApiKey: boolean | null = null;
let apiUnreachable = false;
let holdApiPop = false;
let builtIds = "";
let shownId = "";
let revision = 0;
let lastPreview = "";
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

function openApiPop() {
  if (apiChip.hidden || !apiPop.textContent) return;
  apiPop.hidden = false;
  apiChip.setAttribute("aria-expanded", "true");
  holdApiPop = true;
  queueMicrotask(() => {
    holdApiPop = false;
  });
}

function persist() {
  try {
    saveProject(project);
  } catch {
    setStatus("无法保存", "error");
  }
}

function selectedSpan() {
  return segmentSpans(project).find((span) => span.id === selectedId) ?? segmentSpans(project)[0];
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

function currentSegments() {
  return segmentSpans(project).map((span) => ({
    id: span.id,
    startMs: span.startMs,
    endMs: span.endMs,
    code: span.code,
  }));
}

function sendSegments(force = false) {
  const segments = currentSegments();
  const payload = JSON.stringify(segments);
  if (!force && payload === lastPreview) return;
  const nextRevision = revision + 1;
  const sent = post({ type: "segments", revision: nextRevision, timeMs: playheadMs, segments });
  if (!sent) return;
  revision = nextRevision;
  lastPreview = payload;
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

function paintTrack() {
  const spans = segmentSpans(project);
  spans.forEach((span, index) => {
    const left = (span.startMs / project.durationMs) * 100;
    const width = ((span.endMs - span.startMs) / project.durationMs) * 100;
    const block = spanLayer.children[index] as HTMLElement | undefined;
    const marker = markerLayer.children[index] as HTMLElement | undefined;
    if (!block || !marker) return;
    block.style.left = `${left}%`;
    block.style.width = `${width}%`;
    block.classList.toggle("is-selected", span.id === selectedId);
    block.classList.toggle("has-code", span.code.trim().length > 0);
    block.setAttribute("aria-pressed", span.id === selectedId ? "true" : "false");
    block.setAttribute(
      "aria-label",
      `段 ${index + 1}，${formatTime(span.startMs)} 至 ${formatTime(span.endMs)}`,
    );
    block.title = `${formatTime(span.startMs)} – ${formatTime(span.endMs)}`;
    const name = block.querySelector(".clip-id");
    const range = block.querySelector(".clip-range");
    if (name) name.textContent = String(index + 1).padStart(2, "0");
    if (range) range.textContent = formatTime(span.startMs);
    marker.style.left = `${left}%`;
    marker.classList.toggle("is-selected", span.id === selectedId);
    marker.classList.toggle("is-fixed", index === 0);
    marker.setAttribute("aria-pressed", span.id === selectedId ? "true" : "false");
    marker.setAttribute("aria-label", index === 0 ? "起点" : `断点 ${formatTime(span.startMs)}`);
  });
}

function paintInspector() {
  const span = selectedSpan();
  selectedId = span.id;
  if (shownId !== span.id) {
    promptInput.value = span.prompt;
    shownId = span.id;
    codeView.scrollTop = 0;
  }
  segmentTitle.textContent = `段 ${span.index + 1}`;
  meta.textContent = `${formatTime(span.startMs)} – ${formatTime(span.endMs)}`;
  const hasCode = span.code.trim().length > 0;
  codeView.textContent = hasCode ? span.code : "";
  codeView.classList.toggle("is-empty", !hasCode);
  const emptyPrompt = span.prompt.trim().length === 0;
  generateButton.disabled = pendingId !== null || emptyPrompt;
  deleteButton.disabled = span.index === 0;
  if (pendingId === span.id) generateButton.textContent = "生成中";
  else if (pendingId) generateButton.textContent = "等待中";
  else generateButton.textContent = hasCode ? "重做" : "生成";
}

function selectSegment(id: string) {
  selectedId = id;
  const span = segmentSpans(project).find((item) => item.id === id);
  if (span) playheadMs = span.startMs;
  playing = false;
  lastTick = 0;
  paintTrack();
  paintInspector();
  syncPlayhead();
}

function paintApiState() {
  if (hasApiKey === false) {
    apiChip.hidden = false;
    apiLabel.textContent = "未配置 API";
    apiPop.textContent = "生成不可用，配置密钥后重启。";
    return;
  }
  if (apiUnreachable) {
    apiChip.hidden = false;
    apiLabel.textContent = "无法检查";
    apiPop.textContent = "稍后再试。";
    return;
  }
  apiChip.hidden = true;
  apiPop.textContent = "";
  closeApiPop();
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
  const ids = project.segments.map((segment) => segment.id).join("|");
  if (ids !== builtIds) {
    buildTrack();
    builtIds = ids;
  }
  if (!project.segments.some((segment) => segment.id === selectedId)) {
    selectedId = project.segments[0].id;
  }
  if (document.activeElement !== durationInput) {
    durationInput.value = String(project.durationMs / 1000);
  }
  paintRuler();
  paintTrack();
  paintInspector();
  sendSegments();
  syncPlayhead();
}

function buildTrack() {
  spanLayer.replaceChildren();
  markerLayer.replaceChildren();
  for (const span of segmentSpans(project)) {
    const block = document.createElement("div");
    block.className = "clip";
    block.role = "button";
    block.tabIndex = -1;
    block.dataset.id = span.id;
    const name = document.createElement("span");
    name.className = "clip-id";
    const range = document.createElement("span");
    range.className = "clip-range";
    block.append(name, range);
    spanLayer.append(block);

    const marker = document.createElement("div");
    marker.className = "marker";
    marker.role = "button";
    marker.tabIndex = -1;
    marker.dataset.id = span.id;
    marker.addEventListener("pointerdown", onMarkerDown);
    markerLayer.append(marker);
  }
}

function timeFromClientX(clientX: number): number {
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  const ratio = (clientX - rect.left) / rect.width;
  return Math.round(Math.min(1, Math.max(0, ratio)) * project.durationMs);
}

function onMarkerDown(event: PointerEvent) {
  const marker = event.currentTarget as HTMLElement;
  const id = marker.dataset.id;
  if (!id) return;
  const index = project.segments.findIndex((segment) => segment.id === id);
  if (index <= 0) {
    const originX = event.clientX;
    const watch = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - originX) > 3) {
        setStatus("起点不可移动", "info");
        end();
      }
    };
    const end = () => {
      marker.removeEventListener("pointermove", watch);
      marker.removeEventListener("pointerup", end);
      marker.removeEventListener("pointercancel", end);
    };
    marker.addEventListener("pointermove", watch);
    marker.addEventListener("pointerup", end);
    marker.addEventListener("pointercancel", end);
    selectSegment(id);
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  selectSegment(id);
  try {
    marker.setPointerCapture(event.pointerId);
  } catch {
    /* already released */
  }
  const before = project.segments[index]?.startMs;
  const move = (ev: PointerEvent) => {
    project = moveBreakpoint(project, id, timeFromClientX(ev.clientX));
    paintTrack();
    paintInspector();
    sendSegments();
  };
  const up = (ev: PointerEvent) => {
    marker.removeEventListener("pointermove", move);
    marker.removeEventListener("pointerup", up);
    marker.removeEventListener("pointercancel", up);
    project = moveBreakpoint(project, id, timeFromClientX(ev.clientX));
    const after = project.segments.find((segment) => segment.id === id)?.startMs;
    if (before !== after) {
      persist();
      setStatus("已移动断点", "ok");
    }
    paintTrack();
    paintInspector();
    sendSegments();
  };
  marker.addEventListener("pointermove", move);
  marker.addEventListener("pointerup", up);
  marker.addEventListener("pointercancel", up);
}

function onTrackPointerDown(event: PointerEvent) {
  if (event.button !== 0) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest(".marker")) return;
  const clip = target.closest<HTMLElement>(".clip");
  const originX = event.clientX;
  const originY = event.clientY;
  let scrubbing = clip === null;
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
    if (!scrubbing && Math.hypot(ev.clientX - originX, ev.clientY - originY) >= 4) scrubbing = true;
    if (scrubbing) apply(ev.clientX);
  };
  const up = (ev: PointerEvent) => {
    track.removeEventListener("pointermove", move);
    track.removeEventListener("pointerup", up);
    track.removeEventListener("pointercancel", up);
    if (!scrubbing && clip?.dataset.id) {
      selectSegment(clip.dataset.id);
      return;
    }
    apply(ev.clientX);
  };
  if (scrubbing) apply(event.clientX);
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
  selectedId = result.id;
  persist();
  setStatus("已添加断点", "ok");
  syncProject();
}

function onDelete() {
  const result = removeBreakpoint(project, selectedId);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  project = result.project;
  selectedId = result.selectedId;
  persist();
  setStatus("已删除断点", "ok");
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

async function onGenerate() {
  const id = selectedId;
  project = setPrompt(project, id, promptInput.value);
  persist();
  const span = segmentSpans(project).find((item) => item.id === id);
  if (!span) return;
  if (!span.prompt.trim()) {
    setStatus("需要 Prompt", "error");
    paintInspector();
    return;
  }
  if (pendingId) {
    setStatus("生成中", "error");
    return;
  }
  if (hasApiKey === false) {
    setStatus("未配置 API", "error");
    openApiPop();
    return;
  }
  const hadCode = span.code.trim().length > 0;
  const neighbors = segmentSpans(project);
  pendingId = id;
  const token = ++requestToken;
  setStatus(hadCode ? "重做中" : "生成中", "info");
  paintInspector();
  try {
    const raw = await requestSegment({
      prompt: span.prompt.trim(),
      startMs: span.startMs,
      endMs: span.endMs,
      durationMs: span.endMs - span.startMs,
      previousPrompt: neighbors[span.index - 1]?.prompt.trim() ?? "",
      nextPrompt: neighbors[span.index + 1]?.prompt.trim() ?? "",
    });
    if (token !== requestToken) return;
    const segmentCode = finalizeModelCode(raw);
    if (!project.segments.some((segment) => segment.id === id)) {
      setStatus("段落已删除", "error");
      return;
    }
    const next = setSegmentCode(project, id, segmentCode);
    for (const segment of project.segments) {
      if (segment.id === id) continue;
      const kept = next.segments.find((item) => item.id === segment.id);
      if (!kept || kept.code !== segment.code || kept.prompt !== segment.prompt) {
        throw new Error("其他段被改动");
      }
    }
    project = next;
    persist();
    setStatus(hadCode ? "已重做" : "已生成", "ok");
    syncProject();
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
      pendingId = null;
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
deleteButton.addEventListener("click", onDelete);
track.addEventListener("pointerdown", onTrackPointerDown);

track.addEventListener("dblclick", (event) => {
  const target = event.target;
  if (target instanceof Element && target.closest(".marker")) return;
  applyAdd(timeFromClientX(event.clientX));
});

promptInput.addEventListener("input", () => {
  if (promptInput.value.length > MAX_PROMPT_CHARS) {
    promptInput.value = promptInput.value.slice(0, MAX_PROMPT_CHARS);
  }
  project = setPrompt(project, selectedId, promptInput.value);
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
  setStatus("已更新时长", "ok");
  syncProject();
});

resetButton.addEventListener("click", () => {
  if (!window.confirm("确定清空本地项目吗？断点、prompt 和已生成的代码都会删掉。")) return;
  clearStoredProject();
  project = loadProject();
  selectedId = project.segments[0].id;
  shownId = "";
  playheadMs = 0;
  playing = false;
  pendingId = null;
  requestToken += 1;
  setStatus("已清空项目", "ok");
  syncProject();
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
    onDelete();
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
    sendSegments(true);
    return;
  }
  if (data.type === "segment-error" && data.revision === revision && data.id === selectedId && typeof data.message === "string") {
    setStatus(data.message, "error");
  }
});

iframe.addEventListener("load", () => sendSegments(true));
new ResizeObserver(() => {
  fitFrame();
  paintRuler();
}).observe(stageView);
new ResizeObserver(paintRuler).observe(track);
fitFrame();
syncProject();

void fetchStatus()
  .then((status) => {
    hasApiKey = status.hasApiKey;
    apiUnreachable = false;
    paintApiState();
  })
  .catch(() => {
    apiUnreachable = hasApiKey === null;
    paintApiState();
  });

generateButton.addEventListener("click", () => {
  void onGenerate();
});
