import { MAX_CUE_TITLE, MIN_CLIP_MS } from "./shared";
import { idKey } from "./dom";
import { moveBreakpoint, moveClipEdge, moveCue, renameCue } from "./model";
import { snapPlayhead, timeMarkers } from "./playback";
import { formatRulerMark, formatTime } from "./time";
import type { Project } from "./types";


/** 时间轴横向缩放：1×～8×，Ctrl/Cmd+滚轮调节，指针下时间点保持不动。 */
export const TIMELINE_ZOOM_MIN = 1;
export const TIMELINE_ZOOM_MAX = 8;
/** 离散档位，滚轮一档跳一档，避免浮点倍率难看。 */
export const TIMELINE_ZOOM_STEPS = [1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8] as const;

/** 标尺行高度（px），与 style.css 的 .ruler 一致；双击这一行复位缩放。 */
export const TIMELINE_RULER_HEIGHT_PX = 22;

/** 倍率显示文字，如 `2×`、`1.25×`。 */
export function timelineZoomLabel(zoom: number): string {
  return `${Math.round(clampTimelineZoom(zoom) * 100) / 100}×`;
}

/**
 * 双击是否落在标尺行：纵坐标在轨道顶部 22px 内，且不在断点 / 参考 / 片段上（标记照旧）。
 * 标尺本身 pointer-events: none，所以双击目标多半是内容层或轨道，按坐标判断。
 */
export function isRulerDoubleClick(input: { offsetY: number; onMarker: boolean }): boolean {
  return !input.onMarker && input.offsetY >= 0 && input.offsetY < TIMELINE_RULER_HEIGHT_PX;
}

export function clampTimelineZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return TIMELINE_ZOOM_MIN;
  return Math.min(TIMELINE_ZOOM_MAX, Math.max(TIMELINE_ZOOM_MIN, zoom));
}

/** deltaY > 0 缩小，< 0 放大；落在档位之间时向滚动方向取下一档。 */
export function zoomAfterWheel(zoom: number, deltaY: number): number {
  const current = clampTimelineZoom(zoom);
  if (deltaY === 0) return current;
  if (deltaY < 0) {
    for (const step of TIMELINE_ZOOM_STEPS) {
      if (step > current + 1e-9) return step;
    }
    return TIMELINE_ZOOM_MAX;
  }
  for (let i = TIMELINE_ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    const step = TIMELINE_ZOOM_STEPS[i]!;
    if (step < current - 1e-9) return step;
  }
  return TIMELINE_ZOOM_MIN;
}

/**
 * 缩放后调整 scrollLeft，使指针下的内容坐标（时间）尽量不跳。
 * pointerOffsetX = clientX - track.getBoundingClientRect().left（相对可视轨道左缘）。
 */
export function scrollLeftForZoomAnchor(input: {
  viewportWidth: number;
  oldZoom: number;
  newZoom: number;
  scrollLeft: number;
  pointerOffsetX: number;
}): number {
  const viewport = Math.max(0, input.viewportWidth);
  const oldZoom = clampTimelineZoom(input.oldZoom);
  const newZoom = clampTimelineZoom(input.newZoom);
  if (viewport <= 0 || oldZoom <= 0) return 0;
  const oldContent = viewport * oldZoom;
  const newContent = viewport * newZoom;
  const anchorInContent = input.scrollLeft + input.pointerOffsetX;
  const ratio = oldContent > 0 ? anchorInContent / oldContent : 0;
  const next = ratio * newContent - input.pointerOffsetX;
  const maxScroll = Math.max(0, newContent - viewport);
  return Math.min(maxScroll, Math.max(0, next));
}

/** 用内容层（已含 zoom 宽度与横向滚动）的包围盒把 clientX 换成时间。 */
export function timeFromTrackX(input: {
  clientX: number;
  contentLeft: number;
  contentWidth: number;
  durationMs: number;
}): number {
  if (input.contentWidth <= 0 || input.durationMs <= 0) return 0;
  const ratio = (input.clientX - input.contentLeft) / input.contentWidth;
  return Math.round(Math.min(1, Math.max(0, ratio)) * input.durationMs);
}


export type CueLabelLayout = {
  id: string;
  isEnd: boolean;
  maxWidthPx: number;
  collapsed: boolean;
};

/**
 * 画面轨标签布局：每个 cue 的文字只占 [本 cue, 下一个 cue) 这一段（最后一个到轨道末端），
 * 一律从 cue 竖线右侧向右排，绝不越过下一段的起点，因此相邻标签不会叠字。
 * 之前靠近片尾（>82%）的标签改为右对齐向左伸展，会伸进上一个向右排的标签里，这就是截图里的重叠。
 * 可用宽度 < 28px 时折叠文字（保留竖线与 title tooltip）。
 */
export function layoutCueLabels(
  cues: readonly { id: string; timeMs: number }[],
  durationMs: number,
  trackWidthPx: number,
): Map<string, CueLabelLayout> {
  const result = new Map<string, CueLabelLayout>();
  if (durationMs <= 0 || trackWidthPx <= 0 || cues.length === 0) return result;
  const sorted = [...cues].sort((a, b) => a.timeMs - b.timeMs);
  const xs = sorted.map((c) => (c.timeMs / durationMs) * trackWidthPx);
  const MAX_LABEL_PX = 220;
  const MIN_VISIBLE_PX = 28;
  const LABEL_OFFSET_PX = 8;
  const GAP_PX = 6;
  for (let i = 0; i < sorted.length; i += 1) {
    const cue = sorted[i]!;
    const x = xs[i]!;
    const nextX = i + 1 < sorted.length ? xs[i + 1]! : trackWidthPx;
    const avail = nextX - x - LABEL_OFFSET_PX - GAP_PX;
    const clamped = Math.max(0, Math.min(MAX_LABEL_PX, Math.floor(avail)));
    result.set(cue.id, {
      id: cue.id,
      isEnd: false,
      maxWidthPx: clamped,
      collapsed: clamped < MIN_VISIBLE_PX,
    });
  }
  return result;
}

export type TimelineTone = "info" | "ok" | "error";

export type TimelineUiHost = {
  getProject: () => Project;
  setProject: (project: Project) => void;
  getBreakpointId: () => string | null;
  getClipId: () => string | null;
  getCueId: () => string | null;
  setCueId: (id: string | null) => void;
  getPlayheadMs: () => number;
  setPlayheadMs: (ms: number) => void;
  track: HTMLElement;
  ruler: HTMLElement;
  cueLayer: HTMLElement;
  pointLayer: HTMLElement;
  clipLayer: HTMLElement;
  rangeDraft: HTMLElement;
  persist: () => void;
  setStatus: (message: string, tone: TimelineTone) => void;
  syncPlayhead: () => void;
  /** 在刻度/参考行点或拖动定位播放头前先暂停，避免播放中的 rAF 把刚挪的播放头冲掉。 */
  stopPlaying?: () => void;
  paintInspector: () => void;
  showFilm: () => void;
  selectBreakpoint: (id: string) => void;
  selectCue: (id: string) => void;
  focusClip: (id: string, timeMs: number | null) => void;
  applyAddClip: (startMs: number, endMs: number) => void;
  deleteCue: (id: string) => void;
  deleteBreakpoint: (id: string) => void;
  deleteClip: (id: string) => void;
  /** 倍率变化（滚轮缩放或复位）后通知，用来刷新倍率显示。 */
  onZoomChange?: (zoom: number) => void;
};

export type TimelineUi = {
  paintRuler: () => void;
  paintCues: () => void;
  paintPoints: () => void;
  paintClips: () => void;
  buildCues: () => void;
  buildPoints: () => void;
  buildClips: () => void;
  syncLayers: () => void;
  timeFromClientX: (clientX: number) => number;
  onTrackPointerDown: (event: PointerEvent) => void;
  /** 复位为 1× 并把横向滚动归零。 */
  resetZoom: () => void;
};

export function createTimelineUi(host: TimelineUiHost): TimelineUi {
  let builtCueKey = "";
  let builtPointKey = "";
  let builtClipKey = "";
  let zoom = TIMELINE_ZOOM_MIN;

  // 内容层拉宽后绝对定位的刻度/标记/片段才跟 zoom 走；轨道本身做横向滚动。
  const existing = host.track.querySelector<HTMLElement>(":scope > .tl-content");
  const content = existing ?? document.createElement("div");
  if (!existing) {
    content.className = "tl-content";
    content.id = "tl-content";
    while (host.track.firstChild) content.append(host.track.firstChild);
    host.track.append(content);
  }

  function applyZoomLayout() {
    content.style.width = `${zoom * 100}%`;
  }

  function setZoom(next: number, pointerOffsetX: number) {
    const oldZoom = zoom;
    const newZoom = clampTimelineZoom(next);
    if (Math.abs(newZoom - oldZoom) < 1e-9) return;
    const viewportWidth = host.track.clientWidth;
    const scrollLeft = scrollLeftForZoomAnchor({
      viewportWidth,
      oldZoom,
      newZoom,
      scrollLeft: host.track.scrollLeft,
      pointerOffsetX,
    });
    zoom = newZoom;
    applyZoomLayout();
    host.track.scrollLeft = scrollLeft;
    paintRuler();
    paintCues();
    host.onZoomChange?.(zoom);
  }

  function resetZoom() {
    const changed = zoom !== TIMELINE_ZOOM_MIN;
    zoom = TIMELINE_ZOOM_MIN;
    applyZoomLayout();
    host.track.scrollLeft = 0;
    if (changed) {
      paintRuler();
      paintCues();
    }
    host.onZoomChange?.(zoom);
  }

  applyZoomLayout();

  host.track.addEventListener(
    "wheel",
    (event) => {
      // Ctrl/Cmd+滚轮缩放，不抢普通滚轮（放大后轨道自己横向滚动）。
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      const rect = host.track.getBoundingClientRect();
      const pointerOffsetX = event.clientX - rect.left;
      setZoom(zoomAfterWheel(zoom, event.deltaY), pointerOffsetX);
    },
    { passive: false },
  );

  function paintRuler() {
    const width = content.clientWidth || host.track.clientWidth * zoom;
    const duration = host.getProject().durationMs;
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
    host.ruler.replaceChildren(fragment);
  }

  function paintCues() {
    const project = host.getProject();
    const cueId = host.getCueId();
    const width = content.clientWidth || host.track.clientWidth * zoom || 900;
    const layouts = layoutCueLabels(project.cues, project.durationMs, width);
    for (const cue of project.cues) {
      const node = host.cueLayer.querySelector<HTMLElement>(`[data-id="${cue.id}"]`);
      const name = node?.querySelector<HTMLInputElement>(".cue-name");
      if (!node || !name) continue;
      const layout = layouts.get(cue.id);
      const isSelected = cue.id === cueId;
      node.style.left = `${(cue.timeMs / project.durationMs) * 100}%`;
      node.classList.toggle("is-selected", isSelected);
      node.classList.remove("is-end");
      node.classList.toggle("is-collapsed", Boolean(layout?.collapsed));
      node.setAttribute("aria-label", cue.title);
      node.title = `${cue.title}（${formatTime(cue.timeMs)}）`;
      // 选中编辑时也不许超出本段范围，否则会压到下一段文字。
      const labelWidth = layout ? layout.maxWidthPx : 84;
      name.style.maxWidth = `${labelWidth}px`;
      name.style.width = `${labelWidth}px`;
      if (document.activeElement !== name) name.value = cue.title;
      name.readOnly = !isSelected;
    }
  }

  function paintPoints() {
    const project = host.getProject();
    const breakpointId = host.getBreakpointId();
    for (const point of project.breakpoints) {
      const node = host.pointLayer.querySelector<HTMLElement>(`[data-id="${point.id}"]`);
      if (!node) continue;
      node.style.left = `${(point.timeMs / project.durationMs) * 100}%`;
      node.classList.toggle("is-selected", point.id === breakpointId);
      node.setAttribute("aria-pressed", point.id === breakpointId ? "true" : "false");
      node.setAttribute("aria-label", `断点 ${formatTime(point.timeMs)}`);
    }
  }

  function paintClips() {
    const project = host.getProject();
    const duration = project.durationMs;
    const clipId = host.getClipId();
    host.track.classList.toggle("has-clips", project.clips.length > 0);
    for (const clip of project.clips) {
      const node = host.clipLayer.querySelector<HTMLElement>(`[data-id="${clip.id}"]`);
      if (!node) continue;
      node.style.left = `${(clip.startMs / duration) * 100}%`;
      node.style.width = `${((clip.endMs - clip.startMs) / duration) * 100}%`;
      node.classList.toggle("is-selected", clip.id === clipId);
      const label = `片段 ${formatTime(clip.startMs)}–${formatTime(clip.endMs)}`;
      node.setAttribute("aria-label", label);
      node.querySelector(".range-body")?.setAttribute("aria-label", label);
    }
  }

  function timeFromClientX(clientX: number): number {
    const rect = content.getBoundingClientRect();
    return timeFromTrackX({
      clientX,
      contentLeft: rect.left,
      contentWidth: rect.width,
      durationMs: host.getProject().durationMs,
    });
  }

  function onPointDown(event: PointerEvent) {
    const marker = event.currentTarget as HTMLElement;
    const id = marker.dataset.id;
    if (!id) return;
    event.preventDefault();
    event.stopPropagation();
    const wasSelected = host.getBreakpointId() === id;
    const originX = event.clientX;
    let dragged = false;
    host.selectBreakpoint(id);
    try {
      marker.setPointerCapture(event.pointerId);
    } catch {
      /* already released */
    }
    const move = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - originX) > 3) dragged = true;
      if (!dragged) return;
      host.setProject(moveBreakpoint(host.getProject(), id, timeFromClientX(ev.clientX)));
      const point = host.getProject().breakpoints.find((item) => item.id === id);
      if (point) host.setPlayheadMs(point.timeMs);
      paintPoints();
      host.paintInspector();
      host.syncPlayhead();
    };
    const up = (ev: PointerEvent) => {
      marker.removeEventListener("pointermove", move);
      marker.removeEventListener("pointerup", up);
      marker.removeEventListener("pointercancel", up);
      if (!dragged && wasSelected) {
        host.showFilm();
        return;
      }
      if (!dragged) return;
      host.setProject(moveBreakpoint(host.getProject(), id, timeFromClientX(ev.clientX)));
      const point = host.getProject().breakpoints.find((item) => item.id === id);
      if (point) host.setPlayheadMs(point.timeMs);
      host.persist();
      paintPoints();
      host.paintInspector();
      host.syncPlayhead();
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
    const wasSelected = host.getCueId() === id;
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
      host.setProject(moveCue(host.getProject(), id, timeFromClientX(ev.clientX)));
      const cue = host.getProject().cues.find((item) => item.id === id);
      if (cue) host.setPlayheadMs(cue.timeMs);
      host.setCueId(id);
      paintCues();
      host.syncPlayhead();
    };
    const up = (ev: PointerEvent) => {
      node.removeEventListener("pointermove", move);
      node.removeEventListener("pointerup", up);
      node.removeEventListener("pointercancel", up);
      if (!dragged) {
        if (wasSelected) {
          host.setCueId(null);
          paintCues();
          return;
        }
        host.selectCue(id);
        return;
      }
      host.setProject(moveCue(host.getProject(), id, timeFromClientX(ev.clientX)));
      const cue = host.getProject().cues.find((item) => item.id === id);
      if (cue) host.setPlayheadMs(cue.timeMs);
      host.setCueId(id);
      host.persist();
      paintCues();
      host.syncPlayhead();
    };
    node.addEventListener("pointermove", move);
    node.addEventListener("pointerup", up);
    node.addEventListener("pointercancel", up);
  }

  function onClipDown(event: PointerEvent) {
    const body = event.currentTarget as HTMLElement;
    const id = body.parentElement?.dataset.id;
    if (!id) return;
    event.preventDefault();
    event.stopPropagation();
    const wasSelected = host.getClipId() === id;
    host.focusClip(id, host.getProject().clips.find((clip) => clip.id === id)?.startMs ?? null);
    const up = () => {
      body.removeEventListener("pointerup", up);
      body.removeEventListener("pointercancel", up);
      if (wasSelected) host.showFilm();
    };
    body.addEventListener("pointerup", up);
    body.addEventListener("pointercancel", up);
  }

  function onEdgeDown(event: PointerEvent, id: string, edge: "start" | "end") {
    const handle = event.currentTarget as HTMLElement;
    event.preventDefault();
    event.stopPropagation();
    const clip = host.getProject().clips.find((item) => item.id === id);
    if (!clip) return;
    host.focusClip(id, edge === "start" ? clip.startMs : clip.endMs);
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      /* already released */
    }
    const move = (ev: PointerEvent) => {
      host.setProject(moveClipEdge(host.getProject(), id, edge, timeFromClientX(ev.clientX)));
      const current = host.getProject().clips.find((item) => item.id === id);
      if (current) host.setPlayheadMs(edge === "start" ? current.startMs : current.endMs);
      paintClips();
      host.paintInspector();
      host.syncPlayhead();
    };
    const up = (ev: PointerEvent) => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      host.setProject(moveClipEdge(host.getProject(), id, edge, timeFromClientX(ev.clientX)));
      const current = host.getProject().clips.find((item) => item.id === id);
      if (current) host.setPlayheadMs(edge === "start" ? current.startMs : current.endMs);
      host.persist();
      paintClips();
      host.paintInspector();
      host.syncPlayhead();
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
      host.track.setPointerCapture(event.pointerId);
    } catch {
      /* already released */
    }
    const paint = () => {
      const start = Math.min(origin, current);
      const end = Math.max(origin, current);
      const duration = host.getProject().durationMs;
      host.rangeDraft.hidden = false;
      host.rangeDraft.style.left = `${(start / duration) * 100}%`;
      host.rangeDraft.style.width = `${((end - start) / duration) * 100}%`;
    };
    const move = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - originX) > 3) moved = true;
      current = timeFromClientX(ev.clientX);
      if (moved) paint();
    };
    const up = () => {
      host.track.removeEventListener("pointermove", move);
      host.track.removeEventListener("pointerup", up);
      host.track.removeEventListener("pointercancel", up);
      host.rangeDraft.hidden = true;
      if (!moved) {
        // 画面轨单击定位播放头，和刻度/参考行一样先暂停。
        host.stopPlaying?.();
        host.setPlayheadMs(origin);
        host.syncPlayhead();
        return;
      }
      const start = Math.min(origin, current);
      const end = Math.max(origin, current);
      if (end - start < MIN_CLIP_MS) {
        host.setStatus("片段太短", "error");
        return;
      }
      host.applyAddClip(start, end);
    };
    host.track.addEventListener("pointermove", move);
    host.track.addEventListener("pointerup", up);
    host.track.addEventListener("pointercancel", up);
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
      host.track.setPointerCapture(event.pointerId);
    } catch {
      /* already released */
    }
    const apply = (clientX: number, altKey: boolean) => {
      let timeMs = timeFromClientX(clientX);
      if (altKey) {
        const project = host.getProject();
        timeMs = snapPlayhead(timeMs, timeMarkers(project.breakpoints, project.cues), project.durationMs);
      }
      host.setPlayheadMs(timeMs);
      host.syncPlayhead();
    };
    const move = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - originX) > 3) moved = true;
      if (moved) apply(ev.clientX, ev.altKey);
    };
    const up = (ev: PointerEvent) => {
      host.track.removeEventListener("pointermove", move);
      host.track.removeEventListener("pointerup", up);
      host.track.removeEventListener("pointercancel", up);
      if (moved) apply(ev.clientX, ev.altKey);
    };
    host.stopPlaying?.();
    apply(event.clientX, event.altKey);
    host.track.addEventListener("pointermove", move);
    host.track.addEventListener("pointerup", up);
    host.track.addEventListener("pointercancel", up);
  }

  function buildCues() {
    host.cueLayer.replaceChildren();
    for (const cue of host.getProject().cues) {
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
        host.setProject(renameCue(host.getProject(), cue.id, name.value));
        host.persist();
      });
      name.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") name.blur();
      });
      name.addEventListener("blur", () => {
        const current = host.getProject().cues.find((item) => item.id === cue.id);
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
        host.deleteCue(cue.id);
      });
      node.append(line, name, remove);
      node.addEventListener("pointerdown", onCueDown);
      host.cueLayer.append(node);
    }
    builtCueKey = idKey(host.getProject().cues.map((cue) => cue.id));
  }

  function buildPoints() {
    host.pointLayer.replaceChildren();
    for (const point of host.getProject().breakpoints) {
      const node = document.createElement("div");
      node.className = "marker";
      node.dataset.id = point.id;
      node.role = "button";
      node.tabIndex = -1;
      node.addEventListener("pointerdown", onPointDown);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "marker-x";
      remove.textContent = "×";
      remove.tabIndex = -1;
      remove.title = "删除此断点";
      remove.setAttribute("aria-label", "删除此断点");
      remove.addEventListener("pointerdown", (event) => event.stopPropagation());
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        host.deleteBreakpoint(point.id);
      });
      node.append(remove);
      host.pointLayer.append(node);
    }
    builtPointKey = idKey(host.getProject().breakpoints.map((point) => point.id));
  }

  function buildClips() {
    host.clipLayer.replaceChildren();
    for (const clip of host.getProject().clips) {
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
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "range-x";
      remove.textContent = "×";
      remove.tabIndex = -1;
      remove.title = "删除此片段";
      remove.setAttribute("aria-label", "删除此片段");
      remove.addEventListener("pointerdown", (event) => event.stopPropagation());
      remove.addEventListener("click", (event) => {
        event.stopPropagation();
        host.deleteClip(clip.id);
      });
      node.append(start, body, end, remove);
      host.clipLayer.append(node);
    }
    builtClipKey = idKey(host.getProject().clips.map((clip) => clip.id));
  }

  function syncLayers() {
    const project = host.getProject();
    if (idKey(project.cues.map((cue) => cue.id)) !== builtCueKey) buildCues();
    if (idKey(project.breakpoints.map((point) => point.id)) !== builtPointKey) buildPoints();
    if (idKey(project.clips.map((clip) => clip.id)) !== builtClipKey) buildClips();
  }

  return {
    paintRuler,
    paintCues,
    paintPoints,
    paintClips,
    buildCues,
    buildPoints,
    buildClips,
    syncLayers,
    timeFromClientX,
    onTrackPointerDown,
    resetZoom,
  };
}

