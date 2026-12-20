import path from "node:path";
import zlib from "node:zlib";
import { AppError } from "../src/shared";
import type { ReferenceFileKind } from "../src/types";

export const MAX_REFERENCE_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_REFERENCE_TEXT_CHARS = 24_000;

export type ParsedReferenceFile = {
  kind: Exclude<ReferenceFileKind, "image">;
  text: string;
  summary: string;
  truncated: boolean;
};

const TEXT_EXTENSIONS = new Set([".txt", ".md", ".markdown", ".csv", ".json"]);

function normalizeText(raw: string): { text: string; truncated: boolean } {
  const cleaned = raw
    .normalize("NFKC")
    .replace(/\uFEFF/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= MAX_REFERENCE_TEXT_CHARS) {
    return { text: cleaned, truncated: false };
  }
  return {
    text: cleaned.slice(0, MAX_REFERENCE_TEXT_CHARS).trimEnd() + "\n…（正文过长，已截断至前 24000 字）",
    truncated: true,
  };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractWordXmlText(xml: string): string {
  // 把段落、表格行、单元格、制表符、换行符转换为可读文本
  const withBreaks = xml
    .replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, "\n")
    .replace(/<\/w:tc>/g, "\t")
    .replace(/<\/w:tr>/g, "\n")
    .replace(/<\/w:p>/g, "\n");
  const chunks: string[] = [];
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|(\n|\t)/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(withBreaks)) !== null) {
    if (match[1] !== undefined) chunks.push(decodeXmlEntities(match[1]));
    else if (match[2] !== undefined) chunks.push(match[2]);
  }
  return chunks.join("").replace(/\t+\n/g, "\n");
}

/** 读取标准 ZIP 归档中指定路径（支持 Stored=0 与 Deflate=8）。 */
function readZipEntries(bytes: Buffer): Map<string, Buffer> {
  // 从末尾向前查找 End of Central Directory (0x06054b50)
  const minEocd = Math.max(0, bytes.length - 65_557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minEocd; i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new AppError("无法解析 Word 文件：不是有效的 .docx 压缩包。", 400, "bad_request");

  const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
  const cdOffset = bytes.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, Buffer>();
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > bytes.length || bytes.readUInt32LE(pos) !== 0x02014b50) {
      throw new AppError("无法解析 Word 文件：ZIP 目录已损坏。", 400, "bad_request");
    }
    const method = bytes.readUInt16LE(pos + 10);
    const compSize = bytes.readUInt32LE(pos + 20);
    const nameLen = bytes.readUInt16LE(pos + 28);
    const extraLen = bytes.readUInt16LE(pos + 30);
    const commentLen = bytes.readUInt16LE(pos + 32);
    const localOffset = bytes.readUInt32LE(pos + 42);
    const name = bytes.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (!name.startsWith("word/") || !name.endsWith(".xml")) continue;
    if (localOffset + 30 > bytes.length || bytes.readUInt32LE(localOffset) !== 0x04034b50) continue;
    const localNameLen = bytes.readUInt16LE(localOffset + 26);
    const localExtraLen = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > bytes.length) continue;
    const compressed = bytes.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      entries.set(name, Buffer.from(compressed));
    } else if (method === 8) {
      entries.set(name, zlib.inflateRawSync(compressed));
    }
  }
  return entries;
}

export function parseDocxBuffer(bytes: Buffer): ParsedReferenceFile {
  let entries: Map<string, Buffer>;
  try {
    entries = readZipEntries(bytes);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("无法解析 Word 文件，请确认是未加密的标准 .docx。", 400, "bad_request");
  }
  const docBuf = entries.get("word/document.xml");
  if (!docBuf) {
    throw new AppError("无法解析 Word 文件：缺少 word/document.xml。", 400, "bad_request");
  }
  const xmlParts: string[] = [];
  const headerKeys = [...entries.keys()].filter((k) => /^word\/header\d*\.xml$/.test(k)).sort();
  const footerKeys = [...entries.keys()].filter((k) => /^word\/footer\d*\.xml$/.test(k)).sort();
  for (const key of headerKeys) xmlParts.push(extractWordXmlText(entries.get(key)!.toString("utf8")));
  xmlParts.push(extractWordXmlText(docBuf.toString("utf8")));
  for (const key of footerKeys) xmlParts.push(extractWordXmlText(entries.get(key)!.toString("utf8")));

  const { text, truncated } = normalizeText(xmlParts.filter(Boolean).join("\n\n"));
  if (!text) {
    throw new AppError("Word 文件中没有提取到可读文字。", 400, "bad_request");
  }
  return {
    kind: "docx",
    text,
    summary: `${text.length} 字${truncated ? "（已截断）" : ""}`,
    truncated,
  };
}

export async function parsePdfBuffer(bytes: Buffer): Promise<ParsedReferenceFile> {
  try {
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const { createRequire } = await import("node:module");
    const { pathToFileURL } = await import("node:url");
    try {
      const req = createRequire(import.meta.url);
      pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(req.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs")).href;
    } catch {
      // ignore if already resolved by runtime
    }
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: true,
      disableFontFace: true,
      verbosity: 0,
    });
    const doc = await loadingTask.promise;
    const pages: string[] = [];
    for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
      const page = await doc.getPage(pageNum);
      const content = await page.getTextContent();
      let pageText = "";
      for (const item of content.items) {
        if (!item || typeof item !== "object" || !("str" in item)) continue;
        const entry = item as { str?: string; hasEOL?: boolean };
        if (typeof entry.str === "string") pageText += entry.str;
        if (entry.hasEOL) pageText += "\n";
        else if (entry.str && !entry.str.endsWith(" ")) pageText += " ";
      }
      const trimmed = pageText.trim();
      if (trimmed) pages.push(doc.numPages > 1 ? `[第 ${pageNum} 页]\n${trimmed}` : trimmed);
    }
    const pageCount = doc.numPages;
    await loadingTask.destroy();
    const { text, truncated } = normalizeText(pages.join("\n\n"));
    if (!text) {
      throw new AppError("PDF 中没有提取到可选中文字（可能是纯扫描图片，可截图后以图片附件上传）。", 400, "bad_request");
    }
    return {
      kind: "pdf",
      text,
      summary: `${pageCount} 页 · ${text.length} 字${truncated ? "（已截断）" : ""}`,
      truncated,
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("无法解析 PDF 文件，请确认文件未损坏且未加密。", 400, "bad_request");
  }
}

export async function parseReferenceFileBuffer(name: string, bytes: Buffer): Promise<ParsedReferenceFile> {
  if (bytes.length === 0) throw new AppError("参考文件为空。", 400, "bad_request");
  if (bytes.length > MAX_REFERENCE_FILE_BYTES) {
    throw new AppError("参考文件超过 15MB 限制。", 400, "bad_request");
  }
  const ext = path.extname(name.trim()).toLowerCase();
  if (ext === ".docx") return parseDocxBuffer(bytes);
  if (ext === ".pdf") return parsePdfBuffer(bytes);
  if (TEXT_EXTENSIONS.has(ext)) {
    const { text, truncated } = normalizeText(bytes.toString("utf8"));
    if (!text) throw new AppError("文本文件为空。", 400, "bad_request");
    return {
      kind: "text",
      text,
      summary: `${text.length} 字${truncated ? "（已截断）" : ""}`,
      truncated,
    };
  }
  throw new AppError(`暂不支持该文件格式（${ext || "未知"}），支持图片、PDF、Word(.docx) 与文本文件。`, 400, "bad_request");
}
