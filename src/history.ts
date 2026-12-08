import type { Cue } from "./types";

export type CodeSnapshot = {
  code: string;
  cues: Cue[];
};

export type CodeHistory = {
  push: (snapshot: CodeSnapshot) => void;
  /** 弹出上一步快照；传入当前 code + cues 时，把它存进 redo 栈。 */
  undo: (current?: CodeSnapshot) => CodeSnapshot | null;
  /** 弹出 redo 栈顶；传入当前 code + cues 时，把它压回 undo 栈。 */
  redo: (current?: CodeSnapshot) => CodeSnapshot | null;
  clear: () => void;
  canUndo: () => boolean;
  canRedo: () => boolean;
};

function cloneCues(cues: readonly Cue[]): Cue[] {
  return cues.map((cue) => ({ id: cue.id, timeMs: cue.timeMs, title: cue.title }));
}

function cloneSnapshot(snapshot: CodeSnapshot): CodeSnapshot {
  return { code: snapshot.code, cues: cloneCues(snapshot.cues) };
}

/** 生成 / 修改 / 片段修改写入前压栈；最多 10 步撤销，超出丢最旧。撤销过的快照进 redo，新压栈清空 redo。 */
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
    canUndo() {
      return stack.length > 0;
    },
    canRedo() {
      return redoStack.length > 0;
    },
  };
}
