// 模型输出解析、禁库守卫与语法定稿校验（前端与 Vite 插件共用）。
import { AppError, MAX_CODE_CHARS, MAX_CUE_TITLE, MAX_CUES, MAX_DURATION_MS, MIN_DURATION_MS, codePointSlice } from "./shared";
import { checkStructure } from "./syntax";
import type { CueDraft } from "./types";

const BANNED_IDENTIFIER =
  /\b(gsap|greensock|tweenmax|tweenlite|timelinemax|timelinelite|scrolltrigger|scrollsmoother|morphsvgplugin|drawsvgplugin|motionpathplugin|customease|gsap-core)\b/i;

function isBannedSpecifier(specifier: string): boolean {
  const normalized = specifier.toLowerCase();
  return normalized.includes("gsap") || normalized.includes("greensock");
}

export function stripJsComments(code: string, keepStrings = false): string {
  let out = "";
  let index = 0;
  while (index < code.length) {
    const char = code[index];
    const next = code[index + 1];
    if (char === "/" && next === "/") {
      index += 2;
      while (index < code.length && code[index] !== "\n") index += 1;
      out += " ";
      continue;
    }
    if (char === "/" && next === "*") {
      index += 2;
      while (index < code.length && !(code[index] === "*" && code[index + 1] === "/")) index += 1;
      index = Math.min(code.length, index + 2);
      out += " ";
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      if (keepStrings) out += char;
      index += 1;
      while (index < code.length && code[index] !== quote) {
        if (code[index] === "\\") {
          if (keepStrings) out += code.slice(index, index + 2);
          index += 2;
        } else {
          if (keepStrings) out += code[index];
          index += 1;
        }
      }
      if (keepStrings && index < code.length) out += code[index];
      index += 1;
      if (!keepStrings) out += " ";
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

function bannedImport(code: string): string | null {
  const pattern = /\b(?:from|import|require)\s*(?:\(\s*)?['"]([^'"]+)['"]/g;
  for (const match of code.matchAll(pattern)) {
    const specifier = match[1] ?? "";
    if (isBannedSpecifier(specifier)) return specifier;
  }
  return null;
}

export function findBannedLibrary(code: string): string | null {
  if (/greensock\.com|\/gsap(?:@|\/|\.min\.js|\.js)/i.test(code)) return "gsap";
  const imported = bannedImport(code);
  if (imported) return imported;
  const identifier = BANNED_IDENTIFIER.exec(stripJsComments(code));
  return identifier ? identifier[0] : null;
}

export function findLegacyAnime(code: string): boolean {
  return /\banime\b/.test(stripJsComments(code));
}

function fenceLanguage(fence: string): string {
  return /^```([a-z0-9-]*)/i.exec(fence)?.[1]?.toLowerCase() ?? "";
}

export function extractCode(raw: string): string {
  const text = raw.replace(/^\uFEFF/, "").trim();
  const fences = [...text.matchAll(/```(?:[a-z0-9-]*)?[ \t]*\r?\n?([\s\S]*?)```/gi)].filter((match) => {
    const language = fenceLanguage(match[0]);
    return language === "" || language === "js" || language === "javascript" || language === "ts";
  });
  if (fences.length === 0) return text;
  return fences
    .map((match) => (match[1] ?? "").trim())
    .sort((left, right) => right.length - left.length)[0] ?? "";
}

export function unwrapFunction(code: string): string {
  const wrapped = code.match(
    /^(?:export\s+default\s+)?(?:async\s+)?function\s*\w*\s*\([^)]*\)\s*\{([\s\S]*)\}\s*$/,
  );
  if (wrapped) return (wrapped[1] ?? "").trim();
  const arrow = code.match(
    /^(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{([\s\S]*)\}\s*;?\s*$/,
  );
  if (arrow) return (arrow[1] ?? "").trim();
  return code;
}

export function prepareSegmentCode(raw: string): string {
  return unwrapFunction(extractCode(raw)).trim();
}

export function finalizeModelCode(raw: string): string {
  const code = prepareSegmentCode(raw);
  if (!code) throw new AppError("没有返回代码", 422, "empty_code");
  if (code.length > MAX_CODE_CHARS) throw new AppError("代码太长", 422, "bad_code");
  const banned = findBannedLibrary(code);
  if (banned) throw new AppError(`包含禁止的库（${banned}），没有写入`, 422, "banned_library");
  if (findLegacyAnime(code)) {
    throw new AppError(
      "使用了旧版 anime API。不要写 anime() 或 anime.timeline()，改用 animate、createTimeline、stagger。",
      422,
      "bad_code",
    );
  }
  const structure = checkStructure(code);
  if (structure) throw new AppError(structure, 422, "bad_code");
  if (!/\broot\b/.test(code)) throw new AppError("没有可用的代码", 422, "empty_code");
  try {
    new Function("root", "duration", "animate", "createTimeline", "stagger", `"use strict";\n${code}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "语法错误";
    throw new AppError(`无法解析：${message}`, 422, "bad_code");
  }
  return code;
}

export type FilmJsonMeta = {
  cues: CueDraft[] | null;
  durationMs: number | null;
};

function parseCueItems(value: unknown): CueDraft[] {
  if (!Array.isArray(value)) return [];
  const cues: CueDraft[] = [];
  for (const item of value) {
    if (cues.length >= MAX_CUES) break;
    if (!item || typeof item !== "object") continue;
    const record = item as { timeMs?: unknown; title?: unknown };
    const timeValue = record.timeMs;
    const timeMs = typeof timeValue === "number" ? timeValue : typeof timeValue === "string" ? Number(timeValue) : NaN;
    const title = typeof record.title === "string" ? codePointSlice(record.title.trim(), MAX_CUE_TITLE) : "";
    if (!Number.isFinite(timeMs) || !title) continue;
    cues.push({ timeMs: Math.round(timeMs), title });
  }
  return cues;
}

function readDurationMs(value: unknown): number | null {
  const raw = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(raw)) return null;
  const durationMs = Math.round(raw);
  if (durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) return null;
  return durationMs;
}

function parseFilmJsonText(text: string): FilmJsonMeta | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(value)) return { cues: parseCueItems(value), durationMs: null };
  if (!value || typeof value !== "object") return null;
  const record = value as { cues?: unknown; durationMs?: unknown };
  return { cues: parseCueItems(record.cues), durationMs: readDurationMs(record.durationMs) };
}

export function extractFilmJson(raw: string): FilmJsonMeta {
  const fenced = raw.match(/```json[ \t]*\r?\n?([\s\S]*?)```/i);
  if (fenced) return parseFilmJsonText(fenced[1] ?? "") ?? { cues: null, durationMs: null };
  const withoutCode = raw.replace(/```(?:javascript|js|ts)?[\s\S]*?```/gi, "");
  const objectTail = withoutCode.match(/(\{[\s\S]*\})\s*$/);
  if (objectTail) {
    const parsed = parseFilmJsonText(objectTail[1] ?? "");
    if (parsed) return parsed;
  }
  const arrayTail = withoutCode.match(/(\[[\s\S]*\])\s*$/);
  if (!arrayTail) return { cues: null, durationMs: null };
  return parseFilmJsonText(arrayTail[1] ?? "") ?? { cues: null, durationMs: null };
}

export function extractCues(raw: string): CueDraft[] | null {
  return extractFilmJson(raw).cues;
}

export function parseFilmResponse(raw: string): { code: string; cues: CueDraft[] | null; durationMs: number | null } {
  const meta = extractFilmJson(raw);
  return {
    code: finalizeModelCode(raw),
    cues: meta.cues,
    durationMs: meta.durationMs,
  };
}
