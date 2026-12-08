import { MISSING_API_KEY_MESSAGE } from "./messages";

export function byId<T extends HTMLElement>(id: string): T {
  const node = document.querySelector<T>(`#${id}`);
  if (!node) throw new Error(`页面缺少 #${id}`);
  return node;
}

export function blocksShortcut(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest("button, a, select")) return true;
  if (target instanceof HTMLTextAreaElement) return true;
  return target instanceof HTMLInputElement && target.type !== "range";
}

export function surfaceMessage(message: string): string {
  if (
    message === MISSING_API_KEY_MESSAGE ||
    message.includes("DEEPSEEK_API_KEY") ||
    message.includes("AWB_VISION_API_KEY") ||
    message.includes("pnpm")
  ) {
    return "未配置 API";
  }
  return message;
}

export function idKey(ids: string[]): string {
  return [...ids].sort().join("|");
}
