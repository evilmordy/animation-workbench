import { byId } from "./dom";
import {
  formatByteSize,
  getWorkspaceInfoUnified,
  listWorkspaceFilesRecursive,
  openWorkspaceRoot,
  type WorkspaceReadableItem,
} from "./storage";

export const APP_TITLE = "动画工作台";

/** 标签页 / 窗口标题：有工作区名时「{name} · 动画工作台」，否则「动画工作台」。 */
export function documentTitleFor(workspaceName: string | null | undefined): string {
  const name = workspaceName?.trim() ?? "";
  return name ? `${name} · ${APP_TITLE}` : APP_TITLE;
}

export type WorkspaceTone = "info" | "ok" | "error" | "";

export type DesktopWorkspace = {
  path(): string | null;
  name(): string | null;
  readableFiles(): string[];
  relDir(): string;
  setRelDir(dir: string): void;
  adopt(path: string | null, name: string | null): void;
  clear(): void;
  note(message: string, tone?: WorkspaceTone): void;
  paintChip(): void;
  refreshPath(): Promise<void>;
  refreshBrowser(): Promise<void>;
  bind(): void;
};

export type DesktopWorkspaceHost = {
  desktop: boolean;
  activePromptField: () => HTMLTextAreaElement;
  onOpenRecent: (path: string) => void;
  onStatus: (message: string, tone: "info" | "ok" | "error") => void;
};

function badgeForType(type: string): string {
  if (type === "pdf") return "PDF";
  if (type === "docx") return "DOCX";
  if (type === "image") return "图";
  if (type === "json") return "JSON";
  return "文";
}

export function mountDesktopWorkspace(host: DesktopWorkspaceHost): DesktopWorkspace {
  const workspaceChip = byId<HTMLSpanElement>("workspace-chip");
  const strip = byId<HTMLDivElement>("workspace-files-strip");
  const stripCount = byId<HTMLSpanElement>("ws-strip-count");
  const stripName = byId<HTMLSpanElement>("ws-strip-name");
  const stripList = byId<HTMLDivElement>("ws-strip-list");
  const stripRefresh = byId<HTMLButtonElement>("ws-strip-refresh");
  const stripFolder = byId<HTMLButtonElement>("ws-strip-folder");

  let workspacePath: string | null = null;
  let workspaceName: string | null = null;
  let workspaceRelDir = "";
  let cachedFiles: WorkspaceReadableItem[] = [];

  function note(message: string, tone: WorkspaceTone = "") {
    if (!message) return;
    host.onStatus(message, tone || "info");
  }

  function insertWorkspacePathIntoPrompt(relativePath: string) {
    const field = host.activePromptField();
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    const before = field.value.slice(0, start);
    const after = field.value.slice(end);
    field.value = `${before}${relativePath}${after}`;
    const caret = start + relativePath.length;
    field.focus();
    field.setSelectionRange(caret, caret);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    host.onStatus(`已引用工作区文件：${relativePath}`, "ok");
  }

  function paintChip() {
    document.title = documentTitleFor(workspaceName);
    if (!workspaceName) {
      workspaceChip.hidden = true;
      workspaceChip.textContent = "";
      workspaceChip.title = "";
      return;
    }
    workspaceChip.hidden = false;
    workspaceChip.textContent = workspaceName;
    workspaceChip.title = workspacePath ?? workspaceName;
  }

  function renderStrip() {
    if (!workspacePath && cachedFiles.length === 0) {
      strip.hidden = true;
      stripList.replaceChildren();
      return;
    }
    strip.hidden = false;
    stripCount.textContent = String(cachedFiles.length);
    stripName.textContent = workspaceName ? `· ${workspaceName}` : "";
    stripName.title = workspacePath ?? "";
    stripFolder.hidden = !host.desktop || !workspacePath;

    stripList.replaceChildren();
    if (cachedFiles.length === 0) {
      const empty = document.createElement("span");
      empty.className = "ws-strip-empty";
      empty.textContent = "目录内暂无可读的 PDF / Word / 图片 / 文本文件";
      stripList.append(empty);
      return;
    }
    for (const file of cachedFiles.slice(0, 24)) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `ws-file-chip is-${file.type}`;
      chip.setAttribute("role", "listitem");
      const sizeStr = formatByteSize(file.sizeBytes);
      chip.title = `${file.path}${sizeStr ? `（${sizeStr}）` : ""} · Agent 可直接读取，点击插入路径到 Prompt`;

      const badge = document.createElement("span");
      badge.className = "ws-file-badge";
      badge.textContent = badgeForType(file.type);

      const label = document.createElement("span");
      label.className = "ws-file-name";
      label.textContent = file.path;

      chip.append(badge, label);
      chip.addEventListener("click", () => insertWorkspacePathIntoPrompt(file.path));
      stripList.append(chip);
    }
    if (cachedFiles.length > 24) {
      const more = document.createElement("span");
      more.className = "ws-strip-more";
      more.textContent = `+${cachedFiles.length - 24} 个文件`;
      stripList.append(more);
    }
  }

  async function refreshPath() {
    try {
      const info = await getWorkspaceInfoUnified();
      workspacePath = info.path;
      workspaceName = info.name;
    } catch {
      workspacePath = null;
      workspaceName = null;
    }
    paintChip();
  }

  async function refreshBrowser() {
    try {
      const listing = await listWorkspaceFilesRecursive();
      if (listing.workspaceOpen) {
        if (!workspaceName && listing.workspaceName) workspaceName = listing.workspaceName;
        if (!workspacePath) {
          const info = await getWorkspaceInfoUnified();
          workspacePath = info.path;
          workspaceName = info.name ?? listing.workspaceName;
        }
        cachedFiles = listing.files;
      } else {
        cachedFiles = [];
      }
    } catch {
      cachedFiles = [];
    }
    paintChip();
    renderStrip();
  }

  function bind() {
    stripRefresh.addEventListener("click", () => {
      void refreshPath().then(() => refreshBrowser());
    });
    stripFolder.addEventListener("click", () => {
      if (!host.desktop || !workspacePath) return;
      void openWorkspaceRoot().catch((error: unknown) => {
        host.onStatus(error instanceof Error ? error.message : "无法打开文件夹", "error");
      });
    });
    // 浏览器模式下如果通过 AWB_WORKSPACE_DIR 预打开了工作区，启动时自动发现并展示
    if (!host.desktop) {
      void refreshPath().then(() => refreshBrowser());
    }
  }

  return {
    path: () => workspacePath,
    name: () => workspaceName,
    readableFiles: () => cachedFiles.map((f) => f.path),
    relDir: () => workspaceRelDir,
    setRelDir: (dir) => {
      workspaceRelDir = dir;
    },
    adopt: (path, name) => {
      workspacePath = path;
      workspaceName = name;
      workspaceRelDir = "";
      paintChip();
    },
    clear: () => {
      workspacePath = null;
      workspaceName = null;
      workspaceRelDir = "";
      cachedFiles = [];
      paintChip();
      renderStrip();
    },
    note,
    paintChip,
    refreshPath,
    refreshBrowser,
    bind,
  };
}
