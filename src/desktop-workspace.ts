import { byId } from "./dom";
import {
  formatByteSize,
  getWorkspaceInfo,
  importWorkspaceBytes,
  importWorkspaceFile,
  listRecentWorkspaces,
  listWorkspaceFiles,
  openWorkspaceFile,
  openWorkspaceRoot,
  parentWorkspaceDir,
  readWorkspaceFile,
  workspaceKindLabel,
  type RecentWorkspace,
  type WorkspaceEntry,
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

export function mountDesktopWorkspace(host: DesktopWorkspaceHost): DesktopWorkspace {
  const workspaceSettings = byId<HTMLElement>("workspace-settings");
  const workspacePathEl = byId<HTMLParagraphElement>("workspace-path");
  const recentWorkspacesEl = byId<HTMLDivElement>("recent-workspaces");
  const workspaceFiles = byId<HTMLDivElement>("workspace-files");
  const workspaceNote = byId<HTMLParagraphElement>("workspace-note");
  const workspaceRefresh = byId<HTMLButtonElement>("workspace-refresh");
  const workspaceUp = byId<HTMLButtonElement>("workspace-up");
  const workspaceImport = byId<HTMLButtonElement>("workspace-import");
  const workspaceOpenFolder = byId<HTMLButtonElement>("workspace-open-folder");
  const workspaceOpenFilm = byId<HTMLButtonElement>("workspace-open-film");
  const workspaceChip = byId<HTMLSpanElement>("workspace-chip");

  let workspacePath: string | null = null;
  let workspaceName: string | null = null;
  let workspaceRelDir = "";

  function note(message: string, tone: WorkspaceTone = "") {
    workspaceNote.textContent = message;
    if (tone) workspaceNote.dataset.tone = tone;
    else delete workspaceNote.dataset.tone;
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
    note(`已插入到 Prompt：${relativePath}`, "ok");
  }

  async function openExportedFilm() {
    if (!host.desktop || !workspacePath) {
      note("先打开工作区并导出成片", "error");
      return;
    }
    try {
      const opened = await openWorkspaceFile("film.html");
      note(`已打开成片：${opened}`, "ok");
      void refreshBrowser();
    } catch (error) {
      note(error instanceof Error ? error.message : "无法打开成片", "error");
    }
  }

  async function peekWorkspaceFile(entry: WorkspaceEntry) {
    try {
      if (entry.name === "film.html" || entry.path === "film.html") {
        try {
          const opened = await openWorkspaceFile(entry.path);
          note(`已打开成片：${opened}`, "ok");
          return;
        } catch (error) {
          note(
            `${entry.path}（${formatByteSize(entry.sizeBytes) || "成片"}）\n${error instanceof Error ? error.message : "无法打开"}；路径：${workspacePath ? `${workspacePath}/${entry.path}` : entry.path}`,
            "error",
          );
          return;
        }
      }
      const file = await readWorkspaceFile(entry.path);
      void navigator.clipboard.writeText(entry.path).catch(() => undefined);
      const size = formatByteSize(file.sizeBytes ?? entry.sizeBytes);
      if (typeof file.text === "string") {
        const raw = file.text.replace(/\r\n/g, "\n");
        const lines = raw.split("\n").slice(0, 8).join("\n");
        const clipped = lines.length > 480 ? `${lines.slice(0, 480)}…` : lines;
        const more = raw.length > clipped.length ? "\n…" : "";
        const meta = [file.kind, size].filter(Boolean).join(" · ");
        note(`${entry.path}（${meta}）\n${clipped}${more}`, "info");
        return;
      }
      if (file.base64) {
        const dims =
          typeof file.width === "number" && typeof file.height === "number" && file.width > 0 && file.height > 0
            ? `${file.width}×${file.height}`
            : "";
        const meta = [file.mime || file.kind, dims, size || undefined].filter(Boolean).join(" · ");
        note(`${entry.path}（${meta}，路径已复制）`, "ok");
        return;
      }
      note(`${entry.path}${size ? `（${size}）` : ""}（已复制路径）`, "ok");
    } catch (error) {
      note(error instanceof Error ? error.message : "无法读取", "error");
    }
  }

  function paintWorkspaceEntries(entries: WorkspaceEntry[]) {
    workspaceFiles.replaceChildren();
    let hasFilm = false;
    for (const entry of entries) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "workspace-file";
      row.setAttribute("role", "listitem");
      if (entry.name === "film.html") {
        row.classList.add("is-film");
        hasFilm = true;
      }
      const kind = document.createElement("span");
      kind.className = "workspace-file-kind";
      kind.textContent = workspaceKindLabel(entry);
      const name = document.createElement("span");
      name.className = "workspace-file-name";
      name.textContent = entry.name;
      const meta = document.createElement("span");
      meta.className = "workspace-file-meta";
      meta.textContent = entry.kind === "dir" ? "" : formatByteSize(entry.sizeBytes);
      row.title =
        entry.path === "film.html"
          ? "点击打开成片；Shift+点击插入路径到 Prompt"
          : `${entry.path}
Shift+点击插入路径到 Prompt`;
      row.append(kind, name, meta);
      row.addEventListener("click", (event) => {
        if (entry.kind === "dir") {
          workspaceRelDir = entry.path;
          void refreshBrowser();
          return;
        }
        if (event.shiftKey) {
          insertWorkspacePathIntoPrompt(entry.path);
          void navigator.clipboard.writeText(entry.path).catch(() => undefined);
          return;
        }
        void peekWorkspaceFile(entry);
      });
      workspaceFiles.append(row);
    }
    workspaceOpenFilm.hidden = !hasFilm || workspaceRelDir.length > 0;
  }

  async function paintRecentWorkspaces() {
    if (!host.desktop) {
      recentWorkspacesEl.hidden = true;
      recentWorkspacesEl.replaceChildren();
      return;
    }
    let rows: RecentWorkspace[] = [];
    try {
      rows = await listRecentWorkspaces();
    } catch {
      rows = [];
    }
    recentWorkspacesEl.replaceChildren();
    if (rows.length === 0) {
      recentWorkspacesEl.hidden = true;
      return;
    }
    recentWorkspacesEl.hidden = false;
    for (const row of rows) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "recent-workspace";
      button.textContent = row.name;
      button.title = row.path;
      button.addEventListener("click", () => {
        host.onOpenRecent(row.path);
      });
      recentWorkspacesEl.append(button);
    }
  }

  /** 与顶栏工作区 chip 同名；没有工作区时为 null。 */
  function displayName(): string | null {
    if (!host.desktop || !workspacePath) return null;
    return workspaceName || workspacePath.split(/[/\\]/).filter(Boolean).pop() || "工作区";
  }

  function paintChip() {
    document.title = documentTitleFor(displayName());
    if (!host.desktop) {
      workspaceChip.hidden = true;
      return;
    }
    if (!workspacePath) {
      workspaceChip.hidden = true;
      workspaceChip.textContent = "";
      workspaceChip.title = "";
      return;
    }
    const label = displayName() ?? "工作区";
    workspaceChip.hidden = false;
    workspaceChip.textContent = label;
    workspaceChip.title = `${workspacePath}
点击复制路径`;
  }

  async function refreshPath() {
    if (!host.desktop) {
      workspacePath = null;
      workspaceName = null;
      workspaceRelDir = "";
      paintChip();
      return;
    }
    const info = await getWorkspaceInfo();
    workspacePath = info.path;
    workspaceName = info.name;
    if (!workspacePath) {
      workspaceName = null;
      workspaceRelDir = "";
    }
    paintChip();
  }

  async function refreshBrowser() {
    if (!host.desktop) {
      workspaceSettings.hidden = true;
      return;
    }
    workspaceSettings.hidden = false;
    void paintRecentWorkspaces();
    if (!workspacePath) {
      workspacePathEl.textContent = "未打开工作区";
      workspaceRelDir = "";
      workspaceUp.hidden = true;
      workspaceImport.hidden = true;
      workspaceOpenFolder.hidden = true;
      workspaceOpenFilm.hidden = true;
      workspaceFiles.replaceChildren();
      note("打开工作区后可浏览本地文件；也可把文件拖进列表导入", "info");
      return;
    }
    workspaceImport.hidden = false;
    workspaceOpenFolder.hidden = false;
    const suffix = workspaceRelDir ? ` / ${workspaceRelDir}` : "";
    workspacePathEl.textContent = `${workspacePath}${suffix}`;
    workspaceUp.hidden = workspaceRelDir.length === 0;
    try {
      const entries = await listWorkspaceFiles(workspaceRelDir);
      paintWorkspaceEntries(entries);
      note(
        entries.length
          ? "显示类型与大小；点击 film.html 可打开成片，图片会尽量显示尺寸"
          : "",
        entries.length ? "info" : "",
      );
    } catch (error) {
      workspaceFiles.replaceChildren();
      note(error instanceof Error ? error.message : "无法读取", "error");
    }
  }

  function readFileAsBase64(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("无法读取拖入的文件"));
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.readAsDataURL(file);
    });
  }

  async function importDroppedFiles(fileList: FileList | File[]) {
    const files = [...fileList];
    if (files.length === 0) return;
    const importedNames: string[] = [];
    for (const file of files) {
      if (file.size > 4 * 1024 * 1024) {
        throw new Error(`${file.name} 太大（上限 4MB）`);
      }
      const base64 = await readFileAsBase64(file);
      const imported = await importWorkspaceBytes(file.name || "imported.bin", base64);
      importedNames.push(imported.path);
    }
    workspaceRelDir = "";
    await refreshBrowser();
    const summary = importedNames.join("、");
    note(`已导入：${summary}`, "ok");
    if (importedNames[0]) {
      void navigator.clipboard.writeText(importedNames[0]).catch(() => undefined);
    }
  }

  function bind() {
    workspaceRefresh.addEventListener("click", () => {
      void refreshBrowser();
    });
    workspaceUp.addEventListener("click", () => {
      workspaceRelDir = parentWorkspaceDir(workspaceRelDir);
      void refreshBrowser();
    });
    workspaceImport.addEventListener("click", () => {
      void (async () => {
        try {
          const imported = await importWorkspaceFile();
          if (!imported) return;
          workspaceRelDir = "";
          await refreshBrowser();
          note(`已导入：${imported.path}（${formatByteSize(imported.sizeBytes) || "文件"}）`, "ok");
          void navigator.clipboard.writeText(imported.path).catch(() => undefined);
        } catch (error) {
          note(error instanceof Error ? error.message : "无法导入", "error");
        }
      })();
    });
    workspaceFiles.addEventListener("dragover", (event) => {
      if (!host.desktop || !workspacePath) return;
      event.preventDefault();
      workspaceFiles.dataset.drop = "1";
    });
    workspaceFiles.addEventListener("dragleave", () => {
      delete workspaceFiles.dataset.drop;
    });
    workspaceFiles.addEventListener("drop", (event) => {
      if (!host.desktop || !workspacePath) return;
      event.preventDefault();
      delete workspaceFiles.dataset.drop;
      const files = event.dataTransfer?.files;
      if (!files || files.length === 0) return;
      void (async () => {
        try {
          await importDroppedFiles(files);
        } catch (error) {
          note(error instanceof Error ? error.message : "无法导入", "error");
        }
      })();
    });
    workspaceOpenFolder.addEventListener("click", () => {
      void (async () => {
        try {
          const opened = await openWorkspaceRoot();
          note(`已打开文件夹：${opened}`, "ok");
        } catch (error) {
          note(error instanceof Error ? error.message : "无法打开工作区", "error");
        }
      })();
    });
    workspaceOpenFilm.addEventListener("click", () => {
      void openExportedFilm();
    });
    // 页面初始先设一次标题（没有工作区时为「动画工作台」）。
    document.title = documentTitleFor(displayName());
    workspaceChip.addEventListener("click", () => {
      const path = workspacePath;
      if (!path) return;
      void navigator.clipboard.writeText(path).then(
        () => host.onStatus(`已复制工作区路径：${path}`, "ok"),
        () => host.onStatus(path, "info"),
      );
    });
  }

  return {
    path: () => workspacePath,
    name: () => workspaceName,
    relDir: () => workspaceRelDir,
    setRelDir(dir: string) {
      workspaceRelDir = dir;
    },
    adopt(path: string | null, name: string | null) {
      workspacePath = path;
      workspaceName = name;
      workspaceRelDir = "";
      paintChip();
    },
    clear() {
      workspacePath = null;
      workspaceName = null;
      workspaceRelDir = "";
      paintChip();
    },
    note,
    paintChip,
    refreshPath,
    refreshBrowser,
    bind,
  };
}
