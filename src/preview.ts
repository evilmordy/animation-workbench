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
import type { HostToPreview, PreviewToHost } from "./types";

type Seekable = {
  pause: () => void;
  seek: (time: number, muteCallbacks?: boolean | number) => void;
};

type Film = {
  code: string;
  durationMs: number;
  host: HTMLElement;
  seek: (ms: number) => void;
  error: string;
};

const SHADOW_CSS = `
  :host { display: block; width: 100%; height: 100%; }
  * { box-sizing: border-box; }
  .root {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    color: #f3f4f6;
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
    font-size: 14px;
    line-height: 1.4;
    color: #ffb4a2;
  }
`;

const stageElement = document.querySelector<HTMLElement>("#stage");
if (!stageElement) throw new Error("预览页缺少舞台。");
const stage: HTMLElement = stageElement;
stage.style.width = `${STAGE_WIDTH}px`;
stage.style.height = `${STAGE_HEIGHT}px`;

let film: Film | null = null;

function post(message: PreviewToHost) {
  if (window.parent === window) return;
  window.parent.postMessage(message, "*");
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

function runFilm(root: HTMLElement, duration: number, code: string): (ms: number) => void {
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
    const time = Math.max(0, Math.min(duration, ms));
    for (const item of created) item.seek(time, true);
  };
}

function showNote(root: HTMLElement, message: string) {
  root.replaceChildren();
  const note = document.createElement("p");
  note.className = "note";
  note.textContent = message;
  root.append(note);
}

function mountFilm(code: string, durationMs: number, revision: number): Film {
  const host = document.createElement("div");
  host.className = "layer";
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = SHADOW_CSS;
  const root = document.createElement("div");
  root.className = "root";
  shadow.append(style, root);

  let seek = (_ms: number) => {};
  let error = "";
  const source = code.trim();
  if (source) {
    const banned = findBannedLibrary(source);
    if (banned) {
      error = `已拒绝：${banned}`;
      showNote(root, error);
      post({ type: "error", revision, message: error });
    } else {
      try {
        seek = runFilm(root, durationMs, finalizeModelCode(source));
      } catch (caught) {
        error = caught instanceof Error ? caught.message : "运行失败";
        showNote(root, error);
        post({ type: "error", revision, message: error });
      }
    }
  }

  return { code, durationMs, host, seek, error };
}

function applyFilm(code: string, durationMs: number, timeMs: number, revision: number) {
  if (!film || film.code !== code || film.durationMs !== durationMs) {
    film?.host.remove();
    film = mountFilm(code, durationMs, revision);
    stage.append(film.host);
  } else if (film.error) {
    post({ type: "error", revision, message: film.error });
  }
  film.seek(timeMs);
}

function onMessage(event: MessageEvent) {
  if (window.parent === window || event.source !== window.parent || event.origin === "null") return;
  const data = event.data as Partial<HostToPreview> | null;
  if (!data || typeof data !== "object") return;
  if (data.type === "film" && typeof data.code === "string" && typeof data.revision === "number") {
    applyFilm(data.code, Number(data.durationMs) || 0, Number(data.timeMs) || 0, data.revision);
    return;
  }
  if (data.type === "time") film?.seek(Number(data.timeMs) || 0);
}

window.addEventListener("message", onMessage);
post({ type: "ready" });
