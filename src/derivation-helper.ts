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
  stagger?: number;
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
      var dur = typeof o.duration === "number" ? o.duration : 480;
      var dim = typeof o.dimOpacity === "number" ? o.dimOpacity : 0.42;
      var dy = typeof o.yOffset === "number" ? o.yOffset : 8;
      var ease = o.ease || "outCubic";
      lineEl.style.opacity = "0";
      tl.add(lineEl, { opacity: [0, 1], y: [dy, 0], duration: dur, ease: ease }, atMs);
      var prevs = toList(prevLines);
      if (prevs.length > 0) {
        tl.add(prevs, { opacity: dim, duration: Math.min(350, dur), ease: "outCubic" }, atMs);
      }
    }
    // 不受 transform 影响的布局坐标（沿 offsetParent 链累加），避免上一帧动画残留的位移污染测量。
    function layoutPos(el) {
      var x = 0;
      var y = 0;
      var node = el;
      while (node) {
        x += node.offsetLeft || 0;
        y += node.offsetTop || 0;
        node = node.offsetParent;
      }
      return { x: x, y: y, w: el.offsetWidth || 0, h: el.offsetHeight || 0 };
    }
    function prepToken(el) {
      if (!el || !el.style) return;
      var disp = "";
      try { disp = getComputedStyle(el).display; } catch (e) { disp = ""; }
      if (disp === "inline" || disp === "") el.style.display = "inline-block";
      el.style.verticalAlign = "baseline";
    }
    function morphTokens(tl, fromLineEl, toLineEl, atMs, opts) {
      if (!tl || !toLineEl) return;
      var o = opts || {};
      var dur = typeof o.duration === "number" ? o.duration : 640;
      var ease = o.ease || "inOutCubic";
      var hi = o.highlightColor || "#fbbf24";
      var dimFrom = o.dimFrom === undefined ? 0.42 : o.dimFrom;
      var stagger = typeof o.stagger === "number" ? o.stagger : 32;
      // 新行整体保持可见：共有项要从上一行滑过来，不能被整行淡入盖住。
      toLineEl.style.opacity = "1";
      if (fromLineEl && dimFrom !== null) {
        tl.add(fromLineEl, { opacity: dimFrom, duration: 350, ease: "outCubic" }, atMs);
      }
      var fromMap = Object.create(null);
      if (fromLineEl && fromLineEl.querySelectorAll) {
        var fToks = fromLineEl.querySelectorAll("[data-tid]");
        for (var i = 0; i < fToks.length; i++) {
          var id = fToks[i].getAttribute("data-tid");
          if (!id) continue;
          prepToken(fToks[i]);
          (fromMap[id] || (fromMap[id] = [])).push(fToks[i]);
        }
      }
      var tToks = toLineEl.querySelectorAll ? toLineEl.querySelectorAll("[data-tid]") : [];
      var sharedOrder = 0;
      var glideEnd = atMs;
      var newcomers = [];
      for (var j = 0; j < tToks.length; j++) {
        var el = tToks[j];
        prepToken(el);
        var tid = el.getAttribute("data-tid");
        var bucket = tid && fromMap[tid];
        var src = bucket && bucket.length > 0 ? bucket.shift() : null;
        if (src) {
          var p1 = layoutPos(src);
          var p2 = layoutPos(el);
          var dx = p1.w > 0 && p2.w > 0 ? Math.round((p1.x - p2.x) * 10) / 10 : 0;
          // 用底边对齐而不是顶边：上下标让盒子高度不同，按顶边对齐会让终点看起来偏离基线。
          var dy = p1.w > 0 && p2.w > 0 ? Math.round(((p1.y + p1.h) - (p2.y + p2.h)) * 10) / 10 : 0;
          var delay = sharedOrder * stagger;
          sharedOrder += 1;
          tl.add(el, { x: [dx, 0], y: [dy, 0], duration: dur, ease: ease }, atMs + delay);
          glideEnd = Math.max(glideEnd, atMs + delay + dur);
        } else {
          newcomers.push(el);
        }
      }
      // 非 token 的文字（等号、加号等）轻柔淡入，避免突然跳出。
      var fadeDelay = Math.round(dur * 0.3);
      for (var c = 0; c < toLineEl.childNodes.length; c++) {
        var child = toLineEl.childNodes[c];
        if (child.nodeType === 3 && child.textContent && child.textContent.trim()) {
          var wrap = document.createElement("span");
          wrap.setAttribute("data-awb-plain", "1");
          child.parentNode.replaceChild(wrap, child);
          wrap.appendChild(child);
          child = wrap;
        }
        if (child.nodeType !== 1) continue;
        if (child.hasAttribute && (child.hasAttribute("data-tid") || (child.querySelector && child.querySelector("[data-tid]")))) continue;
        child.style.opacity = "0";
        tl.add(child, { opacity: [0, 1], duration: 360, ease: "outCubic" }, atMs + fadeDelay);
      }
      // 新增项在共有项开始滑动约 180ms 后再淡入，让视线先跟上旧项去了哪里。
      for (var n = 0; n < newcomers.length; n++) {
        var nel = newcomers[n];
        nel.style.opacity = "0";
        var ndelay = 180 + n * stagger;
        tl.add(nel, { opacity: [0, 1], y: [6, 0], duration: Math.max(320, Math.round(dur * 0.7)), ease: "outCubic" }, atMs + ndelay);
        if (hi) {
          var origColor = nel.style.color || "";
          var st = { p: 0 };
          (function(node, baseColor, stateObj){
            tl.add(stateObj, {
              p: [0, 1],
              duration: dur + 360,
              ease: "linear",
              onUpdate: function() {
                var on = stateObj.p > 0.12 && stateObj.p < 0.88;
                node.style.textShadow = on ? "0 0 10px " + hi : "";
                if (baseColor === "") node.style.color = on ? hi : "";
              }
            }, atMs + ndelay);
          })(nel, origColor, st);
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
