import { codePointLength, codePointSlice } from "./shared";

export type Patch = {
  search: string;
  replace: string;
};

const SCOPE_MIN = 80;
const BLOCK_RATIO = 0.6;
const TOTAL_RATIO = 0.75;
const DELETE_MIN = 40;
const MAX_BLOCKS = 8;

function clip(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  let shown = lines.slice(0, 3).join("\n");
  if (lines.length > 3) shown += "\n…";
  if (codePointLength(shown) > 180) shown = `${codePointSlice(shown, 180)}…`;
  return shown;
}

function compactLength(text: string): number {
  return codePointLength(text.replace(/\s/g, ""));
}

export function hasPatchMarker(raw: string): boolean {
  return raw.split(/\r?\n/).some((line) => line.trim() === "<<<<<<< SEARCH");
}

export function parsePatches(raw: string): { ok: true; patches: Patch[] } | { ok: false; problem: string } {
  const lines = raw.split(/\r?\n/);
  const patches: Patch[] = [];
  let phase: "out" | "search" | "replace" = "out";
  let search: string[] = [];
  let replace: string[] = [];
  const incomplete = () => `第 ${patches.length + 1} 块补丁不完整，需要 SEARCH、======= 和 REPLACE。`;

  for (const line of lines) {
    const mark = line.trim();
    if (phase === "out") {
      if (mark === "<<<<<<< SEARCH") {
        phase = "search";
        search = [];
        replace = [];
      }
      continue;
    }
    if (phase === "search") {
      if (mark === "=======") {
        phase = "replace";
        continue;
      }
      if (mark === "<<<<<<< SEARCH" || mark === ">>>>>>> REPLACE") return { ok: false, problem: incomplete() };
      search.push(line);
      continue;
    }
    if (mark === ">>>>>>> REPLACE") {
      const searchText = search.join("\n");
      if (!searchText.trim()) {
        return { ok: false, problem: `第 ${patches.length + 1} 块 SEARCH 是空的，无法定位。` };
      }
      patches.push({ search: searchText, replace: replace.join("\n") });
      phase = "out";
      continue;
    }
    if (mark === "<<<<<<< SEARCH" || mark === "=======") return { ok: false, problem: incomplete() };
    replace.push(line);
  }
  if (phase !== "out") return { ok: false, problem: incomplete() };
  if (patches.length === 0) return { ok: false, problem: incomplete() };
  return { ok: true, patches };
}

function countOf(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  while (from <= haystack.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    count += 1;
    from = at + needle.length;
  }
  return count;
}

export function applyPatches(
  source: string,
  patches: Patch[],
): { ok: true; code: string } | { ok: false; problem: string } {
  let working = source;
  for (let index = 0; index < patches.length; index += 1) {
    const patch = patches[index];
    if (!patch) continue;
    const count = countOf(working, patch.search);
    const block = index + 1;
    const shown = clip(patch.search);
    if (count === 0) {
      return {
        ok: false,
        problem: `第 ${block} 块 SEARCH 没有命中原代码。请原样复制要改的片段，空白也要一致：${shown}`,
      };
    }
    if (count > 1) {
      return {
        ok: false,
        problem: `第 ${block} 块 SEARCH 命中了 ${count} 处。请补上前后文，让它只对应一处：${shown}`,
      };
    }
    const at = working.indexOf(patch.search);
    working = `${working.slice(0, at)}${patch.replace}${working.slice(at + patch.search.length)}`;
  }
  return { ok: true, code: working };
}

export function scopeProblem(original: string, patches: Patch[]): string | null {
  if (patches.length > MAX_BLOCKS) {
    return "补丁太多。请收窄到少数几块，不要重写无关结构。";
  }
  const originalLen = codePointLength(original);
  if (originalLen < SCOPE_MIN) return null;
  let total = 0;
  for (let index = 0; index < patches.length; index += 1) {
    const patch = patches[index];
    if (!patch) continue;
    const searchLenPoints = codePointLength(patch.search);
    total += searchLenPoints;
    if (searchLenPoints > originalLen * BLOCK_RATIO) {
      return `第 ${index + 1} 块 SEARCH 几乎是整片代码。请只框出需要修改的局部。`;
    }
    const searchLen = compactLength(patch.search);
    const replaceLen = compactLength(patch.replace);
    if (searchLen >= DELETE_MIN && replaceLen * 5 < searchLen) {
      return `第 ${index + 1} 块把成段代码删掉了。请保留无关结构，只改要动的语句。`;
    }
  }
  if (total > originalLen * TOTAL_RATIO) {
    return "这些补丁覆盖了整片的大部分。请收窄到需要修改的局部，不要重写无关结构。";
  }
  return null;
}

export function shellProblem(original: string, next: string): string | null {
  const before = compactLength(original);
  const after = compactLength(next);
  if (before < SCOPE_MIN) return null;
  if (after * 2 < before) return "代码被截成空壳。请保留现有结构，只改需要的局部。";
  return null;
}
