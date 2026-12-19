// 编辑器轻量状态机：保存状态、撤销/重做栈、生成任务运行态。
import { abortFilmRequest } from "./api";
import type { Cue } from "./types";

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

export type CodeSnapshot = {
  code: string;
  cues: Cue[];
};

export type CodeHistory = {
  push: (snapshot: CodeSnapshot) => void;
  undo: (current?: CodeSnapshot) => CodeSnapshot | null;
  redo: (current?: CodeSnapshot) => CodeSnapshot | null;
  clear: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
};

function cloneSnapshot(snapshot: CodeSnapshot): CodeSnapshot {
  return {
    code: snapshot.code,
    cues: snapshot.cues.map((cue) => ({ id: cue.id, timeMs: cue.timeMs, title: cue.title })),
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
