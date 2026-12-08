import { abortFilmRequest } from "./api";

export type PendingKind = "create" | "revise" | "revise-clip" | "queue";

export type StatusTone = "info" | "ok" | "error";

export type RunState = {
  kind(): PendingKind | null;
  runningJobKey(): string;
  setRunningJobKey(key: string): void;
  begin(kind: PendingKind): number;
  isCurrent(token: number): boolean;
  /** 若 token 仍有效则清 busy 并返回 true；否则 false。 */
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
    isCurrent(token: number) {
      return token === requestToken;
    },
    finish(token: number) {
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
      // 桌面端会尽量中止 HTTP；掐不断时上游可能仍跑完，结果已被 requestToken 作废。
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
