import { parseReferenceFile } from "./api";
import type { ReferenceAttachment, ReferenceFile, ReferenceFileKind } from "./types";

const MAX_FILES = 6;
const MAX_FILE_BYTES = 15 * 1024 * 1024;
const MAX_TEXT_CHARS = 24_000;
const MAX_IMAGE_DIM = 1600;

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const TEXT_EXTS = new Set([".txt", ".md", ".markdown", ".csv", ".json"]);

function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot).toLowerCase() : "";
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

async function prepareImageFile(file: File): Promise<{ imageUrl: string; summary: string }> {
  const rawUrl = await readAsDataUrl(file);
  if (!rawUrl.startsWith("data:image/")) throw new Error("图片格式无效");
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const scale = Math.min(1, MAX_IMAGE_DIM / Math.max(1, w, h));
      if (scale >= 1 && rawUrl.length <= 1_800_000) {
        resolve({ imageUrl: rawUrl, summary: `${w}×${h}` });
        return;
      }
      const tw = Math.max(1, Math.round(w * scale));
      const th = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement("canvas");
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve({ imageUrl: rawUrl, summary: `${w}×${h}` });
        return;
      }
      ctx.drawImage(img, 0, 0, tw, th);
      const mime = file.type === "image/png" && rawUrl.length <= 2_500_000 ? "image/png" : "image/jpeg";
      const outUrl = canvas.toDataURL(mime, 0.88);
      resolve({ imageUrl: outUrl, summary: `${tw}×${th}` });
    };
    img.onerror = () => reject(new Error("无法解码图片"));
    img.src = rawUrl;
  });
}

function kindBadge(kind: ReferenceFileKind): string {
  if (kind === "image") return "图";
  if (kind === "pdf") return "PDF";
  if (kind === "docx") return "DOCX";
  return "文";
}

export type ReferenceFilesHost = {
  addButton: HTMLButtonElement;
  fileInput: HTMLInputElement;
  listEl: HTMLElement;
  dropZone: HTMLElement;
  onStatus: (message: string, tone: "info" | "ok" | "error") => void;
};

export type ReferenceFilesController = {
  getAttachments: () => ReferenceAttachment[];
  getItems: () => readonly ReferenceFile[];
  addFiles: (files: FileList | File[]) => Promise<void>;
  clear: () => void;
};

export function createReferenceFilesController(host: ReferenceFilesHost): ReferenceFilesController {
  let items: ReferenceFile[] = [];
  let seq = 0;

  function render() {
    host.listEl.textContent = "";
    host.listEl.hidden = items.length === 0;
    for (const item of items) {
      const chip = document.createElement("div");
      chip.className = item.error ? "ref-file-chip is-error" : "ref-file-chip";
      chip.title = item.error
        ? `${item.name}：${item.error}`
        : `${item.name}（${item.summary || formatSize(item.sizeBytes)}）`;

      const badge = document.createElement("span");
      badge.className = "ref-file-badge";
      badge.textContent = item.error ? "错" : kindBadge(item.kind);

      const nameEl = document.createElement("span");
      nameEl.className = "ref-file-name";
      nameEl.textContent = item.name;

      const metaEl = document.createElement("span");
      metaEl.className = "ref-file-meta";
      metaEl.textContent = item.error ? item.error : (item.summary || formatSize(item.sizeBytes));

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "ref-file-remove";
      removeBtn.setAttribute("aria-label", `移除 ${item.name}`);
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", () => {
        items = items.filter((entry) => entry.id !== item.id);
        render();
      });

      chip.append(badge, nameEl, metaEl, removeBtn);
      host.listEl.appendChild(chip);
    }
  }

  async function ingestOne(file: File) {
    const id = `ref-${++seq}`;
    const ext = extOf(file.name);
    const kind: ReferenceFileKind = IMAGE_EXTS.has(ext)
      ? "image"
      : ext === ".pdf"
        ? "pdf"
        : ext === ".docx"
          ? "docx"
          : "text";

    const placeholder: ReferenceFile = {
      id,
      name: file.name,
      kind,
      sizeBytes: file.size,
      summary: "解析中…",
    };
    items = [...items, placeholder];
    render();

    const update = (patch: Partial<ReferenceFile>) => {
      items = items.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry));
      render();
    };

    if (file.size === 0) {
      update({ error: "空文件", summary: undefined });
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      update({ error: "超过 15MB", summary: undefined });
      return;
    }

    try {
      if (IMAGE_EXTS.has(ext)) {
        const prepared = await prepareImageFile(file);
        update({ imageUrl: prepared.imageUrl, summary: prepared.summary, error: undefined });
        return;
      }
      if (TEXT_EXTS.has(ext)) {
        const raw = (await file.text()).replace(/\uFEFF/g, "").replace(/\r\n?/g, "\n").trim();
        if (!raw) {
          update({ error: "无文字", summary: undefined });
          return;
        }
        const truncated = raw.length > MAX_TEXT_CHARS;
        const text = truncated
          ? raw.slice(0, MAX_TEXT_CHARS).trimEnd() + "\n…（正文过长，已截断至前 24000 字）"
          : raw;
        update({
          text,
          summary: `${text.length} 字${truncated ? "（已截断）" : ""}`,
          error: undefined,
        });
        return;
      }
      if (ext === ".pdf" || ext === ".docx") {
        const buf = await file.arrayBuffer();
        const parsed = await parseReferenceFile(file.name, arrayBufferToBase64(buf));
        update({
          kind: parsed.kind,
          text: parsed.text,
          summary: parsed.summary || `${parsed.text.length} 字`,
          error: undefined,
        });
        return;
      }
      update({ error: "不支持的格式", summary: undefined });
    } catch (error) {
      update({
        error: error instanceof Error ? error.message.slice(0, 32) : "解析失败",
        summary: undefined,
      });
    }
  }

  async function addFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0) return;
    const room = Math.max(0, MAX_FILES - items.length);
    if (room === 0) {
      host.onStatus(`最多同时附带 ${MAX_FILES} 个参考文件`, "error");
      return;
    }
    const accepted = list.slice(0, room);
    if (list.length > room) {
      host.onStatus(`最多同时附带 ${MAX_FILES} 个参考文件，已取前 ${room} 个`, "info");
    }
    await Promise.all(accepted.map((file) => ingestOne(file)));
  }

  host.addButton.addEventListener("click", () => {
    host.fileInput.value = "";
    host.fileInput.click();
  });

  host.fileInput.addEventListener("change", () => {
    if (host.fileInput.files && host.fileInput.files.length > 0) {
      void addFiles(host.fileInput.files);
    }
  });

  let dragDepth = 0;
  host.dropZone.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepth += 1;
    host.dropZone.classList.add("drag-over");
  });
  host.dropZone.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  host.dropZone.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) host.dropZone.classList.remove("drag-over");
  });
  host.dropZone.addEventListener("drop", (event) => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    dragDepth = 0;
    host.dropZone.classList.remove("drag-over");
    void addFiles(event.dataTransfer.files);
  });

  render();

  return {
    getAttachments() {
      const out: ReferenceAttachment[] = [];
      for (const item of items) {
        if (item.error) continue;
        if (item.kind === "image" && item.imageUrl) {
          out.push({ name: item.name, kind: "image", imageUrl: item.imageUrl });
        } else if (item.kind !== "image" && item.text) {
          out.push({ name: item.name, kind: item.kind, text: item.text });
        }
      }
      return out;
    },
    getItems() {
      return items;
    },
    addFiles,
    clear() {
      items = [];
      render();
    },
  };
}
