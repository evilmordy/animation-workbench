import { STORAGE_KEY } from "./shared";
import { createDefaultProject, parseProject } from "./model";
import { invokeCommand, isDesktop, readFailure } from "./tauri";
import type { Project } from "./types";
import { DEFAULT_REASONING_EFFORT, parseReasoningEffort, type ReasoningEffort } from "./providers";

export type WorkspaceFile = {
  path: string;
  kind: string;
  text?: string | null;
  base64?: string | null;
  dataUrl?: string | null;
  mime?: string | null;
  sizeBytes?: number | null;
  width?: number | null;
  height?: number | null;
  summary?: string | null;
  truncated?: boolean | null;
};

export type WorkspaceReadableItem = {
  path: string;
  name: string;
  type: string;
  sizeBytes: number | null;
};

export type WorkspaceReadableList = {
  workspaceOpen: boolean;
  workspaceName: string | null;
  files: WorkspaceReadableItem[];
};

export type WorkspaceEntry = {
  path: string;
  name: string;
  kind: "dir" | "file" | string;
  fileKind?: string | null;
  sizeBytes?: number | null;
};

let lastSavedProjectJson = "";

export function loadProject(): Project {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultProject();
    lastSavedProjectJson = raw;
    return parseProject(JSON.parse(raw)) ?? createDefaultProject();
  } catch {
    return createDefaultProject();
  }
}

export function saveProject(project: Project): void {
  const json = JSON.stringify(project);
  if (json === lastSavedProjectJson) return;
  localStorage.setItem(STORAGE_KEY, json);
  lastSavedProjectJson = json;
}

export function clearStoredProject(): void {
  lastSavedProjectJson = "";
  localStorage.removeItem(STORAGE_KEY);
}

function commandError(error: unknown, fallback: string): Error {
  const failure = readFailure(error);
  return new Error(failure?.message || fallback);
}

export async function loadDesktopProject(): Promise<{ project: Project; corrupt: boolean }> {
  let raw: string | null;
  try {
    raw = await invokeCommand<string | null>("load_autosave");
  } catch (error) {
    throw commandError(error, "无法读取");
  }
  if (!raw) return { project: createDefaultProject(), corrupt: false };
  try {
    const project = parseProject(JSON.parse(raw));
    if (!project) return { project: createDefaultProject(), corrupt: true };
    return { project, corrupt: false };
  } catch {
    return { project: createDefaultProject(), corrupt: true };
  }
}

let desktopWrites: Promise<void> = Promise.resolve();

export function saveDesktopProject(project: Project): Promise<void> {
  const content = JSON.stringify(project);
  const task = desktopWrites.then(() => invokeCommand<void>("autosave_project", { content }));
  desktopWrites = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

export function clearDesktopProject(): Promise<void> {
  const task = desktopWrites.then(() => invokeCommand<void>("clear_autosave"));
  desktopWrites = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

export type WorkspaceOutputSyncStatus = {
  outputDir: string;
  hasHtml: boolean;
  hasSrt: boolean;
};

export function syncWorkspaceOutputs(
  html: string | null,
  srt: string | null,
): Promise<WorkspaceOutputSyncStatus | null> {
  if (!isDesktop()) return Promise.resolve(null);
  const task = desktopWrites.then(() =>
    invokeCommand<WorkspaceOutputSyncStatus | null>("sync_workspace_outputs", { html, srt }),
  );
  desktopWrites = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

export async function openOutputDir(): Promise<string> {
  try {
    return await invokeCommand<string>("open_output_dir");
  } catch (error) {
    throw commandError(error, "无法打开 output 文件夹");
  }
}


export async function getWorkspaceInfo(): Promise<{ path: string | null; name: string | null }> {
  try {
    const info = await invokeCommand<{ path: string | null; name?: string | null }>("workspace_info");
    return { path: info.path ?? null, name: info.name ?? null };
  } catch {
    return { path: null, name: null };
  }
}

export type RestoredWorkspace = {
  project: Project;
  path: string;
  name: string;
};

export async function restoreLastWorkspace(): Promise<RestoredWorkspace | null> {
  let payload: { content?: unknown; path?: unknown; name?: unknown } | null;
  try {
    payload = await invokeCommand<{ content: string; path: string; name: string } | null>(
      "restore_last_workspace",
    );
  } catch (error) {
    throw commandError(error, "无法恢复上次工作区");
  }
  if (!payload || typeof payload.content !== "string") return null;
  let project: Project | null = null;
  try {
    project = parseProject(JSON.parse(payload.content));
  } catch {
    project = null;
  }
  if (!project) {
    throw new Error("上次工作区的项目无法解析");
  }
  const path = typeof payload.path === "string" ? payload.path : "";
  const name = typeof payload.name === "string" && payload.name.trim() ? payload.name : "工作区";
  if (!path) throw new Error("上次工作区路径无效");
  return { project, path, name };
}

export async function openRecentWorkspace(path: string): Promise<RestoredWorkspace> {
  let payload: { content?: unknown; path?: unknown; name?: unknown };
  try {
    payload = await invokeCommand<{ content: string; path: string; name: string }>(
      "open_recent_workspace",
      { path },
    );
  } catch (error) {
    throw commandError(error, "无法打开最近工作区");
  }
  if (!payload || typeof payload.content !== "string") {
    throw new Error("最近工作区没有返回项目");
  }
  let project: Project | null = null;
  try {
    project = parseProject(JSON.parse(payload.content));
  } catch {
    project = null;
  }
  if (!project) throw new Error("最近工作区的项目无法解析");
  const nextPath = typeof payload.path === "string" ? payload.path : "";
  const name = typeof payload.name === "string" && payload.name.trim() ? payload.name : "工作区";
  if (!nextPath) throw new Error("最近工作区路径无效");
  return { project, path: nextPath, name };
}

export async function openDesktopFile(): Promise<Project | null> {
  let content: string | null;
  try {
    content = await invokeCommand<string | null>("open_project");
  } catch (error) {
    throw commandError(error, "无法打开");
  }
  if (content === null) return null;
  let project: Project | null = null;
  try {
    project = parseProject(JSON.parse(content));
  } catch {
    project = null;
  }
  if (!project) {
    await invokeCommand("discard_opened").catch(() => undefined);
    throw new Error("项目文件内容无法解析（字段类型或结构不对）");
  }
  try {
    await invokeCommand("accept_opened");
  } catch (error) {
    throw commandError(error, "无法打开");
  }
  return project;
}

export async function saveDesktopFile(project: Project, saveAs: boolean): Promise<boolean> {
  try {
    return await invokeCommand<boolean>(saveAs ? "save_project_as" : "save_project", {
      content: JSON.stringify(project),
    });
  } catch (error) {
    throw commandError(error, "无法保存");
  }
}

export async function exportDesktopFilm(html: string): Promise<string | null> {
  try {
    return await invokeCommand<string | null>("export_film_html", { content: html });
  } catch (error) {
    throw commandError(error, "无法导出");
  }
}

export async function exportDesktopSrt(srt: string): Promise<string | null> {
  try {
    return await invokeCommand<string | null>("export_subtitles_srt", { content: srt });
  } catch (error) {
    throw commandError(error, "无法导出字幕");
  }
}

export async function writeDesktopClipboard(text: string): Promise<boolean> {
  try {
    await invokeCommand("write_clipboard", { text });
    return true;
  } catch {
    return false;
  }
}

export async function readWorkspaceFile(relativePath: string): Promise<WorkspaceFile> {
  try {
    return await invokeCommand<WorkspaceFile>("read_workspace_file", { relativePath });
  } catch (error) {
    throw commandError(error, "无法读取");
  }
}

export async function listWorkspaceFiles(
  relativeDir = "",
  recursive = false,
  includeOutputs = false,
): Promise<WorkspaceEntry[]> {
  try {
    return await invokeCommand<WorkspaceEntry[]>("list_workspace_files", {
      relativeDir: relativeDir || null,
      recursive,
      includeOutputs,
    });
  } catch (error) {
    throw commandError(error, "无法读取");
  }
}

export async function getWorkspaceInfoUnified(): Promise<{ path: string | null; name: string | null }> {
  if (isDesktop()) return getWorkspaceInfo();
  try {
    const res = await fetch("/api/workspace/info", { cache: "no-store" });
    if (!res.ok) return { path: null, name: null };
    const body = (await res.json()) as { path?: unknown; name?: unknown };
    return {
      path: typeof body.path === "string" && body.path ? body.path : null,
      name: typeof body.name === "string" && body.name ? body.name : null,
    };
  } catch {
    return { path: null, name: null };
  }
}

export async function listWorkspaceFilesRecursive(includeOutputs = false): Promise<WorkspaceReadableList> {
  if (isDesktop()) {
    const info = await getWorkspaceInfo();
    if (!info.path) {
      return { workspaceOpen: false, workspaceName: null, files: [] };
    }
    const entries = await listWorkspaceFiles("", true, includeOutputs);
    return {
      workspaceOpen: true,
      workspaceName: info.name,
      files: entries
        .filter((e) => e.kind === "file")
        .map((e) => ({
          path: e.path,
          name: e.name,
          type: e.fileKind || "text",
          sizeBytes: e.sizeBytes ?? null,
        })),
    };
  }
  try {
    const res = await fetch("/api/workspace/files", { cache: "no-store" });
    if (!res.ok) return { workspaceOpen: false, workspaceName: null, files: [] };
    const body = (await res.json()) as Partial<WorkspaceReadableList>;
    return {
      workspaceOpen: body.workspaceOpen === true,
      workspaceName: typeof body.workspaceName === "string" ? body.workspaceName : null,
      files: Array.isArray(body.files) ? body.files : [],
    };
  } catch {
    return { workspaceOpen: false, workspaceName: null, files: [] };
  }
}

export async function readWorkspaceFileUnified(relativePath: string): Promise<WorkspaceFile> {
  if (isDesktop()) {
    const file = await readWorkspaceFile(relativePath);
    if (file.kind === "image" && file.base64 && !file.dataUrl) {
      const mime = file.mime || "image/png";
      return { ...file, dataUrl: `data:${mime};base64,${file.base64}` };
    }
    return file;
  }
  const res = await fetch("/api/workspace/read", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: relativePath }),
  });
  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const msg = payload && typeof payload.message === "string" ? payload.message : "无法读取工作区文件";
    throw new Error(msg);
  }
  return payload as unknown as WorkspaceFile;
}


export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}



const REASONING_EFFORT_KEY = "awb.reasoningEffort";

export function loadReasoningEffort(): ReasoningEffort {
  try {
    const raw = localStorage.getItem(REASONING_EFFORT_KEY);
    return raw === null ? DEFAULT_REASONING_EFFORT : parseReasoningEffort(raw);
  } catch {
    return DEFAULT_REASONING_EFFORT;
  }
}

export function saveReasoningEffort(effort: ReasoningEffort): void {
  try {
    localStorage.setItem(REASONING_EFFORT_KEY, effort);
  } catch {
    // 存储不可用时只保留本次会话的选择
  }
}

const CHAT_STORAGE_KEY = "htmlcise.chat.v1";

export async function loadChatSessionRaw(): Promise<string | null> {
  if (isDesktop()) {
    try {
      const result = await invokeCommand<string | null>("load_chat_session");
      return typeof result === "string" && result.trim() ? result : null;
    } catch {
      return null;
    }
  }
  try {
    return window.localStorage.getItem(CHAT_STORAGE_KEY);
  } catch {
    return null;
  }
}

export async function saveChatSessionRaw(content: string | null): Promise<boolean> {
  if (isDesktop()) {
    try {
      return await invokeCommand<boolean>("save_chat_session", {
        content: content && content.trim() ? content : null,
      });
    } catch {
      return false;
    }
  }
  try {
    if (content && content.trim()) window.localStorage.setItem(CHAT_STORAGE_KEY, content);
    else window.localStorage.removeItem(CHAT_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}
