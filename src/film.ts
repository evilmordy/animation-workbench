import { finalizeModelCode } from "./code";
import { MAX_CUE_TITLE, MAX_CUES } from "./constants";
import { codePointSlice } from "./text";
import type { CueDraft } from "./types";

function parseCueArray(text: string): CueDraft[] | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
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

export function extractCues(raw: string): CueDraft[] | null {
  const fenced = raw.match(/```json[ \t]*\r?\n?([\s\S]*?)```/i);
  if (fenced) return parseCueArray(fenced[1] ?? "");
  const withoutCode = raw.replace(/```(?:javascript|js|ts)?[\s\S]*?```/gi, "");
  const tail = withoutCode.match(/(\[[\s\S]*\])\s*$/);
  if (!tail) return null;
  return parseCueArray(tail[1] ?? "");
}

export function parseFilmResponse(raw: string): { code: string; cues: CueDraft[] | null } {
  return {
    code: finalizeModelCode(raw),
    cues: extractCues(raw),
  };
}
