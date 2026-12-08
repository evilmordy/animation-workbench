import type { Cue } from "./types";

export type CodeSnapshot = {
  code: string;
  cues: Cue[];
};

export type CodeHistory = {
  push: (snapshot: CodeSnapshot) => void;
  undo: () => CodeSnapshot | null;
  clear: () => void;
  canUndo: () => boolean;
};

function cloneCues(cues: readonly Cue[]): Cue[] {
  return cues.map((cue) => ({ id: cue.id, timeMs: cue.timeMs, title: cue.title }));
}

/** 生成 / 修改 / 片段修改写入前压栈；最多 10 步撤销，超出丢最旧。 */
export function createCodeHistory(limit = 10): CodeHistory {
  const depth = Math.max(1, Math.min(10, Math.floor(limit)));
  const stack: CodeSnapshot[] = [];

  return {
    push(snapshot) {
      stack.push({ code: snapshot.code, cues: cloneCues(snapshot.cues) });
      while (stack.length > depth) stack.shift();
    },
    undo() {
      return stack.pop() ?? null;
    },
    clear() {
      stack.length = 0;
    },
    canUndo() {
      return stack.length > 0;
    },
  };
}
