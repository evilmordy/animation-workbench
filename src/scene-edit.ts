// 多幕成片的局部修改定位：把全局断点 / 片段时间映射到所属幕及幕内相对时间。
import { sceneTimeOffsets } from "./subtitles";
import type { Project, ProjectScene } from "./types";

export type SceneSpan = {
  index: number;
  scene: ProjectScene;
  startMs: number;
  endMs: number;
};

export type ClipSceneTarget =
  | { kind: "single"; span: SceneSpan; localStartMs: number; localEndMs: number }
  | { kind: "cross"; spans: SceneSpan[] };

function spansOf(scenes: readonly ProjectScene[]): SceneSpan[] {
  return sceneTimeOffsets(scenes).map((entry) => ({
    index: entry.index,
    scene: entry.scene,
    startMs: entry.startMs,
    endMs: entry.endMs,
  }));
}

/** 断点所属幕：startMs <= t < endMs；正好落在幕边界时归后一幕，片尾归最后一幕。 */
export function locateSceneForPoint(
  scenes: readonly ProjectScene[],
  timeMs: number,
): (SceneSpan & { localMs: number }) | null {
  const spans = spansOf(scenes);
  if (spans.length === 0) return null;
  const t = Math.max(0, Number.isFinite(timeMs) ? timeMs : 0);
  const span = spans.find((item, i) => t < item.endMs || i === spans.length - 1) ?? spans[spans.length - 1]!;
  const localMs = Math.max(0, Math.min(span.scene.durationMs, t - span.startMs));
  return { ...span, localMs };
}

/**
 * 片段所属幕：起点落在哪一幕（边界归后一幕），终点 endMs === 该幕 endMs 仍算这一幕。
 * 越过该幕结尾则视为跨幕，返回覆盖到的全部幕。
 */
export function locateScenesForClip(
  scenes: readonly ProjectScene[],
  startMs: number,
  endMs: number,
): ClipSceneTarget | null {
  const spans = spansOf(scenes);
  if (spans.length === 0) return null;
  const start = Math.max(0, startMs);
  const end = Math.max(start, endMs);
  const ownerIndex = spans.findIndex((item, i) => start < item.endMs || i === spans.length - 1);
  const owner = spans[Math.max(0, ownerIndex)]!;
  if (end <= owner.endMs) {
    const clampLocal = (t: number) => Math.max(0, Math.min(owner.scene.durationMs, t - owner.startMs));
    return { kind: "single", span: owner, localStartMs: clampLocal(start), localEndMs: clampLocal(end) };
  }
  const covered = spans.filter((item) => item.startMs < end && item.endMs > start);
  return { kind: "cross", spans: covered.length > 0 ? covered : [owner] };
}

export function sceneLabel(span: SceneSpan): string {
  return "第 " + (span.index + 1) + " 幕「" + span.scene.title + "」";
}

export function crossSceneClipMessage(spans: readonly SceneSpan[]): string {
  const names = spans.map(sceneLabel).join("、");
  return "所选片段跨越了多幕（" + names + "），无法只改其中一幕。请把片段缩小到单独一幕内再修改。";
}

/** 只替换某一幕的代码，其它幕、project.code、字幕与时长都不动。 */
export function replaceSceneCode(project: Project, sceneId: string, code: string): Project {
  if (!project.scenes) return project;
  return {
    ...project,
    scenes: project.scenes.map((scene) => (scene.id === sceneId ? { ...scene, code } : scene)),
  };
}

function seconds(ms: number): string {
  return String(Math.round(ms / 100) / 10);
}

/** 多幕「复制代码」：按顺序拼接各幕代码，并加上可读的分幕标题。 */
export function formatMultiSceneCode(scenes: readonly ProjectScene[]): string {
  return spansOf(scenes)
    .map(
      (span) =>
        "// === 第 " +
        (span.index + 1) +
        " 幕：" +
        (span.scene.title || span.scene.id) +
        " (" +
        seconds(span.startMs) +
        "s - " +
        seconds(span.endMs) +
        "s) ===\n" +
        span.scene.code.trim(),
    )
    .join("\n\n");
}
