import { STORAGE_KEY } from "./constants";
import { createDefaultProject, parseProject } from "./model";
import { invokeCommand, readFailure } from "./tauri";
import type { Project } from "./types";

export type WorkspaceFile = {
  path: string;
  kind: string;
  text?: string | null;
  base64?: string | null;
  mime?: string | null;
  sizeBytes?: number | null;
  width?: number | null;
  height?: number | null;
};

export type WorkspaceEntry = {
  path: string;
  name: string;
  kind: "dir" | "file" | string;
  fileKind?: string | null;
  sizeBytes?: number | null;
};

export function parentWorkspaceDir(dir: string): string {
  const parts = dir.split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

export function workspaceKindLabel(entry: WorkspaceEntry): string {
  if (entry.kind === "dir") return "目录";
  const kind = entry.fileKind || "文件";
  if (entry.name === "film.html") return "成片";
  if (entry.name === "project.json") return "项目";
  if (kind === "image") return "图片";
  if (kind === "json") return "JSON";
  if (kind === "text") return "文本";
  return kind;
}

export function loadProject(): Project {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultProject();
    return parseProject(JSON.parse(raw)) ?? createDefaultProject();
  } catch {
    return createDefaultProject();
  }
}

export function saveProject(project: Project): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(project));
}

export function clearStoredProject(): void {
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

export type RecentWorkspace = {
  path: string;
  name: string;
};

export async function listRecentWorkspaces(): Promise<RecentWorkspace[]> {
  try {
    const rows = await invokeCommand<RecentWorkspace[]>("list_recent_workspaces");
    if (!Array.isArray(rows)) return [];
    return rows
      .filter((row) => row && typeof row.path === "string" && row.path.trim())
      .slice(0, 5)
      .map((row) => ({
        path: row.path,
        name: typeof row.name === "string" && row.name.trim() ? row.name : "工作区",
      }));
  } catch (error) {
    throw commandError(error, "无法读取最近工作区");
  }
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

export async function readWorkspaceFile(relativePath: string): Promise<WorkspaceFile> {
  try {
    return await invokeCommand<WorkspaceFile>("read_workspace_file", { relativePath });
  } catch (error) {
    throw commandError(error, "无法读取");
  }
}

export async function listWorkspaceFiles(relativeDir = ""): Promise<WorkspaceEntry[]> {
  try {
    return await invokeCommand<WorkspaceEntry[]>("list_workspace_files", {
      relativeDir: relativeDir || null,
    });
  } catch (error) {
    throw commandError(error, "无法读取");
  }
}


export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export async function openWorkspaceFile(relativePath: string): Promise<string> {
  try {
    return await invokeCommand<string>("open_workspace_file", { relativePath });
  } catch (error) {
    throw commandError(error, "无法打开");
  }
}

export async function openWorkspaceRoot(): Promise<string> {
  try {
    return await invokeCommand<string>("open_workspace_root");
  } catch (error) {
    throw commandError(error, "无法打开工作区");
  }
}

export async function importWorkspaceFile(): Promise<WorkspaceEntry | null> {
  try {
    return await invokeCommand<WorkspaceEntry | null>("import_workspace_file");
  } catch (error) {
    throw commandError(error, "无法导入");
  }
}

export async function importWorkspaceBytes(name: string, base64: string): Promise<WorkspaceEntry> {
  try {
    return await invokeCommand<WorkspaceEntry>("import_workspace_bytes", { name, base64 });
  } catch (error) {
    throw commandError(error, "无法导入");
  }
}

