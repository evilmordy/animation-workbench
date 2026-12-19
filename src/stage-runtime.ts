// 预览页与截图/检查页共用的隔离舞台运行时（anime.js 4 + Shadow DOM）。
import {
  animate,
  createTimeline,
  stagger,
  type AnimationParams,
  type TargetsParam,
  type TimelineParams,
} from "animejs";
import { finalizeModelCode, findBannedLibrary } from "./film-code";

type Seekable = {
  pause: () => void;
  seek: (time: number, muteCallbacks?: boolean | number) => void;
};

export const SHADOW_CSS = [
  ":host { display: block; width: 100%; height: 100%; }",
  "* { box-sizing: border-box; }",
  ".root { position: relative; width: 100%; height: 100%; overflow: hidden; color: #f3f4f6;",
  '  font-family: "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif; }',
  ".note { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;",
  "  padding: 28px; text-align: center; font-size: 14px; line-height: 1.4; color: #ffb4a2; }",
].join("\n");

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

export function runFilm(root: HTMLElement, duration: number, code: string): (ms: number) => void {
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
    '"use strict";\n' + code,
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

export type MountedStage = {
  host: HTMLElement;
  shadow: ShadowRoot;
  root: HTMLElement;
  seek: (ms: number) => void;
  error: string;
};

export function mountStageFilm(code: string, durationMs: number): MountedStage {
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
      error = "已拒绝：" + banned;
    } else {
      try {
        seek = runFilm(root, durationMs, finalizeModelCode(source));
      } catch (err) {
        error = err instanceof Error ? err.message : "运行失败";
      }
    }
  }
  return { host, shadow, root, seek, error };
}
