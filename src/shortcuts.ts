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
  { keys: ["Delete"], label: "删除选中的断点 / 片段 / 参考" },
  { keys: ["Ctrl/Cmd+Z"], label: "撤销" },
  { keys: ["Ctrl/Cmd+Shift+Z", "Ctrl/Cmd+Y"], label: "重做" },
  { keys: ["Ctrl/Cmd+S", "Ctrl/Cmd+O"], label: "保存 / 打开工作区（桌面）" },
  { keys: ["Esc"], label: "关闭帮助 / 设置、取消生成、回到整片" },
  { keys: ["Alt + 拖时间轴"], label: "播放头吸附到最近的断点或参考分割" },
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
