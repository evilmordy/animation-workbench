import {
  animate,
  createTimeline,
  stagger,
  type AnimationParams,
  type TargetsParam,
  type TimelineParams,
} from "animejs";
import { finalizeModelCode } from "./code";
import { STAGE_HEIGHT, STAGE_WIDTH } from "./constants";
import { findBannedLibrary } from "./guard";
import { indexAtTime } from "./model";
import type { HostToPreview, PreviewSegment, PreviewToHost } from "./types";

type Seekable = {
  pause: () => void;
  seek: (time: number, muteCallbacks?: boolean | number) => void;
};

type Mount = {
  id: string;
  code: string;
  startMs: number;
  endMs: number;
  host: HTMLElement;
  seek: (ms: number) => void;
};

const SHADOW_CSS = `
  :host { display: block; width: 100%; height: 100%; }
  * { box-sizing: border-box; }
  .root {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    color: #f6f1e8;
    font-family: "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
  }
  .note {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 28px;
    text-align: center;
    font-size: 18px;
    line-height: 1.5;
    color: #c8c0b4;
  }
  .note.is-error { color: #ffb4a2; }
`;

const stageElement = document.querySelector<HTMLElement>("#stage");
if (!stageElement) throw new Error("预览页缺少舞台。");
const stage: HTMLElement = stageElement;
stage.style.width = `${STAGE_WIDTH}px`;
stage.style.height = `${STAGE_HEIGHT}px`;

let ordered: Mount[] = [];

function post(message: PreviewToHost) {
  window.parent.postMessage(message, window.location.origin);
}

function remember(created: Seekable[], value: unknown) {
  if (Array.isArray(value)) {
    value.forEach((item) => remember(created, item));
    return;
  }
  if (!value || typeof value !== "object") return;
  const candidate = value as Partial<Seekable>;
  if (typeof candidate.seek !== "function" || typeof candidate.pause !== "function") return;
  if (created.includes(candidate as Seekable)) return;
  candidate.pause();
  created.push(candidate as Seekable);
}

function runSegment(root: HTMLElement, duration: number, code: string): (ms: number) => void {
  const created: Seekable[] = [];
  const animateTracked = (targets: TargetsParam, parameters: AnimationParams) => {
    const animation = animate(targets, { ...parameters, autoplay: false });
    animation.pause();
    remember(created, animation);
    return animation;
  };
  const timelineTracked = (parameters?: TimelineParams) => {
    const timeline = createTimeline({ ...(parameters ?? {}), autoplay: false });
    timeline.pause();
    remember(created, timeline);
    return timeline;
  };
  const fn = new Function(
    "root",
    "duration",
    "animate",
    "createTimeline",
    "stagger",
    `"use strict";\n${code}`,
  ) as (
    root: HTMLElement,
    duration: number,
    animateFn: typeof animateTracked,
    timelineFn: typeof timelineTracked,
    staggerFn: typeof stagger,
  ) => unknown;
  remember(created, fn(root, duration, animateTracked, timelineTracked, stagger));
  return (ms: number) => {
    const time = Math.max(0, ms);
    for (const item of created) item.seek(time, true);
  };
}

function showNote(root: HTMLElement, message: string, isError = false) {
  root.replaceChildren();
  const note = document.createElement("p");
  note.className = isError ? "note is-error" : "note";
  note.textContent = message;
  root.append(note);
}

function explainRunError(error: unknown): string {
  const message = error instanceof Error ? error.message : "未知错误";
  if (error instanceof SyntaxError) {
    return `这段代码语法不对（${message}）。它需要是函数体，不能包含 import 或 Markdown。`;
  }
  return `这段代码运行失败：${message}`;
}

function mountSegment(segment: PreviewSegment, revision: number): Mount {
  const host = document.createElement("div");
  host.className = "layer";
  host.dataset.id = segment.id;
  host.style.visibility = "hidden";
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = SHADOW_CSS;
  const root = document.createElement("div");
  root.className = "root";
  shadow.append(style, root);

  let seek = (_ms: number) => {};
  const source = segment.code.trim();
  if (!source) {
    showNote(root, "这一段还没有生成");
  } else {
    const banned = findBannedLibrary(source);
    if (banned) {
      const message = `这段代码引用了禁止的库（${banned}），已拒绝挂载。`;
      showNote(root, message, true);
      post({ type: "segment-error", revision, id: segment.id, message });
    } else {
      try {
        const prepared = finalizeModelCode(source);
        seek = runSegment(root, segment.endMs - segment.startMs, prepared);
      } catch (error) {
        const message = error instanceof Error ? error.message : explainRunError(error);
        showNote(root, message, true);
        post({ type: "segment-error", revision, id: segment.id, message });
      }
    }
  }

  return {
    id: segment.id,
    code: segment.code,
    startMs: segment.startMs,
    endMs: segment.endMs,
    host,
    seek,
  };
}

function applyTime(timeMs: number) {
  if (ordered.length === 0) return;
  const duration = ordered[ordered.length - 1].endMs;
  const index = indexAtTime(
    ordered.map((mount) => mount.startMs),
    timeMs,
    duration,
  );
  ordered.forEach((mount, cursor) => {
    const active = cursor === index;
    mount.host.style.visibility = active ? "visible" : "hidden";
    if (active) mount.seek(Math.max(0, timeMs - mount.startMs));
  });
}

function applySegments(segments: PreviewSegment[], timeMs: number, revision: number) {
  const incoming = new Set(segments.map((segment) => segment.id));
  const next: Mount[] = [];
  for (const segment of segments) {
    const existing = ordered.find((mount) => mount.id === segment.id && mount.code === segment.code);
    if (existing) {
      existing.startMs = segment.startMs;
      existing.endMs = segment.endMs;
      next.push(existing);
      stage.append(existing.host);
      continue;
    }
    const mount = mountSegment(segment, revision);
    next.push(mount);
    stage.append(mount.host);
  }
  for (const mount of ordered) {
    if (!incoming.has(mount.id) || !next.includes(mount)) mount.host.remove();
  }
  ordered = next;
  applyTime(timeMs);
}

function onMessage(event: MessageEvent) {
  if (event.origin !== window.location.origin || event.source !== window.parent) return;
  const data = event.data as Partial<HostToPreview> | null;
  if (!data || typeof data !== "object") return;
  if (data.type === "segments" && Array.isArray(data.segments) && typeof data.revision === "number") {
    applySegments(data.segments, Number(data.timeMs) || 0, data.revision);
    return;
  }
  if (data.type === "time") applyTime(Number(data.timeMs) || 0);
}

window.addEventListener("message", onMessage);
post({ type: "ready" });
