import { STAGE_HEIGHT, STAGE_WIDTH } from "./shared";
import { mountStageFilm, type MountedStage } from "./stage-runtime";
import { getActiveSubtitle, resolveSceneAt } from "./subtitles";
import type { HostToPreview, PreviewToHost, ProjectScene, SubtitleLine } from "./types";

const stageElement = document.querySelector<HTMLElement>("#stage");
if (!stageElement) throw new Error("预览页缺少舞台。");
const stage: HTMLElement = stageElement;
stage.style.width = STAGE_WIDTH + "px";
stage.style.height = STAGE_HEIGHT + "px";

type MountedSlot = MountedStage & { key: string };

let film: MountedSlot | null = null;
let currentCode = "";
let currentDurationMs = 0;
let currentRevision = 0;
let currentScenes: ProjectScene[] = [];
let currentSubtitles: SubtitleLine[] = [];
let currentShowSubtitles = true;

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

function ensureMounted(key: string, code: string, durationMs: number, revision: number): MountedSlot {
  if (film && film.key === key) return film;
  film?.host.remove();
  const mounted = mountStageFilm(code, durationMs);
  if (mounted.error) {
    showNote(mounted.root, mounted.error);
    post({ type: "error", revision, message: mounted.error });
  }
  film = { ...mounted, key };
  stage.append(film.host);
  return film;
}

function seekGlobal(timeMs: number) {
  const safeTime = Math.max(0, Number.isFinite(timeMs) ? timeMs : 0);
  if (currentScenes.length > 0) {
    const resolved = resolveSceneAt(currentScenes, safeTime);
    if (!resolved) return;
    const key = `scene:${resolved.scene.id}:${resolved.scene.durationMs}:${resolved.scene.code}`;
    const slot = ensureMounted(key, resolved.scene.code, resolved.scene.durationMs, currentRevision);
    slot.seek(resolved.localMs);
    const sub = currentShowSubtitles ? getActiveSubtitle(currentSubtitles, safeTime)?.text ?? null : null;
    slot.setSubtitle(sub);
    return;
  }
  const key = `single:${currentDurationMs}:${currentCode}`;
  const slot = ensureMounted(key, currentCode, currentDurationMs, currentRevision);
  slot.seek(safeTime);
  const sub = currentShowSubtitles ? getActiveSubtitle(currentSubtitles, safeTime)?.text ?? null : null;
  slot.setSubtitle(sub);
}

function applyFilm(data: Extract<HostToPreview, { type: "film" }>) {
  currentCode = data.code;
  currentDurationMs = Number(data.durationMs) || 0;
  currentRevision = data.revision;
  currentScenes = Array.isArray(data.scenes) ? data.scenes : [];
  currentSubtitles = Array.isArray(data.subtitles) ? data.subtitles : [];
  currentShowSubtitles = data.showSubtitles !== false;
  seekGlobal(Number(data.timeMs) || 0);
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window.parent) return;
  if (event.origin !== window.location.origin && event.origin !== "null") return;
  const data = event.data as Partial<HostToPreview> | null;
  if (!data || typeof data !== "object") return;
  if (data.type === "film" && typeof data.code === "string" && typeof data.revision === "number") {
    applyFilm(data as Extract<HostToPreview, { type: "film" }>);
    return;
  }
  if (data.type === "time") seekGlobal(Number(data.timeMs) || 0);
});

post({ type: "ready" });
