// 分镜计划（plan_storyboard）宿主硬校验与代表性抽查时刻生成。纯函数，便于单测。
import type { LayoutFrameReport, LayoutStagnantPair } from "./agent-protocol";
import { MAX_CUE_TITLE, MAX_CUES, MAX_DURATION_MS, MIN_DURATION_MS, STAGE_HEIGHT, STAGE_WIDTH, codePointSlice } from "./shared";
import type { CueDraft } from "./types";

export type StoryboardPalette = {
  background: string;
  primary: string;
  secondary?: string;
  accent?: string;
};

export type StoryboardZone = {
  id: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type StoryboardScene = {
  id: string;
  title: string;
  startMs: number;
  endMs: number;
  concept: string;
  visual: string;
  exitElements: string[];
  checkTimesMs: number[];
};

export type StoryboardPlan = {
  totalDurationMs: number;
  palette: StoryboardPalette;
  zones: StoryboardZone[];
  scenes: StoryboardScene[];
};

export type StoryboardValidationOptions = {
  durationAuto?: boolean;
  projectDurationMs?: number;
};

export type StoryboardValidationResult =
  | { ok: false; problems: string[] }
  | {
      ok: true;
      plan: StoryboardPlan;
      summary: string;
      recommendedCheckTimesMs: number[];
    };

function isPureBlack(color: string): boolean {
  const norm = color.trim().toLowerCase().replace(/\s+/g, "");
  return (
    norm === "#000" ||
    norm === "#000000" ||
    norm === "#000000ff" ||
    norm === "black" ||
    norm === "rgb(0,0,0)" ||
    norm === "rgba(0,0,0,1)"
  );
}

function asNum(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) ? n : NaN;
}

function asStr(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function pickRecommendedTimes(scenes: StoryboardScene[], totalDurationMs: number): number[] {
  const pool: number[] = [];
  for (const scene of scenes) {
    if (scene.checkTimesMs.length > 0) {
      pool.push(scene.checkTimesMs[0]);
      if (scene.checkTimesMs.length > 1) pool.push(scene.checkTimesMs[scene.checkTimesMs.length - 1]);
    } else {
      pool.push(Math.round((scene.startMs + scene.endMs) / 2));
    }
  }
  const unique = [...new Set(pool.map((t) => Math.round(Math.max(0, Math.min(totalDurationMs, t)))))].sort((a, b) => a - b);
  if (unique.length <= 6) return unique;
  const picked: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    const idx = Math.round((i * (unique.length - 1)) / 5);
    const val = unique[idx];
    if (!picked.includes(val)) picked.push(val);
  }
  return picked;
}

export function validateStoryboard(
  raw: Record<string, unknown>,
  options: StoryboardValidationOptions = {},
): StoryboardValidationResult {
  const problems: string[] = [];

  // 1. totalDurationMs
  const totalDurationMs = Math.round(asNum(raw.totalDurationMs));
  if (!Number.isFinite(totalDurationMs) || totalDurationMs <= 0) {
    problems.push("totalDurationMs 必须是正整数（毫秒）。");
  } else if (options.durationAuto) {
    if (totalDurationMs < MIN_DURATION_MS || totalDurationMs > MAX_DURATION_MS) {
      problems.push(`Auto 模式下 totalDurationMs 必须在 ${MIN_DURATION_MS}–${MAX_DURATION_MS}ms 之间（当前 ${totalDurationMs}ms）。`);
    }
  } else if (typeof options.projectDurationMs === "number" && options.projectDurationMs > 0) {
    if (Math.abs(totalDurationMs - options.projectDurationMs) > 500) {
      problems.push(
        `手动模式下 totalDurationMs（${totalDurationMs}ms）须与项目时长（${options.projectDurationMs}ms）容差 ≤500ms。`,
      );
    }
  }

  // 2. palette
  const palRaw = raw.palette && typeof raw.palette === "object" ? (raw.palette as Record<string, unknown>) : null;
  const background = palRaw ? asStr(palRaw.background) : "";
  const primary = palRaw ? asStr(palRaw.primary) : "";
  const secondary = palRaw ? asStr(palRaw.secondary) : "";
  const accent = palRaw ? asStr(palRaw.accent) : "";
  if (!background) {
    problems.push("palette.background 不能为空。");
  } else if (isPureBlack(background)) {
    problems.push(`palette.background 不能使用纯黑（${background}），请选有质感的深色底（如 #0b111e、#10151c、#0c1210 等）。`);
  }
  if (!primary) {
    problems.push("palette.primary 不能为空。");
  }

  // 3. zones
  const zonesRaw = Array.isArray(raw.zones) ? raw.zones : [];
  const zones: StoryboardZone[] = [];
  if (zonesRaw.length < 2) {
    problems.push(`zones 至少需要 2 个功能分区（当前 ${zonesRaw.length} 个），避免把内容堆在同一处。`);
  }
  for (let i = 0; i < zonesRaw.length; i += 1) {
    const item = zonesRaw[i];
    if (!item || typeof item !== "object") {
      problems.push(`zones[${i}] 格式不对。`);
      continue;
    }
    const z = item as Record<string, unknown>;
    const id = asStr(z.id) || `zone-${i + 1}`;
    const label = asStr(z.label) || id;
    const x = asNum(z.x);
    const y = asNum(z.y);
    const width = asNum(z.width);
    const height = asNum(z.height);
    if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
      problems.push(`分区 ${id} 的坐标或宽高不合法。`);
      continue;
    }
    if (x < -2 || y < -2 || x + width > STAGE_WIDTH + 2 || y + height > STAGE_HEIGHT + 2) {
      problems.push(`分区 ${id}（${Math.round(x)},${Math.round(y)} ${Math.round(width)}×${Math.round(height)}）超出 ${STAGE_WIDTH}×${STAGE_HEIGHT} 舞台范围。`);
    }
    zones.push({ id, label, x, y, width, height });
  }
  for (let i = 0; i < zones.length; i += 1) {
    for (let j = i + 1; j < zones.length; j += 1) {
      const a = zones[i];
      const b = zones[j];
      const ix = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const iy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (ix > 0 && iy > 0) {
        const overlapArea = ix * iy;
        const minArea = Math.min(a.width * a.height, b.width * b.height);
        const ratio = minArea > 0 ? overlapArea / minArea : 0;
        if (ratio > 0.15) {
          problems.push(
            `分区 ${a.id} 与 ${b.id} 重叠面积达 ${Math.round(ratio * 100)}%（上限 15%），请错开主分区坐标。`,
          );
        }
      }
    }
  }

  // 4. scenes
  const scenesRaw = Array.isArray(raw.scenes) ? raw.scenes : [];
  const minScenes = Number.isFinite(totalDurationMs) && totalDurationMs >= 25_000 ? 3 : 2;
  if (scenesRaw.length < minScenes || scenesRaw.length > 10) {
    problems.push(`scenes 数量须在 ${minScenes}–10 幕之间（当前 ${scenesRaw.length} 幕）。`);
  }
  const scenes: StoryboardScene[] = [];
  for (let i = 0; i < scenesRaw.length; i += 1) {
    const item = scenesRaw[i];
    if (!item || typeof item !== "object") {
      problems.push(`scenes[${i}] 格式不对。`);
      continue;
    }
    const s = item as Record<string, unknown>;
    const id = asStr(s.id) || `scene-${i + 1}`;
    const title = asStr(s.title);
    const startMs = Math.round(asNum(s.startMs));
    const endMs = Math.round(asNum(s.endMs));
    const concept = asStr(s.concept);
    const visual = asStr(s.visual);
    const exitElements = Array.isArray(s.exitElements)
      ? s.exitElements.map((v) => asStr(v)).filter(Boolean)
      : [];
    const checkTimesMs: number[] = [];
    if (Array.isArray(s.checkTimesMs)) {
      for (const t of s.checkTimesMs) {
        const n = Math.round(asNum(t));
        if (!Number.isFinite(n)) continue;
        if (Number.isFinite(totalDurationMs) && (n < 0 || n > totalDurationMs)) {
          problems.push(`第 ${i + 1} 幕（${title || id}）的 checkTimesMs 含越界时刻 ${n}ms（应在 0–${totalDurationMs}ms）。`);
        } else {
          checkTimesMs.push(n);
        }
      }
    }
    if (!title) problems.push(`第 ${i + 1} 幕缺少 title。`);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || startMs >= endMs) {
      problems.push(`第 ${i + 1} 幕（${title || id}）时间区间不合法（startMs=${startMs}, endMs=${endMs}）。`);
    }
    if (!concept) problems.push(`第 ${i + 1} 幕（${title || id}）缺少 concept（讲解概念）。`);
    if (!visual) problems.push(`第 ${i + 1} 幕（${title || id}）缺少 visual（画面设计）。`);
    if (i >= 1 && exitElements.length === 0) {
      problems.push(`第 ${i + 1} 幕（${title || id}）必须填写非空 exitElements，明确淡出或替换哪些旧元素，防止只进不出导致叠字。`);
    }
    scenes.push({ id, title: title || id, startMs, endMs, concept, visual, exitElements, checkTimesMs });
  }

  if (scenes.length > 0 && Number.isFinite(totalDurationMs) && totalDurationMs > 0) {
    if (scenes[0].startMs > 1500) {
      problems.push(`首幕开始时间过晚（${scenes[0].startMs}ms），须 ≤1500ms。`);
    }
    const last = scenes[scenes.length - 1];
    if (last.endMs < Math.round(totalDurationMs * 0.85)) {
      problems.push(
        `尾幕结束时间过早（${last.endMs}ms），须至少覆盖到总时长的 85%（${Math.round(totalDurationMs * 0.85)}ms）。`,
      );
    }
    for (let i = 1; i < scenes.length; i += 1) {
      const gap = scenes[i].startMs - scenes[i - 1].endMs;
      if (gap > 800) {
        problems.push(
          `第 ${i} 幕与第 ${i + 1} 幕之间空档过大（${gap}ms > 800ms），请保持幕间衔接紧凑。`,
        );
      }
    }
  }

  if (problems.length > 0) {
    return { ok: false, problems };
  }

  const plan: StoryboardPlan = {
    totalDurationMs,
    palette: {
      background,
      primary,
      ...(secondary ? { secondary } : {}),
      ...(accent ? { accent } : {}),
    },
    zones,
    scenes,
  };
  const recommendedCheckTimesMs = pickRecommendedTimes(scenes, totalDurationMs);
  const summary = `${scenes.length} 幕 · ${Math.round(totalDurationMs / 1000)}s · ${zones.length} 分区`;
  return { ok: true, plan, summary, recommendedCheckTimesMs };
}

/**
 * 将最终参考分割与已通过校验的分镜对齐：
 * - 若模型输出的 cues 为空、数量明显少于分镜幕数（<60%）或最晚节点未覆盖 75% 时长，
 *   则以分镜各幕 startMs + title 为骨架补齐，同时保留模型有效且不冲突（间隔 >2000ms）的细粒度节点。
 */
export function alignCuesWithStoryboard(
  cues: readonly CueDraft[] | null | undefined,
  plan: StoryboardPlan,
  durationMs: number,
): CueDraft[] {
  const safeDuration = Math.max(1, Math.round(durationMs));
  const validModel = (cues ?? [])
    .filter((c) => Number.isFinite(c.timeMs) && c.timeMs >= 0 && c.timeMs <= safeDuration && c.title.trim().length > 0)
    .map((c) => ({ timeMs: Math.round(c.timeMs), title: codePointSlice(c.title.trim(), MAX_CUE_TITLE) }))
    .sort((a, b) => a.timeMs - b.timeMs);

  const sceneCues: CueDraft[] = plan.scenes
    .map((s) => ({
      timeMs: Math.round(Math.max(0, Math.min(safeDuration, s.startMs))),
      title: codePointSlice(s.title.trim(), MAX_CUE_TITLE),
    }))
    .filter((c) => c.title.length > 0)
    .sort((a, b) => a.timeMs - b.timeMs);

  if (sceneCues.length === 0) return validModel.slice(0, MAX_CUES);

  const minNeeded = Math.max(2, Math.floor(sceneCues.length * 0.6));
  const lastModelMs = validModel.length > 0 ? validModel[validModel.length - 1]!.timeMs : -1;
  const needsAlign = validModel.length < minNeeded || lastModelMs < safeDuration * 0.75;

  if (!needsAlign) return validModel.slice(0, MAX_CUES);

  const merged: CueDraft[] = [...sceneCues];
  for (const mc of validModel) {
    const conflict = merged.some((sc) => Math.abs(sc.timeMs - mc.timeMs) <= 2000);
    if (!conflict && merged.length < MAX_CUES) merged.push(mc);
  }
  merged.sort((a, b) => a.timeMs - b.timeMs);
  return merged.slice(0, MAX_CUES);
}

/** 跨帧检测画面整体静止（≥8s）或主图示/SVG 长时间静止（≥12s）。 */
export function detectStagnantPairs(frames: readonly LayoutFrameReport[]): LayoutStagnantPair[] {
  const sorted = [...frames]
    .filter((f) => !f.error && !f.emptyStage)
    .sort((a, b) => a.timeMs - b.timeMs);
  const pairs: LayoutStagnantPair[] = [];
  for (let i = 0; i + 1 < sorted.length; i += 1) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    const dt = b.timeMs - a.timeMs;
    if (dt < 8_000) continue;
    if (a.sceneHash && b.sceneHash && a.sceneHash === b.sceneHash) {
      pairs.push({
        fromMs: a.timeMs,
        toMs: b.timeMs,
        kind: "scene",
        note: `${Math.round(a.timeMs / 1000)}s–${Math.round(b.timeMs / 1000)}s 画面整体几乎无变化，请增加视觉推进或缩短静态停顿`,
      });
    } else if (
      dt >= 12_000 &&
      (a.graphicCount ?? 0) > 0 &&
      (b.graphicCount ?? 0) > 0 &&
      a.graphicHash &&
      b.graphicHash &&
      a.graphicHash === b.graphicHash
    ) {
      pairs.push({
        fromMs: a.timeMs,
        toMs: b.timeMs,
        kind: "graphics",
        note: `${Math.round(a.timeMs / 1000)}s–${Math.round(b.timeMs / 1000)}s 主图示/SVG 未随推导步骤变化，请让图形随公式高亮、变形或推进`,
      });
    }
  }
  return pairs;
}

export type LayoutSummary = {
  issues: string[];
  stagnantPairs: LayoutStagnantPair[];
  lowCoverageTimesMs: number[];
  errorCount: number;
  cleanFrames: Omit<LayoutFrameReport, "graphicHash" | "sceneHash" | "graphicCount">[];
};

export function summarizeLayoutFrames(frames: readonly LayoutFrameReport[], durationMs: number): LayoutSummary {
  let overlapCount = 0;
  let overflowCount = 0;
  let emptyCount = 0;
  let zeroSvgCount = 0;
  let errorCount = 0;
  const lowCoverageTimesMs: number[] = [];

  for (const f of frames) {
    overlapCount += f.overlaps.length;
    overflowCount += f.overflows.length;
    zeroSvgCount += f.zeroSizeSvgs.length;
    if (f.emptyStage) emptyCount += 1;
    if (f.error) errorCount += 1;
    if (
      !f.error &&
      !f.emptyStage &&
      typeof f.coverageRatio === "number" &&
      f.coverageRatio < 0.25 &&
      f.timeMs < durationMs * 0.82
    ) {
      lowCoverageTimesMs.push(f.timeMs);
    }
  }

  const stagnantPairs = detectStagnantPairs(frames);
  const issues: string[] = [];
  if (overlapCount) issues.push(`${overlapCount} 处叠字`);
  if (overflowCount) issues.push(`${overflowCount} 处越界`);
  if (emptyCount) issues.push(`${emptyCount} 帧空白`);
  if (zeroSvgCount) issues.push(`${zeroSvgCount} 处零尺寸 SVG`);
  if (stagnantPairs.length) issues.push(`${stagnantPairs.length} 段静止`);
  if (errorCount) issues.push(`${errorCount} 帧出错`);

  const cleanFrames = frames.map(({ graphicHash: _g, sceneHash: _s, graphicCount: _c, ...rest }) => rest);
  return { issues, stagnantPairs, lowCoverageTimesMs, errorCount, cleanFrames };
}

