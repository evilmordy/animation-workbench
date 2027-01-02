import { fetchProviders, fetchSkills, fetchUrl, readSkill, webSearch } from "./api";
import { STAGE_WIDTH } from "./shared";
import { mountModelPanel } from "./model-panel";
import { createModelPicker } from "./model-picker";
import { mountEffortPicker } from "./effort-picker";
import { mountPanelResizers, type PanelResizers } from "./resizers";
import { mountChatUi, type ChatUiController } from "./chat-ui";
import { makeId } from "./chat-context";
import { createSkillModal } from "./skill-modal";
import {
  addBreakpoint,
  addClip,
  clipSpanAt,
  createDefaultProject,
  duplicateBreakpoint,
  duplicateClip,
  removeBreakpoint,
  removeClip,
  moveBreakpoint,
  moveCue,
  removeCue,
  setDuration,
  setDurationAuto,
  addScene,
  removeScene,
  setScenes,
  setShowSubtitles,
  setSkills,
  setSubtitles,
} from "./model";
import {
  buildScriptTimetable,
  formatSrt,
  hasRenderableFilm,
  isMultiScene,
  parseMarkedScript,
  parseSrt,
  promptWantsSubtitles,
  resolveSceneAt,
  sceneTimeOffsets,
} from "./subtitles";
import { mountSrtEditor, type SrtEditor } from "./srt-editor";
import {
  createCodeHistory,
  createSaveState,
  restoreProjectSnapshot,
  shouldWarnBeforeLeave,
  snapshotProject,
  type CodeSnapshot,
} from "./editor-state";
import { formatMultiSceneCode } from "./scene-edit";
import { buildFilmHtml } from "./export";
import { exportProjectMp4 } from "./mp4-export";
import type { TtsProviderInfo } from "./api";
import {
  restoreProjectNarration,
  saveNarrationToDisk,
  synthesizeProjectNarration,
  toExportAudioClips,
  TtsAudioPlayer,
} from "./tts-narration";
import {
  clearDesktopProject,
  clearStoredProject,
  exportDesktopFilm,
  exportDesktopSrt,
  writeDesktopClipboard,
  listWorkspaceFilesRecursive,
  loadDesktopProject,
  loadProject,
  openDesktopFile,
  openOutputDir,
  openRecentWorkspace,
  readWorkspaceFileUnified,
  restoreLastWorkspace,
  saveDesktopFile,
  saveDesktopProject,
  saveProject,
  syncWorkspaceOutputs,
  type WorkspaceOutputSyncStatus,
} from "./storage";
import { mountDesktopWorkspace, type DesktopWorkspace } from "./desktop-workspace";
import { createFilmRun, type FilmRun } from "./film-run";
import { createFileMentionsController, type FileMentionsController } from "./file-mentions";
import { captureFrames, clearPreviewError, inspectLayout, notePreviewError, previewErrors, trialDraft } from "./capture-host";
import { mountProcessPanel } from "./process-panel";
import { createInspector, type Inspector } from "./inspector";
import { selectReadyJobs } from "./queue";
import { createRunState } from "./editor-state";
import { createTimelineUi, isRulerDoubleClick, timelineZoomLabel, type TimelineUi } from "./timeline-ui";
import { byId, blocksShortcut, surfaceMessage } from "./dom";
import { NO_FILM_CODE_MESSAGE, SHORTCUT_HELP_ROWS, copyCodeStatus, hasFilmCode, helpKeyAction, isDeleteSelectionKey, writeClipboardText } from "./shortcuts";
import { adjacentBreakpoint, adjacentMarker, advancePlayhead, isRateToggleKey, markerJumpDirection, nextPreviewRate, nudgeMarkerTarget, nudgeMarkerTime, previewRateLabel, playheadForStart, stepDirection, stepPlayhead, timeMarkers } from "./playback";
import { isDesktop } from "./tauri";
import { mountUpdateCheck } from "./update-ui";
import { ffmpegInstallCommand } from "./ffmpeg-hint";
import { emptyRunUsage, formatRunUsage, formatSessionUsage, mergeRunUsage, type RunUsage } from "./usage";
import { formatTime, parseTimeInput } from "./time";
import type { Clip, HostToPreview, PreviewToHost, Project } from "./types";

const frame = byId<HTMLDivElement>("frame");
const stageViewParent = frame.parentElement;
if (!stageViewParent) throw new Error("页面缺少预览区域");
const stageView: HTMLElement = stageViewParent;
const iframe = byId<HTMLIFrameElement>("preview");
const mentionFileButton = byId<HTMLButtonElement>("mention-file");
const refFilesList = byId<HTMLDivElement>("ref-files-list");
const filmPanel = byId<HTMLDivElement>("film-panel");
const pointPanel = byId<HTMLDivElement>("point-panel");
const clipPanel = byId<HTMLDivElement>("clip-panel");
const modeFilmButton = byId<HTMLButtonElement>("mode-film");
const modePointButton = byId<HTMLButtonElement>("mode-point");
const modeClipButton = byId<HTMLButtonElement>("mode-clip");
const promptInput = byId<HTMLTextAreaElement>("prompt");
const pointPrompt = byId<HTMLTextAreaElement>("point-prompt");
const clipPrompt = byId<HTMLTextAreaElement>("clip-prompt");
const pointTime = byId<HTMLSpanElement>("point-time");
const clipStartInput = byId<HTMLInputElement>("clip-start");
const clipEndInput = byId<HTMLInputElement>("clip-end");
const generateButton = byId<HTMLButtonElement>("generate");
const reviseButton = byId<HTMLButtonElement>("revise");
const runQueueButton = byId<HTMLButtonElement>("run-queue");
const cancelRunButton = byId<HTMLButtonElement>("cancel-run");
const cancelQueueButton = byId<HTMLButtonElement>("cancel-queue");
const undoButton = byId<HTMLButtonElement>("undo-code");
const redoButton = byId<HTMLButtonElement>("redo-code");
const copyCodeButton = byId<HTMLButtonElement>("copy-code");
const jobPanel = byId<HTMLDivElement>("job-panel");
const jobList = byId<HTMLDivElement>("job-list");
const jobSelectReady = byId<HTMLButtonElement>("job-select-ready");
const jobClearSelect = byId<HTMLButtonElement>("job-clear-select");
const playButton = byId<HTMLButtonElement>("play");
const jumpStartButton = byId<HTMLButtonElement>("jump-start");
const prevBreakpointButton = byId<HTMLButtonElement>("prev-breakpoint");
const nextBreakpointButton = byId<HTMLButtonElement>("next-breakpoint");
const jumpEndButton = byId<HTMLButtonElement>("jump-end");
const previewRateButton = byId<HTMLButtonElement>("preview-rate");
const playIcon = playButton.querySelector<Element>(".icon-play");
const pauseIcon = playButton.querySelector<Element>(".icon-pause");
const nowEl = byId<HTMLSpanElement>("now");
const totalEl = byId<HTMLSpanElement>("total");
const monitorTime = byId<HTMLSpanElement>("monitor-time");
const seekInput = byId<HTMLInputElement>("seek");
const track = byId<HTMLDivElement>("track");
const ruler = byId<HTMLDivElement>("ruler");
const cueLayer = byId<HTMLDivElement>("cues");
const pointLayer = byId<HTMLDivElement>("breakpoints");
const clipLayer = byId<HTMLDivElement>("clips");
const rangeDraft = byId<HTMLDivElement>("range-draft");
const playhead = byId<HTMLDivElement>("playhead");
const addButton = byId<HTMLButtonElement>("add-breakpoint");
// 时间轴倍率：放在时间轴工具条右侧，仅 zoom≠1 时显示；双击标尺复位。
const timelineZoomBadge = document.createElement("span");
timelineZoomBadge.className = "tl-zoom";
timelineZoomBadge.hidden = true;
timelineZoomBadge.title = "时间轴缩放倍率（双击标尺复位）";
timelineZoomBadge.setAttribute("aria-label", "时间轴缩放倍率");
addButton.closest(".tl-bar")?.append(timelineZoomBadge);
const addClipButton = byId<HTMLButtonElement>("add-clip");
const loopButton = byId<HTMLButtonElement>("loop-clip");
const deleteButton = byId<HTMLButtonElement>("delete-breakpoint");
const deleteMarkerButton = byId<HTMLButtonElement>("delete-marker");
const clearMarkersButton = byId<HTMLButtonElement>("clear-markers");
const durationInput = byId<HTMLInputElement>("duration");
const durationModeSelect = byId<HTMLSelectElement>("duration-mode");
const durationAutoButton = byId<HTMLButtonElement>("duration-auto-btn");
const durationManualButton = byId<HTMLButtonElement>("duration-manual-btn");
const durationUnit = byId<HTMLSpanElement>("duration-unit");
const stageEmpty = byId<HTMLDivElement>("stage-empty");
const emptyOpenProjectButton = byId<HTMLButtonElement>("empty-open-project");
const emptyImportSubtitleButton = byId<HTMLButtonElement>("empty-import-subtitle");
const subtitleTrackEl = byId<HTMLDivElement>("subtitle-track");
const resetButton = byId<HTMLButtonElement>("reset");
const helpToggleButton = byId<HTMLButtonElement>("help-toggle");
const statusEl = byId<HTMLParagraphElement>("status");
const saveStateEl = byId<HTMLSpanElement>("save-state");
const apiChip = byId<HTMLButtonElement>("api-chip");
const apiLabel = byId<HTMLSpanElement>("api-chip-label");
const fileSlot = byId<HTMLDivElement>("file-slot");
const openButton = byId<HTMLButtonElement>("open-project");
const saveButton = byId<HTMLButtonElement>("save-project");
const saveAsButton = byId<HTMLButtonElement>("save-project-as");
const exportMp4Button = byId<HTMLButtonElement>("export-mp4");
const cancelExportButton = byId<HTMLButtonElement>("cancel-export");
const exportMenuSlot = byId<HTMLElement>("export-menu-slot");
const exportMenuBtn = byId<HTMLButtonElement>("export-menu-btn");
const exportMenuDot = byId<HTMLElement>("export-menu-dot");
const exportMenu = byId<HTMLElement>("export-menu");
const exportMenuStatus = byId<HTMLElement>("export-menu-status");
const exportMenuStatusText = byId<HTMLElement>("export-menu-status-text");
const exportMenuStatusPills = byId<HTMLElement>("export-menu-status-pills");
const exportOpenOutputButton = byId<HTMLButtonElement>("export-open-output");
const exportButton = byId<HTMLButtonElement>("export-film");
const exportSrtButton = byId<HTMLButtonElement>("export-srt");
const exportSrtBadge = byId<HTMLElement>("export-srt-badge");
const wsSyncFooter = byId<HTMLElement>("ws-sync-footer");
const wsSyncOpenButton = byId<HTMLButtonElement>("ws-sync-open");
const wsSyncLabel = byId<HTMLElement>("ws-sync-label");
const wsSyncPills = byId<HTMLElement>("ws-sync-pills");
const wantSubtitlesInput = byId<HTMLInputElement>("want-subtitles");
const subtitleIntentHint = byId<HTMLElement>("subtitle-intent-hint");
const WANT_SUBTITLES_KEY = "htmlcise.wantSubtitles";
let wantSubtitlesToggle = (() => {
  try {
    return localStorage.getItem(WANT_SUBTITLES_KEY) !== "0";
  } catch {
    return true;
  }
})();

function paintSubtitleIntent() {
  const detected = promptWantsSubtitles(promptInput.value);
  wantSubtitlesInput.checked = wantSubtitlesToggle;
  wantSubtitlesInput.title = detected && !wantSubtitlesToggle
    ? "提示词已要求字幕，本次生成会附带同步字幕，可导出 .srt"
    : "同时生成同步旁白字幕，可导出 .srt";
  subtitleIntentHint.hidden = !(detected && !wantSubtitlesToggle);
}

wantSubtitlesInput.addEventListener("change", () => {
  wantSubtitlesToggle = wantSubtitlesInput.checked;
  try {
    localStorage.setItem(WANT_SUBTITLES_KEY, wantSubtitlesToggle ? "1" : "0");
  } catch {
    // 存储不可用时只在本次会话生效
  }
  paintSubtitleIntent();
});
promptInput.addEventListener("input", paintSubtitleIntent);
paintSubtitleIntent();
const subtitleToggleButton = byId<HTMLButtonElement>("subtitle-toggle");
const ttsSynthButton = byId<HTMLButtonElement>("tts-synth");
const ttsMuteButton = byId<HTMLButtonElement>("tts-mute");
const sceneIndicator = byId<HTMLSpanElement>("scene-indicator");
const sidebarTabFiles = byId<HTMLButtonElement>("sidebar-tab-files");
const sidebarTabChapters = byId<HTMLButtonElement>("sidebar-tab-chapters");
const wsFilesPane = byId<HTMLElement>("ws-files-pane");
const wsChaptersPane = byId<HTMLElement>("ws-chapters-pane");
const lfSceneCount = byId<HTMLSpanElement>("lf-scene-count");
const lfSceneList = byId<HTMLElement>("lf-scene-list");
const lfAddSceneButton = byId<HTMLButtonElement>("lf-add-scene");
const lfSubCount = byId<HTMLSpanElement>("lf-sub-count");
const lfSubList = byId<HTMLElement>("lf-sub-list");
const lfImportToggle = byId<HTMLButtonElement>("lf-import-toggle");
const subtitleImportLayer = byId<HTMLElement>("subtitle-import-layer");
const lfImportBox = byId<HTMLElement>("lf-import-box");
const lfImportClose = byId<HTMLButtonElement>("lf-import-close");
const lfImportDropzone = byId<HTMLElement>("lf-import-dropzone");
const lfImportPick = byId<HTMLButtonElement>("lf-import-pick");
const lfImportFile = byId<HTMLInputElement>("lf-import-file");
const lfImportFileStatus = byId<HTMLElement>("lf-import-file-status");
const lfImportText = byId<HTMLTextAreaElement>("lf-import-text");
const lfImportApply = byId<HTMLButtonElement>("lf-import-apply");
const lfImportCancel = byId<HTMLButtonElement>("lf-import-cancel");
let loadedImportFileName = "";

const desktop = isDesktop();
let desktopReady = !desktop;
let project: Project = desktop ? createDefaultProject() : loadProject();
let panel: "film" | "point" | "clip" = "film";
let breakpointId: string | null = null;
let clipId: string | null = null;
let cueId: string | null = null;
let playheadMs = 0;
let playing = false;
/** 只作用于工作台预览播放；导出的 film.html 不跟随。 */
let previewRate = 1;
const ttsPlayer = new TtsAudioPlayer();
let activeTts: TtsProviderInfo | null = null;
let ttsAbort: AbortController | null = null;
let ttsBusy = false;
let looping = false;
let clearing = false;
const selectedJobs = new Set<string>();
const runState = createRunState();
const codeHistory = createCodeHistory(10);
let activeVersionId: string = makeId("ver");
let chatUi: ChatUiController | null = null;
const saveState = createSaveState();

function startPendingWatch(label: string) {
  runState.startWatch(label, setStatus);
}

function stopPendingWatch() {
  runState.stopWatch();
}

function invalidateRequests() {
  runState.invalidate();
}

function cancelPendingWork() {
  runState.cancel({ desktop, setStatus, onPaint: () => inspector.paint() });
}

let workspace: DesktopWorkspace;

let hasApiKey: boolean | null = null;
let modelLabel = "";
let apiUnreachable = false;
let timeline!: TimelineUi;
let filmRun!: FilmRun;
/** 多幕断点 / 片段局部修改进行中时，Agent 读取的「当前代码」是目标幕而不是整片。 */
let sceneEditTarget: { code: string; durationMs: number } | null = null;
let inspector!: Inspector;
let revision = 0;
let lastFilm = "";
let raf = 0;
let lastTick = 0;

function setStatus(message: string, tone: "info" | "ok" | "error") {
  statusEl.textContent = surfaceMessage(message);
  statusEl.dataset.tone = tone;
  syncFfmpegCopy(message);
}

// ---- 缺少 ffmpeg 时在状态栏旁给出「复制安装命令」 ----

let ffmpegCopyButton: HTMLButtonElement | null = null;

function syncFfmpegCopy(message: string) {
  const command = ffmpegInstallCommand(message);
  if (!command) {
    ffmpegCopyButton?.remove();
    ffmpegCopyButton = null;
    return;
  }
  if (!ffmpegCopyButton) {
    ffmpegCopyButton = document.createElement("button");
    ffmpegCopyButton.type = "button";
    ffmpegCopyButton.className = "btn btn-ghost btn-sm ffmpeg-copy";
    statusEl.after(ffmpegCopyButton);
  }
  const button = ffmpegCopyButton;
  button.textContent = "复制安装命令";
  button.title = command;
  button.onclick = async () => {
    const ok = await writeClipboardText(command);
    button.textContent = ok ? "已复制" : "复制失败";
    window.setTimeout(() => {
      if (ffmpegCopyButton === button) button.textContent = "复制安装命令";
    }, 1600);
  };
}

// ---- 消耗统计：本次生成的耗时 / 调用次数 / tokens，外加本次会话累计 ----

const usageStatsEl = byId<HTMLSpanElement>("usage-stats");
const sessionUsage = emptyRunUsage();
let sessionRuns = 0;

function reportUsage(usage: RunUsage) {
  sessionRuns += 1;
  mergeRunUsage(sessionUsage, usage);
  usageStatsEl.textContent = formatRunUsage(usage);
  usageStatsEl.title = formatSessionUsage(sessionUsage, sessionRuns);
  usageStatsEl.hidden = false;
}

function paintApiState() {
  if (hasApiKey === null && !apiUnreachable) {
    apiChip.hidden = true;
    return;
  }
  apiChip.hidden = false;
  if (apiUnreachable && hasApiKey === null) {
    apiChip.classList.remove("is-ready");
    apiLabel.textContent = "无法检查";
    return;
  }
  apiLabel.textContent = modelLabel || "未配置模型";
  apiChip.classList.toggle("is-ready", hasApiKey === true);
}

mountEffortPicker();

const modelPicker = createModelPicker({
  onCatalogChange: (next) => modelPanel.apply(next),
  onStatus: (msg, tone) => setStatus(msg, tone || "info"),
  onOpenSettings: () => openApiPop(),
});

const modelPanel = mountModelPanel(
  (gate) => {
    hasApiKey = gate.ready;
    modelLabel = gate.label;
    apiUnreachable = false;
    paintApiState();
  },
  () => {
    apiUnreachable = hasApiKey === null;
    paintApiState();
  },
  {
    onCatalog: (next) => {
      modelPicker.setCatalog(next);
      const previousTts = activeTts;
      activeTts = next.ttsProviders.find((item) => item.id === next.activeTtsId) ?? null;
      if (activeTts && previousTts && previousTts.id !== activeTts.id) ttsPlayer.clear();
      if (activeTts && (!previousTts || previousTts.id !== activeTts.id || !ttsPlayer.hasClips())) {
        void hydrateNarrationFromDisk();
      }
      if (!activeTts) {
        if (ttsAbort) {
          ttsAbort.abort();
          ttsAbort = null;
          ttsBusy = false;
        }
        ttsPlayer.clear();
      }
      paintTtsControls();
    },
    onOpen: () => modelPicker.close(),
    onChipClick: () => {
      if (modelPicker.isOpen()) {
        modelPicker.close();
      } else {
        modelPanel.close();
        modelPicker.open();
      }
    },
  },
);

const skillModal = createSkillModal({
  getSelected: () => project.skills,
  setSelected: (next) => {
    project = setSkills(project, next);
    persist();
  },
  onStatus: (msg, tone) => setStatus(msg, tone || "info"),
});

function closeApiPop() {
  modelPanel.close();
}

function openApiPop() {
  if (apiChip.hidden) return;
  modelPanel.open();
  void workspace.refreshBrowser();
}

let desktopTimer = 0;
let desktopChain: Promise<void> = Promise.resolve();

function paintSaveState() {
  const label = saveState.label();
  saveStateEl.hidden = label === "";
  saveStateEl.textContent = label;
  saveStateEl.dataset.state = label === "未保存" ? "dirty" : "saved";
}

type OutputSyncState = {
  synced: boolean;
  hasHtml: boolean;
  hasSrt: boolean;
  outputDir: string | null;
  failed: boolean;
};

let outputSyncState: OutputSyncState = {
  synced: false,
  hasHtml: false,
  hasSrt: false,
  outputDir: null,
  failed: false,
};

function buildWorkspaceOutputPayloads(snapshot: Project): { html: string | null; srt: string | null } {
  const html = hasRenderableFilm(snapshot) ? buildFilmHtml(snapshot) : null;
  const subs = (snapshot.subtitles ?? []).filter((line) => line.text.trim().length > 0);
  const srt = subs.length > 0 ? formatSrt(subs) : null;
  return { html, srt };
}

function renderOutputPills(container: HTMLElement, hasHtml: boolean, hasSrt: boolean) {
  container.replaceChildren();
  const labels: string[] = [];
  if (hasHtml) labels.push("HTML");
  if (hasSrt) labels.push("SRT");
  container.hidden = labels.length === 0;
  for (const label of labels) {
    const pill = document.createElement("span");
    pill.className = "export-pill";
    pill.textContent = label;
    container.append(pill);
  }
}

function applyOutputSyncStatus(status: WorkspaceOutputSyncStatus | null) {
  if (!status) {
    outputSyncState = { synced: false, hasHtml: false, hasSrt: false, outputDir: null, failed: false };
  } else {
    outputSyncState = {
      synced: status.hasHtml || status.hasSrt,
      hasHtml: status.hasHtml,
      hasSrt: status.hasSrt,
      outputDir: status.outputDir,
      failed: false,
    };
  }
  paintExportOutputsUi();
  // output/ 里的产物变了，侧栏文件树同步刷新，让用户能直接看到 output/animation.html 与 subtitles.srt。
  if (desktop && workspace?.path?.()) void workspace.refreshBrowser();
}

function outputSyncedLabel(): string {
  const parts: string[] = [];
  if (outputSyncState.hasHtml) parts.push("HTML");
  if (outputSyncState.hasSrt) parts.push("SRT");
  return parts.length > 0 ? `output/ 已同步 · ${parts.join("+")}` : "output/ 已同步";
}

function paintExportOutputsUi() {
  const wsOpen = desktop && Boolean(workspace?.path?.());
  const synced = wsOpen && outputSyncState.synced;

  exportMenuDot.hidden = !synced;
  exportOpenOutputButton.disabled = !wsOpen;
  exportOpenOutputButton.title = wsOpen
    ? (outputSyncState.outputDir ? `打开 ${outputSyncState.outputDir}` : "打开工作区 output 文件夹")
    : "请先打开工作区文件夹";

  if (synced) {
    exportMenuStatus.dataset.state = "synced";
    exportMenuStatusText.textContent = "已自动同步至 output/";
    renderOutputPills(exportMenuStatusPills, outputSyncState.hasHtml, outputSyncState.hasSrt);
  } else if (wsOpen && outputSyncState.failed) {
    exportMenuStatus.dataset.state = "failed";
    exportMenuStatusText.textContent = "同步 output/ 失败 · 可手动另存 HTML / SRT";
    renderOutputPills(exportMenuStatusPills, false, false);
  } else if (wsOpen) {
    exportMenuStatus.dataset.state = "connected";
    exportMenuStatusText.textContent = "工作区已连接 · 生成后自动同步至 output/";
    renderOutputPills(exportMenuStatusPills, false, false);
  } else {
    exportMenuStatus.dataset.state = "idle";
    exportMenuStatusText.textContent = "未打开工作区 · 可手动另存";
    renderOutputPills(exportMenuStatusPills, false, false);
  }

  wsSyncFooter.hidden = !wsOpen;
  if (wsOpen) {
    wsSyncOpenButton.dataset.state = synced ? "synced" : outputSyncState.failed ? "failed" : "connected";
    wsSyncLabel.textContent = synced ? outputSyncedLabel() : outputSyncState.failed ? "output/ 同步失败" : "output/ 待生成";
    wsSyncOpenButton.title = outputSyncState.outputDir
      ? `点击打开 ${outputSyncState.outputDir}`
      : "点击打开工作区 output 文件夹";
    // 侧栏窄，HTML/SRT 已写进标签，不再重复放胶囊，避免「output/ 已同步」被挤成省略号。
    renderOutputPills(wsSyncPills, false, false);
  }
}

function isExportMenuOpen(): boolean {
  return !exportMenu.hidden;
}

function openExportMenu() {
  paintExportOutputsUi();
  exportMenu.hidden = false;
  exportMenuBtn.setAttribute("aria-expanded", "true");
}

function closeExportMenu() {
  if (exportMenu.hidden) return;
  exportMenu.hidden = true;
  exportMenuBtn.setAttribute("aria-expanded", "false");
}

async function onOpenOutputDir() {
  closeExportMenu();
  if (!desktop || !workspace.path()) {
    setStatus("请先打开工作区文件夹", "info");
    return;
  }
  try {
    const opened = await openOutputDir();
    setStatus(`已打开：${opened}`, "ok");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法打开 output 文件夹", "error");
  }
}

function queueDesktopSave(snapshot: Project): Promise<void> {
  const version = saveState.version();
  const outputs = buildWorkspaceOutputPayloads(snapshot);
  desktopChain = desktopChain
    .then(() => saveDesktopProject(snapshot))
    .then(async () => {
      saveState.confirm(version);
      paintSaveState();
      try {
        const status = await syncWorkspaceOutputs(outputs.html, outputs.srt);
        applyOutputSyncStatus(status);
      } catch (error) {
        // 同步 output 失败不阻断项目保存状态，但必须让用户在侧栏看到失败，而不是一直停在「待生成」。
        outputSyncState = { ...outputSyncState, synced: false, failed: true };
        paintExportOutputsUi();
        console.warn("同步 output/ 失败", error);
      }
    })
    .catch(() => {
      setStatus("无法保存", "error");
      paintSaveState();
    });
  return desktopChain;
}

function persist() {
  if (clearing) return;
  saveState.touch();
  if (desktop) {
    if (!desktopReady) {
      paintSaveState();
      return;
    }
    window.clearTimeout(desktopTimer);
    desktopTimer = window.setTimeout(() => {
      void queueDesktopSave(project);
    }, 200);
    paintSaveState();
    return;
  }
  try {
    saveProject(project);
    saveState.confirm(saveState.version());
  } catch {
    setStatus("无法保存", "error");
  }
  paintSaveState();
}

async function flushDesktopSave() {
  window.clearTimeout(desktopTimer);
  desktopTimer = 0;
  await queueDesktopSave(project);
}

function adoptProject(next: Project) {
  project = next;
  panel = "film";
  breakpointId = null;
  clipId = null;
  cueId = null;
  looping = false;
  playheadMs = 0;
  playing = false;
  invalidateRequests();
  if (ttsAbort) {
    ttsAbort.abort();
    ttsAbort = null;
    ttsBusy = false;
  }
  ttsPlayer.clear();
  selectedJobs.clear();
  codeHistory.clear();
  saveState.reset();
  paintSaveState();
  inspector.resetPromptCache();
  syncProject();
  void hydrateNarrationFromDisk();
}

function fitFrame() {
  const style = getComputedStyle(stageView);
  const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  const padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
  const availW = stageView.clientWidth - padX;
  const availH = stageView.clientHeight - padY;
  if (availW <= 0 || availH <= 0) return;
  const width = Math.min(availW, (availH * 16) / 9);
  frame.style.width = `${width}px`;
  frame.style.height = `${(width * 9) / 16}px`;
  iframe.style.transform = `scale(${width / STAGE_WIDTH})`;
}

function post(message: HostToPreview): boolean {
  const target = iframe.contentWindow;
  if (!target) return false;
  target.postMessage(message, "*");
  return true;
}

function sendFilm(force = false) {
  const payload = JSON.stringify({
    code: project.code,
    durationMs: project.durationMs,
    scenes: project.scenes ?? null,
    subtitles: project.subtitles ?? null,
    showSubtitles: project.showSubtitles !== false,
  });
  if (!force && payload === lastFilm) return;
  const nextRevision = revision + 1;
  clearPreviewError();
  const sent = post({
    type: "film",
    revision: nextRevision,
    timeMs: playheadMs,
    durationMs: project.durationMs,
    code: project.code,
    ...(project.scenes ? { scenes: project.scenes } : {}),
    ...(project.subtitles ? { subtitles: project.subtitles } : {}),
    showSubtitles: project.showSubtitles !== false,
  });
  if (!sent) return;
  revision = nextRevision;
  lastFilm = payload;
}

function sendTime() {
  post({ type: "time", timeMs: playheadMs });
}

function selectedClip(): Clip | null {
  return project.clips.find((clip) => clip.id === clipId) ?? null;
}

function paintMarkerActions() {
  const hasSelection = Boolean(
    (clipId && project.clips.some((clip) => clip.id === clipId)) ||
      (breakpointId && project.breakpoints.some((point) => point.id === breakpointId)),
  );
  deleteMarkerButton.hidden = !hasSelection;
  clearMarkersButton.hidden = project.breakpoints.length + project.clips.length === 0;
}

function clearAllMarkers() {
  if (project.breakpoints.length + project.clips.length === 0) return;
  if (runState.kind() === "revise" || runState.kind() === "revise-clip" || runState.kind() === "queue") {
    invalidateRequests();
  }
  project = { ...project, breakpoints: [], clips: [] };
  breakpointId = null;
  clipId = null;
  looping = false;
  persist();
  syncProject();
  setStatus("已清空所有断点和片段", "ok");
}

function paintInspector() {
  inspector.paint();
  paintMarkerActions();
  chatUi?.paint();
  fileMentions?.refresh();
  paintUndoButton();
}

let lastDurationMs = -1;
let lastTimeLabel = "";
let lastPlaying: boolean | null = null;
let lastSceneLabel = "";

function syncPlayhead() {
  playheadMs = Math.min(Math.max(0, playheadMs), project.durationMs);
  if (lastDurationMs !== project.durationMs) {
    lastDurationMs = project.durationMs;
    seekInput.max = String(project.durationMs);
    totalEl.textContent = formatTime(project.durationMs);
  }
  seekInput.value = String(Math.round(playheadMs));
  const label = formatTime(playheadMs);
  if (label !== lastTimeLabel) {
    lastTimeLabel = label;
    nowEl.textContent = label;
    monitorTime.textContent = label;
  }
  playhead.style.left = `${project.durationMs > 0 ? (playheadMs / project.durationMs) * 100 : 0}%`;
  if (lastPlaying !== playing) {
    lastPlaying = playing;
    playIcon?.toggleAttribute("hidden", playing);
    pauseIcon?.toggleAttribute("hidden", !playing);
    const playTip = playing ? "暂停（空格）" : "播放（空格）";
    playButton.setAttribute("aria-label", playing ? "暂停" : "播放");
    playButton.setAttribute("aria-pressed", playing ? "true" : "false");
    playButton.title = playTip;
    playButton.dataset.tip = playTip;
  }
  paintJumpButtons();
  if (isMultiScene(project)) {
    const active = resolveSceneAt(project.scenes!, playheadMs);
    const nextScene = active ? `第 ${active.index + 1}/${project.scenes!.length} 幕 · ${active.scene.title}` : "";
    if (nextScene !== lastSceneLabel) {
      lastSceneLabel = nextScene;
      sceneIndicator.hidden = !nextScene;
      if (nextScene) sceneIndicator.textContent = nextScene;
    }
  }
  sendTime();
  ttsPlayer.sync(playheadMs, playing);
}

let narrationHydrateToken = 0;

/**
 * 从磁盘配音缓存恢复预览与导出用的旁白音轨（不调用 TTS 接口）。
 * 只恢复文本与当前 TTS 配置都匹配、且磁盘上存在的句子。
 */
async function hydrateNarrationFromDisk() {
  const token = ++narrationHydrateToken;
  const provider = activeTts;
  const subs = project.subtitles ?? [];
  if (!provider || !subs.some((line) => line.text.trim().length > 0)) return;
  if (ttsBusy) return;
  const clips = await restoreProjectNarration(project, provider);
  if (token !== narrationHydrateToken || ttsBusy || activeTts !== provider) return;
  if (clips.length === 0) return;
  ttsPlayer.setClips(clips);
  ttsPlayer.setRate(previewRate);
  paintTtsControls();
}

function paintTtsControls() {
  const subs = (project.subtitles ?? []).filter((line) => line.text.trim().length > 0);
  const hasSubs = subs.length > 0;
  const hasAudio = ttsPlayer.hasClips();
  ttsSynthButton.hidden = !hasSubs;
  ttsSynthButton.disabled = ttsBusy;
  ttsSynthButton.classList.toggle("is-busy", ttsBusy);
  ttsSynthButton.classList.toggle("is-ready", !ttsBusy && hasAudio);
  if (!ttsBusy) {
    ttsSynthButton.textContent = hasAudio ? "重新配音" : "生成配音";
  }
  ttsSynthButton.title = activeTts
    ? `使用当前 TTS（${activeTts.name}）为旁白配音并对齐时间轴`
    : "尚未启用 TTS，点击前往模型管理配置";

  // 「配音」开关：有配音且开启 / 有配音但静音 / 暂无配音，三种状态外观必须一眼可分。
  const muted = ttsPlayer.isMuted();
  ttsMuteButton.hidden = false;
  ttsMuteButton.disabled = !hasAudio;
  ttsMuteButton.setAttribute("aria-checked", hasAudio && !muted ? "true" : "false");
  ttsMuteButton.dataset.state = !hasAudio ? "empty" : muted ? "off" : "on";
  const voiceNote = ttsMuteButton.querySelector<HTMLElement>(".stage-toggle-note");
  if (voiceNote) voiceNote.hidden = hasAudio;
  ttsMuteButton.title = !hasAudio
    ? hasSubs
      ? "暂无配音：点击旁边的「生成配音」可用当前 TTS 为字幕配音"
      : "暂无配音：先生成或导入字幕，再用「生成配音」合成旁白"
    : muted
      ? "配音已关闭（静音）：点击开启预览配音"
      : "配音已开启：点击关闭预览配音";
  paintSubtitleToggle();
}

function paintSubtitleToggle() {
  const subs = (project.subtitles ?? []).filter((line) => line.text.trim().length > 0);
  const hasSubs = subs.length > 0;
  const showSubs = hasSubs && project.showSubtitles !== false;
  subtitleToggleButton.hidden = false;
  subtitleToggleButton.disabled = !hasSubs;
  subtitleToggleButton.setAttribute("aria-checked", showSubs ? "true" : "false");
  subtitleToggleButton.dataset.state = !hasSubs ? "empty" : showSubs ? "on" : "off";
  const note = subtitleToggleButton.querySelector<HTMLElement>(".stage-toggle-note");
  if (note) note.hidden = hasSubs;
  subtitleToggleButton.title = !hasSubs
    ? "暂无字幕：开启「附带字幕 (.srt)」生成，或在左侧「分幕·字幕」导入字幕 / 口播稿"
    : showSubs
      ? `字幕已显示（${subs.length} 句）：点击隐藏底部字幕`
      : `字幕已隐藏（${subs.length} 句）：点击显示底部字幕`;
}

async function runTtsNarration(options: { auto?: boolean } = {}) {
  const subs = (project.subtitles ?? []).filter((line) => line.text.trim().length > 0);
  if (subs.length === 0) {
    if (!options.auto) setStatus("当前没有可配音的字幕或旁白", "error");
    return;
  }
  const provider = activeTts;
  if (!provider) {
    if (!options.auto) {
      setStatus("请先在模型管理中启用一个 TTS 配置", "info");
      modelPanel.open("tts");
    }
    return;
  }
  if (ttsAbort) ttsAbort.abort();
  const controller = new AbortController();
  ttsAbort = controller;
  ttsBusy = true;
  ttsSynthButton.textContent = `配音 0/${subs.length}…`;
  paintTtsControls();
  setStatus(`正在配音 0/${subs.length}（${provider.name}）…`, "info");

  try {
    const res = await synthesizeProjectNarration(project, provider, {
      signal: controller.signal,
      onProgress: (done, total) => {
        if (ttsAbort !== controller) return;
        ttsSynthButton.textContent = `配音 ${done}/${total}…`;
        setStatus(`正在配音 ${done}/${total}（${provider.name}）…`, "info");
      },
    });
    if (ttsAbort !== controller || controller.signal.aborted) return;
    pushCodeHistory();
    project = res.project;
    void saveNarrationToDisk(provider, res.clips);
    ttsPlayer.setClips(res.clips);
    ttsPlayer.setRate(previewRate);
    persist();
    syncProject();
    const totalSec = (project.durationMs / 1000).toFixed(1);
    const cacheNote = res.cachedCount > 0 ? `（命中缓存 ${res.cachedCount} 句）` : "";
    setStatus(`配音完成（${res.clips.length} 句 · 已对齐时间轴 ${totalSec}s）${cacheNote}`, "ok");
  } catch (error) {
    if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
      return;
    }
    const msg = error instanceof Error ? error.message : "语音合成失败";
    setStatus(options.auto ? `配音失败（已保留无声动画）：${msg}` : `配音失败：${msg}`, "error");
  } finally {
    if (ttsAbort === controller) {
      ttsAbort = null;
      ttsBusy = false;
      paintTtsControls();
    }
  }
}

function paintSubtitleTrack(subs: readonly { id: string; startMs: number; endMs: number; text: string }[]) {
  subtitleTrackEl.replaceChildren();
  const nonEmpty = subs.filter((line) => line.text.trim().length > 0);
  if (nonEmpty.length === 0 || project.durationMs <= 0) {
    const emptyClip = document.createElement("div");
    emptyClip.className = "sub-clip-empty";
    emptyClip.textContent = "生成后自动填充同步字幕轨";
    subtitleTrackEl.append(emptyClip);
    return;
  }
  for (const line of nonEmpty) {
    const startPct = Math.max(0, Math.min(100, (line.startMs / project.durationMs) * 100));
    const endPct = Math.max(startPct, Math.min(100, (line.endMs / project.durationMs) * 100));
    const block = document.createElement("div");
    block.className = "sub-clip";
    block.style.left = `${startPct}%`;
    block.style.width = `${Math.max(0.8, endPct - startPct)}%`;
    block.title = `${formatTime(line.startMs)} – ${formatTime(line.endMs)} · ${line.text}`;
    block.textContent = line.text;
    subtitleTrackEl.append(block);
  }
}

function paintStageEmpty() {
  const hasCode =
    project.code.trim().length > 0 ||
    (project.scenes?.some((s) => s.code.trim().length > 0) ?? false);
  stageEmpty.hidden = hasCode;
}

let srtEditor: SrtEditor | null = null;

function paintLongFilmControls() {
  paintSubtitleIntent();
  paintStageEmpty();
  const scenes = project.scenes ?? [];
  const subs = project.subtitles ?? [];
  paintSubtitleTrack(subs);

  const exportableSubs = subs.filter((line) => line.text.trim().length > 0);
  exportSrtButton.hidden = false;
  exportSrtButton.disabled = exportableSubs.length === 0;
  exportSrtBadge.textContent = exportableSubs.length === 0 ? "暂无字幕" : `${exportableSubs.length} 句`;
  exportSrtBadge.dataset.hasSubs = exportableSubs.length > 0 ? "true" : "false";
  exportSrtButton.title =
    exportableSubs.length === 0
      ? "暂无字幕：开启「附带字幕」生成，或在分幕面板导入字幕/口播稿"
      : `另存标准 .srt 字幕文件（共 ${exportableSubs.length} 句）`;
  paintExportOutputsUi();
  paintSubtitleToggle();
  paintTtsControls();
  srtEditor?.refresh();

  if (scenes.length > 0) {
    const active = resolveSceneAt(scenes, playheadMs);
    sceneIndicator.hidden = !active;
    if (active) sceneIndicator.textContent = `第 ${active.index + 1}/${scenes.length} 幕 · ${active.scene.title}`;
  } else {
    sceneIndicator.hidden = true;
    sceneIndicator.textContent = "";
  }

  lfSceneCount.textContent = String(scenes.length);
  lfSceneList.replaceChildren();
  if (scenes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "lf-empty";
    empty.textContent = "当前为单文件短片，添加幕或导入分幕讲稿即可升级为长片。";
    lfSceneList.append(empty);
  } else {
    const offsets = sceneTimeOffsets(scenes);
    const active = resolveSceneAt(scenes, playheadMs);
    for (const entry of offsets) {
      const row = document.createElement("div");
      row.className = "lf-row" + (active && active.scene.id === entry.scene.id ? " active" : "");
      const title = document.createElement("span");
      title.className = "lf-row-title";
      title.textContent = `${entry.index + 1}. ${entry.scene.title}`;
      const meta = document.createElement("span");
      meta.className = "lf-row-meta";
      meta.textContent = `${Math.round(entry.scene.durationMs / 1000)}s`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "lf-row-del";
      del.title = "删除该幕";
      del.textContent = "×";
      del.addEventListener("click", (ev) => {
        ev.stopPropagation();
        pushCodeHistory();
        project = removeScene(project, entry.scene.id);
        persist();
        syncProject();
      });
      row.addEventListener("click", () => {
        stop();
        playheadMs = entry.startMs;
        syncPlayhead();
        paintLongFilmControls();
      });
      row.append(title, meta, del);
      lfSceneList.append(row);
    }
  }

  lfSubCount.textContent = String(subs.length);
  lfSubList.replaceChildren();
  if (subs.length === 0) {
    const empty = document.createElement("p");
    empty.className = "lf-empty";
    empty.textContent = "暂无独立字幕。可点击上方「导入讲稿/SRT」生成时间真值表。";
    lfSubList.append(empty);
  } else {
    for (const line of subs) {
      const row = document.createElement("div");
      row.className = "lf-sub-row";
      const meta = document.createElement("div");
      meta.className = "lf-sub-meta";
      const ts = document.createElement("span");
      ts.textContent = `${formatTime(line.startMs)} → ${formatTime(line.endMs)}`;
      const del = document.createElement("button");
      del.type = "button";
      del.className = "lf-row-del";
      del.title = "删除字幕句";
      del.textContent = "×";
      del.addEventListener("click", (ev) => {
        ev.stopPropagation();
        pushCodeHistory();
        project = setSubtitles(project, subs.filter((s) => s.id !== line.id));
        persist();
        syncProject();
      });
      meta.addEventListener("click", () => {
        stop();
        playheadMs = line.startMs + 10;
        syncPlayhead();
      });
      meta.append(ts, del);
      const input = document.createElement("input");
      input.type = "text";
      input.className = "lf-sub-input";
      input.value = line.text;
      input.addEventListener("change", () => {
        const text = input.value.trim();
        if (!text || text === line.text.trim()) return;
        pushCodeHistory();
        project = setSubtitles(
          project,
          (project.subtitles ?? []).map((s) => (s.id === line.id ? { ...s, text } : s)),
        );
        persist();
        syncProject();
      });
      row.append(meta, input);
      lfSubList.append(row);
    }
  }
}

function syncDurationControls() {
  const multi = isMultiScene(project);
  durationModeSelect.value = project.durationAuto ? "auto" : "manual";
  durationModeSelect.disabled = multi;
  durationAutoButton.disabled = multi;
  durationManualButton.disabled = multi;
  durationAutoButton.classList.toggle("is-active", project.durationAuto);
  durationManualButton.classList.toggle("is-active", !project.durationAuto);
  durationAutoButton.setAttribute("aria-pressed", project.durationAuto ? "true" : "false");
  durationManualButton.setAttribute("aria-pressed", !project.durationAuto ? "true" : "false");
  durationInput.max = multi ? "3600" : "180";
  durationInput.disabled = multi || project.durationAuto;
  durationUnit.textContent = multi ? "秒（分幕汇总）" : project.durationAuto ? "" : "秒";
  if (document.activeElement !== durationInput) {
    // Auto 模式下不显示底层的 12 秒占位值，避免看起来像手动指定了 12 秒。
    durationInput.value = project.durationAuto && !multi ? "" : String(Math.round((project.durationMs / 1000) * 10) / 10);
  }
  durationInput.placeholder = project.durationAuto && !multi ? "Auto" : "";
  paintLongFilmControls();
}

function syncProject() {
  timeline.syncLayers();
  syncDurationControls();
  timeline.paintRuler();
  timeline.paintCues();
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  paintSkills();
  sendFilm();
  syncPlayhead();
}

function showFilm() {
  panel = "film";
  breakpointId = null;
  clipId = null;
  looping = false;
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
}

function showPoint() {
  panel = "point";
  clipId = null;
  looping = false;
  playing = false;
  lastTick = 0;
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  syncPlayhead();
}

function showClip() {
  panel = "clip";
  breakpointId = null;
  playing = false;
  lastTick = 0;
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  syncPlayhead();
}

function selectBreakpoint(id: string) {
  panel = "film";
  breakpointId = id;
  clipId = null;
  looping = false;
  cueId = null;
  const point = project.breakpoints.find((item) => item.id === id);
  if (point) {
    playheadMs = point.timeMs;
    chatUi?.addBreakpointChip(point.id, point.timeMs);
  }
  playing = false;
  lastTick = 0;
  timeline.paintCues();
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  syncPlayhead();
}

function selectCue(id: string) {
  cueId = id;
  const cue = project.cues.find((item) => item.id === id);
  if (cue) playheadMs = cue.timeMs;
  playing = false;
  lastTick = 0;
  timeline.paintCues();
  syncPlayhead();
}

function focusClip(id: string, timeMs: number | null) {
  panel = "film";
  clipId = id;
  breakpointId = null;
  cueId = null;
  const clip = project.clips.find((item) => item.id === id);
  if (clip) chatUi?.addSegmentChip(clip.id, clip.startMs, clip.endMs);
  if (timeMs !== null) playheadMs = timeMs;
  playing = false;
  lastTick = 0;
  timeline.paintCues();
  timeline.paintPoints();
  timeline.paintClips();
  paintInspector();
  syncPlayhead();
}

function applyAdd(timeMs: number) {
  const result = addBreakpoint(project, timeMs);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  project = result.project;
  panel = "film";
  breakpointId = result.id;
  clipId = null;
  looping = false;
  cueId = null;
  const point = project.breakpoints.find((item) => item.id === result.id);
  if (point) {
    playheadMs = point.timeMs;
    chatUi?.addBreakpointChip(point.id, point.timeMs);
  }
  playing = false;
  lastTick = 0;
  persist();
  syncProject();
  promptInput.focus();
}

function applyAddClip(startMs: number, endMs: number) {
  const result = addClip(project, startMs, endMs);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  project = result.project;
  const clip = project.clips.find((item) => item.id === result.id);
  focusClip(result.id, clip?.startMs ?? null);
  persist();
  syncProject();
  promptInput.focus();
}

function deleteBreakpoint(id: string) {
  const result = removeBreakpoint(project, id);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  if (runState.kind() === "revise" || runState.kind() === "revise-clip" || runState.kind() === "queue") {
    invalidateRequests();
    setStatus("已取消进行中的修改（断点已变）", "info");
  }
  project = result.project;
  if (breakpointId === id) showFilm();
  persist();
  syncProject();
}

function deleteClip(id: string) {
  const result = removeClip(project, id);
  if (!result.ok) {
    setStatus(result.message, "error");
    return;
  }
  if (runState.kind() === "revise" || runState.kind() === "revise-clip" || runState.kind() === "queue") {
    invalidateRequests();
    setStatus("已取消进行中的修改（片段已变）", "info");
  }
  project = result.project;
  if (clipId === id) showFilm();
  persist();
  syncProject();
}

/**
 * Ctrl/Cmd+D：复制选中的片段或断点，副本整体右移 1 秒（越界往回夹），prompt 一并复制，并选中副本。
 * 没有选中片段 / 断点时返回 false。
 */
function duplicateSelection(): boolean {
  if (panel === "clip" && clipId) {
    const result = duplicateClip(project, clipId);
    if (!result.ok) {
      setStatus(result.message, "error");
      return true;
    }
    project = result.project;
    const clip = project.clips.find((item) => item.id === result.id);
    focusClip(result.id, clip?.startMs ?? null);
    persist();
    syncProject();
    setStatus("已复制片段（右移 1 秒）", "ok");
    return true;
  }
  if (panel === "point" && breakpointId) {
    const result = duplicateBreakpoint(project, breakpointId);
    if (!result.ok) {
      setStatus(result.message, "error");
      return true;
    }
    project = result.project;
    selectBreakpoint(result.id);
    persist();
    syncProject();
    setStatus("已复制断点（右移 1 秒）", "ok");
    return true;
  }
  return false;
}

function deleteCue(id: string) {
  project = removeCue(project, id);
  if (cueId === id) cueId = null;
  persist();
  syncProject();
}


timeline = createTimelineUi({
  getProject: () => project,
  setProject: (next) => {
    project = next;
  },
  getBreakpointId: () => breakpointId,
  getClipId: () => clipId,
  getCueId: () => cueId,
  setCueId: (id) => {
    cueId = id;
  },
  getPlayheadMs: () => playheadMs,
  setPlayheadMs: (ms) => {
    playheadMs = ms;
  },
  track,
  ruler,
  cueLayer,
  pointLayer,
  clipLayer,
  rangeDraft,
  persist,
  setStatus,
  syncPlayhead,
  stopPlaying,
  paintInspector,
  showFilm,
  selectBreakpoint,
  selectCue,
  focusClip,
  applyAddClip,
  deleteCue,
  deleteBreakpoint: (id) => deleteBreakpoint(id),
  deleteClip: (id) => deleteClip(id),
  onZoomChange: (zoom) => {
    timelineZoomBadge.textContent = timelineZoomLabel(zoom);
    // 仅放大时显示倍率。
    timelineZoomBadge.hidden = zoom === 1;
  },
});

function activeRange(): { startMs: number; endMs: number } | null {
  if (!looping) return null;
  const clip = selectedClip();
  return clip ? { startMs: clip.startMs, endMs: clip.endMs } : null;
}

let cuePreviewEndMs: number | null = null;

function tick(now: number) {
  raf = 0;
  if (!playing) return;
  const range = activeRange();
  const delta = lastTick ? (now - lastTick) * previewRate : 0;
  lastTick = now;
  const advanced = advancePlayhead(playheadMs, delta, project.durationMs, range, looping);
  playheadMs = advanced.playheadMs;
  playing = advanced.playing;
  if (cuePreviewEndMs !== null && playheadMs >= cuePreviewEndMs) {
    playheadMs = cuePreviewEndMs;
    playing = false;
    cuePreviewEndMs = null;
  }
  syncPlayhead();
  if (playing) raf = requestAnimationFrame(tick);
}

function startPlaying() {
  playheadMs = playheadForStart(playheadMs, project.durationMs, activeRange());
  playing = true;
  lastTick = 0;
  if (!raf) raf = requestAnimationFrame(tick);
  syncPlayhead();
}

function stopPlaying() {
  cuePreviewEndMs = null;
  playing = false;
  lastTick = 0;
  syncPlayhead();
}

/** 步进前先暂停：播放中的 rAF 不会把刚挪的播放头冲掉。 */
function stepBy(direction: -1 | 1, large: boolean) {
  if (playing) stopPlaying();
  playheadMs = stepPlayhead(playheadMs, direction, large, project.durationMs);
  syncPlayhead();
}

/**
 * Alt + ← / → 微调选中的断点 / 参考分割（Shift 1 秒）；播放中先暂停，播放头跟到标记新时间。
 * 没有选中标记时返回 false，调用方不拦截按键。
 */
function nudgeSelectedMarker(direction: -1 | 1, large: boolean): boolean {
  const target = nudgeMarkerTarget({ panel, breakpointId, cueId });
  if (!target) return false;
  const marker =
    target.kind === "breakpoint"
      ? project.breakpoints.find((item) => item.id === target.id)
      : project.cues.find((item) => item.id === target.id);
  if (!marker) return false;
  if (playing) stopPlaying();
  const wanted = nudgeMarkerTime(marker.timeMs, direction, large, project.durationMs);
  const next =
    target.kind === "breakpoint" ? moveBreakpoint(project, target.id, wanted) : moveCue(project, target.id, wanted);
  if (next !== project) {
    project = next;
    persist();
  }
  // 断点还受相邻断点最小间距约束，播放头跟到实际落到的时间。
  const moved =
    target.kind === "breakpoint"
      ? project.breakpoints.find((item) => item.id === target.id)
      : project.cues.find((item) => item.id === target.id);
  playheadMs = moved ? moved.timeMs : marker.timeMs;
  timeline.paintCues();
  timeline.paintPoints();
  paintInspector();
  syncPlayhead();
  return true;
}

/** [ / ] 跳到上一个 / 下一个时间标记（断点 + 参考分割）；无标记或已到头则不动。 */
function jumpMarker(direction: -1 | 1) {
  const target = adjacentMarker(timeMarkers(project.breakpoints, project.cues), playheadMs, direction);
  if (!target) return;
  if (target.kind === "breakpoint") {
    selectBreakpoint(target.id);
    return;
  }
  selectCue(target.id);
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && !["range", "checkbox", "radio", "button"].includes(target.type);
}

function settingsLayerOpen(): boolean {
  return (
    !document.getElementById("settings-layer")?.hasAttribute("hidden") ||
    skillModal.isOpen() ||
    modelPicker.isOpen()
  );
}

function paintSkills() {
  skillModal.paintSummary();
}

async function refreshSkills() {
  await skillModal.refresh();
}


function paintUndoButton() {
  const pending = Boolean(runState.kind());
  undoButton.disabled = pending || !codeHistory.canUndo();
  redoButton.disabled = pending || !codeHistory.canRedo();
}

async function writeAppClipboard(text: string): Promise<boolean> {
  if (desktop) {
    const ok = await writeDesktopClipboard(text);
    if (ok) return true;
  }
  return writeClipboardText(text);
}

/** 复制成片代码到剪贴板：桌面端优先走 Rust 原生剪贴板（避免 WebView2 弹窗），失败再降级网页 API。 */
async function copyFilmCode() {
  const scenes = project.scenes ?? [];
  if (scenes.length > 0) {
    if (!scenes.some((scene) => scene.code.trim().length > 0)) {
      setStatus(NO_FILM_CODE_MESSAGE, "error");
      return;
    }
    const copied = await writeAppClipboard(formatMultiSceneCode(scenes));
    if (copied) setStatus("已复制全部 " + scenes.length + " 幕代码", "ok");
    else setStatus(copyCodeStatus(false).message, "error");
    return;
  }
  if (!hasFilmCode(project.code)) {
    setStatus(NO_FILM_CODE_MESSAGE, "error");
    return;
  }
  const copied = await writeAppClipboard(project.code);
  const status = copyCodeStatus(copied);
  setStatus(status.message, status.tone);
}

function currentCodeSnapshot(): CodeSnapshot {
  return snapshotProject(project, activeVersionId);
}

function restoreCodeSnapshot(snapshot: CodeSnapshot) {
  project = restoreProjectSnapshot(project, snapshot);
  if (cueId && !project.cues.some((cue) => cue.id === cueId)) cueId = null;
  if (breakpointId && !project.breakpoints.some((item) => item.id === breakpointId)) breakpointId = null;
  if (clipId && !project.clips.some((item) => item.id === clipId)) clipId = null;
  playheadMs = Math.min(Math.max(0, playheadMs), project.durationMs);
  persist();
  syncProject();
}

function pushCodeHistory() {
  codeHistory.push(snapshotProject(project, activeVersionId));
  activeVersionId = makeId("ver");
  paintUndoButton();
}

function undoLastCode() {
  if (runState.kind()) return;
  const snapshot = codeHistory.undo(currentCodeSnapshot());
  if (!snapshot) {
    paintUndoButton();
    return;
  }
  activeVersionId = snapshot.versionId ?? makeId("ver");
  restoreCodeSnapshot(snapshot);
  chatUi?.syncActiveVersion(activeVersionId);
  void hydrateNarrationFromDisk();
  setStatus("已撤销上一步", "info");
  paintUndoButton();
}

function redoLastCode() {
  if (runState.kind()) return;
  const snapshot = codeHistory.redo(currentCodeSnapshot());
  if (!snapshot) {
    paintUndoButton();
    return;
  }
  activeVersionId = snapshot.versionId ?? makeId("ver");
  restoreCodeSnapshot(snapshot);
  chatUi?.syncActiveVersion(activeVersionId);
  void hydrateNarrationFromDisk();
  setStatus("已重做上一步", "info");
  paintUndoButton();
}

function revertToChatVersion(versionId: string) {
  if (runState.kind()) return;
  const snapshot = codeHistory.restoreVersion(versionId, currentCodeSnapshot());
  if (!snapshot) {
    setStatus("该版本快照已不在撤销栈中", "error");
    return;
  }
  activeVersionId = snapshot.versionId ?? versionId;
  restoreCodeSnapshot(snapshot);
  chatUi?.syncActiveVersion(activeVersionId);
  void hydrateNarrationFromDisk();
  setStatus("已回退到所选版本并同步 output/", "ok");
  paintUndoButton();
}

mountProcessPanel(byId<HTMLElement>("process-slot"));

chatUi = mountChatUi({
  getProject: () => project,
  getModelLabel: () => modelLabel,
  getPlayheadMs: () => playheadMs,
  isPending: () => runState.kind() !== null,
  hasVersionInHistory: (versionId) => versionId === activeVersionId || codeHistory.hasVersion(versionId),
  onRevertToVersion: (versionId) => revertToChatVersion(versionId),
  onAddCurrentTimeBreakpoint: () => {
    const existing = project.breakpoints.find((bp) => Math.abs(bp.timeMs - playheadMs) <= 100);
    if (existing) return { id: existing.id, timeMs: existing.timeMs };
    const added = addBreakpoint(project, playheadMs);
    if (!added.ok) {
      setStatus(added.message, "error");
      return null;
    }
    project = added.project;
    persist();
    syncProject();
    const bp = project.breakpoints.find((item) => item.id === added.id);
    return bp ? { id: bp.id, timeMs: bp.timeMs } : null;
  },
  onStatus: setStatus,
});

let fileMentions: FileMentionsController;

filmRun = createFilmRun({
  getProject: () => project,
  wantsSubtitles: () => wantSubtitlesToggle,
  setProject: (next) => {
    project = next;
  },
  getBreakpointId: () => breakpointId,
  getClipId: () => clipId,
  getCueId: () => cueId,
  setCueId: (id) => {
    cueId = id;
  },
  promptInput,
  pointPrompt,
  clipPrompt,
  selectedJobs,
  runState,
  getHasApiKey: () => hasApiKey,
  setHasApiKey: (value) => {
    hasApiKey = value;
  },
  getModelLabel: () => modelLabel,
  setApiUnreachable: (value) => {
    apiUnreachable = value;
  },
  paintApiState,
  openApiPop,
  setStatus,
  persist,
  syncProject,
  paintInspector,
  chatHooks: {
    getSession: () => chatUi!.getSession(),
    getValidChips: () => chatUi!.getValidChips(),
    autoCompactBeforeTurn: () => chatUi!.autoCompactBeforeTurn(),
    onTurnCompleted: async (info) => {
      const summary =
        info.mode === "create"
          ? `已按要求更新整片动画（${info.steps} 步），时长 ${((info.durationMs ?? project.durationMs) / 1000).toFixed(1)}s${info.subtitleCount ? `，含 ${info.subtitleCount} 条字幕` : ""}。`
          : `已完成局部修改（${info.steps} 步），改动已同步至预览与 output/。`;
      await chatUi!.recordTurnAndCalibrate({
        userText: info.userText,
        chips: info.chips,
        assistantSummary: summary,
        versionId: activeVersionId,
        mode: info.mode,
        durationMs: info.durationMs,
        subtitleCount: info.subtitleCount,
        runUsage: info.runUsage,
        estimatedPromptTokens: info.estimatedPromptTokens,
      });
    },
  },
  pushCodeHistory,
  setSceneEditTarget: (target) => {
    sceneEditTarget = target;
  },
  revealTime: (timeMs) => {
    stopPlaying();
    playheadMs = Math.min(Math.max(0, timeMs), project.durationMs);
    syncPlayhead();
    paintLongFilmControls();
  },
  startPendingWatch,
  stopPendingWatch,
  selectBreakpoint,
  focusClip,
  getReferences: (prompt) => fileMentions.referencesFor(prompt),
  getWorkspaceFiles: () => workspace.readableFiles(),
  reportUsage,
  onFilmApplied: () => {
    if (activeTts && (project.subtitles ?? []).some((line) => line.text.trim().length > 0)) {
      void runTtsNarration({ auto: true });
    }
  },
  agentTools: {
    listWorkspaceFiles: () => listWorkspaceFilesRecursive(),
    readWorkspaceFile: (path) => readWorkspaceFileUnified(path),
    webSearchEnabled: async () => (await fetchProviders()).webSearchEnabled,
    webSearch: (query, maxResults) => webSearch(query, maxResults),
    fetchUrl: (url) => fetchUrl(url),
    captureFrames,
    trialDraft,
    inspectLayout,
    previewErrors,
    listSkills: fetchSkills,
    readSkill,
    currentCode: () => sceneEditTarget?.code ?? project.code,
    durationMs: () => sceneEditTarget?.durationMs ?? project.durationMs,
  },
});

inspector = createInspector({
  getProject: () => project,
  setProject: (next) => {
    project = next;
  },
  getPanel: () => panel,
  getBreakpointId: () => breakpointId,
  setBreakpointId: (id) => {
    breakpointId = id;
  },
  getClipId: () => clipId,
  setClipId: (id) => {
    clipId = id;
  },
  getCueId: () => cueId,
  setCueId: (id) => {
    cueId = id;
  },
  getLooping: () => looping,
  setLooping: (value) => {
    looping = value;
  },
  getPlayheadMs: () => playheadMs,
  setPlayheadMs: (ms) => {
    playheadMs = ms;
  },
  selectedJobs,
  runState,
  filmPanel,
  pointPanel,
  clipPanel,
  modeFilmButton,
  modePointButton,
  modeClipButton,
  promptInput,
  pointPrompt,
  clipPrompt,
  pointTime,
  clipStartInput,
  clipEndInput,
  generateButton,
  reviseButton,
  runQueueButton,
  cancelRunButton,
  cancelQueueButton,
  pointQueueCheck: byId<HTMLInputElement>("point-queue"),
  clipQueueCheck: byId<HTMLInputElement>("clip-queue"),
  jobSelectReady,
  jobClearSelect,
  queueSummary: byId<HTMLSpanElement>("queue-summary"),
  deleteButton,
  loopButton,
  jobPanel,
  jobList,
  persist,
  syncProject,
  setStatus,
  invalidateRequests,
  showFilm,
  showPoint,
  showClip,
  selectBreakpoint,
  focusClip,
  deleteBreakpoint,
  deleteClip,
  startPlaying,
});
inspector.bind();

playButton.addEventListener("click", () => {
  if (playing) stopPlaying();
  else startPlaying();
});

function paintPreviewRate() {
  const label = previewRateLabel(previewRate);
  previewRateButton.textContent = label;
  previewRateButton.dataset.tip = `预览倍速 ${label}，点击或按 \\ 切换 0.5× / 1× / 2×`;
  previewRateButton.setAttribute("aria-label", `预览倍速 ${label}`);
}

/** 切换倍速不打断播放：下一帧按新速率推进，lastTick 不重置。 */
function cyclePreviewRate() {
  previewRate = nextPreviewRate(previewRate);
  ttsPlayer.setRate(previewRate);
  paintPreviewRate();
}

previewRateButton.addEventListener("click", () => cyclePreviewRate());
paintPreviewRate();

function jumpTo(timeMs: number) {
  if (playing) stopPlaying();
  playheadMs = timeMs;
  syncPlayhead();
}

/** 「上一个 / 下一个断点」：只在断点之间跳，只移动播放头，不切换右侧面板。 */
function jumpBreakpoint(direction: -1 | 1) {
  const target = adjacentBreakpoint(project.breakpoints, playheadMs, direction);
  if (target) jumpTo(target.timeMs);
}

let lastJumpKey = "";
function setTip(el: HTMLButtonElement, tip: string) {
  el.title = tip;
  el.dataset.tip = tip;
  el.setAttribute("aria-label", tip);
}

function paintJumpButtons() {
  const hasPoints = project.breakpoints.length > 0;
  const hasPrev = adjacentBreakpoint(project.breakpoints, playheadMs, -1) !== null;
  const hasNext = adjacentBreakpoint(project.breakpoints, playheadMs, 1) !== null;
  const atStart = playheadMs <= 0;
  const atEnd = playheadMs >= project.durationMs;
  const key = `${atStart ? 1 : 0}${atEnd ? 1 : 0}${hasPrev ? 1 : 0}${hasNext ? 1 : 0}${hasPoints ? 1 : 0}`;
  if (key === lastJumpKey) return;
  lastJumpKey = key;
  jumpStartButton.disabled = atStart;
  jumpEndButton.disabled = atEnd;
  prevBreakpointButton.disabled = !hasPrev;
  nextBreakpointButton.disabled = !hasNext;
  setTip(jumpStartButton, atStart ? "已在片头" : "跳到片头（Home）");
  setTip(jumpEndButton, atEnd ? "已在片尾" : "跳到片尾（End）");
  setTip(prevBreakpointButton, hasPrev ? "跳到上一个断点" : hasPoints ? "前面没有断点" : "还没有断点");
  setTip(nextBreakpointButton, hasNext ? "跳到下一个断点" : hasPoints ? "后面没有断点" : "还没有断点");
}

jumpStartButton.addEventListener("click", () => jumpTo(0));
jumpEndButton.addEventListener("click", () => jumpTo(project.durationMs));
prevBreakpointButton.addEventListener("click", () => jumpBreakpoint(-1));
nextBreakpointButton.addEventListener("click", () => jumpBreakpoint(1));

seekInput.addEventListener("input", () => {
  playheadMs = Number(seekInput.value);
  syncPlayhead();
});

/**
 * 点击时间显示（底部 #now 或监视器 #monitor-time）：原地换成短输入框，预填当前时间。
 * Enter 解析并跳转（播放中先暂停）；Esc 取消；blur 时没改就取消，改了按 Enter 处理。
 * 非法输入状态栏报错并恢复显示。输入框聚焦时 blocksShortcut 已让全局快捷键不抢。
 */
type TimeJumpSlot = { label: HTMLElement; input: HTMLInputElement; initial: string };

const timeJumpSlots: TimeJumpSlot[] = [nowEl, monitorTime].map((label) => {
  const input = label.parentElement?.querySelector<HTMLInputElement>(".time-jump-input");
  if (!input) throw new Error("页面缺少时间输入框");
  return { label, input, initial: "" };
});

function closeTimeJump(slot: TimeJumpSlot, reason: "enter" | "blur" | "cancel") {
  if (slot.input.hidden) return;
  const text = slot.input.value;
  // 先收起输入框再 blur，blur 回调看到 hidden 就不会重复处理。
  slot.input.hidden = true;
  slot.label.hidden = false;
  if (document.activeElement === slot.input) slot.input.blur();
  const unchanged = text.trim() === slot.initial;
  // blur 且没改：取消。Enter 且没改：仍算确认跳转，播放中先暂停。
  // 注意不能用共享标记区分来源：收起时调用 input.blur() 会同步触发 blur 回调。
  if (reason === "cancel" || (unchanged && reason === "blur")) return;
  if (unchanged) {
    if (playing) stopPlaying();
    return;
  }
  const target = parseTimeInput(text, project.durationMs);
  if (target === null) {
    setStatus("时间格式不对，可用 12、12.5、1:05、1:05.2", "error");
    return;
  }
  if (playing) stopPlaying();
  playheadMs = target;
  syncPlayhead();
}

function openTimeJump(slot: TimeJumpSlot) {
  if (!slot.input.hidden) return;
  for (const other of timeJumpSlots) closeTimeJump(other, "cancel");
  slot.initial = formatTime(playheadMs);
  slot.input.value = slot.initial;
  slot.label.hidden = true;
  slot.input.hidden = false;
  slot.input.focus();
  slot.input.select();
}

for (const slot of timeJumpSlots) {
  slot.label.addEventListener("click", () => openTimeJump(slot));
  slot.input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      closeTimeJump(slot, "enter");
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeTimeJump(slot, "cancel");
    }
  });
  slot.input.addEventListener("blur", () => closeTimeJump(slot, "blur"));
}

addButton.addEventListener("click", () => applyAdd(playheadMs));
addClipButton.addEventListener("click", () => {
  const span = clipSpanAt(project.durationMs, playheadMs);
  if (!span) {
    setStatus("片段太短", "error");
    return;
  }
  applyAddClip(span.startMs, span.endMs);
});
track.addEventListener("pointerdown", timeline.onTrackPointerDown);
track.addEventListener("dblclick", (event) => {
  const target = event.target;
  const onMarker = target instanceof Element && target.closest(".marker, .cue, .range") !== null;
  if (onMarker) return;
  // 双击标尺行：复位时间轴缩放，不加断点。
  const offsetY = event.clientY - track.getBoundingClientRect().top;
  if (isRulerDoubleClick({ offsetY, onMarker })) {
    timeline.resetZoom();
    return;
  }
  applyAdd(timeline.timeFromClientX(event.clientX));
});

function applyDurationAuto(auto: boolean) {
  if (isMultiScene(project)) return;
  durationModeSelect.value = auto ? "auto" : "manual";
  project = setDurationAuto(project, auto);
  if (!auto) {
    // 切回手填：用当前时长填入并启用输入。
    durationInput.value = String(project.durationMs / 1000);
  }
  persist();
  syncProject();
}

deleteMarkerButton.addEventListener("click", () => {
  if (clipId) deleteClip(clipId);
  else if (breakpointId) deleteBreakpoint(breakpointId);
});
clearMarkersButton.addEventListener("click", () => clearAllMarkers());

durationModeSelect.addEventListener("change", () => {
  applyDurationAuto(durationModeSelect.value === "auto");
});
durationAutoButton.addEventListener("click", () => applyDurationAuto(true));
durationManualButton.addEventListener("click", () => applyDurationAuto(false));

durationInput.addEventListener("change", () => {
  const result = setDuration(project, Number(durationInput.value) * 1000);
  if (!result.ok) {
    durationInput.value = String(project.durationMs / 1000);
    setStatus(result.message, "error");
    return;
  }
  if (runState.kind()) {
    invalidateRequests();
    setStatus("已取消进行中的修改（时长已变）", "info");
  }
  project = setDurationAuto(result.project, false);
  if (playheadMs > project.durationMs) playheadMs = project.durationMs;
  persist();
  syncProject();
});

resetButton.addEventListener("click", () => {
  if (!window.confirm("确定清空本地项目吗？代码、断点、片段和参考分割都会删掉。")) return;
  void (async () => {
    // 先作废进行中的生成，避免 200ms autosave / 生成回写与清空打架。
    invalidateRequests();
    clearing = true;
    window.clearTimeout(desktopTimer);
    desktopTimer = 0;
    try {
      if (desktop) {
        try {
          await desktopChain;
          try {
            await syncWorkspaceOutputs(null, null);
          } catch {
            // 清理旧 output 文件失败不阻断清空项目
          }
          await clearDesktopProject();
        } catch {
          setStatus("无法保存", "error");
          return;
        }
        applyOutputSyncStatus(null);
        workspace.clear();
        await chatUi?.resetSession(true);
        adoptProject(createDefaultProject());
        return;
      }
      clearStoredProject();
      await chatUi?.resetSession(true);
      adoptProject(loadProject());
    } finally {
      clearing = false;
      paintInspector();
    }
  })();
});

function activePromptField(): HTMLTextAreaElement {
  if (panel === "point") return pointPrompt;
  if (panel === "clip") return clipPrompt;
  return promptInput;
}

let resizers: PanelResizers | null = null;
workspace = mountDesktopWorkspace({
  desktop,
  onOpenRecent: (path) => {
    void onOpenRecentWorkspace(path);
  },
  onStatus: setStatus,
  onOpenWorkspace: () => void onOpenProject(),
  onPickFile: (path) => {
    chatUi?.addFileChip(path);
    fileMentions.insertMention(path);
  },
  onOpenOutput: () => {
    void onOpenOutputDir();
  },
  onSidebarToggle: () => resizers?.sync(),
});
resizers = mountPanelResizers({
  workspace: document.querySelector<HTMLElement>(".workspace")!,
  leftResizer: byId<HTMLElement>("left-resizer"),
  rightResizer: byId<HTMLElement>("right-resizer"),
  isLeftOpen: () => workspace.isSidebarOpen(),
  onLayoutChange: () => {
    fitFrame();
    timeline.paintRuler();
  },
});

emptyOpenProjectButton.addEventListener("click", () => {
  if (desktop) {
    void onOpenProject();
    return;
  }
  workspace.setSidebarOpen(true);
  setSidebarTab("files");
  setStatus("浏览器预览模式下请在桌面客户端打开本地工作区，或直接输入 Prompt 生成动画", "info");
});

function setImportFileStatus(message: string, isError = false) {
  if (!message) {
    lfImportFileStatus.hidden = true;
    lfImportFileStatus.textContent = "";
    lfImportFileStatus.classList.remove("is-error");
    return;
  }
  lfImportFileStatus.hidden = false;
  lfImportFileStatus.textContent = message;
  lfImportFileStatus.classList.toggle("is-error", isError);
}

function previewImportContent(rawText: string, fileName = "") {
  const raw = rawText.trim();
  if (!raw) {
    setImportFileStatus("");
    return;
  }
  const prefix = fileName ? `已加载 ${fileName} · ` : "已识别：";
  try {
    if (/-->/.test(raw)) {
      const subs = parseSrt(raw);
      if (subs.length > 0) {
        setImportFileStatus(`${prefix}${subs.length} 句 SRT 字幕`, false);
        return;
      }
      setImportFileStatus(`${prefix}未解析到有效的 SRT 时间轴，请检查格式`, true);
      return;
    }
    const parsedScenes = parseMarkedScript(raw);
    const timetable = buildScriptTimetable(parsedScenes);
    setImportFileStatus(`${prefix}${timetable.scenes.length} 幕 · ${timetable.subtitles.length} 句口播字幕`, false);
  } catch (err) {
    setImportFileStatus(err instanceof Error ? err.message : "内容格式有误", true);
  }
}

async function handleSubtitleImportFile(file: File) {
  try {
    const text = (await file.text()).replace(/^\uFEFF/, "");
    loadedImportFileName = file.name;
    lfImportText.value = text;
    previewImportContent(text, file.name);
  } catch (err) {
    setImportFileStatus(err instanceof Error ? `读取文件失败：${err.message}` : "读取文件失败", true);
  }
}

function openSubtitleImportModal() {
  loadedImportFileName = "";
  subtitleImportLayer.hidden = false;
  lfImportFile.value = "";
  previewImportContent(lfImportText.value);
  lfImportBox.focus();
}

function closeSubtitleImportModal() {
  subtitleImportLayer.hidden = true;
}

emptyImportSubtitleButton.addEventListener("click", () => {
  openSubtitleImportModal();
});

fileMentions = createFileMentionsController({
  button: mentionFileButton,
  listEl: refFilesList,
  promptFields: [promptInput, pointPrompt, clipPrompt],
  activePromptField,
  onStatus: setStatus,
  onPickPath: (path) => chatUi?.addFileChip(path),
});

async function onOpenRecentWorkspace(path: string) {
  if (!desktop || openButton.disabled) return;
  await flushDesktopSave();
  try {
    const opened = await openRecentWorkspace(path);
    adoptProject(opened.project);
    workspace.adopt(opened.path, opened.name);
    await flushDesktopSave();
    await workspace.refreshBrowser();
    await chatUi?.loadFromDisk();
    setStatus(`已打开工作区：${opened.path}`, "ok");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法打开最近工作区", "error");
    void workspace.refreshBrowser();
  }
}

let desktopDialogBusy = false;

async function onOpenProject() {
  if (!desktop || openButton.disabled || desktopDialogBusy) return;
  desktopDialogBusy = true;
  try {
    await flushDesktopSave();
    const opened = await openDesktopFile();
    if (!opened) return;
    adoptProject(opened);
    await flushDesktopSave();
    await workspace.refreshPath();
    await workspace.refreshBrowser();
    setStatus(workspace.path() ? `已打开工作区：${workspace.path()}` : "已打开", "ok");
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法打开", "error");
  } finally {
    desktopDialogBusy = false;
  }
}

async function onSaveProject(saveAs: boolean) {
  const button = saveAs ? saveAsButton : saveButton;
  if (!desktop || button.disabled || desktopDialogBusy) return;
  desktopDialogBusy = true;
  try {
    await flushDesktopSave();
    const version = saveState.version();
    const saved = await saveDesktopFile(project, saveAs);
    if (saved) {
      saveState.confirm(version);
      paintSaveState();
      await workspace.refreshPath();
      await workspace.refreshBrowser();
      setStatus(workspace.path() ? `已保存：${workspace.path()}` : "已保存", "ok");
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法保存", "error");
  } finally {
    desktopDialogBusy = false;
  }
}

let mp4Abort: AbortController | null = null;

async function onExportMp4() {
  if (mp4Abort) return;
  if (!hasRenderableFilm(project)) {
    setStatus("还没有成片代码", "error");
    return;
  }
  if (playing) stop();
  const controller = new AbortController();
  mp4Abort = controller;
  exportMp4Button.disabled = true;
  exportMp4Button.textContent = "导出 MP4 0%";
  exportButton.disabled = true;
  cancelExportButton.hidden = false;
  cancelExportButton.disabled = false;
  setStatus("正在逐帧渲染并编码 MP4（1920×1080 · 30fps）…", "info");
  try {
    if (desktop) await flushDesktopSave();
    const audioClips = activeTts && ttsPlayer.hasClips() ? toExportAudioClips(ttsPlayer.getClips()) : undefined;
    const res = await exportProjectMp4(project, {
      ...(audioClips ? { audioClips } : {}),
      signal: controller.signal,
      onProgress: (pct, frame, total, detail) => {
        exportMp4Button.textContent = `导出 MP4 ${pct}%`;
        const segNote = detail && detail.segmentCount > 1 ? ` · 第 ${detail.segmentIndex}/${detail.segmentCount} 段（${detail.segmentTitle}）` : "";
        setStatus(`正在导出 MP4（${pct}% · ${frame}/${total} 帧${segNote}）…`, "info");
      },
    });
    if (res.kind === "cancelled") {
      setStatus("已取消 MP4 导出。", "info");
    } else if (res.kind === "saved") {
      workspace.setRelDir("");
      await workspace.refreshPath();
      await workspace.refreshBrowser();
      setStatus(`已导出 MP4：${res.path}`, "ok");
      workspace.note(`已导出 MP4：${res.path}`, "ok");
    } else {
      const kb = Math.max(1, Math.round(res.bytes / 1024));
      setStatus(`已导出 ${res.filename}（${kb} KB）`, "ok");
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "导出 MP4 失败", "error");
  } finally {
    mp4Abort = null;
    exportMp4Button.disabled = false;
    exportMp4Button.textContent = "导出 MP4";
    exportButton.disabled = false;
    cancelExportButton.hidden = true;
    cancelExportButton.disabled = false;
  }
}

async function onExportSrt() {
  const subs = project.subtitles ?? [];
  if (subs.length === 0) {
    setStatus("当前没有可导出的字幕", "error");
    return;
  }
  const srt = formatSrt(subs);
  if (desktop) {
    if (desktopDialogBusy) return;
    desktopDialogBusy = true;
    try {
      const saved = await exportDesktopSrt(srt);
      if (!saved) {
        setStatus("已取消字幕导出。", "info");
        return;
      }
      await workspace.refreshPath();
      await workspace.refreshBrowser();
      setStatus(`已导出字幕（${subs.length} 句）：${saved}`, "ok");
      workspace.note(`已导出字幕：${saved}`, "ok");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "导出字幕失败", "error");
    } finally {
      desktopDialogBusy = false;
    }
    return;
  }
  const blob = new Blob([srt], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "subtitles.srt";
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  setStatus(`已导出字幕（subtitles.srt · ${subs.length} 句）`, "ok");
}

function setSidebarTab(tab: "files" | "chapters") {
  const isFiles = tab === "files";
  sidebarTabFiles.setAttribute("aria-selected", isFiles ? "true" : "false");
  sidebarTabChapters.setAttribute("aria-selected", isFiles ? "false" : "true");
  wsFilesPane.hidden = !isFiles;
  wsChaptersPane.hidden = isFiles;
}

sidebarTabFiles.addEventListener("click", () => setSidebarTab("files"));
sidebarTabChapters.addEventListener("click", () => setSidebarTab("chapters"));

subtitleToggleButton.addEventListener("click", () => {
  project = setShowSubtitles(project, !(project.showSubtitles !== false));
  persist();
  syncProject();
});

ttsSynthButton.addEventListener("click", () => {
  void runTtsNarration({ auto: false });
});

ttsMuteButton.addEventListener("click", () => {
  ttsPlayer.setMuted(!ttsPlayer.isMuted());
  paintTtsControls();
  ttsPlayer.sync(playheadMs, playing);
});

exportMenuBtn.addEventListener("click", (event) => {
  event.stopPropagation();
  if (isExportMenuOpen()) closeExportMenu();
  else openExportMenu();
});
exportOpenOutputButton.addEventListener("click", () => {
  void onOpenOutputDir();
});
wsSyncOpenButton.addEventListener("click", () => {
  void onOpenOutputDir();
});
document.addEventListener("pointerdown", (event) => {
  if (!isExportMenuOpen()) return;
  const target = event.target as Node | null;
  if (target && exportMenuSlot.contains(target)) return;
  closeExportMenu();
});

srtEditor = mountSrtEditor({
  getSubtitles: () => project.subtitles ?? [],
  getDurationMs: () => project.durationMs,
  isBusy: () => runState.kind() !== null || ttsBusy,
  commitSubtitles: (next) => {
    pushCodeHistory();
    project = setSubtitles(project, next);
    persist();
    syncProject();
  },
  hasTts: () => activeTts !== null,
  runTts: async () => {
    // 局部重画成功后 onFilmApplied 可能已自动开始配音，等它结束即可，避免重复请求。
    if (ttsBusy) {
      while (ttsBusy) await new Promise((resolve) => window.setTimeout(resolve, 150));
      return;
    }
    await runTtsNarration({ auto: true });
  },
  reviseSegments: (prompt, segments) => filmRun.reviseSubtitleSegments(prompt, segments),
  openImport: () => openSubtitleImportModal(),
  exportSrt: (subs) => {
    const lines = subs.filter((line) => line.text.trim().length > 0);
    if (lines.length === 0) {
      setStatus("当前没有可导出的字幕", "error");
      return;
    }
    const committed = project.subtitles ?? [];
    const unchanged =
      lines.length === committed.length && lines.every((line, i) => line.text === committed[i]?.text);
    if (unchanged) {
      void onExportSrt();
      return;
    }
    const blob = new Blob([formatSrt(lines)], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "subtitles.srt";
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setStatus("已导出当前编辑中的字幕（subtitles.srt · " + lines.length + " 句，含尚未应用的修改）", "ok");
  },
  seek: (timeMs) => {
    stopPlaying();
    playheadMs = Math.min(Math.max(0, timeMs), project.durationMs);
    syncPlayhead();
  },
  previewSegment: (startMs, endMs) => {
    stopPlaying();
    playheadMs = Math.min(Math.max(0, startMs), project.durationMs);
    const end = Math.min(Math.max(startMs + 100, endMs), project.durationMs);
    syncPlayhead();
    startPlaying();
    cuePreviewEndMs = end;
  },
  setStatus,
});
srtEditor.refresh();

exportSrtButton.addEventListener("click", () => {
  closeExportMenu();
  void onExportSrt();
});

lfAddSceneButton.addEventListener("click", () => {
  project = addScene(project);
  persist();
  syncProject();
  setStatus(`已添加分幕（共 ${project.scenes?.length ?? 0} 幕）`, "ok");
});

lfImportToggle.addEventListener("click", () => {
  openSubtitleImportModal();
});

lfImportCancel.addEventListener("click", () => {
  closeSubtitleImportModal();
});

lfImportClose.addEventListener("click", () => {
  closeSubtitleImportModal();
});

subtitleImportLayer.addEventListener("click", (event) => {
  if (event.target === subtitleImportLayer) closeSubtitleImportModal();
});

lfImportPick.addEventListener("click", (event) => {
  event.stopPropagation();
  lfImportFile.click();
});

lfImportDropzone.addEventListener("click", () => {
  lfImportFile.click();
});

lfImportDropzone.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    lfImportFile.click();
  }
});

lfImportDropzone.addEventListener("dragover", (event) => {
  event.preventDefault();
  lfImportDropzone.classList.add("is-dragover");
});

lfImportDropzone.addEventListener("dragleave", () => {
  lfImportDropzone.classList.remove("is-dragover");
});

lfImportDropzone.addEventListener("drop", (event) => {
  event.preventDefault();
  lfImportDropzone.classList.remove("is-dragover");
  const file = event.dataTransfer?.files?.[0];
  if (file) void handleSubtitleImportFile(file);
});

lfImportFile.addEventListener("change", () => {
  const file = lfImportFile.files?.[0];
  if (file) void handleSubtitleImportFile(file);
});

lfImportText.addEventListener("input", () => {
  previewImportContent(lfImportText.value, loadedImportFileName);
});

lfImportApply.addEventListener("click", () => {
  const raw = lfImportText.value.trim();
  if (!raw) {
    setImportFileStatus("请先选择 .srt / .txt / .md 文件，或粘贴字幕/口播稿内容", true);
    setStatus("请先选择文件或粘贴讲稿/SRT 字幕内容", "error");
    return;
  }
  try {
    if (/-->/.test(raw)) {
      const subs = parseSrt(raw);
      if (subs.length === 0) throw new Error("未解析到有效的 SRT 字幕");
      project = setSubtitles(project, subs);
      closeSubtitleImportModal();
      lfImportText.value = "";
      loadedImportFileName = "";
      setImportFileStatus("");
      persist();
      syncProject();
      setStatus(`已导入 ${subs.length} 句 SRT 字幕`, "ok");
      if (activeTts) void runTtsNarration({ auto: true });
      return;
    }
    const parsedScenes = parseMarkedScript(raw);
    const timetable = buildScriptTimetable(parsedScenes);
    const existingById = new Map((project.scenes ?? []).map((s) => [s.id, s]));
    const nextScenes = timetable.scenes.map((s) => ({
      id: s.id,
      title: s.title,
      durationMs: s.durationMs,
      code: existingById.get(s.id)?.code ?? "",
    }));
    project = setSubtitles(setScenes(project, nextScenes, true), timetable.subtitles);
    closeSubtitleImportModal();
    lfImportText.value = "";
    loadedImportFileName = "";
    setImportFileStatus("");
    persist();
    syncProject();
    setStatus(`已生成时间真值表（${nextScenes.length} 幕 · ${timetable.subtitles.length} 句字幕）`, "ok");
    if (activeTts) void runTtsNarration({ auto: true });
  } catch (error) {
    const msg = error instanceof Error ? error.message : "导入失败";
    setImportFileStatus(msg, true);
    setStatus(msg, "error");
  }
});

async function onExportFilm() {
  if (exportButton.disabled) return;
  if (!hasRenderableFilm(project)) {
    setStatus("还没有成片代码", "error");
    return;
  }
  const html = buildFilmHtml(project);
  if (!desktop) {
    const blob = new Blob([html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "film.html";
    document.body.append(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setStatus("已导出 HTML 归档（film.html）", "ok");
    return;
  }
  if (desktopDialogBusy) return;
  desktopDialogBusy = true;
  try {
    await flushDesktopSave();
    const path = await exportDesktopFilm(html);
    if (path) {
      workspace.setRelDir("");
      await workspace.refreshPath();
      await workspace.refreshBrowser();
      setStatus(`已导出成片：${path}`, "ok");
      workspace.note(`已导出：${path}`, "ok");
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "无法导出", "error");
  } finally {
    desktopDialogBusy = false;
  }
}

openButton.addEventListener("click", () => {
  void onOpenProject();
});
saveButton.addEventListener("click", () => {
  void onSaveProject(false);
});
saveAsButton.addEventListener("click", () => {
  void onSaveProject(true);
});
exportMp4Button.addEventListener("click", () => {
  void onExportMp4();
});
cancelExportButton.addEventListener("click", () => {
  if (!mp4Abort) return;
  cancelExportButton.disabled = true;
  setStatus("正在取消 MP4 导出…", "info");
  mp4Abort.abort();
});
exportButton.addEventListener("click", () => {
  closeExportMenu();
  void onExportFilm();
});
workspace.bind();

// 有未确认落盘的改动时，关闭 / 刷新页面前提示（浏览器标准离开提示；桌面端挂着也无妨）。
window.addEventListener("beforeunload", (event) => {
  if (!shouldWarnBeforeLeave(saveState.label())) return;
  event.preventDefault();
  event.returnValue = "";
});

// 快捷键帮助浮层：? 或顶栏「?」打开；再按 ? / Esc / 点遮罩 / 点「关闭」关掉。
const helpLayer = byId<HTMLDivElement>("help-layer");
const helpPanel = byId<HTMLDivElement>("help-panel");
const helpList = byId<HTMLDListElement>("help-list");
const helpCloseButton = byId<HTMLButtonElement>("help-close");
let helpReturnFocus: HTMLElement | null = null;

for (const row of SHORTCUT_HELP_ROWS) {
  const keys = document.createElement("dt");
  keys.className = "help-keys";
  for (const key of row.keys) {
    const kbd = document.createElement("kbd");
    kbd.textContent = key;
    keys.append(kbd);
  }
  const desc = document.createElement("dd");
  desc.className = "help-desc";
  desc.textContent = row.label;
  helpList.append(keys, desc);
}

function helpLayerOpen(): boolean {
  return !helpLayer.hidden;
}

function openHelp() {
  if (helpLayerOpen() || settingsLayerOpen()) return;
  const active = document.activeElement;
  helpReturnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
  helpLayer.hidden = false;
  helpToggleButton.setAttribute("aria-expanded", "true");
  helpPanel.focus({ preventScroll: true });
}

function closeHelp() {
  if (!helpLayerOpen()) return;
  helpLayer.hidden = true;
  helpToggleButton.setAttribute("aria-expanded", "false");
  const back = helpReturnFocus;
  helpReturnFocus = null;
  if (back && back.isConnected && !helpLayer.contains(back)) back.focus({ preventScroll: true });
}

function toggleHelp() {
  if (helpLayerOpen()) closeHelp();
  else openHelp();
}

helpToggleButton.addEventListener("click", () => toggleHelp());
helpCloseButton.addEventListener("click", () => closeHelp());
helpLayer.addEventListener("click", (event) => {
  if (event.target === helpLayer) closeHelp();
});

window.addEventListener("keydown", (event) => {
  // Ctrl/Cmd+K：随时打开 / 关闭 OpenCode 风格模型快切面板
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (modelPicker.isOpen()) modelPicker.close();
    else {
      closeHelp();
      closeApiPop();
      skillModal.close();
      modelPicker.open();
    }
    return;
  }
  if (skillModal.isOpen() || modelPicker.isOpen()) {
    if (event.key === "Escape") {
      event.preventDefault();
      skillModal.close();
      modelPicker.close();
    }
    return;
  }
  const helpAction = helpKeyAction({
    key: event.key,
    helpOpen: helpLayerOpen(),
    settingsOpen: settingsLayerOpen(),
    typing: isTypingTarget(event.target),
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    composing: event.isComposing,
  });
  if (helpAction === "close") {
    // 帮助开着时 Esc 只关帮助，不顺带取消生成或回整片。
    event.preventDefault();
    closeHelp();
    return;
  }
  if (helpAction === "open") {
    event.preventDefault();
    openHelp();
    return;
  }
  if (helpLayerOpen()) {
    // 帮助开着时不让空格、Delete 等落到背后的工作台；只放行保存 / 打开。
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (!(mod && (key === "s" || key === "o"))) return;
  }
  if (event.key === "Escape") {
    if (!subtitleImportLayer.hidden) {
      event.preventDefault();
      closeSubtitleImportModal();
      return;
    }
    if (isExportMenuOpen()) {
      event.preventDefault();
      closeExportMenu();
      exportMenuBtn.focus();
      return;
    }
    const settingsOpen = !document.getElementById("settings-layer")?.hasAttribute("hidden");
    closeApiPop();
    if (settingsOpen) return;
    if (runState.kind()) {
      cancelPendingWork();
      return;
    }
    if (breakpointId || clipId || cueId || panel !== "film") {
      cueId = null;
      showFilm();
      timeline.paintCues();
    }
    return;
  }
  if ((event.key === "s" || event.key === "S") && (event.ctrlKey || event.metaKey)) {
    if (!desktop || !desktopReady) return;
    event.preventDefault();
    void onSaveProject(false);
    return;
  }
  if ((event.key === "o" || event.key === "O") && (event.ctrlKey || event.metaKey)) {
    if (!desktop || !desktopReady) return;
    event.preventDefault();
    void onOpenProject();
    return;
  }
  if ((event.key === "z" || event.key === "Z") && (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
    if (blocksShortcut(event.target)) return;
    event.preventDefault();
    undoLastCode();
    return;
  }
  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    (((event.key === "z" || event.key === "Z") && event.shiftKey) ||
      ((event.key === "y" || event.key === "Y") && !event.shiftKey))
  ) {
    // 与撤销一样：输入框、按钮里不抢；设置窗打开时也不抢。
    if (blocksShortcut(event.target) || settingsLayerOpen()) return;
    event.preventDefault();
    redoLastCode();
    return;
  }
  if ((event.key === "d" || event.key === "D") && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
    // 输入框里不抢（保留系统行为）；选中片段 / 断点时拦下浏览器的「添加书签」。
    if (isTypingTarget(event.target) || settingsLayerOpen()) return;
    if (duplicateSelection()) event.preventDefault();
    return;
  }
  if (event.key === " " || event.code === "Space") {
    if (blocksShortcut(event.target)) return;
    event.preventDefault();
    if (playing) stopPlaying();
    else startPlaying();
    return;
  }
  const direction = stepDirection(event.key, event.code);
  if (direction !== 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
    // 按钮拿到焦点时仍可步进；文本框和设置窗里不抢。
    if (isTypingTarget(event.target) || settingsLayerOpen()) return;
    event.preventDefault();
    stepBy(direction, event.shiftKey);
    return;
  }
  if (
    (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
    event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.isComposing
  ) {
    // 输入框、设置窗里不抢（帮助开着时上面已拦下）。没有选中标记时不拦截，交给浏览器。
    if (isTypingTarget(event.target) || settingsLayerOpen()) return;
    if (nudgeSelectedMarker(event.key === "ArrowLeft" ? -1 : 1, event.shiftKey)) event.preventDefault();
    return;
  }
  const markerDirection = markerJumpDirection(event.key);
  if (markerDirection !== 0 && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.isComposing) {
    if (isTypingTarget(event.target) || settingsLayerOpen()) return;
    event.preventDefault();
    jumpMarker(markerDirection);
    return;
  }
  if (isRateToggleKey(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
    if (isTypingTarget(event.target) || settingsLayerOpen()) return;
    event.preventDefault();
    cyclePreviewRate();
    return;
  }
  if (isDeleteSelectionKey(event.key) && (clipId || breakpointId || cueId)) {
    // 焦点停在按钮上（例如刚点过「添加断点」）也允许 Delete 删除选中标记；输入框内照旧不拦截。
    const target = event.target;
    const typing =
      target instanceof HTMLElement &&
      (target.isContentEditable ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLInputElement && target.type !== "range"));
    if (!typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (clipId) deleteClip(clipId);
      else if (breakpointId) deleteBreakpoint(breakpointId);
      else if (cueId) deleteCue(cueId);
      event.preventDefault();
      return;
    }
  }
  if (blocksShortcut(event.target)) return;
  if (isDeleteSelectionKey(event.key)) {
    if (clipId) {
      event.preventDefault();
      deleteClip(clipId);
    } else if (breakpointId) {
      event.preventDefault();
      deleteBreakpoint(breakpointId);
    } else if (cueId) {
      event.preventDefault();
      deleteCue(cueId);
    }
    return;
  }
  if (event.key === "Home" || event.key === "End") {
    if (playing) stopPlaying();
    playheadMs = event.key === "Home" ? 0 : project.durationMs;
    syncPlayhead();
  }
});

window.addEventListener("message", (event: MessageEvent) => {
  // sandbox 无 allow-same-origin 时 origin 为 "null"；只认来源窗口。
  if (event.source !== iframe.contentWindow) return;
  if (event.origin !== window.location.origin && event.origin !== "null") return;
  const data = event.data as Partial<PreviewToHost> | null;
  if (!data || typeof data !== "object") return;
  if (data.type === "ready") {
    sendFilm(true);
    return;
  }
  if (data.type === "error" && data.revision === revision && typeof data.message === "string") {
    notePreviewError(data.message);
    setStatus(data.message, "error");
  }
});

iframe.addEventListener("load", () => sendFilm(true));

// 预览 iframe 不吞快捷键：iframe 设了 pointer-events: none + tabindex="-1"，点击会落到 .frame。
// 万一焦点仍在 iframe 上（例如里面的代码自己 focus），在 .frame 的 pointerdown 里把它 blur 掉，焦点回到工作台。
frame.addEventListener("pointerdown", () => {
  if (document.activeElement === iframe) iframe.blur();
});
new ResizeObserver(() => {
  fitFrame();
  timeline.paintRuler();
}).observe(stageView);
new ResizeObserver(() => timeline.paintRuler()).observe(track);
function enableFileButtons() {
  openButton.disabled = false;
  saveButton.disabled = false;
  saveAsButton.disabled = false;
  exportButton.disabled = false;
}

function refreshKeyStatus(): Promise<void> {
  return modelPanel.refresh();
}



fitFrame();
if (desktop) {
  fileSlot.hidden = false;
  void (async () => {
    let bootMessage = "";
    let bootTone: "info" | "ok" | "error" | "" = "";
    try {
      try {
        const restored = await restoreLastWorkspace();
        if (restored) {
          project = restored.project;
          workspace.adopt(restored.path, restored.name);
          bootMessage = `已恢复工作区：${restored.name}`;
          bootTone = "ok";
        } else {
          const loaded = await loadDesktopProject();
          project = loaded.project;
          if (loaded.corrupt) {
            bootMessage = "无法读取自动保存";
            bootTone = "error";
          }
        }
      } catch (error) {
        // 路径失效或坏文件：Rust 已清记忆；退回自动保存，不崩。
        bootMessage = error instanceof Error ? error.message : "无法恢复上次工作区";
        bootTone = "error";
        try {
          const loaded = await loadDesktopProject();
          project = loaded.project;
        } catch {
          project = createDefaultProject();
        }
      }
    } finally {
      desktopReady = true;
      enableFileButtons();
    }
    await workspace.refreshPath();
    await workspace.refreshBrowser();
    await chatUi?.loadFromDisk();
    syncProject();
    // 启动读取覆盖了内存项目；之前若有改动标记，一并清掉。
    saveState.reset();
    paintSaveState();
    // 恢复后立刻落盘，空目录也会写出 project.json，并与应用数据备份对齐。
    await flushDesktopSave();
    if (bootMessage) setStatus(bootMessage, bootTone === "ok" ? "ok" : "error");
    await refreshKeyStatus();
    await refreshSkills();
  })();
} else {
  void chatUi?.loadFromDisk();
  syncProject();
  void refreshKeyStatus();
  void refreshSkills();
}

generateButton.addEventListener("click", () => {
  if (runState.kind()) {
    cancelPendingWork();
    return;
  }
  void filmRun.onGenerate();
});
reviseButton.addEventListener("click", () => {
  if (panel === "clip") void filmRun.onReviseClip();
  else void filmRun.onRevise();
});
runQueueButton.addEventListener("click", () => {
  void filmRun.onRunQueue();
});
cancelRunButton.addEventListener("click", () => {
  cancelPendingWork();
});
cancelQueueButton.addEventListener("click", () => {
  cancelPendingWork();
});
undoButton.addEventListener("click", () => {
  undoLastCode();
});
redoButton.addEventListener("click", () => {
  redoLastCode();
});
copyCodeButton.addEventListener("click", () => {
  closeExportMenu();
  void copyFilmCode();
});
jobSelectReady.addEventListener("click", () => {
  selectReadyJobs(selectedJobs, project);
  paintInspector();
});
jobClearSelect.addEventListener("click", () => {
  selectedJobs.clear();
  paintInspector();
});

mountUpdateCheck(setStatus);
