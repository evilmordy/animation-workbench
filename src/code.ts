import { MAX_CODE_CHARS } from "./constants";
import { AppError } from "./errors";
import { findBannedLibrary, findLegacyAnime } from "./guard";
import { checkStructure } from "./syntax";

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
  if (!code) {
    throw new AppError("没有返回代码", 422, "empty_code");
  }
  if (code.length > MAX_CODE_CHARS) {
    throw new AppError("代码太长", 422, "bad_code");
  }
  const banned = findBannedLibrary(code);
  if (banned) {
    throw new AppError(
      `包含禁止的库（${banned}），没有写入`,
      422,
      "banned_library",
    );
  }
  if (findLegacyAnime(code)) {
    throw new AppError(
      "使用了旧版 anime API。不要写 anime() 或 anime.timeline()，改用 animate、createTimeline、stagger。",
      422,
      "bad_code",
    );
  }
  const structure = checkStructure(code);
  if (structure) throw new AppError(structure, 422, "bad_code");
  if (!/\broot\b/.test(code)) {
    throw new AppError("没有可用的代码", 422, "empty_code");
  }
  try {
    new Function(
      "root",
      "duration",
      "animate",
      "createTimeline",
      "stagger",
      `"use strict";\n${code}`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "语法错误";
    throw new AppError(`无法解析：${message}`, 422, "bad_code");
  }
  return code;
}
