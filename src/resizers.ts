export type PanelResizersHost = {
  workspace: HTMLElement;
  leftResizer: HTMLElement;
  rightResizer: HTMLElement;
  isLeftOpen: () => boolean;
  onLayoutChange?: () => void;
};

export type PanelResizers = {
  sync: () => void;
  setLeftWidth: (width: number, persist?: boolean) => void;
  setRightWidth: (width: number, persist?: boolean) => void;
  resetLeft: () => void;
  resetRight: () => void;
};

export const LEFT_SIDEBAR_KEY = "awb_left_sidebar_width";
export const RIGHT_SIDEBAR_KEY = "awb_right_sidebar_width";

export const LEFT_DEFAULT_PX = 210;
export const LEFT_MIN_PX = 170;
export const LEFT_MAX_PX = 360;

export const RIGHT_DEFAULT_PX = 412;
export const RIGHT_MIN_PX = 320;
export const RIGHT_MAX_PX = 560;

const SPLITTER_PX = 6;
const STAGE_MIN_PX = 320;

function readStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.round(Math.min(max, Math.max(min, parsed)));
  } catch {
    return fallback;
  }
}

function saveStoredWidth(key: string, width: number) {
  try {
    localStorage.setItem(key, String(Math.round(width)));
  } catch {
    // 忽略隐私模式或存储配额异常
  }
}

export function mountPanelResizers(host: PanelResizersHost): PanelResizers {
  let desiredLeft = readStoredWidth(LEFT_SIDEBAR_KEY, LEFT_DEFAULT_PX, LEFT_MIN_PX, LEFT_MAX_PX);
  let desiredRight = readStoredWidth(RIGHT_SIDEBAR_KEY, RIGHT_DEFAULT_PX, RIGHT_MIN_PX, RIGHT_MAX_PX);

  function computeEffectiveWidths(
    leftTarget: number,
    rightTarget: number,
    leftOpen: boolean,
  ): { left: number; right: number } {
    const total = host.workspace.clientWidth;
    let left = Math.min(LEFT_MAX_PX, Math.max(LEFT_MIN_PX, Math.round(leftTarget)));
    let right = Math.min(RIGHT_MAX_PX, Math.max(RIGHT_MIN_PX, Math.round(rightTarget)));

    if (total <= 0) return { left, right };

    const splitters = leftOpen ? SPLITTER_PX * 2 : SPLITTER_PX;
    const availForPanels = total - splitters - STAGE_MIN_PX;

    if (!leftOpen) {
      const maxRight = Math.max(260, Math.min(RIGHT_MAX_PX, availForPanels));
      right = Math.min(maxRight, Math.max(Math.min(RIGHT_MIN_PX, maxRight), right));
      return { left, right };
    }

    if (availForPanels < left + right) {
      // 窗口较窄时优先保留至少 320px 中央舞台，按顺序压右侧栏再压左侧栏。
      const maxRightWithMinLeft = Math.max(260, availForPanels - LEFT_MIN_PX);
      right = Math.min(right, Math.max(Math.min(RIGHT_MIN_PX, maxRightWithMinLeft), maxRightWithMinLeft));
      const maxLeft = Math.max(150, availForPanels - right);
      left = Math.min(left, Math.max(Math.min(LEFT_MIN_PX, maxLeft), maxLeft));
    }
    return { left, right };
  }

  function apply() {
    const leftOpen = host.isLeftOpen();
    host.leftResizer.hidden = !leftOpen;
    const { left, right } = computeEffectiveWidths(desiredLeft, desiredRight, leftOpen);
    host.workspace.style.setProperty("--left-width", `${left}px`);
    host.workspace.style.setProperty("--right-width", `${right}px`);
    host.leftResizer.setAttribute("aria-valuenow", String(left));
    host.rightResizer.setAttribute("aria-valuenow", String(right));
    host.onLayoutChange?.();
  }

  function setLeftWidth(width: number, persist = true) {
    const clamped = Math.round(Math.min(LEFT_MAX_PX, Math.max(LEFT_MIN_PX, width)));
    desiredLeft = clamped;
    if (persist) saveStoredWidth(LEFT_SIDEBAR_KEY, clamped);
    apply();
  }

  function setRightWidth(width: number, persist = true) {
    const clamped = Math.round(Math.min(RIGHT_MAX_PX, Math.max(RIGHT_MIN_PX, width)));
    desiredRight = clamped;
    if (persist) saveStoredWidth(RIGHT_SIDEBAR_KEY, clamped);
    apply();
  }

  function bindSplitter(side: "left" | "right", el: HTMLElement) {
    let dragging = false;
    let startX = 0;
    let startWidth = 0;

    const finishDrag = (event: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      el.classList.remove("is-dragging");
      document.body.classList.remove("is-resizing");
      if (el.hasPointerCapture(event.pointerId)) {
        el.releasePointerCapture(event.pointerId);
      }
      if (side === "left") saveStoredWidth(LEFT_SIDEBAR_KEY, desiredLeft);
      else saveStoredWidth(RIGHT_SIDEBAR_KEY, desiredRight);
      apply();
    };

    el.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      dragging = true;
      startX = event.clientX;
      const current = computeEffectiveWidths(desiredLeft, desiredRight, host.isLeftOpen());
      startWidth = side === "left" ? current.left : current.right;
      el.classList.add("is-dragging");
      document.body.classList.add("is-resizing");
      el.setPointerCapture(event.pointerId);
    });

    el.addEventListener("pointermove", (event) => {
      if (!dragging) return;
      const dx = event.clientX - startX;
      const next = side === "left" ? startWidth + dx : startWidth - dx;
      const total = host.workspace.clientWidth;
      const leftOpen = host.isLeftOpen();
      const splitters = leftOpen ? SPLITTER_PX * 2 : SPLITTER_PX;
      if (side === "left") {
        const currentRight = computeEffectiveWidths(desiredLeft, desiredRight, true).right;
        const dynamicMax = total > 0 ? Math.min(LEFT_MAX_PX, Math.max(LEFT_MIN_PX, total - splitters - STAGE_MIN_PX - currentRight)) : LEFT_MAX_PX;
        desiredLeft = Math.round(Math.min(dynamicMax, Math.max(LEFT_MIN_PX, next)));
      } else {
        const currentLeft = leftOpen ? computeEffectiveWidths(desiredLeft, desiredRight, true).left : 0;
        const dynamicMax = total > 0 ? Math.min(RIGHT_MAX_PX, Math.max(RIGHT_MIN_PX, total - splitters - STAGE_MIN_PX - currentLeft)) : RIGHT_MAX_PX;
        desiredRight = Math.round(Math.min(dynamicMax, Math.max(RIGHT_MIN_PX, next)));
      }
      apply();
    });

    el.addEventListener("pointerup", finishDrag);
    el.addEventListener("pointercancel", finishDrag);

    el.addEventListener("dblclick", () => {
      if (side === "left") setLeftWidth(LEFT_DEFAULT_PX, true);
      else setRightWidth(RIGHT_DEFAULT_PX, true);
    });

    el.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const step = event.shiftKey ? 24 : 12;
      const delta = event.key === "ArrowRight" ? step : -step;
      if (side === "left") setLeftWidth(desiredLeft + delta, true);
      else setRightWidth(desiredRight - delta, true);
    });
  }

  bindSplitter("left", host.leftResizer);
  bindSplitter("right", host.rightResizer);
  window.addEventListener("resize", () => apply());
  apply();

  return {
    sync: apply,
    setLeftWidth,
    setRightWidth,
    resetLeft: () => setLeftWidth(LEFT_DEFAULT_PX, true),
    resetRight: () => setRightWidth(RIGHT_DEFAULT_PX, true),
  };
}
