import animeUmd from "./vendor/anime.umd.min.js?raw";
import { STAGE_HEIGHT, STAGE_WIDTH } from "./shared";
import type { Project } from "./types";

export function buildFilmHtml(project: Project): string {
  const durationMs = Math.max(0, Math.round(project.durationMs));
  const codeLiteral = JSON.stringify(project.code ?? "");
  // Escape </script> so an adversarial/odd UMD never breaks out of the classic script tag.
  const runtime = String(animeUmd).replace(/<\/script/gi, "<\\/script");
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
      .controls {
        display: flex;
        align-items: center;
        gap: 12px;
        width: min(100%, ${STAGE_WIDTH}px);
      }
      button {
        appearance: none;
        border: 1px solid #3a3f47;
        background: #1c1f24;
        color: inherit;
        border-radius: 6px;
        padding: 6px 12px;
        cursor: pointer;
      }
      button:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 1px; }
      .jump, .rate { padding: 6px 10px; font-variant-numeric: tabular-nums; white-space: nowrap; }
      button:disabled { opacity: 0.4; cursor: default; }
      input[type="range"] { flex: 1; }
      .mono { font-variant-numeric: tabular-nums; min-width: 5.5em; }
    </style>
  </head>
  <body>
    <div id="stage"></div>
    <div class="controls">
      <button id="jump-start" class="jump" type="button" title="跳到片头（Home）" aria-label="片头">片头</button>
      <button id="prev-breakpoint" class="jump" type="button" title="跳到上一个断点" aria-label="上一个断点">上一个断点</button>
      <button id="play" type="button">播放</button>
      <button id="next-breakpoint" class="jump" type="button" title="跳到下一个断点" aria-label="下一个断点">下一个断点</button>
      <button id="jump-end" class="jump" type="button" title="跳到片尾（End）" aria-label="片尾">片尾</button>
      <button id="rate" class="rate" type="button" title="倍速 1×，点击或按 \\ 切换 0.5× / 1× / 2×" aria-label="倍速 1×">1×</button>
      <input id="seek" type="range" min="0" max="${durationMs}" value="0" step="1" />
      <span id="time" class="mono">0:00.0</span>
    </div>
    <script>
${runtime}
    </script>
    <script>
      const { animate, createTimeline, stagger } = globalThis.anime;

      const durationMs = ${durationMs};
      const code = ${codeLiteral};
      const stage = document.getElementById("stage");
      const playButton = document.getElementById("play");
      const jumpStartButton = document.getElementById("jump-start");
      const prevBreakpointButton = document.getElementById("prev-breakpoint");
      const nextBreakpointButton = document.getElementById("next-breakpoint");
      const jumpEndButton = document.getElementById("jump-end");
      const breakpoints = ${JSON.stringify(
        [...(project.breakpoints ?? [])].map((point) => Math.round(point.timeMs)).filter((t) => Number.isFinite(t)).sort((a, b) => a - b),
      )};
      const rateButton = document.getElementById("rate");
      const RATES = [0.5, 1, 2];
      const STEP_MS = 100;
      const STEP_LARGE_MS = 1000;
      const seekInput = document.getElementById("seek");
      const timeLabel = document.getElementById("time");

      function formatTime(ms) {
        const total = Math.max(0, Math.round(ms));
        const minutes = Math.floor(total / 60000);
        const seconds = Math.floor((total % 60000) / 1000);
        const tenths = Math.floor((total % 1000) / 100);
        return minutes + ":" + String(seconds).padStart(2, "0") + "." + tenths;
      }

      function showNote(message) {
        stage.replaceChildren();
        const note = document.createElement("p");
        note.className = "note";
        note.textContent = message;
        stage.append(note);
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

      function mount(codeText) {
        const root = document.createElement("div");
        root.className = "root";
        stage.replaceChildren(root);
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
          '"use strict";\\n' + codeText,
        );
        remember(created, fn(root, durationMs, animateTracked, timelineTracked, stagger));
        return (ms) => {
          const time = Math.max(0, Math.min(durationMs, ms));
          for (const item of created) item.seek(time, true);
        };
      }

      let seek = () => {};
      let playing = false;
      let playhead = 0;
      let last = 0;
      let raf = 0;
      let rate = 1;

      function paint() {
        seekInput.value = String(playhead);
        timeLabel.textContent = formatTime(playhead);
        jumpStartButton.disabled = playhead <= 0;
        jumpEndButton.disabled = playhead >= durationMs;
        prevBreakpointButton.disabled = adjacentBreakpoint(-1) === null;
        nextBreakpointButton.disabled = adjacentBreakpoint(1) === null;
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

      function stop() {
        playing = false;
        playButton.textContent = "播放";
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

      try {
        if (!code.trim()) showNote("还没有成片代码");
        else if (!animate || !createTimeline || !stagger) showNote("缺少 anime.js 运行时");
        else seek = mount(code);
      } catch (error) {
        showNote(error instanceof Error ? error.message : "运行失败");
      }
      paint();

      function togglePlay() {
        if (playing) {
          stop();
          return;
        }
        if (playhead >= durationMs) playhead = 0;
        playing = true;
        playButton.textContent = "暂停";
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }

      /** 键盘 ← / → 步进是绝对时间，不受倍速影响；播放中步进先暂停。 */
      function stepBy(direction, large) {
        const step = large ? STEP_LARGE_MS : STEP_MS;
        jumpTo(playhead + direction * step);
      }

      function cycleRate() {
        const index = RATES.indexOf(rate);
        rate = RATES[(index + 1) % RATES.length];
        const label = rate + "×";
        rateButton.textContent = label;
        rateButton.title = "倍速 " + label + "，点击或按 \\\\ 切换 0.5× / 1× / 2×";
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
