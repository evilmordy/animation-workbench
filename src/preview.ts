import { STAGE_HEIGHT, STAGE_WIDTH } from "./shared";
import { mountStageFilm, type MountedStage } from "./stage-runtime";
import type { HostToPreview, PreviewToHost } from "./types";

type Film = MountedStage & { code: string; durationMs: number };

const stageElement = document.querySelector<HTMLElement>("#stage");
if (!stageElement) throw new Error("预览页缺少舞台。");
const stage: HTMLElement = stageElement;
stage.style.width = `${STAGE_WIDTH}px`;
stage.style.height = `${STAGE_HEIGHT}px`;

let film: Film | null = null;

function post(message: PreviewToHost) {
  window.parent.postMessage(message, "*");
}

function showNote(root: HTMLElement, message: string) {
  root.replaceChildren();
  const note = document.createElement("p");
  note.className = "note";
  note.textContent = message;
  root.append(note);
}

function applyFilm(code: string, durationMs: number, timeMs: number, revision: number) {
  if (!film || film.code !== code || film.durationMs !== durationMs) {
    film?.host.remove();
    const mounted = mountStageFilm(code, durationMs);
    if (mounted.error) {
      showNote(mounted.root, mounted.error);
      post({ type: "error", revision, message: mounted.error });
    }
    film = { ...mounted, code, durationMs };
    stage.append(film.host);
  }
  film.seek(timeMs);
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window.parent) return;
  if (event.origin !== window.location.origin && event.origin !== "null") return;
  const data = event.data as Partial<HostToPreview> | null;
  if (!data || typeof data !== "object") return;
  if (data.type === "film" && typeof data.code === "string" && typeof data.revision === "number") {
    applyFilm(data.code, Number(data.durationMs) || 0, Number(data.timeMs) || 0, data.revision);
    return;
  }
  if (data.type === "time") film?.seek(Number(data.timeMs) || 0);
});

post({ type: "ready" });
