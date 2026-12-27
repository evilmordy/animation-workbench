// 预览页与截图/检查页共用的隔离舞台运行时（anime.js 4 + Shadow DOM + 独立字幕层）。
import {
  animate,
  createTimeline,
  stagger,
  type AnimationParams,
  type TargetsParam,
  type TimelineParams,
} from "animejs";
import { bindDerivationHelper } from "./derivation-helper";
import { finalizeModelCode, findBannedLibrary } from "./film-code";

type Seekable = {
  pause: () => void;
  cancel?: () => void;
  seek: (time: number, muteCallbacks?: boolean | number) => void;
};

export const SHADOW_CSS = [
  ":host { display: block; width: 100%; height: 100%; position: relative; }",
  "* { box-sizing: border-box; }",
  ".root { position: relative; width: 100%; height: 100%; overflow: hidden; color: #f3f4f6;",
  '  font-family: "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif; }',
  ".note { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;",
  "  padding: 28px; text-align: center; font-size: 14px; line-height: 1.4; color: #ffb4a2; }",
  ".awb-subtitle-layer { position: absolute; left: 48px; right: 48px; bottom: 20px; z-index: 9999;",
  "  display: flex; justify-content: center; pointer-events: none; }",
  ".awb-subtitle-layer[hidden] { display: none; }",
  ".awb-subtitle-pill { max-width: 840px; padding: 8px 18px; border-radius: 8px;",
  "  background: rgba(8, 10, 14, 0.78); color: #f8fafc; font-size: 20px; line-height: 1.45;",
  "  font-weight: 500; text-align: center; white-space: pre-wrap; word-break: break-word;",
  "  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.7); border: 1px solid rgba(255, 255, 255, 0.1);",
  '  font-family: "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif; }',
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

export function runFilm(
  root: HTMLElement,
  duration: number,
  code: string,
): { seek: (ms: number) => void; dispose: () => void } {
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
  bindDerivationHelper(root);
  remember(created, fn(root, duration, animateTracked, timelineTracked, stagger));
  return {
    seek: (ms: number) => {
      const time = Math.max(0, Math.min(duration, ms));
      for (const item of created) item.seek(time, false);
    },
    dispose: () => {
      for (const item of created) {
        try { item.pause(); } catch { /* ignore */ }
        try { item.cancel?.(); } catch { /* ignore */ }
      }
      created.length = 0;
    },
  };
}

export type MountedStage = {
  host: HTMLElement;
  shadow: ShadowRoot;
  root: HTMLElement;
  seek: (ms: number) => void;
  setSubtitle: (text: string | null) => void;
  dispose: () => void;
  error: string;
};

export function mountStageFilm(code: string, durationMs: number, container?: HTMLElement): MountedStage {
  const host = document.createElement("div");
  host.className = "layer";
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = SHADOW_CSS;
  const root = document.createElement("div");
  root.className = "root";
  const subtitleLayer = document.createElement("div");
  subtitleLayer.className = "awb-subtitle-layer";
  subtitleLayer.hidden = true;
  const subtitlePill = document.createElement("div");
  subtitlePill.className = "awb-subtitle-pill";
  subtitleLayer.append(subtitlePill);
  shadow.append(style, root, subtitleLayer);
  if (container) container.append(host);

  let lastSubtitle: string | null = null;
  const setSubtitle = (text: string | null) => {
    const clean = text && text.trim() ? text.trim() : null;
    if (clean === lastSubtitle) return;
    lastSubtitle = clean;
    if (!clean) {
      subtitlePill.textContent = "";
      subtitleLayer.hidden = true;
      return;
    }
    subtitlePill.textContent = clean;
    subtitleLayer.hidden = false;
  };

  let seek = (_ms: number) => {};
  let disposeAnimations = () => {};
  let error = "";
  const source = code.trim();
  if (source) {
    const banned = findBannedLibrary(source);
    if (banned) {
      error = "已拒绝：" + banned;
    } else {
      try {
        const runtime = runFilm(root, durationMs, finalizeModelCode(source));
        seek = runtime.seek;
        disposeAnimations = runtime.dispose;
      } catch (err) {
        error = err instanceof Error ? err.message : "运行失败";
      }
    }
  }
  const dispose = () => {
    disposeAnimations();
    host.remove();
  };
  return { host, shadow, root, seek, setSubtitle, dispose, error };
}
