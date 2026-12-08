import { finalizeModelCode } from "./code";
import { MAX_CUE_TITLE, MAX_CUES, MAX_DURATION_MS, MIN_DURATION_MS } from "./constants";
import { codePointSlice } from "./text";
import type { CueDraft } from "./types";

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
  const raw =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : NaN;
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
  if (Array.isArray(value)) {
    return { cues: parseCueItems(value), durationMs: null };
  }
  if (!value || typeof value !== "object") return null;
  const record = value as { cues?: unknown; durationMs?: unknown };
  const cues = parseCueItems(record.cues);
  return { cues, durationMs: readDurationMs(record.durationMs) };
}

export function extractFilmJson(raw: string): FilmJsonMeta {
  const fenced = raw.match(/```json[ \t]*\r?\n?([\s\S]*?)```/i);
  if (fenced) {
    return parseFilmJsonText(fenced[1] ?? "") ?? { cues: null, durationMs: null };
  }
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
