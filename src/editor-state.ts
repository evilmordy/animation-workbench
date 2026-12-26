// 编辑器轻量状态机：保存状态、撤销/重做栈、生成任务运行态。
import { abortFilmRequest } from "./api";
import type { Cue, Project, ProjectScene, SubtitleLine } from "./types";

export type SaveLabel = "" | "未保存" | "已保存";

export type SaveState = {
  touch: () => number;
  version: () => number;
  confirm: (version: number) => void;
  reset: () => void;
  label: () => SaveLabel;
};

export function createSaveState(): SaveState {
  let edits = 0;
  let persisted = 0;
  return {
    touch() {
      edits += 1;
      return edits;
    },
    version: () => edits,
    confirm(version) {
      if (version > persisted) persisted = Math.min(version, edits);
    },
    reset() {
      edits = 0;
      persisted = 0;
    },
    label() {
      if (edits === 0) return "";
      return persisted >= edits ? "已保存" : "未保存";
    },
  };
}

export function shouldWarnBeforeLeave(label: SaveLabel): boolean {
  return label === "未保存";
}

/** 撤销/重做快照：完整的成片编辑状态（多幕时 code 为空，真正的内容在 scenes / subtitles）。 */
export type CodeSnapshot = {
  versionId?: string;
  code: string;
  cues: Cue[];
  scenes?: ProjectScene[];
  subtitles?: SubtitleLine[];
  durationMs?: number;
};

export function snapshotProject(project: Project, versionId?: string): CodeSnapshot {
  return {
    ...(versionId ? { versionId } : {}),
    code: project.code,
    cues: project.cues,
    ...(project.scenes ? { scenes: project.scenes } : {}),
    ...(project.subtitles ? { subtitles: project.subtitles } : {}),
    durationMs: project.durationMs,
  };
}

/** 把快照写回项目：恢复 code / cues / scenes / subtitles / durationMs，其余字段（断点、片段、技能等）保持当前值。 */
export function restoreProjectSnapshot(project: Project, snapshot: CodeSnapshot): Project {
  const next: Project = {
    ...project,
    code: snapshot.code,
    cues: snapshot.cues.map((cue) => ({ ...cue })),
  };
  if (snapshot.scenes && snapshot.scenes.length > 0) next.scenes = snapshot.scenes.map((scene) => ({ ...scene }));
  else delete next.scenes;
  if (snapshot.subtitles) next.subtitles = snapshot.subtitles.map((line) => ({ ...line }));
  else delete next.subtitles;
  if (typeof snapshot.durationMs === "number") next.durationMs = snapshot.durationMs;
  return next;
}

export type CodeHistory = {
  push: (snapshot: CodeSnapshot) => void;
  undo: (current?: CodeSnapshot) => CodeSnapshot | null;
  redo: (current?: CodeSnapshot) => CodeSnapshot | null;
  restoreVersion: (versionId: string, current?: CodeSnapshot) => CodeSnapshot | null;
  hasVersion: (versionId: string) => boolean;
  clear: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
};

function cloneSnapshot(snapshot: CodeSnapshot): CodeSnapshot {
  return {
    ...(snapshot.versionId ? { versionId: snapshot.versionId } : {}),
    code: snapshot.code,
    cues: snapshot.cues.map((cue) => ({ id: cue.id, timeMs: cue.timeMs, title: cue.title })),
    ...(snapshot.scenes ? { scenes: snapshot.scenes.map((scene) => ({ ...scene })) } : {}),
    ...(snapshot.subtitles ? { subtitles: snapshot.subtitles.map((line) => ({ ...line })) } : {}),
    ...(typeof snapshot.durationMs === "number" ? { durationMs: snapshot.durationMs } : {}),
  };
}

export function createCodeHistory(limit = 10): CodeHistory {
  const depth = Math.max(1, Math.min(10, Math.floor(limit)));
  const stack: CodeSnapshot[] = [];
  const redoStack: CodeSnapshot[] = [];

  function pushUndo(snapshot: CodeSnapshot) {
    stack.push(cloneSnapshot(snapshot));
    while (stack.length > depth) stack.shift();
  }

  return {
    push(snapshot) {
      pushUndo(snapshot);
      redoStack.length = 0;
    },
    undo(current) {
      const previous = stack.pop();
      if (!previous) return null;
      if (current) redoStack.push(cloneSnapshot(current));
      return previous;
    },
    redo(current) {
      const next = redoStack.pop();
      if (!next) return null;
      if (current) pushUndo(current);
      return next;
    },
    restoreVersion(versionId, current) {
      if (!versionId) return null;
      const undoIdx = stack.findIndex((item) => item.versionId === versionId);
      if (undoIdx >= 0) {
        if (current) redoStack.push(cloneSnapshot(current));
        const moved = stack.splice(undoIdx + 1);
        for (let i = moved.length - 1; i >= 0; i -= 1) {
          redoStack.push(moved[i]!);
        }
        return stack.pop() ?? null;
      }
      const redoIdx = redoStack.findIndex((item) => item.versionId === versionId);
      if (redoIdx >= 0) {
        if (current) pushUndo(current);
        const moved = redoStack.splice(redoIdx + 1);
        for (let i = moved.length - 1; i >= 0; i -= 1) {
          pushUndo(moved[i]!);
        }
        return redoStack.pop() ?? null;
      }
      return null;
    },
    hasVersion(versionId) {
      if (!versionId) return false;
      return (
        stack.some((item) => item.versionId === versionId) ||
        redoStack.some((item) => item.versionId === versionId)
      );
    },
    clear() {
      stack.length = 0;
      redoStack.length = 0;
    },
    canUndo: () => stack.length > 0,
    canRedo: () => redoStack.length > 0,
  };
}

export type PendingKind = "create" | "revise" | "revise-clip" | "queue";
export type StatusTone = "info" | "ok" | "error";

export type RunState = {
  kind(): PendingKind | null;
  runningJobKey(): string;
  setRunningJobKey(key: string): void;
  begin(kind: PendingKind): number;
  isCurrent(token: number): boolean;
  finish(token: number): boolean;
  invalidate(): void;
  cancel(opts: {
    desktop: boolean;
    setStatus: (message: string, tone: StatusTone) => void;
    onPaint: () => void;
  }): void;
  startWatch(label: string, setStatus: (message: string, tone: StatusTone) => void): void;
  stopWatch(): void;
  pendingLabel(): string;
};

export function createRunState(): RunState {
  let pendingKind: PendingKind | null = null;
  let requestToken = 0;
  let runningJobKey = "";
  let pendingLabel = "";
  let pendingStartedAt = 0;
  let pendingTimer = 0;

  function stopWatch() {
    window.clearInterval(pendingTimer);
    pendingTimer = 0;
    pendingLabel = "";
    pendingStartedAt = 0;
  }

  function invalidate() {
    requestToken += 1;
    pendingKind = null;
    runningJobKey = "";
    stopWatch();
  }

  return {
    kind: () => pendingKind,
    runningJobKey: () => runningJobKey,
    setRunningJobKey(key: string) {
      runningJobKey = key;
    },
    begin(kind: PendingKind) {
      pendingKind = kind;
      return ++requestToken;
    },
    isCurrent: (token) => token === requestToken,
    finish(token) {
      if (token !== requestToken) return false;
      pendingKind = null;
      runningJobKey = "";
      stopWatch();
      return true;
    },
    invalidate,
    cancel({ desktop, setStatus, onPaint }) {
      if (!pendingKind) return;
      const kind = pendingKind;
      const label = pendingLabel;
      abortFilmRequest();
      invalidate();
      const tail = desktop ? "；上游请求可能仍在跑完" : "";
      if (kind === "queue" && label) setStatus(`已取消（${label}${tail}）`, "info");
      else setStatus(`已取消${tail}`, "info");
      onPaint();
    },
    startWatch(label, setStatus) {
      pendingLabel = label;
      pendingStartedAt = Date.now();
      setStatus(label, "info");
      window.clearInterval(pendingTimer);
      pendingTimer = window.setInterval(() => {
        if (!pendingKind || !pendingLabel) return;
        const sec = Math.max(1, Math.round((Date.now() - pendingStartedAt) / 1000));
        setStatus(`${pendingLabel}（已 ${sec} 秒，模型可能在思考）`, "info");
      }, 15000);
    },
    stopWatch,
    pendingLabel: () => pendingLabel,
  };
}
