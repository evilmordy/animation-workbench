import { MAX_CODE_CHARS } from "./constants";
import { AppError } from "./errors";
import { findBannedLibrary } from "./guard";

export function extractCode(raw: string): string {
  const text = raw.replace(/^\uFEFF/, "").trim();
  const fences = [
    ...text.matchAll(/```(?:javascript|js|ts)?[ \t]*\r?\n?([\s\S]*?)```/gi),
  ];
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
    throw new AppError("模型没有返回动画代码。", 422, "empty_code");
  }
  if (code.length > MAX_CODE_CHARS) {
    throw new AppError("模型返回的代码太长了。", 422, "bad_code");
  }
  const banned = findBannedLibrary(code);
  if (banned) {
    throw new AppError(
      `模型返回的代码包含禁止的库（${banned}）。本工作台只允许 anime.js，这一段没有写入。`,
      422,
      "banned_library",
    );
  }
  if (!/\broot\b/.test(code)) {
    throw new AppError("模型没有返回可用的动画代码。", 422, "empty_code");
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
    throw new AppError(`模型返回的代码无法解析：${message}`, 422, "bad_code");
  }
  return code;
}
