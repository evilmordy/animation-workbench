import fs from "node:fs";
import path from "node:path";
import { AppError } from "../src/shared";
import { MAX_REFERENCE_FILE_BYTES, MAX_REFERENCE_TEXT_CHARS, parseReferenceFileBuffer } from "./reference-files";

const MAX_RECURSIVE_DEPTH = 4;
const MAX_ENTRIES = 200;
const IGNORED_DIRS = new Set(["node_modules", "target", "dist"]);
const IGNORED_FILES = new Set(["project.json"]);

export type ServerWorkspaceFileItem = {
  path: string;
  name: string;
  type: string;
  sizeBytes: number;
};

export type ServerWorkspaceReadResult = {
  path: string;
  kind: "pdf" | "docx" | "image" | "text" | "json";
  text?: string;
  dataUrl?: string;
  mime?: string;
  sizeBytes: number;
  summary?: string;
  truncated?: boolean;
};

function classifyExt(filePath: string): { kind: string; mime?: string } {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return { kind: "image", mime: "image/png" };
  if (ext === ".jpg" || ext === ".jpeg") return { kind: "image", mime: "image/jpeg" };
  if (ext === ".webp") return { kind: "image", mime: "image/webp" };
  if (ext === ".gif") return { kind: "image", mime: "image/gif" };
  if (ext === ".pdf") return { kind: "pdf", mime: "application/pdf" };
  if (ext === ".docx") {
    return { kind: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };
  }
  if (ext === ".json") return { kind: "json", mime: "application/json" };
  if (
    [
      ".txt",
      ".md",
      ".markdown",
      ".csv",
      ".svg",
      ".html",
      ".htm",
      ".css",
      ".js",
      ".mjs",
      ".cjs",
      ".ts",
      ".tsx",
      ".jsx",
      ".py",
      ".rs",
      ".c",
      ".cpp",
      ".h",
      ".hpp",
      ".java",
      ".go",
      ".yaml",
      ".yml",
      ".toml",
      ".xml",
      ".sh",
      ".sql",
    ].includes(ext)
  ) {
    return { kind: "text", mime: "text/plain" };
  }
  return { kind: "binary" };
}

function resolveUnderRoot(root: string, relativePath: string): string {
  const cleaned = relativePath.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\0")) {
    throw new AppError("文件路径不合法。", 400, "bad_path");
  }
  const segments = cleaned.split("/").filter(Boolean);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    throw new AppError("不允许访问工作区外的文件。", 400, "bad_path");
  }
  const realRoot = fs.realpathSync(root);
  const candidate = path.resolve(realRoot, ...segments);
  if (!fs.existsSync(candidate)) {
    throw new AppError("工作区内找不到该文件：" + cleaned, 404, "not_found");
  }
  const realTarget = fs.realpathSync(candidate);
  const rel = path.relative(realRoot, realTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new AppError("不允许访问工作区外的文件。", 400, "bad_path");
  }
  return realTarget;
}

export class WorkspaceSession {
  private dir: string | null = null;

  constructor(initialDir?: string) {
    const candidate = (initialDir ?? process.env.AWB_WORKSPACE_DIR ?? "").trim();
    if (candidate) {
      try {
        this.open(candidate);
      } catch {
        this.dir = null;
      }
    }
  }

  open(dirPath: string): { path: string; name: string } {
    const trimmed = dirPath.trim();
    if (!trimmed) {
      this.dir = null;
      return { path: "", name: "" };
    }
    const resolved = path.resolve(trimmed);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved);
    } catch {
      throw new AppError("工作区目录不存在。", 400, "bad_path");
    }
    if (!stat.isDirectory()) {
      throw new AppError("指定路径不是目录。", 400, "bad_path");
    }
    const real = fs.realpathSync(resolved);
    this.dir = real;
    return { path: real, name: path.basename(real) || real };
  }

  info(): { path: string | null; name: string | null } {
    if (!this.dir) return { path: null, name: null };
    return { path: this.dir, name: path.basename(this.dir) || this.dir };
  }

  listFiles(): { workspaceOpen: boolean; workspaceName: string | null; files: ServerWorkspaceFileItem[] } {
    if (!this.dir) {
      return { workspaceOpen: false, workspaceName: null, files: [] };
    }
    const files: ServerWorkspaceFileItem[] = [];
    const walk = (currentDir: string, prefix: string, depth: number) => {
      if (depth > MAX_RECURSIVE_DEPTH || files.length >= MAX_ENTRIES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
      for (const entry of entries) {
        if (files.length >= MAX_ENTRIES) break;
        if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
        const childRel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(entry.name)) continue;
          if (depth < MAX_RECURSIVE_DEPTH) walk(full, childRel, depth + 1);
          continue;
        }
        if (!entry.isFile() || IGNORED_FILES.has(entry.name)) continue;
        const { kind } = classifyExt(full);
        if (kind === "binary") continue;
        let sizeBytes = 0;
        try {
          sizeBytes = fs.statSync(full).size;
        } catch {
          sizeBytes = 0;
        }
        files.push({ path: childRel, name: entry.name, type: kind, sizeBytes });
      }
    };
    walk(this.dir, "", 0);
    return {
      workspaceOpen: true,
      workspaceName: path.basename(this.dir) || this.dir,
      files,
    };
  }

  async readFile(relativePath: string): Promise<ServerWorkspaceReadResult> {
    if (!this.dir) {
      throw new AppError("未打开工作区。", 400, "no_workspace");
    }
    const target = resolveUnderRoot(this.dir, relativePath);
    const stat = fs.statSync(target);
    if (!stat.isFile()) {
      throw new AppError("只能读取普通文件。", 400, "bad_path");
    }
    if (stat.size > MAX_REFERENCE_FILE_BYTES) {
      throw new AppError("文件太大（上限 15MB）。", 400, "too_large");
    }
    const rel = relativePath.trim().replace(/\\/g, "/");
    const { kind, mime } = classifyExt(target);
    if (kind === "pdf" || kind === "docx") {
      const bytes = fs.readFileSync(target);
      const parsed = await parseReferenceFileBuffer(path.basename(target), bytes);
      return {
        path: rel,
        kind: parsed.kind,
        text: parsed.text,
        mime,
        sizeBytes: stat.size,
        summary: parsed.summary,
        truncated: parsed.truncated,
      };
    }
    if (kind === "image") {
      const bytes = fs.readFileSync(target);
      const effectiveMime = mime ?? "image/png";
      return {
        path: rel,
        kind: "image",
        mime: effectiveMime,
        dataUrl: `data:${effectiveMime};base64,${bytes.toString("base64")}`,
        sizeBytes: stat.size,
      };
    }
    if (kind === "binary") {
      throw new AppError("暂不支持读取该二进制文件格式。", 400, "bad_request");
    }
    const raw = fs.readFileSync(target, "utf8");
    const truncated = raw.length > MAX_REFERENCE_TEXT_CHARS;
    const text = truncated
      ? raw.slice(0, MAX_REFERENCE_TEXT_CHARS).trimEnd() + "\n…（正文过长，已截断至前 24000 字）"
      : raw;
    return {
      path: rel,
      kind: kind === "json" ? "json" : "text",
      text,
      mime,
      sizeBytes: stat.size,
      summary: `${raw.length} 字${truncated ? "（已截断）" : ""}`,
      truncated,
    };
  }
}
