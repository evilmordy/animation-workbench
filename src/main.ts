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

const frame = byId<HTMLDivElement>("frame");
const iframe = byId<HTMLIFrameElement>("preview");
const promptInput = byId<HTMLTextAreaElement>("prompt");
const meta = byId<HTMLParagraphElement>("segment-meta");
const codeView = byId<HTMLPreElement>("code-view");
const generateButton = byId<HTMLButtonElement>("generate");
const chipLayer = byId<HTMLDivElement>("segment-list");
const playButton = byId<HTMLButtonElement>("play");
const nowEl = byId<HTMLSpanElement>("now");
const totalEl = byId<HTMLSpanElement>("total");
const seekInput = byId<HTMLInputElement>("seek");
const track = byId<HTMLDivElement>("track");
const spanLayer = byId<HTMLDivElement>("spans");
const markerLayer = byId<HTMLDivElement>("markers");
const addButton = byId<HTMLButtonElement>("add-breakpoint");
const deleteButton = byId<HTMLButtonElement>("delete-breakpoint");
const durationInput = byId<HTMLInputElement>("duration");
const resetButton = byId<HTMLButtonElement>("reset");
const statusEl = byId<HTMLParagraphElement>("status");
const keyBanner = byId<HTMLParagraphElement>("key-banner");
const footerMeta = byId<HTMLParagraphElement>("footer-meta");

let project: Project = loadProject();
let selectedId = project.segments[0].id;
let playheadMs = 0;
let playing = false;
let pendingId: string | null = null;
let requestToken = 0;
let hasApiKey: boolean | null = null;
let modelName = "";
let builtIds = "";
let shownId = "";
let revision = 0;
let lastPreview = "";
let raf = 0;
let lastTick = 0;

function setStatus(message: string, tone: "info" | "ok" | "error") {
  statusEl.textContent = message;
  statusEl.dataset.tone = tone;
}

function persist() {
  try {
    saveProject(project);
  } catch {
    setStatus("浏览器拒绝写入本地存储，这次修改可能不会保留。", "error");
  }
}

function selectedSpan() {
  return segmentSpans(project).find((span) => span.id === selectedId) ?? segmentSpans(project)[0];
}

function fitFrame() {
  const width = frame.clientWidth;
  if (!width) return;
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

function paintTrack() {
  const spans = segmentSpans(project);
  spans.forEach((span, index) => {
    const left = (span.startMs / project.durationMs) * 100;
    const width = ((span.endMs - span.startMs) / project.durationMs) * 100;
    const block = spanLayer.children[index] as HTMLElement | undefined;
    const marker = markerLayer.children[index] as HTMLButtonElement | undefined;
    const chip = chipLayer.children[index] as HTMLButtonElement | undefined;
    if (!block || !marker || !chip) return;
    block.style.left = `${left}%`;
    block.style.width = `${width}%`;
    block.classList.toggle("is-selected", span.id === selectedId);
    marker.style.left = `${left}%`;
    marker.classList.toggle("is-selected", span.id === selectedId);
    marker.classList.toggle("is-fixed", index === 0);
    marker.setAttribute("aria-pressed", span.id === selectedId ? "true" : "false");
    marker.setAttribute(
      "aria-label",
      index === 0 ? "开场断点，固定在起点" : `断点 ${formatTime(span.startMs)}，拖动可移动`,
    );
    chip.textContent = `段 ${index + 1}  ${formatTime(span.startMs)}`;
    chip.classList.toggle("is-selected", span.id === selectedId);
    chip.setAttribute("aria-pressed", span.id === selectedId ? "true" : "false");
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
  meta.textContent = `第 ${span.index + 1} 段 · ${formatTime(span.startMs)} → ${formatTime(span.endMs)} · 时长 ${formatTime(span.endMs - span.startMs)}`;
  const hasCode = span.code.trim().length > 0;
  codeView.textContent = hasCode ? span.code : "这一段还没有代码。";
  codeView.classList.toggle("is-empty", !hasCode);
  const emptyPrompt = span.prompt.trim().length === 0;
  generateButton.disabled = pendingId !== null || emptyPrompt;
  if (pendingId === span.id) generateButton.textContent = "正在生成…";
  else if (pendingId) generateButton.textContent = "请等待生成结束";
  else generateButton.textContent = hasCode ? "重做这一段" : "生成这一段";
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

function paintKeyBanner() {
  if (hasApiKey === false) {
    keyBanner.hidden = false;
    keyBanner.textContent = `${MISSING_API_KEY_MESSAGE} 时间轴和已保存的段落仍可使用。`;
  } else {
    keyBanner.hidden = true;
    keyBanner.textContent = "";
  }
}

function syncPlayhead() {
  playheadMs = Math.min(Math.max(0, playheadMs), project.durationMs);
  seekInput.max = String(project.durationMs);
  seekInput.value = String(Math.round(playheadMs));
  nowEl.textContent = formatTime(playheadMs);
  totalEl.textContent = formatTime(project.durationMs);
  playButton.textContent = playing ? "暂停" : "播放";
  playButton.setAttribute("aria-pressed", playing ? "true" : "false");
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
  paintTrack();
  paintInspector();
  sendSegments();
  syncPlayhead();
}

function buildTrack() {
  spanLayer.replaceChildren();
  markerLayer.replaceChildren();
  chipLayer.replaceChildren();
  for (const span of segmentSpans(project)) {
    const block = document.createElement("div");
    block.className = "span";
    spanLayer.append(block);

    const marker = document.createElement("button");
    marker.type = "button";
    marker.className = "marker";
    marker.dataset.id = span.id;
    marker.addEventListener("pointerdown", onMarkerDown);
    markerLayer.append(marker);

    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.dataset.id = span.id;
    chip.addEventListener("click", () => selectSegment(span.id));
    chipLayer.append(chip);
  }
}

function timeFromClientX(clientX: number): number {
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  const ratio = (clientX - rect.left) / rect.width;
  return Math.round(Math.min(1, Math.max(0, ratio)) * project.durationMs);
}

function onMarkerDown(event: PointerEvent) {
  const marker = event.currentTarget as HTMLButtonElement;
  const id = marker.dataset.id;
  if (!id) return;
  const index = project.segments.findIndex((segment) => segment.id === id);
  selectSegment(id);
  if (index <= 0) {
    setStatus("开场断点固定在起点，不能移动。", "info");
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  marker.setPointerCapture(event.pointerId);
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
    persist();
    paintTrack();
    paintInspector();
    sendSegments();
    setStatus("已移动断点。各段代码没有重写。", "ok");
  };
  marker.addEventListener("pointermove", move);
  marker.addEventListener("pointerup", up);
  marker.addEventListener("pointercancel", up);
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
  setStatus("已添加断点。", "ok");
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
    setStatus("先写下这一段的 prompt。", "error");
    paintInspector();
    return;
  }
  if (pendingId) {
    setStatus("正在生成另一段，请稍等。", "error");
    return;
  }
  if (hasApiKey === false) {
    setStatus("未配置 API 密钥，这一段没有生成。设置方法在页面顶部。", "error");
    return;
  }
  const hadCode = span.code.trim().length > 0;
  const neighbors = segmentSpans(project);
  pendingId = id;
  const token = ++requestToken;
  setStatus(hadCode ? "正在重做这一段…" : "正在生成这一段…", "info");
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
      setStatus("这一段已经删除，生成结果已丢弃。", "error");
      return;
    }
    const next = setSegmentCode(project, id, segmentCode);
    for (const segment of project.segments) {
      if (segment.id === id) continue;
      const kept = next.segments.find((item) => item.id === segment.id);
      if (!kept || kept.code !== segment.code || kept.prompt !== segment.prompt) {
        throw new Error("其他段的内容被改动了。");
      }
    }
    project = next;
    persist();
    setStatus(
      hadCode ? "已重做这一段。其他段的代码没有改动。" : "已生成这一段。其他段的代码没有改动。",
      "ok",
    );
    syncProject();
  } catch (error) {
    if (token !== requestToken) return;
    if (error instanceof ApiError && error.errorCode === "missing_api_key") {
      hasApiKey = false;
      paintKeyBanner();
      setStatus("未配置 API 密钥，这一段没有生成。设置方法在页面顶部。", "error");
      return;
    }
    setStatus(error instanceof Error ? error.message : "生成失败。", "error");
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
deleteButton.addEventListener("click", () => {
  const result = removeBreakpoint(project, selectedId);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  project = result.project;
  selectedId = result.selectedId;
  persist();
  setStatus("已删除断点。其他段的代码没有改写。", "ok");
  syncProject();
});

track.addEventListener("dblclick", (event) => {
  if ((event.target as HTMLElement).closest(".marker")) return;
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
  setStatus("已更新总时长。", "ok");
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
  setStatus("已清空项目。", "ok");
  syncProject();
});

window.addEventListener("keydown", (event) => {
  if (event.key === " " || event.code === "Space") {
    if (blocksShortcut(event.target)) return;
    event.preventDefault();
    if (playing) stopPlaying();
    else startPlaying();
    return;
  }
  if (blocksShortcut(event.target)) return;
  if (event.key === "Delete") {
    deleteButton.click();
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
new ResizeObserver(fitFrame).observe(frame);
fitFrame();
syncProject();

void fetchStatus()
  .then((status) => {
    hasApiKey = status.hasApiKey;
    modelName = status.model;
    footerMeta.textContent = `预览使用 anime.js 4${modelName ? ` · 生成使用 ${modelName}` : ""}。断点、prompt、每段代码和总时长保存在这个浏览器里。`;
    paintKeyBanner();
  })
  .catch(() => {
    setStatus("无法检查 API 密钥。生成时如果缺少密钥，会在这里提示。", "error");
  });

generateButton.addEventListener("click", () => {
  void onGenerate();
});
