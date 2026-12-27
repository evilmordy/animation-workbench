// Route B: 零依赖、纯 anime.js 4 时间轴驱动的微型推导/算法状态助手库。
// 严禁 CSS transition / setTimeout / rAF 状态漂移，确保 timeline.seek(t) 正反向 100% 确定性。

export type RevealStepOpts = {
  duration?: number;
  dimOpacity?: number;
  yOffset?: number;
  ease?: string;
};

export type MorphTokensOpts = {
  duration?: number;
  highlightColor?: string;
  dimFrom?: number | null;
  ease?: string;
};

export type DerivationHelper = {
  revealStep: (
    tl: { add: (target: unknown, params: Record<string, unknown>, position?: number | string) => unknown },
    lineEl: HTMLElement | SVGElement | null | undefined,
    prevLines: Array<HTMLElement | SVGElement | null | undefined> | HTMLElement | SVGElement | null | undefined,
    atMs: number,
    opts?: RevealStepOpts,
  ) => void;
  morphTokens: (
    tl: { add: (target: unknown, params: Record<string, unknown>, position?: number | string) => unknown },
    fromLineEl: Element | null | undefined,
    toLineEl: HTMLElement | SVGElement | null | undefined,
    atMs: number,
    opts?: MorphTokensOpts,
  ) => void;
  syncHighlight: (
    tl: { add: (target: unknown, params: Record<string, unknown>, position?: number | string) => unknown },
    tid: string,
    syncId: string,
    color: string,
    atMs: number,
    durationMs?: number,
  ) => void;
  stepStates: <T>(
    tl: { add: (target: unknown, params: Record<string, unknown>, position?: number | string) => unknown },
    containerEl: HTMLElement | SVGElement | null | undefined,
    states: readonly T[],
    onRender: (container: HTMLElement | SVGElement, state: T, index: number) => void,
    atMs: number,
    stepMs: number,
  ) => void;
};

/**
 * 供独立导出 animation.html 内联使用的纯 JS 工厂函数（无外部依赖、可离线运行）。
 * 同步在 src/stage-runtime.ts 与 src/export.ts 中挂载为 window.AWB 与 window.__AWB_DERIVE__。
 */
export const DERIVATION_HELPER_INLINE_JS = `(function(global){
  function createAwbHelper(scopeRoot) {
    function queryAll(sel) {
      var base = scopeRoot && scopeRoot.querySelectorAll ? scopeRoot : document;
      return Array.prototype.slice.call(base.querySelectorAll(sel));
    }
    function toList(x) {
      if (!x) return [];
      return Array.isArray(x) ? x.filter(Boolean) : [x];
    }
    function revealStep(tl, lineEl, prevLines, atMs, opts) {
      if (!tl || !lineEl) return;
      var o = opts || {};
      var dur = typeof o.duration === "number" ? o.duration : 420;
      var dim = typeof o.dimOpacity === "number" ? o.dimOpacity : 0.42;
      var dy = typeof o.yOffset === "number" ? o.yOffset : 10;
      var ease = o.ease || "outCubic";
      lineEl.style.opacity = "0";
      tl.add(lineEl, { opacity: [0, 1], y: [dy, 0], duration: dur, ease: ease }, atMs);
      var prevs = toList(prevLines);
      if (prevs.length > 0) {
        tl.add(prevs, { opacity: dim, duration: Math.min(340, dur), ease: "outQuad" }, atMs);
      }
    }
    function morphTokens(tl, fromLineEl, toLineEl, atMs, opts) {
      if (!tl || !toLineEl) return;
      var o = opts || {};
      var dur = typeof o.duration === "number" ? o.duration : 620;
      var ease = o.ease || "inOutCubic";
      var hi = o.highlightColor || "#fbbf24";
      var dimFrom = o.dimFrom === undefined ? 0.42 : o.dimFrom;
      toLineEl.style.opacity = "0";
      tl.add(toLineEl, { opacity: [0, 1], duration: Math.max(120, Math.round(dur * 0.3)), ease: "outQuad" }, atMs);
      if (fromLineEl && dimFrom !== null) {
        tl.add(fromLineEl, { opacity: dimFrom, duration: Math.max(160, Math.round(dur * 0.55)), ease: "outQuad" }, atMs);
      }
      var fromMap = Object.create(null);
      if (fromLineEl && fromLineEl.querySelectorAll) {
        var fToks = fromLineEl.querySelectorAll("[data-tid]");
        for (var i = 0; i < fToks.length; i++) {
          var id = fToks[i].getAttribute("data-tid");
          if (!id) continue;
          (fromMap[id] || (fromMap[id] = [])).push(fToks[i]);
        }
      }
      var tToks = toLineEl.querySelectorAll ? toLineEl.querySelectorAll("[data-tid]") : [];
      for (var j = 0; j < tToks.length; j++) {
        var el = tToks[j];
        var tid = el.getAttribute("data-tid");
        if (el.style && getComputedStyle(el).display === "inline") el.style.display = "inline-block";
        var bucket = tid && fromMap[tid];
        var src = bucket && bucket.length > 0 ? bucket.shift() : null;
        if (src) {
          var r1 = src.getBoundingClientRect();
          var r2 = el.getBoundingClientRect();
          var dx = r1.width > 0 && r2.width > 0 ? Math.round((r1.left - r2.left) * 10) / 10 : 0;
          var dy = r1.height > 0 && r2.height > 0 ? Math.round((r1.top - r2.top) * 10) / 10 : -24;
          tl.add(el, { x: [dx, 0], y: [dy, 0], duration: dur, ease: ease }, atMs);
        } else {
          el.style.opacity = "0";
          var delay = Math.round(dur * 0.28);
          var fadeDur = Math.max(160, Math.round(dur * 0.65));
          tl.add(el, { opacity: [0, 1], y: [8, 0], duration: fadeDur, ease: "outCubic" }, atMs + delay);
          if (hi) {
            var origColor = el.style.color || "";
            var st = { p: 0 };
            (function(node, baseColor, stateObj){
              tl.add(stateObj, {
                p: 1,
                duration: dur + 360,
                ease: "linear",
                onUpdate: function() {
                  var on = stateObj.p > 0.12 && stateObj.p < 0.88;
                  node.style.textShadow = on ? "0 0 12px " + hi : "";
                  if (baseColor === "") node.style.color = on ? hi : "";
                }
              }, atMs + delay);
            })(el, origColor, st);
          }
        }
      }
    }
    function syncHighlight(tl, tid, syncId, color, atMs, durationMs) {
      if (!tl) return;
      var dur = typeof durationMs === "number" && durationMs > 0 ? durationMs : 900;
      var col = color || "#38bdf8";
      var tokEls = tid ? queryAll('[data-tid="' + tid + '"]') : [];
      var gfxEls = syncId ? queryAll('[data-sync="' + syncId + '"]') : [];
      var tokBase = tokEls.map(function(el) { return { el: el, color: el.style.color || "", shadow: el.style.textShadow || "" }; });
      var gfxBase = gfxEls.map(function(el) { return { el: el, filter: el.style.filter || "", strokeW: el.getAttribute("stroke-width") }; });
      var st = { p: 0 };
      tl.add(st, {
        p: 1,
        duration: dur,
        ease: "linear",
        onUpdate: function() {
          var active = st.p > 0.04 && st.p < 0.96;
          for (var i = 0; i < tokBase.length; i++) {
            var b = tokBase[i];
            b.el.style.color = active ? col : b.color;
            b.el.style.textShadow = active ? "0 0 12px " + col : b.shadow;
          }
          for (var j = 0; j < gfxBase.length; j++) {
            var g = gfxBase[j];
            g.el.style.filter = active ? "drop-shadow(0 0 8px " + col + ")" : g.filter;
            if (g.strokeW !== null) {
              g.el.setAttribute("stroke-width", active ? String(Math.max(3, Number(g.strokeW) * 1.45)) : g.strokeW);
            }
          }
        }
      }, atMs);
    }
    function stepStates(tl, containerEl, states, onRender, atMs, stepMs) {
      if (!tl || !containerEl || !Array.isArray(states) || states.length === 0 || typeof onRender !== "function") return;
      var step = typeof stepMs === "number" && stepMs > 0 ? stepMs : 1000;
      var total = Math.max(1, states.length * step);
      var lastIdx = -1;
      var proxy = { idx: -0.01 };
      onRender(containerEl, states[0], 0);
      lastIdx = 0;
      tl.add(proxy, {
        idx: states.length - 0.01,
        duration: total,
        ease: "linear",
        onUpdate: function() {
          var i = Math.max(0, Math.min(states.length - 1, Math.floor(proxy.idx)));
          if (i !== lastIdx) {
            lastIdx = i;
            onRender(containerEl, states[i], i);
          }
        }
      }, atMs);
    }
    return { revealStep: revealStep, morphTokens: morphTokens, syncHighlight: syncHighlight, stepStates: stepStates };
  }
  global.__awbCreateHelper = createAwbHelper;
  global.AWB = createAwbHelper(null);
  global.__AWB_DERIVE__ = global.AWB;
})(window);`;

let installedFactory: ((root: HTMLElement | null) => DerivationHelper) | null = null;

function ensureFactory(): (root: HTMLElement | null) => DerivationHelper {
  if (installedFactory) return installedFactory;
  if (typeof window !== "undefined") {
    const win = window as unknown as Record<string, unknown>;
    if (typeof win.__awbCreateHelper !== "function") {
      new Function(DERIVATION_HELPER_INLINE_JS)();
    }
    if (typeof win.__awbCreateHelper === "function") {
      installedFactory = win.__awbCreateHelper as (root: HTMLElement | null) => DerivationHelper;
      return installedFactory;
    }
  }
  // Fallback for non-DOM Node unit tests
  installedFactory = () => ({
    revealStep: () => {},
    morphTokens: () => {},
    syncHighlight: () => {},
    stepStates: () => {},
  });
  return installedFactory;
}

/** 在运行单个动画前绑定当前舞台 root 到 window.AWB / window.__AWB_DERIVE__（兼容 Shadow DOM）。 */
export function bindDerivationHelper(root: HTMLElement | null): DerivationHelper {
  const helper = ensureFactory()(root);
  if (typeof window !== "undefined") {
    const win = window as unknown as Record<string, unknown>;
    win.AWB = helper;
    win.__AWB_DERIVE__ = helper;
  }
  return helper;
}
