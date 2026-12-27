import { byId } from "./dom";
import {
  formatByteSize,
  getWorkspaceInfoUnified,
  listWorkspaceFilesRecursive,
  type WorkspaceReadableItem,
} from "./storage";

export const APP_TITLE = "Htmlcise";

/** 标签页 / 窗口标题：有工作区名时「{name} · Htmlcise」，否则「Htmlcise」。 */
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
  isSidebarOpen(): boolean;
  setSidebarOpen(open: boolean): void;
  bind(): void;
};

export type DesktopWorkspaceHost = {
  desktop: boolean;
  onOpenRecent: (path: string) => void;
  onStatus: (message: string, tone: "info" | "ok" | "error") => void;
  /** 复用顶栏「打开工作区」流程（桌面端切换 / 打开文件夹）。 */
  onOpenWorkspace: () => void;
  /** 点击侧栏文件时引用为 @重要文件。 */
  onPickFile: (path: string) => void;
  /** 点击侧栏 output/ 下的产物时打开 output 文件夹（不作为 @ 引用）。 */
  onOpenOutput?: () => void;
  onSidebarToggle?: (open: boolean) => void;
};

const SIDEBAR_OPEN_KEY = "awb.workspaceSidebarOpen";

function badgeForFile(file: WorkspaceReadableItem): string {
  if (file.type === "pdf") return "PDF";
  if (file.type === "docx") return "DOCX";
  const ext = file.name.includes(".") ? file.name.split(".").pop()!.toUpperCase() : "";
  if (file.type === "image") return ext === "JPEG" ? "JPG" : ext || "IMG";
  if (ext === "MARKDOWN") return "MD";
  return ext || "TXT";
}

type TreeNode = { dirs: Map<string, TreeNode>; files: WorkspaceReadableItem[] };

function buildTree(files: WorkspaceReadableItem[]): TreeNode {
  const root: TreeNode = { dirs: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    let node = root;
    for (const dir of parts.slice(0, -1)) {
      let next = node.dirs.get(dir);
      if (!next) node.dirs.set(dir, (next = { dirs: new Map(), files: [] }));
      node = next;
    }
    node.files.push(file);
  }
  return root;
}

export function mountDesktopWorkspace(host: DesktopWorkspaceHost): DesktopWorkspace {
  const workspaceChip = byId<HTMLSpanElement>("workspace-chip");
  const workspaceEl = document.querySelector<HTMLElement>(".workspace")!;
  const toggle = byId<HTMLButtonElement>("workspace-sidebar-toggle");
  const toggleCount = byId<HTMLSpanElement>("workspace-sidebar-count");
  const sidebar = byId<HTMLElement>("workspace-sidebar");
  const count = byId<HTMLSpanElement>("ws-sidebar-count");
  const refresh = byId<HTMLButtonElement>("ws-sidebar-refresh");
  const collapse = byId<HTMLButtonElement>("ws-sidebar-collapse");
  const folderRow = byId<HTMLDivElement>("ws-sidebar-folder");
  const folderName = byId<HTMLSpanElement>("ws-sidebar-name");
  const switchBtn = byId<HTMLButtonElement>("ws-sidebar-switch");
  const list = byId<HTMLDivElement>("ws-sidebar-list");
  const empty = byId<HTMLDivElement>("ws-sidebar-empty");
  const emptyText = byId<HTMLParagraphElement>("ws-sidebar-empty-text");
  const openBtn = byId<HTMLButtonElement>("ws-sidebar-open");

  let workspacePath: string | null = null;
  let workspaceName: string | null = null;
  let workspaceRelDir = "";
  let cachedFiles: WorkspaceReadableItem[] = [];
  let sidebarOpen = false;
  try {
    sidebarOpen = localStorage.getItem(SIDEBAR_OPEN_KEY) === "1";
  } catch {
    /* 隐私模式下读不到就按默认收起 */
  }

  function note(message: string, tone: WorkspaceTone = "") {
    if (!message) return;
    host.onStatus(message, tone || "info");
  }

  function paintChip() {
    document.title = documentTitleFor(workspaceName);
    workspaceChip.hidden = !workspaceName;
    workspaceChip.textContent = workspaceName ?? "";
    workspaceChip.title = workspaceName ? (workspacePath ?? workspaceName) : "";
  }

  function isOpen(): boolean {
    return Boolean(workspacePath || workspaceName);
  }

  function applySidebar() {
    sidebar.hidden = !sidebarOpen;
    workspaceEl.classList.toggle("sidebar-open", sidebarOpen);
    toggle.setAttribute("aria-expanded", String(sidebarOpen));
    toggle.classList.toggle("is-active", sidebarOpen);
    host.onSidebarToggle?.(sidebarOpen);
  }

  function setSidebarOpen(open: boolean) {
    sidebarOpen = open;
    try {
      localStorage.setItem(SIDEBAR_OPEN_KEY, open ? "1" : "0");
    } catch {
      /* 存不了也不影响本次切换 */
    }
    applySidebar();
    if (open) void refreshBrowser();
  }

  function paintToggleCount() {
    const show = isOpen() && cachedFiles.length > 0;
    toggleCount.hidden = !show;
    toggleCount.textContent = show ? String(cachedFiles.length) : "";
  }

  function fileRow(file: WorkspaceReadableItem, depth: number): HTMLButtonElement {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `ws-file is-${file.type}`;
    row.setAttribute("role", "treeitem");
    row.style.paddingLeft = `${8 + depth * 14}px`;
    const sizeStr = formatByteSize(file.sizeBytes);
    const isOutput = file.path.startsWith("output/");
    row.title = isOutput
      ? `${file.path}${sizeStr ? `（${sizeStr}）` : ""} · 自动同步的导出产物，点击打开 output 文件夹`
      : `${file.path}${sizeStr ? `（${sizeStr}）` : ""} · Agent 可直接读取，点击以 @ 引用为重要文件`;
    if (isOutput) row.classList.add("is-output");

    const badge = document.createElement("span");
    badge.className = "ws-file-badge";
    badge.textContent = badgeForFile(file);
    const label = document.createElement("span");
    label.className = "ws-file-name";
    label.textContent = file.path.split("/").pop() || file.name;
    const size = document.createElement("span");
    size.className = "ws-file-size";
    size.textContent = sizeStr;
    row.append(badge, label, size);
    row.addEventListener("click", () => {
      if (file.path.startsWith("output/")) host.onOpenOutput?.();
      else host.onPickFile(file.path);
    });
    return row;
  }

  function dirRow(name: string, fullPath: string, depth: number): HTMLDivElement {
    const row = document.createElement("div");
    row.className = "ws-dir";
    row.setAttribute("role", "treeitem");
    row.style.paddingLeft = `${8 + depth * 14}px`;
    row.title = `${fullPath}/`;
    const icon = document.createElement("span");
    icon.className = "ws-dir-caret";
    icon.textContent = "▾";
    const label = document.createElement("span");
    label.className = "ws-dir-name";
    label.textContent = name;
    row.append(icon, label);
    return row;
  }

  function appendTree(node: TreeNode, prefix: string, depth: number) {
    for (const [dir, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      const full = prefix ? `${prefix}/${dir}` : dir;
      list.append(dirRow(dir, full, depth));
      appendTree(child, full, depth + 1);
    }
    for (const file of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
      list.append(fileRow(file, depth));
    }
  }

  function renderSidebar() {
    paintToggleCount();
    const open = isOpen();
    count.textContent = String(cachedFiles.length);
    folderRow.hidden = !open;
    folderName.textContent = workspaceName ?? "";
    folderName.title = workspacePath ?? workspaceName ?? "";
    switchBtn.hidden = !host.desktop;
    list.replaceChildren();

    if (!open) {
      empty.hidden = false;
      emptyText.textContent = "未打开工作区";
      openBtn.hidden = !host.desktop;
      return;
    }
    if (cachedFiles.length === 0) {
      empty.hidden = false;
      emptyText.textContent = "目录内暂无可读的 PDF / Word / 图片 / 文本文件";
      openBtn.hidden = true;
      return;
    }
    empty.hidden = true;
    appendTree(buildTree(cachedFiles), "", 0);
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
      const listing = await listWorkspaceFilesRecursive(true);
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
    renderSidebar();
  }

  function bind() {
    applySidebar();
    renderSidebar();
    toggle.addEventListener("click", () => setSidebarOpen(!sidebarOpen));
    collapse.addEventListener("click", () => setSidebarOpen(false));
    refresh.addEventListener("click", () => {
      void refreshPath().then(() => refreshBrowser());
    });
    switchBtn.addEventListener("click", () => host.onOpenWorkspace());
    openBtn.addEventListener("click", () => host.onOpenWorkspace());
    window.addEventListener("keydown", (event) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault();
        setSidebarOpen(!sidebarOpen);
      }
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
      renderSidebar();
    },
    clear: () => {
      workspacePath = null;
      workspaceName = null;
      workspaceRelDir = "";
      cachedFiles = [];
      paintChip();
      renderSidebar();
    },
    note,
    paintChip,
    refreshPath,
    refreshBrowser,
    isSidebarOpen: () => sidebarOpen,
    setSidebarOpen,
    bind,
  };
}
