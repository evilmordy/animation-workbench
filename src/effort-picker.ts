import { byId } from "./dom";
import { REASONING_EFFORTS, type ReasoningEffort } from "./providers";
import { loadReasoningEffort, saveReasoningEffort } from "./storage";

const LABELS: Record<ReasoningEffort, string> = { off: "关闭", low: "低", medium: "中", high: "高", max: "最高" };
const HINTS: Record<ReasoningEffort, string> = {
  off: "不思考，最快最省",
  low: "少量思考，更省上下文",
  medium: "适中思考（DeepSeek 按高思考处理）",
  high: "默认",
  max: "最深思考，最耗 token",
};

/** 顶栏「思考: 高」胶囊 + 五档小菜单；Ctrl+Shift+T 循环切换。 */
export function mountEffortPicker(): void {
  const pill = byId<HTMLButtonElement>("effort-pill");
  const label = byId<HTMLSpanElement>("effort-pill-label");
  const menu = byId<HTMLDivElement>("effort-menu");
  let effort = loadReasoningEffort();

  function paint() {
    label.textContent = "思考: " + LABELS[effort];
    pill.dataset.effort = effort;
    for (const item of menu.querySelectorAll<HTMLButtonElement>("[data-effort]")) {
      item.setAttribute("aria-checked", String(item.dataset.effort === effort));
    }
  }

  function setEffort(next: ReasoningEffort) {
    effort = next;
    saveReasoningEffort(effort);
    paint();
  }

  function close() {
    menu.hidden = true;
    pill.setAttribute("aria-expanded", "false");
  }

  function open() {
    menu.hidden = false;
    pill.setAttribute("aria-expanded", "true");
    menu.querySelector<HTMLButtonElement>(`[data-effort="${effort}"]`)?.focus();
  }

  menu.replaceChildren(
    ...REASONING_EFFORTS.map((level) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "effort-item";
      item.dataset.effort = level;
      item.setAttribute("role", "menuitemradio");
      const name = document.createElement("span");
      name.textContent = LABELS[level];
      const hint = document.createElement("span");
      hint.className = "effort-hint";
      hint.textContent = HINTS[level];
      item.append(name, hint);
      item.addEventListener("click", () => {
        setEffort(level);
        close();
        pill.focus();
      });
      return item;
    }),
  );

  pill.addEventListener("click", () => (menu.hidden ? open() : close()));
  document.addEventListener("pointerdown", (event) => {
    if (!menu.hidden && !menu.contains(event.target as Node) && !pill.contains(event.target as Node)) close();
  });
  window.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "t") {
      event.preventDefault();
      const index = REASONING_EFFORTS.indexOf(effort);
      setEffort(REASONING_EFFORTS[(index + 1) % REASONING_EFFORTS.length]!);
      return;
    }
    if (event.key === "Escape" && !menu.hidden) {
      event.preventDefault();
      close();
      pill.focus();
    }
  });
  paint();
}
