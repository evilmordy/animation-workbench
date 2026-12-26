import { listWorkspaceFilesRecursive, readWorkspaceFileUnified, type WorkspaceReadableItem } from "./storage";
import type { ReferenceAttachment, ReferenceFileKind } from "./types";

const MAX_SHOWN = 60;
const MAX_IMAGE_DIM = 1600;
const MENTION_BEFORE = /[\s([{（【「《,，:：;；]/;

type MentionSpan = { start: number; end: number; path: string };

/** 路径含空白时写成 @"路径"，否则 @路径。 */
export function mentionToken(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

function kindOf(item: WorkspaceReadableItem): ReferenceFileKind {
  if (item.type === "image") return "image";
  if (item.type === "pdf") return "pdf";
  if (item.type === "docx") return "docx";
  return "text";
}

function badgeOf(item: WorkspaceReadableItem): string {
  if (item.type === "pdf") return "PDF";
  if (item.type === "docx") return "DOCX";
  const ext = item.name.includes(".") ? item.name.split(".").pop()!.toUpperCase() : "";
  if (item.type === "image") return ext === "JPEG" ? "JPG" : ext || "IMG";
  return ext === "MARKDOWN" ? "MD" : ext || "TXT";
}

function isMentionStart(text: string, at: number): boolean {
  return at === 0 || MENTION_BEFORE.test(text[at - 1]!);
}

/** 找出文本里指向工作区文件的 @ 提及（按出现顺序，含重复）。 */
export function findMentions(text: string, paths: readonly string[]): MentionSpan[] {
  if (!paths.length || !text.includes("@")) return [];
  const byLength = [...paths].sort((a, b) => b.length - a.length);
  const spans: MentionSpan[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "@" || !isMentionStart(text, i)) continue;
    if (text[i + 1] === '"') {
      const close = text.indexOf('"', i + 2);
      if (close < 0) continue;
      const path = text.slice(i + 2, close);
      if (paths.includes(path)) {
        spans.push({ start: i, end: close + 1, path });
        i = close;
      }
      continue;
    }
    for (const path of byLength) {
      if (!text.startsWith(path, i + 1)) continue;
      const end = i + 1 + path.length;
      const after = text[end];
      // 后面还接着文件名字符、且拼起来仍是某个文件时不算命中（@a.md 不误配 @a.md.bak）
      if (after !== undefined && /[\w.\-]/.test(after) && paths.some((p) => p !== path && p.startsWith(path) && text.startsWith(p, i + 1))) {
        continue;
      }
      spans.push({ start: i, end, path });
      i = end - 1;
      break;
    }
  }
  return spans;
}

function matchScore(path: string, query: string): number {
  if (!query) return 1;
  const p = path.toLowerCase();
  const q = query.toLowerCase();
  const name = p.split("/").pop() ?? p;
  if (name.startsWith(q)) return 4;
  if (name.includes(q)) return 3;
  if (p.includes(q)) return 2;
  let at = 0;
  for (const ch of p) if (ch === q[at]) at += 1;
  return at === q.length ? 1 : 0;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("无法解码图片"));
    img.src = src;
  });
}

/** 工作区图片转成模型可看的 data URL，过大时缩到最长边 1600。 */
async function imageAttachment(path: string): Promise<ReferenceAttachment | null> {
  const file = await readWorkspaceFileUnified(path);
  const url = file.dataUrl ?? (file.base64 ? `data:${file.mime || "image/png"};base64,${file.base64}` : "");
  if (!url.startsWith("data:image/")) return null;
  const img = await loadImage(url);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(1, w, h));
  if (scale >= 1 && url.length <= 1_800_000) return { name: path, kind: "image", imageUrl: url };
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * scale));
  canvas.height = Math.max(1, Math.round(h * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return { name: path, kind: "image", imageUrl: url };
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const keepPng = url.startsWith("data:image/png") && url.length <= 2_500_000;
  return { name: path, kind: "image", imageUrl: canvas.toDataURL(keepPng ? "image/png" : "image/jpeg", 0.88) };
}

export type FileMentionsHost = {
  button: HTMLButtonElement;
  listEl: HTMLElement;
  promptFields: HTMLTextAreaElement[];
  activePromptField: () => HTMLTextAreaElement;
  onStatus: (message: string, tone: "info" | "ok" | "error") => void;
  onPickPath?: (path: string) => void;
};

export type FileMentionsController = {
  /** 生成前调用：把该 Prompt 里 @ 的工作区文件整理成给 Agent 的参考，图片附上像素。 */
  referencesFor: (prompt: string) => Promise<ReferenceAttachment[]>;
  /** 往当前 Prompt 光标处插入 @路径（已标记过则不重复）。 */
  insertMention: (path: string) => void;
  refresh: () => void;
};

export function createFileMentionsController(host: FileMentionsHost): FileMentionsController {
  let files: WorkspaceReadableItem[] = [];
  let workspaceOpen = false;
  let listing: Promise<void> | null = null;

  const pop = document.createElement("div");
  pop.className = "mention-pop";
  pop.id = "mention-pop";
  pop.setAttribute("role", "listbox");
  pop.setAttribute("aria-label", "工作区文件");
  pop.hidden = true;
  document.body.appendChild(pop);

  let openField: HTMLTextAreaElement | null = null;
  /** 正在输入的 @ 的位置；null 表示没有打开的 @查询。 */
  let triggerStart: number | null = null;
  let anchorEl: HTMLElement | null = null;
  let shown: WorkspaceReadableItem[] = [];
  let activeIndex = 0;

  function loadListing(): Promise<void> {
    listing ??= listWorkspaceFilesRecursive()
      .then((result) => {
        workspaceOpen = result.workspaceOpen;
        files = result.files;
      })
      .catch(() => {
        workspaceOpen = false;
        files = [];
      })
      .finally(() => {
        listing = null;
      });
    return listing;
  }

  const paths = () => files.map((file) => file.path);

  function renderChips() {
    const field = host.activePromptField();
    const mentions = [...new Set(findMentions(field.value, paths()).map((span) => span.path))];
    host.listEl.textContent = "";
    host.listEl.hidden = mentions.length === 0;
    for (const path of mentions) {
      const item = files.find((file) => file.path === path);
      const chip = document.createElement("div");
      chip.className = "ref-file-chip";
      chip.title = `${path}（重要文件，Agent 会优先读取）`;
      const badge = document.createElement("span");
      badge.className = "ref-file-badge";
      badge.textContent = item ? badgeOf(item) : "文";
      const nameEl = document.createElement("span");
      nameEl.className = "ref-file-name";
      nameEl.textContent = `@${path}`;
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "ref-file-remove";
      removeBtn.setAttribute("aria-label", `移除 @${path}`);
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", () => {
        const spans = findMentions(field.value, paths()).filter((span) => span.path === path);
        let value = field.value;
        for (const span of spans.reverse()) {
          const end = value[span.end] === " " ? span.end + 1 : span.end;
          value = value.slice(0, span.start) + value.slice(end);
        }
        field.value = value;
        field.dispatchEvent(new Event("input", { bubbles: true }));
        renderChips();
      });
      chip.append(badge, nameEl, removeBtn);
      host.listEl.appendChild(chip);
    }
  }

  function positionPop() {
    const anchor = anchorEl ?? openField;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const fieldRect = (openField ?? anchor).getBoundingClientRect();
    const width = Math.min(Math.max(fieldRect.width, 260), window.innerWidth - 16);
    pop.style.width = `${width}px`;
    pop.style.left = `${Math.max(8, Math.min(fieldRect.left, window.innerWidth - width - 8))}px`;
    const height = pop.offsetHeight;
    const above = rect.top - height - 6;
    pop.style.top = `${above >= 8 ? above : Math.min(rect.bottom + 6, window.innerHeight - height - 8)}px`;
  }

  function emptyNote(text: string) {
    const empty = document.createElement("div");
    empty.className = "mention-empty";
    empty.textContent = text;
    pop.appendChild(empty);
  }

  function paintOptions(query: string) {
    pop.textContent = "";
    shown = [];
    if (!workspaceOpen) return emptyNote("请先打开工作区目录，再 @ 其中的文件");
    if (files.length === 0) return emptyNote("工作区里没有可读取的文件");
    shown = files
      .map((file) => ({ file, score: matchScore(file.path, query.trim()) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path))
      .slice(0, MAX_SHOWN)
      .map((entry) => entry.file);
    if (shown.length === 0) return emptyNote(`没有匹配「${query}」的文件`);
    activeIndex = Math.min(activeIndex, shown.length - 1);
    shown.forEach((file, index) => {
      const option = document.createElement("div");
      option.className = index === activeIndex ? "mention-option is-active" : "mention-option";
      option.id = `mention-option-${index}`;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(index === activeIndex));
      option.title = file.path;
      const badge = document.createElement("span");
      badge.className = "ref-file-badge";
      badge.textContent = badgeOf(file);
      const name = document.createElement("span");
      name.className = "mention-name";
      name.textContent = file.name;
      const dir = document.createElement("span");
      dir.className = "mention-dir";
      const slash = file.path.lastIndexOf("/");
      dir.textContent = slash > 0 ? file.path.slice(0, slash) : "";
      option.append(badge, name, dir);
      option.addEventListener("mousedown", (event) => {
        event.preventDefault();
        choose(index);
      });
      option.addEventListener("mousemove", () => {
        if (activeIndex !== index) {
          activeIndex = index;
          paintActive();
        }
      });
      pop.appendChild(option);
    });
    openField?.setAttribute("aria-activedescendant", `mention-option-${activeIndex}`);
  }

  function paintActive() {
    [...pop.querySelectorAll<HTMLElement>(".mention-option")].forEach((option, index) => {
      option.classList.toggle("is-active", index === activeIndex);
      option.setAttribute("aria-selected", String(index === activeIndex));
    });
    pop.querySelector(".mention-option.is-active")?.scrollIntoView({ block: "nearest" });
    openField?.setAttribute("aria-activedescendant", `mention-option-${activeIndex}`);
  }

  function currentQuery(): string {
    if (!openField || triggerStart === null) return "";
    const caret = openField.selectionStart ?? openField.value.length;
    return openField.value.slice(triggerStart + 1, caret);
  }

  function closePop() {
    if (pop.hidden) return;
    pop.hidden = true;
    openField?.removeAttribute("aria-activedescendant");
    openField = null;
    triggerStart = null;
    anchorEl = null;
  }

  async function openPop(field: HTMLTextAreaElement, trigger: number | null, anchor: HTMLElement) {
    openField = field;
    triggerStart = trigger;
    anchorEl = anchor;
    activeIndex = 0;
    await loadListing();
    if (openField !== field) return;
    if (trigger !== null && triggerBeforeCaret(field) !== trigger) return closePop();
    paintOptions(currentQuery());
    pop.hidden = false;
    positionPop();
    renderChips();
  }

  function insertToken(field: HTMLTextAreaElement, path: string, from: number, to: number) {
    const before = field.value.slice(0, from);
    let after = field.value.slice(to);
    const duplicate = findMentions(field.value, paths()).some(
      (span) => span.path === path && !(span.start >= from && span.end <= to),
    );
    let inserted = `${mentionToken(path)} `;
    if (duplicate) {
      inserted = "";
      if (after.startsWith(" ")) after = after.slice(1);
      host.onStatus(`已标记过 @${path}`, "info");
    } else {
      host.onStatus(`已标记重要文件：@${path}`, "ok");
    }
    host.onPickPath?.(path);
    if (inserted && before && !/\s$/.test(before)) inserted = ` ${inserted}`;
    field.value = `${before}${inserted}${after}`;
    const caret = before.length + inserted.length;
    field.focus();
    field.setSelectionRange(caret, caret);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function choose(index: number) {
    const field = openField;
    const file = shown[index];
    if (!field || !file) return;
    const caret = field.selectionStart ?? field.value.length;
    const from = triggerStart ?? caret;
    const to = triggerStart === null ? (field.selectionEnd ?? caret) : caret;
    closePop();
    insertToken(field, file.path, from, to);
    renderChips();
  }

  /** 光标前若有正在输入的 @查询，返回 @ 的位置。 */
  function triggerBeforeCaret(field: HTMLTextAreaElement): number | null {
    const caret = field.selectionStart ?? 0;
    if (caret !== (field.selectionEnd ?? caret)) return null;
    const text = field.value.slice(0, caret);
    const at = text.lastIndexOf("@");
    if (at < 0 || !isMentionStart(text, at)) return null;
    if (/[\s@"]/.test(text.slice(at + 1))) return null;
    return at;
  }

  for (const field of host.promptFields) {
    field.setAttribute("aria-controls", pop.id);
    field.addEventListener("input", () => {
      const at = triggerBeforeCaret(field);
      if (at !== null) {
        if (pop.hidden || openField !== field) void openPop(field, at, field);
        else {
          triggerStart = at;
          activeIndex = 0;
          paintOptions(currentQuery());
          positionPop();
        }
      } else if (!pop.hidden && openField === field && triggerStart !== null) {
        closePop();
      }
      void loadListing().then(renderChips);
    });
    field.addEventListener("keydown", (event) => {
      if (pop.hidden || openField !== field || event.isComposing) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (shown.length === 0) return;
        activeIndex = (activeIndex + (event.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
        paintActive();
      } else if (event.key === "Enter" || event.key === "Tab") {
        if (shown.length === 0) return closePop();
        event.preventDefault();
        choose(activeIndex);
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closePop();
      }
    });
    field.addEventListener("blur", () => {
      window.setTimeout(() => {
        if (openField === field && document.activeElement !== field) closePop();
      }, 0);
    });
    field.addEventListener("click", () => {
      if (!pop.hidden && openField === field && triggerStart !== null && triggerBeforeCaret(field) !== triggerStart) {
        closePop();
      }
    });
  }

  host.button.addEventListener("mousedown", (event) => event.preventDefault());
  host.button.addEventListener("click", () => {
    const field = host.activePromptField();
    if (!pop.hidden) return closePop();
    field.focus();
    // 等同于在光标处输入 @：之后直接打字即可筛选
    const existing = triggerBeforeCaret(field);
    if (existing !== null) return void openPop(field, existing, host.button);
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    const before = field.value.slice(0, start);
    const at = before && !/\s$/.test(before) ? " @" : "@";
    field.value = `${before}${at}${field.value.slice(end)}`;
    const caret = start + at.length;
    field.setSelectionRange(caret, caret);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

  document.addEventListener("mousedown", (event) => {
    const target = event.target as Node;
    if (!pop.hidden && !pop.contains(target) && !host.button.contains(target)) closePop();
  });
  window.addEventListener("resize", () => {
    if (!pop.hidden) positionPop();
  });

  void loadListing().then(renderChips);

  return {
    async referencesFor(prompt) {
      await loadListing();
      const mentions = [...new Set(findMentions(prompt, paths()).map((span) => span.path))];
      if (mentions.length === 0) return [];
      const images: ReferenceAttachment[] = [];
      const lines = [
        "用户用 @ 标记了以下工作区文件为重要文件，请优先用 read_workspace_file 逐个读取，并以它们为主要依据：",
        ...mentions.map((path) => `- ${path}`),
      ];
      for (const path of mentions) {
        const item = files.find((file) => file.path === path);
        if (!item || kindOf(item) !== "image") continue;
        const image = await imageAttachment(path).catch(() => null);
        if (!image) continue;
        images.push(image);
        lines.push(`（图片 ${path} 已随附在下方，可直接查看。）`);
      }
      return [{ name: "@重要文件", kind: "text", text: lines.join("\n") }, ...images];
    },
    insertMention(path) {
      const field = host.activePromptField();
      void loadListing().then(() => {
        const caret = field.selectionStart ?? field.value.length;
        insertToken(field, path, caret, field.selectionEnd ?? caret);
        renderChips();
      });
    },
    refresh() {
      void loadListing().then(renderChips);
    },
  };
}
