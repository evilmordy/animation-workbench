import animeUmd from "./vendor/anime.umd.min.js?raw";
import { DERIVATION_HELPER_INLINE_JS } from "./derivation-helper";
import { STAGE_HEIGHT, STAGE_WIDTH } from "./shared";
import { isMultiScene } from "./subtitles";
import type { Project, ProjectScene, SubtitleLine } from "./types";

function escapeInlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, "<\\/");
}

export function buildFilmHtml(project: Project): string {
  const durationMs = Math.max(0, Math.round(project.durationMs));
  const scenes: ProjectScene[] = isMultiScene(project)
    ? project.scenes!.map((scene) => ({
        id: scene.id,
        title: scene.title,
        durationMs: Math.max(0, Math.round(scene.durationMs)),
        code: scene.code ?? "",
      }))
    : [{ id: "main", title: "整片", durationMs, code: project.code ?? "" }];
  const subtitles: SubtitleLine[] = Array.isArray(project.subtitles) ? project.subtitles : [];
  const showSubtitles = project.showSubtitles !== false;
  const scenesLiteral = escapeInlineJson(scenes);
  const subtitlesLiteral = escapeInlineJson(subtitles);
  // Escape </script> so an adversarial/odd UMD never breaks out of the classic script tag.
  const runtime = String(animeUmd).replace(/<\/script/gi, "<\\/script");
  const derivationRuntime = DERIVATION_HELPER_INLINE_JS.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <title>成片</title>
    <style>
      :root { color-scheme: dark; }
      html, body {
        margin: 0;
        min-height: 100%;
        background: #050505;
        color: #f3f4f6;
        font: 14px/1.4 "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
      }
      body {
        display: grid;
        place-items: center;
        gap: 16px;
        padding: 24px;
        box-sizing: border-box;
      }
      #stage {
        position: relative;
        width: ${STAGE_WIDTH}px;
        height: ${STAGE_HEIGHT}px;
        max-width: 100%;
        aspect-ratio: ${STAGE_WIDTH} / ${STAGE_HEIGHT};
        overflow: hidden;
        background: #050505;
        border: 1px solid #2a2d33;
        border-radius: 8px;
      }
      .root {
        position: relative;
        width: 100%;
        height: 100%;
        overflow: hidden;
      }
      .note {
        position: absolute;
        inset: 0;
        display: grid;
        place-items: center;
        padding: 24px;
        text-align: center;
        color: #ffb4a2;
      }
      .awb-subtitle-layer {
        position: absolute;
        left: 48px;
        right: 48px;
        bottom: 20px;
        z-index: 9999;
        display: flex;
        justify-content: center;
        pointer-events: none;
      }
      .awb-subtitle-layer[hidden] { display: none; }
      .awb-subtitle-pill {
        max-width: 840px;
        padding: 8px 18px;
        border-radius: 8px;
        background: rgba(8, 10, 14, 0.78);
        color: #f8fafc;
        font-size: 20px;
        line-height: 1.45;
        font-weight: 500;
        text-align: center;
        white-space: pre-wrap;
        word-break: break-word;
        text-shadow: 0 1px 3px rgba(0, 0, 0, 0.7);
        border: 1px solid rgba(255, 255, 255, 0.1);
      }
      .controls {
        display: flex;
        align-items: center;
        gap: 10px;
        width: min(100%, ${STAGE_WIDTH}px);
      }
      .transport {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        padding: 3px;
        border-radius: 8px;
        background: #14171c;
        border: 1px solid #2b3038;
      }
      button {
        appearance: none;
        border: 0;
        background: transparent;
        color: #d5d7dc;
        border-radius: 6px;
        cursor: pointer;
        transition: background 120ms ease, color 120ms ease;
      }
      button:hover:not(:disabled) { background: rgba(255, 255, 255, 0.1); color: #ffffff; }
      button:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 1px; }
      button:disabled { opacity: 0.36; cursor: default; }
      .icon-btn {
        width: 30px;
        height: 30px;
        padding: 0;
        display: grid;
        place-items: center;
      }
      .icon-btn-play {
        background: rgba(255, 255, 255, 0.08);
        color: #f3f4f6;
      }
      .icon-btn-play[aria-pressed="true"] {
        background: rgba(138, 180, 248, 0.22);
        color: #ffffff;
      }
      .icon { width: 15px; height: 15px; display: block; fill: currentColor; }
      .icon[hidden] { display: none; }
      .rate {
        height: 30px;
        padding: 0 9px;
        border: 1px solid #2b3038;
        background: #14171c;
        font-size: 12px;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .rate[aria-pressed="true"] {
        border-color: #8ab4f8;
        color: #ffffff;
      }
      .scene-badge {
        font-size: 12px;
        color: #9aa0a6;
        max-width: 180px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      input[type="range"] { flex: 1; }
      .mono { font-variant-numeric: tabular-nums; min-width: 5.5em; }
    </style>
  </head>
  <body>
    <div id="stage">
      <div id="scene-host" class="root"></div>
      <div id="subtitle-layer" class="awb-subtitle-layer" hidden><div id="subtitle-pill" class="awb-subtitle-pill"></div></div>
    </div>
    <div class="controls">
      <div class="transport" role="group" aria-label="播放控制">
        <button id="jump-start" class="icon-btn" type="button" title="跳到片头（Home）" aria-label="跳到片头（Home）">
          <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3" width="1.7" height="10" rx="0.5"/><path d="M13 3.4 6 8l7 4.6Z"/></svg>
        </button>
        <button id="prev-breakpoint" class="icon-btn" type="button" title="跳到上一个断点" aria-label="跳到上一个断点">
          <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.2 8 4.7 5.5 7.2 8 4.7 10.5Z"/><path d="M13.4 3.6 7.8 8l5.6 4.4Z"/></svg>
        </button>
        <button id="play" class="icon-btn icon-btn-play" type="button" title="播放（空格）" aria-label="播放" aria-pressed="false">
          <svg class="icon icon-play" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.8 3 12.8 8 4.8 13Z"/></svg>
          <svg class="icon icon-pause" viewBox="0 0 16 16" aria-hidden="true" hidden><rect x="4" y="3" width="2.6" height="10" rx="0.6"/><rect x="9.4" y="3" width="2.6" height="10" rx="0.6"/></svg>
        </button>
        <button id="next-breakpoint" class="icon-btn" type="button" title="跳到下一个断点" aria-label="跳到下一个断点">
          <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.6 3.6 8.2 8l-5.6 4.4Z"/><path d="M8.8 8 11.3 5.5 13.8 8 11.3 10.5Z"/></svg>
        </button>
        <button id="jump-end" class="icon-btn" type="button" title="跳到片尾（End）" aria-label="跳到片尾（End）">
          <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.4 10 8l-7 4.6Z"/><rect x="11.8" y="3" width="1.7" height="10" rx="0.5"/></svg>
        </button>
      </div>
      <button id="rate" class="rate" type="button" title="倍速 1×，点击或按 \\ 切换 0.5× / 1× / 2×" aria-label="倍速 1×">1×</button>
      ${subtitles.length > 0 ? `<button id="subtitle-toggle" class="rate" type="button" aria-pressed="${showSubtitles ? "true" : "false"}" title="切换字幕显示">字幕</button>` : ""}
      ${scenes.length > 1 ? `<span id="scene-badge" class="scene-badge"></span>` : ""}
      <input id="seek" type="range" min="0" max="${durationMs}" value="0" step="1" />
      <span id="time" class="mono">0:00.0</span>
    </div>
    <script>
${runtime}
    </script>
    <script>
      ${derivationRuntime}
    </script>
    <script>
      const { animate, createTimeline, stagger } = globalThis.anime;

      const durationMs = ${durationMs};
      const SCENES = ${scenesLiteral};
      const SUBTITLES = ${subtitlesLiteral};
      let showSubtitles = ${showSubtitles ? "true" : "false"};

      const sceneHost = document.getElementById("scene-host");
      const subtitleLayer = document.getElementById("subtitle-layer");
      const subtitlePill = document.getElementById("subtitle-pill");
      const subtitleToggle = document.getElementById("subtitle-toggle");
      const sceneBadge = document.getElementById("scene-badge");
      const playButton = document.getElementById("play");
      const playIcon = playButton.querySelector(".icon-play");
      const pauseIcon = playButton.querySelector(".icon-pause");
      const jumpStartButton = document.getElementById("jump-start");
      const prevBreakpointButton = document.getElementById("prev-breakpoint");
      const nextBreakpointButton = document.getElementById("next-breakpoint");
      const jumpEndButton = document.getElementById("jump-end");
      const breakpoints = ${escapeInlineJson(
        [...(project.breakpoints ?? [])].map((point) => Math.round(point.timeMs)).filter((t) => Number.isFinite(t)).sort((a, b) => a - b),
      )};
      const rateButton = document.getElementById("rate");
      const RATES = [0.5, 1, 2];
      const STEP_MS = 100;
      const STEP_LARGE_MS = 1000;
      const seekInput = document.getElementById("seek");
      const timeLabel = document.getElementById("time");

      const offsets = [];
      let cursor = 0;
      for (let i = 0; i < SCENES.length; i += 1) {
        const sc = SCENES[i];
        const startMs = cursor;
        const endMs = startMs + Math.max(0, Math.round(sc.durationMs || 0));
        offsets.push({ index: i, scene: sc, startMs, endMs });
        cursor = endMs;
      }

      function formatTime(ms) {
        const total = Math.max(0, Math.round(ms));
        const minutes = Math.floor(total / 60000);
        const seconds = Math.floor((total % 60000) / 1000);
        const tenths = Math.floor((total % 1000) / 100);
        return minutes + ":" + String(seconds).padStart(2, "0") + "." + tenths;
      }

      function showNote(message) {
        sceneHost.replaceChildren();
        const note = document.createElement("p");
        note.className = "note";
        note.textContent = message;
        sceneHost.append(note);
      }

      function remember(created, value) {
        if (Array.isArray(value)) {
          value.forEach((item) => remember(created, item));
          return;
        }
        if (!value || typeof value !== "object") return;
        if (typeof value.seek !== "function" || typeof value.pause !== "function") return;
        if (created.includes(value)) return;
        value.pause();
        created.push(value);
      }

      function mountScene(scene) {
        const root = document.createElement("div");
        root.className = "root";
        sceneHost.replaceChildren(root);
        if (!scene.code || !scene.code.trim()) {
          showNote("当前幕还没有成片代码");
          return () => {};
        }
        const created = [];
        const animateTracked = (targets, parameters) => {
          const animation = animate(targets, { ...parameters, autoplay: false });
          animation.pause();
          remember(created, animation);
          return animation;
        };
        const timelineTracked = (parameters) => {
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
          '"use strict";\\n' + scene.code,
        );
        if (typeof window.__awbCreateHelper === "function") {
          window.AWB = window.__AWB_DERIVE__ = window.__awbCreateHelper(root);
        }
        remember(created, fn(root, scene.durationMs, animateTracked, timelineTracked, stagger));
        return (ms) => {
          const time = Math.max(0, Math.min(scene.durationMs, ms));
          for (const item of created) item.seek(time, false);
        };
      }

      function resolveScene(ms) {
        const clamped = Math.max(0, ms);
        for (let i = 0; i < offsets.length; i += 1) {
          const entry = offsets[i];
          if (clamped < entry.endMs || i === offsets.length - 1) {
            return { entry, localMs: Math.max(0, Math.min(entry.scene.durationMs, clamped - entry.startMs)) };
          }
        }
        return null;
      }

      function findSubtitle(ms) {
        if (!showSubtitles || SUBTITLES.length === 0) return null;
        let lo = 0;
        let hi = SUBTITLES.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const item = SUBTITLES[mid];
          if (ms < item.startMs) hi = mid - 1;
          else if (ms >= item.endMs) lo = mid + 1;
          else return item.text;
        }
        return null;
      }

      let activeSceneId = null;
      let activeSeek = () => {};
      let playing = false;
      let playhead = 0;
      let last = 0;
      let raf = 0;
      let rate = 1;

      function seek(ms) {
        if (!animate || !createTimeline || !stagger) {
          showNote("缺少 anime.js 运行时");
          return;
        }
        const resolved = resolveScene(ms);
        if (resolved) {
          if (activeSceneId !== resolved.entry.scene.id) {
            activeSceneId = resolved.entry.scene.id;
            try {
              activeSeek = mountScene(resolved.entry.scene);
            } catch (error) {
              activeSeek = () => {};
              showNote(error instanceof Error ? error.message : "运行失败");
            }
          }
          if (sceneBadge) {
            sceneBadge.textContent = (resolved.entry.index + 1) + "/" + offsets.length + " · " + resolved.entry.scene.title;
          }
          activeSeek(resolved.localMs);
        }
        const sub = findSubtitle(ms);
        if (sub) {
          subtitlePill.textContent = sub;
          subtitleLayer.hidden = false;
        } else {
          subtitlePill.textContent = "";
          subtitleLayer.hidden = true;
        }
      }

      window.__awbSeek = (ms) => {
        stop();
        playhead = Math.max(0, Math.min(durationMs, Number(ms) || 0));
        paint();
      };

      function paint() {
        seekInput.value = String(playhead);
        timeLabel.textContent = formatTime(playhead);
        const atStart = playhead <= 0;
        const atEnd = playhead >= durationMs;
        const prev = adjacentBreakpoint(-1);
        const next = adjacentBreakpoint(1);
        const hasPoints = breakpoints.length > 0;
        jumpStartButton.disabled = atStart;
        jumpEndButton.disabled = atEnd;
        prevBreakpointButton.disabled = prev === null;
        nextBreakpointButton.disabled = next === null;
        const startTip = atStart ? "已在片头" : "跳到片头（Home）";
        const endTip = atEnd ? "已在片尾" : "跳到片尾（End）";
        const prevTip = prev !== null ? "跳到上一个断点" : hasPoints ? "前面没有断点" : "还没有断点";
        const nextTip = next !== null ? "跳到下一个断点" : hasPoints ? "后面没有断点" : "还没有断点";
        jumpStartButton.title = startTip;
        jumpStartButton.setAttribute("aria-label", startTip);
        jumpEndButton.title = endTip;
        jumpEndButton.setAttribute("aria-label", endTip);
        prevBreakpointButton.title = prevTip;
        prevBreakpointButton.setAttribute("aria-label", prevTip);
        nextBreakpointButton.title = nextTip;
        nextBreakpointButton.setAttribute("aria-label", nextTip);
        seek(playhead);
      }

      function adjacentBreakpoint(direction) {
        if (direction === 1) {
          const next = breakpoints.find((time) => time > playhead + 0.5);
          return next === undefined ? null : next;
        }
        for (let i = breakpoints.length - 1; i >= 0; i -= 1) {
          if (breakpoints[i] < playhead - 0.5) return breakpoints[i];
        }
        return null;
      }

      function jumpTo(time) {
        stop();
        playhead = Math.max(0, Math.min(durationMs, time));
        paint();
      }

      function paintPlayState() {
        playIcon.toggleAttribute("hidden", playing);
        pauseIcon.toggleAttribute("hidden", !playing);
        const tip = playing ? "暂停（空格）" : "播放（空格）";
        playButton.title = tip;
        playButton.setAttribute("aria-label", playing ? "暂停" : "播放");
        playButton.setAttribute("aria-pressed", playing ? "true" : "false");
      }

      function stop() {
        playing = false;
        paintPlayState();
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
      }

      function tick(now) {
        if (!playing) return;
        playhead = Math.min(durationMs, playhead + (now - last) * rate);
        last = now;
        paint();
        if (playhead >= durationMs) {
          stop();
          return;
        }
        raf = requestAnimationFrame(tick);
      }

      paint();

      function togglePlay() {
        if (playing) {
          stop();
          return;
        }
        if (playhead >= durationMs) playhead = 0;
        playing = true;
        paintPlayState();
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }

      function stepBy(direction, large) {
        const step = large ? STEP_LARGE_MS : STEP_MS;
        jumpTo(playhead + direction * step);
      }

      function cycleRate() {
        const index = RATES.indexOf(rate);
        rate = RATES[(index + 1) % RATES.length];
        const label = rate + "×";
        rateButton.textContent = label;
        rateButton.title = "倍速 " + label + "，点击或按 \\ 切换 0.5× / 1× / 2×";
        rateButton.setAttribute("aria-label", "倍速 " + label);
      }

      function isTypingTarget(target) {
        if (!(target instanceof HTMLElement)) return false;
        if (target.isContentEditable) return true;
        const tag = target.tagName;
        if (tag === "TEXTAREA" || tag === "SELECT") return true;
        if (tag !== "INPUT") return false;
        const type = (target.getAttribute("type") || "text").toLowerCase();
        return type !== "range" && type !== "button";
      }

      playButton.addEventListener("click", togglePlay);
      jumpStartButton.addEventListener("click", () => jumpTo(0));
      jumpEndButton.addEventListener("click", () => jumpTo(durationMs));
      prevBreakpointButton.addEventListener("click", () => {
        const target = adjacentBreakpoint(-1);
        if (target !== null) jumpTo(target);
      });
      nextBreakpointButton.addEventListener("click", () => {
        const target = adjacentBreakpoint(1);
        if (target !== null) jumpTo(target);
      });
      rateButton.addEventListener("click", cycleRate);
      if (subtitleToggle) {
        subtitleToggle.addEventListener("click", () => {
          showSubtitles = !showSubtitles;
          subtitleToggle.setAttribute("aria-pressed", showSubtitles ? "true" : "false");
          paint();
        });
      }
      seekInput.addEventListener("input", () => {
        stop();
        playhead = Number(seekInput.value) || 0;
        paint();
      });

      window.addEventListener("keydown", (event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
        if (isTypingTarget(event.target)) return;
        if (event.key === " " || event.code === "Space") {
          event.preventDefault();
          togglePlay();
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          stepBy(event.key === "ArrowLeft" ? -1 : 1, event.shiftKey);
          return;
        }
        if (event.key === "\\\\") {
          event.preventDefault();
          cycleRate();
          return;
        }
        if (event.key === "Home" || event.key === "End") {
          event.preventDefault();
          jumpTo(event.key === "Home" ? 0 : durationMs);
        }
      });
    </script>
  </body>
</html>
`;
}
