/**
 * 快捷键帮助浮层：? 打开 / 关闭，Esc 关闭。
 * 这里只放纯判断和列表数据，方便自检；DOM 在 main.ts 里接。
 */

export type ShortcutHelpRow = {
  /** 每个元素渲染成一个 <kbd>；元素里用「 / 」分隔同组的几个键。 */
  keys: string[];
  label: string;
};

/** 帮助浮层列出的快捷键，与 main.ts / timeline-ui.ts 里实际绑定的一致。 */
export const SHORTCUT_HELP_ROWS: readonly ShortcutHelpRow[] = [
  { keys: ["空格"], label: "播放 / 暂停" },
  { keys: ["← / →", ", / ."], label: "后退 / 前进 0.1 秒；按住 Shift 为 1 秒" },
  { keys: ["[ / ]"], label: "跳到上一个 / 下一个时间标记（断点 + 参考分割）" },
  { keys: ["\\"], label: "预览倍速循环 0.5× / 1× / 2×" },
  { keys: ["Home / End"], label: "跳到片头 / 片尾（播放中先暂停）" },
  { keys: ["点击时间"], label: "可输入精确位置（Enter 跳转，Esc 取消）" },
  { keys: ["Alt + ← / →"], label: "选中的断点 / 参考分割微调 0.1 秒；按住 Shift 为 1 秒（片段不微调）" },
  { keys: ["Delete / Backspace"], label: "删除选中的断点 / 片段 / 参考" },
  { keys: ["复制代码按钮"], label: "复制成片代码到剪贴板" },
  { keys: ["Ctrl/Cmd+Z"], label: "撤销" },
  { keys: ["Ctrl/Cmd+Shift+Z", "Ctrl/Cmd+Y"], label: "重做" },
  { keys: ["Ctrl/Cmd+S", "Ctrl/Cmd+O"], label: "保存 / 打开工作区（桌面）" },
  { keys: ["Esc"], label: "关闭帮助 / 设置、取消生成、回到整片" },
  { keys: ["Alt + 拖时间轴"], label: "播放头吸附到最近的断点或参考分割" },
  { keys: ["Ctrl/Cmd + 滚轮"], label: "时间轴横向缩放 1×～8×（以指针下时间为锚）" },
  { keys: ["双击标尺"], label: "复位时间轴缩放为 1×（横向滚动归零）" },
  { keys: ["Ctrl/Cmd+D"], label: "复制选中的片段 / 断点，右移 1 秒（越界往回夹），prompt 一并复制" },
  { keys: ["Ctrl/Cmd+K"], label: "打开模型快切面板（多厂商 / 模型搜索切换）" },
  { keys: ["Ctrl/Cmd+B"], label: "展开 / 收起左侧工作区文件栏" },
  { keys: ["?"], label: "打开 / 关闭本帮助" },
];

/** ? 键（Shift+/ 打出的问号）切换帮助。按打出的字符判断，只打出 / 时不算。 */
export function isHelpToggleKey(key: string): boolean {
  return key === "?";
}

export type HelpKeyInput = {
  key: string;
  helpOpen: boolean;
  settingsOpen: boolean;
  /** 焦点在输入框 / 文本域 / 可编辑区（含 select）。 */
  typing: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  composing?: boolean;
};

export type HelpKeyAction = "open" | "close" | "none";

/**
 * 帮助浮层对按键的反应：
 * - Esc：帮助开着就关帮助（调用方据此不再做关设置 / 取消生成 / 回整片）。
 * - ?：设置层开着不抢；帮助关着且焦点在打字目标里不抢（让用户能打问号）；否则开 / 关。
 * - 带 Ctrl / Cmd / Alt 或输入法组字中的 ? 不算。
 */
export function helpKeyAction(input: HelpKeyInput): HelpKeyAction {
  if (input.key === "Escape") return input.helpOpen ? "close" : "none";
  if (input.composing) return "none";
  if (!isHelpToggleKey(input.key)) return "none";
  if (input.ctrlKey || input.metaKey || input.altKey) return "none";
  if (input.settingsOpen) return "none";
  if (input.helpOpen) return "close";
  if (input.typing) return "none";
  return "open";
}

/** Delete 或 Backspace：有选中的片段 / 断点 / 参考时删除。调用方先用 blocksShortcut 排除输入框等。 */
export function isDeleteSelectionKey(key: string): boolean {
  return key === "Delete" || key === "Backspace";
}

export type CopyCodeStatus = { tone: "ok" | "error"; message: string };

/** 复制成片代码前的空判断：空白代码视为还没有成片。 */
export function hasFilmCode(code: string): boolean {
  return code.trim().length > 0;
}

export function copyCodeStatus(copied: boolean): CopyCodeStatus {
  return copied
    ? { tone: "ok", message: "已复制成片代码" }
    : { tone: "error", message: "无法复制到剪贴板" };
}

export const NO_FILM_CODE_MESSAGE = "还没有成片代码";

type ClipboardLike = { writeText(text: string): Promise<void> } | undefined;

/**
 * 写入剪贴板：优先 navigator.clipboard.writeText；不可用或被拒时降级为
 * 临时 textarea 选中后 document.execCommand("copy")。返回是否成功。
 */
export async function writeClipboardText(
  text: string,
  clipboard: ClipboardLike = typeof navigator !== "undefined" ? navigator.clipboard : undefined,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): Promise<boolean> {
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // 降级到 textarea。
    }
  }
  if (!doc || typeof doc.execCommand !== "function") return false;
  const area = doc.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.top = "0";
  area.style.left = "-9999px";
  area.style.opacity = "0";
  doc.body.appendChild(area);
  const active = doc.activeElement as HTMLElement | null;
  try {
    area.select();
    area.setSelectionRange(0, text.length);
    return doc.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    if (active && typeof active.focus === "function") active.focus();
  }
}
