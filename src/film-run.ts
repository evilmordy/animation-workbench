import type { ContentPart } from "./agent-protocol";
import { ApiError, runFilmAgent, takeLastRunUsage, type OpeningBuilder } from "./api";
import { buildChatContextMessages, estimateMessagesTokens, type ChatSession, type ContextChip } from "./chat-context";
import { emptyRunUsage, mergeRunUsage, type RunUsage } from "./usage";
import type { AgentTools } from "./agent";
import { processSink, startProcessGroup } from "./process-panel";
import { finalizeModelCode } from "./film-code";
import { finishedStatus } from "./shared";
import {
  replaceCues,
  setBreakpointPrompt,
  setClipPrompt,
  setCode,
  setDuration,
  setPrompt,
  setScenes,
  setSubtitles,
} from "./model";
import { buildQueueJobs, jobKey, jobLabel, selectedQueueJobs } from "./queue";
import type { RunState } from "./editor-state";
import { formatTime } from "./time";
import type { CueDraft, Project, ProjectScene, ReferenceAttachment, SubtitleLine } from "./types";
import {
  crossSceneClipMessage,
  locateSceneForPoint,
  locateScenesForClip,
  replaceSceneCode,
  type SceneSpan,
} from "./scene-edit";

export type FilmRunTone = "info" | "ok" | "error";

export type FilmRunHost = {
  getProject: () => Project;
  /** 界面「附带字幕」开关是否打开（提示词里的字幕要求由 Agent 侧自行识别）。 */
  wantsSubtitles?: () => boolean;
  setProject: (project: Project) => void;
  getBreakpointId: () => string | null;
  getClipId: () => string | null;
  getCueId: () => string | null;
  setCueId: (id: string | null) => void;
  promptInput: HTMLTextAreaElement;
  pointPrompt: HTMLTextAreaElement;
  clipPrompt: HTMLTextAreaElement;
  selectedJobs: Set<string>;
  runState: RunState;
  getHasApiKey: () => boolean | null;
  setHasApiKey: (value: boolean | null) => void;
  getModelLabel: () => string;
  setApiUnreachable: (value: boolean) => void;
  paintApiState: () => void;
  openApiPop: () => void;
  setStatus: (message: string, tone: FilmRunTone) => void;
  persist: () => void;
  syncProject: () => void;
  paintInspector: () => void;
  pushCodeHistory: () => void;
  startPendingWatch: (label: string) => void;
  stopPendingWatch: () => void;
  selectBreakpoint: (id: string) => void;
  focusClip: (id: string, timeMs: number | null) => void;
  getReferences: (prompt: string) => Promise<ReferenceAttachment[]>;
  getWorkspaceFiles?: () => string[];
  agentTools: AgentTools;
  /** 一次生成 / 修改 / 队列结束后回报本次消耗统计（失败或取消时也回报已发生的部分）。 */
  reportUsage?: (usage: RunUsage) => void;
  /** 新生成/修改成片应用后通知宿主（用于自动触发 TTS 配音等后续流水线）。 */
  onFilmApplied?: () => void;
  /** 多幕局部修改期间，告诉宿主 Agent 看到的「当前代码 / 时长」应是哪一幕；null 表示恢复整片。 */
  setSceneEditTarget?: (target: { code: string; durationMs: number } | null) => void;
  /** 多幕局部修改写回后，把播放头定位到全局时间并刷新预览。 */
  revealTime?: (timeMs: number) => void;
  chatHooks?: {
    getSession: () => ChatSession;
    getValidChips: () => ContextChip[];
    autoCompactBeforeTurn?: () => Promise<boolean>;
    onTurnCompleted: (info: {
      userText: string;
      chips: ContextChip[];
      mode: "create" | "revise" | "revise-clip";
      durationMs?: number;
      subtitleCount?: number;
      steps: number;
      runUsage: RunUsage | null;
      estimatedPromptTokens: number;
    }) => Promise<void>;
  };
};

export type FilmRun = {
  applyFilmResult: (
    code: string,
    cues: CueDraft[] | null,
    durationMs?: number,
    multiScene?: { scenes?: ProjectScene[]; subtitles?: SubtitleLine[] },
  ) => void;
  flushSelectedPrompts: () => void;
  requireApiReady: () => boolean;
  handleApiFailure: (error: unknown) => boolean;
  runPointJob: (id: string) => Promise<string>;
  runClipJob: (id: string) => Promise<string>;
  onGenerate: () => Promise<void>;
  onRevise: () => Promise<void>;
  onReviseClip: () => Promise<void>;
  onRunQueue: () => Promise<void>;
  /**
   * 字幕编辑里勾选「重做该段动画」的局部重画：单文件按每个时间段做 revise-clip；
   * 多幕按涉及的幕逐幕 revise-clip（时间换算成幕内时间）。返回是否全部成功。
   */
  reviseSubtitleSegments: (
    prompt: string,
    segments: readonly { startMs: number; endMs: number }[],
  ) => Promise<boolean>;
};

export function createFilmRun(host: FilmRunHost): FilmRun {
  let actionUsage: RunUsage | null = null;

  function beginUsage() {
    actionUsage = emptyRunUsage();
  }

  /** 取出刚结束的一次 runFilmAgent 统计并并入本次操作。 */
  function collectUsage() {
    const usage = takeLastRunUsage();
    if (usage && actionUsage) mergeRunUsage(actionUsage, usage);
  }

  function endUsage() {
    const usage = actionUsage;
    actionUsage = null;
    if (usage && usage.calls > 0) host.reportUsage?.(usage);
  }

  function applyFilmResult(
    code: string,
    cues: CueDraft[] | null,
    durationMs?: number,
    multiScene?: { scenes?: ProjectScene[]; subtitles?: SubtitleLine[] },
  ) {
    // 桌面 Rust 定稿后仍二次 finalize：引擎语法失败抛错，不落盘（见 AGENTS.md）。
    if (multiScene?.scenes && multiScene.scenes.length > 0) {
      const checkedScenes = multiScene.scenes.map((scene) => ({
        ...scene,
        code: scene.code.trim() ? finalizeModelCode(scene.code) : "",
      }));
      host.pushCodeHistory();
      let nextProject = setScenes(host.getProject(), checkedScenes, true);
      if (multiScene.subtitles && multiScene.subtitles.length > 0) {
        nextProject = setSubtitles(nextProject, multiScene.subtitles);
      }
      if (cues && cues.length > 0) nextProject = replaceCues(nextProject, cues);
      host.setProject(nextProject);
      const cueId = host.getCueId();
      if (cueId && !host.getProject().cues.some((cue) => cue.id === cueId)) host.setCueId(null);
      host.persist();
      host.syncProject();
      host.onFilmApplied?.();
      return;
    }
    const prepared = finalizeModelCode(code);
    host.pushCodeHistory();
    host.setProject(setCode(host.getProject(), prepared));
    if (typeof durationMs === "number") {
      const next = setDuration(host.getProject(), durationMs);
      if (next.ok) host.setProject(next.project);
    }
    // 单幕结果带字幕时写入；没带字幕（局部修改、未要求字幕）时保留工程原有字幕。
    if (multiScene?.subtitles && multiScene.subtitles.length > 0) {
      host.setProject(setSubtitles(host.getProject(), multiScene.subtitles));
    }
    if (cues) host.setProject(replaceCues(host.getProject(), cues));
    const cueId = host.getCueId();
    if (cueId && !host.getProject().cues.some((cue) => cue.id === cueId)) host.setCueId(null);
    host.persist();
    host.syncProject();
    host.onFilmApplied?.();
  }

  function flushSelectedPrompts() {
    const breakpointId = host.getBreakpointId();
    const clipId = host.getClipId();
    if (breakpointId) {
      host.setProject(setBreakpointPrompt(host.getProject(), breakpointId, host.pointPrompt.value));
    }
    if (clipId) {
      host.setProject(setClipPrompt(host.getProject(), clipId, host.clipPrompt.value));
    }
  }

  function requireApiReady(): boolean {
    if (host.getHasApiKey() === false) {
      host.setStatus(host.getModelLabel() ? "未配置 API" : "未配置模型", "error");
      host.openApiPop();
      return false;
    }
    return true;
  }

  function handleApiFailure(error: unknown): boolean {
    if (error instanceof ApiError && error.errorCode === "cancelled") {
      host.setStatus("已取消", "info");
      return true;
    }
    if (error instanceof ApiError && error.errorCode === "missing_api_key") {
      host.setHasApiKey(false);
      host.setApiUnreachable(false);
      host.paintApiState();
      host.setStatus("未配置 API", "error");
      host.openApiPop();
      return true;
    }
    return false;
  }

  async function referencesOf(prompt: string): Promise<{ references?: ReferenceAttachment[] }> {
    const references = await host.getReferences(prompt);
    return references.length > 0 ? { references } : {};
  }

  /** 在多幕项目里针对某一幕跑局部修改，并把定稿代码只写回这一幕。 */
  async function runSceneLocalEdit(
    span: SceneSpan,
    request:
      | { mode: "revise"; timeMs: number }
      | { mode: "revise-clip"; startMs: number; endMs: number },
    prompt: string,
    revealMs: number,
  ): Promise<string> {
    const scene = span.scene;
    if (!scene.code.trim()) throw new Error("第 " + (span.index + 1) + " 幕还没有代码，无法局部修改");
    const project = host.getProject();
    const sceneCues = project.cues
      .filter((cue) => cue.timeMs >= span.startMs && cue.timeMs <= span.endMs)
      .map((cue) => ({ timeMs: Math.max(0, Math.min(scene.durationMs, cue.timeMs - span.startMs)), title: cue.title }));
    const common = {
      prompt,
      durationMs: scene.durationMs,
      code: scene.code,
      cues: sceneCues,
      skills: project.skills,
      ...(await referencesOf(prompt)),
      ...((host.getWorkspaceFiles?.() ?? []).length > 0 ? { workspaceFiles: host.getWorkspaceFiles?.() } : {}),
    };
    host.setSceneEditTarget?.({ code: scene.code, durationMs: scene.durationMs });
    let result;
    try {
      result = await runFilmAgent(
        request.mode === "revise"
          ? { mode: "revise", timeMs: request.timeMs, ...common }
          : { mode: "revise-clip", startMs: request.startMs, endMs: request.endMs, ...common },
        host.agentTools,
        processSink(),
      ).finally(collectUsage);
    } finally {
      host.setSceneEditTarget?.(null);
    }
    const prepared = finalizeModelCode(result.code);
    host.pushCodeHistory();
    host.setProject(replaceSceneCode(host.getProject(), scene.id, prepared));
    host.persist();
    host.syncProject();
    host.revealTime?.(revealMs);
    return finishedStatus(result.mode, result.steps);
  }

  async function runPointJob(id: string): Promise<string> {
    const project = host.getProject();
    const current = project.breakpoints.find((item) => item.id === id);
    if (!current || !current.prompt.trim()) throw new Error("需要 Prompt");
    if (project.scenes && project.scenes.length > 0) {
      const target = locateSceneForPoint(project.scenes, current.timeMs);
      if (!target) throw new Error("找不到断点所属的幕");
      if (!actionUsage) beginUsage();
      startProcessGroup("断点 " + formatTime(current.timeMs), host.runState.kind() === "queue");
      return runSceneLocalEdit(target, { mode: "revise", timeMs: target.localMs }, current.prompt.trim(), current.timeMs);
    }
    if (!actionUsage) beginUsage();
    startProcessGroup(`断点 ${formatTime(current.timeMs)}`, host.runState.kind() === "queue");
    const result = await runFilmAgent({
      mode: "revise",
      prompt: current.prompt.trim(),
      timeMs: current.timeMs,
      durationMs: project.durationMs,
      code: project.code,
      cues: project.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title })),
      skills: project.skills,
      ...(await referencesOf(current.prompt.trim())),
      ...((host.getWorkspaceFiles?.() ?? []).length > 0 ? { workspaceFiles: host.getWorkspaceFiles?.() } : {}),
    }, host.agentTools, processSink()).finally(collectUsage);
    applyFilmResult(result.code, result.cues);
    return finishedStatus(result.mode, result.steps);
  }

  async function runClipJob(id: string): Promise<string> {
    const project = host.getProject();
    const current = project.clips.find((item) => item.id === id);
    if (!current || !current.prompt.trim()) throw new Error("需要 Prompt");
    if (project.scenes && project.scenes.length > 0) {
      const target = locateScenesForClip(project.scenes, current.startMs, current.endMs);
      if (!target) throw new Error("找不到片段所属的幕");
      if (target.kind === "cross") throw new Error(crossSceneClipMessage(target.spans));
      if (!actionUsage) beginUsage();
      startProcessGroup("片段 " + formatTime(current.startMs) + "–" + formatTime(current.endMs), host.runState.kind() === "queue");
      return runSceneLocalEdit(
        target.span,
        { mode: "revise-clip", startMs: target.localStartMs, endMs: target.localEndMs },
        current.prompt.trim(),
        current.startMs,
      );
    }
    if (!actionUsage) beginUsage();
    startProcessGroup(`片段 ${formatTime(current.startMs)}–${formatTime(current.endMs)}`, host.runState.kind() === "queue");
    const result = await runFilmAgent({
      mode: "revise-clip",
      prompt: current.prompt.trim(),
      startMs: current.startMs,
      endMs: current.endMs,
      durationMs: project.durationMs,
      code: project.code,
      cues: project.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title })),
      skills: project.skills,
      ...(await referencesOf(current.prompt.trim())),
      ...((host.getWorkspaceFiles?.() ?? []).length > 0 ? { workspaceFiles: host.getWorkspaceFiles?.() } : {}),
    }, host.agentTools, processSink()).finally(collectUsage);
    applyFilmResult(result.code, result.cues);
    return finishedStatus(result.mode, result.steps);
  }

  async function onGenerate() {
    const userPrompt = host.promptInput.value.trim();
    host.setProject(setPrompt(host.getProject(), host.promptInput.value));
    host.persist();
    const project = host.getProject();
    if (!userPrompt) {
      host.setStatus("需要 Prompt", "error");
      host.paintInspector();
      return;
    }
    if (host.runState.kind()) return;
    if (host.getHasApiKey() === false) {
      host.setStatus(host.getModelLabel() ? "未配置 API" : "未配置模型", "error");
      host.openApiPop();
      return;
    }

    // 自动压缩只在下一轮用户消息发出之前执行，且只看跨轮对话历史
    if (host.chatHooks?.autoCompactBeforeTurn) {
      await host.chatHooks.autoCompactBeforeTurn().catch(() => false);
    }
    const validChips = host.chatHooks?.getValidChips() ?? [];
    const bpChips = validChips.filter((c) => c.type === "breakpoint");
    const segChips = validChips.filter((c) => c.type === "segment");
    const hasExistingFilm = Boolean(project.code.trim() || (project.scenes && project.scenes.length > 0));

    let reqMode: "create" | "revise" | "revise-clip" = "create";
    if (hasExistingFilm && segChips.length === 1 && bpChips.length === 0) reqMode = "revise-clip";
    else if (hasExistingFilm && bpChips.length === 1 && segChips.length === 0) reqMode = "revise";

    const token = host.runState.begin(reqMode);
    beginUsage();
    startProcessGroup(reqMode === "create" ? "对话生成" : reqMode === "revise" ? "断点修改" : "片段修改", false);
    host.startPendingWatch(reqMode === "create" ? "整片生成中" : "局部修改中");
    host.paintInspector();

    let estimatedPromptTokens = 0;
    const chatSession = host.chatHooks?.getSession();
    const buildOpening: OpeningBuilder | undefined = chatSession
      ? (preparedSystemPrompt, preparedUserContent) => {
          const preparedText =
            typeof preparedUserContent === "string"
              ? preparedUserContent
              : Array.isArray(preparedUserContent)
                ? preparedUserContent
                    .filter((part): part is Extract<ContentPart, { type: "text" }> => part.type === "text")
                    .map((part) => part.text)
                    .join("\n")
                : "";
          const preparedParts = Array.isArray(preparedUserContent)
            ? preparedUserContent.filter((part) => part.type !== "text")
            : undefined;
          const msgs = buildChatContextMessages({
            systemPrompt: preparedSystemPrompt,
            session: chatSession,
            project,
            userPrompt,
            chips: validChips,
            ...(preparedText ? { preparedUserMessage: preparedText } : {}),
            ...(preparedParts && preparedParts.length > 0 ? { preparedUserParts: preparedParts } : {}),
          });
          estimatedPromptTokens = estimateMessagesTokens(msgs);
          return msgs;
        }
      : undefined;

    try {
      const refs = await referencesOf(userPrompt);
      const wsFiles = host.getWorkspaceFiles?.() ?? [];
      const common = {
        prompt: userPrompt,
        durationMs: project.durationMs,
        skills: project.skills,
        ...refs,
        ...(wsFiles.length > 0 ? { workspaceFiles: wsFiles } : {}),
      };

      const request =
        reqMode === "revise" && bpChips[0] && bpChips[0].type === "breakpoint"
          ? {
              mode: "revise" as const,
              timeMs: bpChips[0].timeMs,
              code: project.code || project.scenes?.[0]?.code || "",
              cues: project.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title })),
              ...common,
            }
          : reqMode === "revise-clip" && segChips[0] && segChips[0].type === "segment"
            ? {
                mode: "revise-clip" as const,
                startMs: segChips[0].startMs,
                endMs: segChips[0].endMs,
                code: project.code || project.scenes?.[0]?.code || "",
                cues: project.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title })),
                ...common,
              }
            : {
                mode: "create" as const,
                ...(project.durationAuto ? { durationAuto: true as const } : {}),
                ...(host.wantsSubtitles?.() ? { wantSubtitles: true as const } : {}),
                ...common,
              };

      const result = await runFilmAgent(request, host.agentTools, processSink(), buildOpening).finally(collectUsage);
      if (!host.runState.isCurrent(token)) return;
      applyFilmResult(result.code, result.cues, result.durationMs, {
        scenes: result.scenes,
        subtitles: result.subtitles,
      });

      const updatedProject = host.getProject();
      host.promptInput.value = "";
      host.setProject(setPrompt(updatedProject, ""));
      host.persist();

      if (host.chatHooks) {
        await host.chatHooks.onTurnCompleted({
          userText: userPrompt,
          chips: validChips,
          mode: result.mode,
          durationMs: updatedProject.durationMs,
          subtitleCount: updatedProject.subtitles?.length ?? 0,
          steps: result.steps,
          runUsage: actionUsage ? { ...actionUsage } : null,
          estimatedPromptTokens,
        });
      }
      host.setStatus(finishedStatus(result.mode, result.steps), "ok");
    } catch (error) {
      if (!host.runState.isCurrent(token)) return;
      if (handleApiFailure(error)) return;
      host.setStatus(error instanceof Error ? error.message : "生成失败", "error");
    } finally {
      endUsage();
      if (host.runState.finish(token)) host.paintInspector();
    }
  }

  async function onRevise() {
    const id = host.getBreakpointId();
    const point = host.getProject().breakpoints.find((item) => item.id === id);
    if (!point) return;
    host.setProject(setBreakpointPrompt(host.getProject(), point.id, host.pointPrompt.value));
    host.persist();
    const current = host.getProject().breakpoints.find((item) => item.id === point.id);
    if (!current || !current.prompt.trim()) {
      host.setStatus("需要 Prompt", "error");
      host.paintInspector();
      return;
    }
    if (host.runState.kind()) return;
    if (!requireApiReady()) return;
    const token = host.runState.begin("revise");
    beginUsage();
    host.runState.setRunningJobKey(`point:${current.id}`);
    host.startPendingWatch(`修改断点 ${formatTime(current.timeMs)}`);
    host.paintInspector();
    try {
      const message = await runPointJob(current.id);
      if (!host.runState.isCurrent(token)) return;
      host.setStatus(message, "ok");
    } catch (error) {
      if (!host.runState.isCurrent(token)) return;
      if (handleApiFailure(error)) return;
      host.setStatus(error instanceof Error ? error.message : "修改失败", "error");
    } finally {
      endUsage();
      if (host.runState.finish(token)) host.paintInspector();
    }
  }

  async function onReviseClip() {
    const id = host.getClipId();
    const clip = host.getProject().clips.find((item) => item.id === id);
    if (!clip) return;
    host.setProject(setClipPrompt(host.getProject(), clip.id, host.clipPrompt.value));
    host.persist();
    const current = host.getProject().clips.find((item) => item.id === clip.id);
    if (!current || !current.prompt.trim()) {
      host.setStatus("需要 Prompt", "error");
      host.paintInspector();
      return;
    }
    if (host.runState.kind()) return;
    if (!requireApiReady()) return;
    const token = host.runState.begin("revise-clip");
    beginUsage();
    host.runState.setRunningJobKey(`clip:${current.id}`);
    host.startPendingWatch(`修改片段 ${formatTime(current.startMs)}–${formatTime(current.endMs)}`);
    host.paintInspector();
    try {
      const message = await runClipJob(current.id);
      if (!host.runState.isCurrent(token)) return;
      host.setStatus(message, "ok");
    } catch (error) {
      if (!host.runState.isCurrent(token)) return;
      if (handleApiFailure(error)) return;
      host.setStatus(error instanceof Error ? error.message : "修改失败", "error");
    } finally {
      endUsage();
      if (host.runState.finish(token)) host.paintInspector();
    }
  }

  async function onRunQueue() {
    flushSelectedPrompts();
    host.persist();
    const jobs = selectedQueueJobs(buildQueueJobs(host.getProject()), host.selectedJobs);
    if (!jobs.length) {
      host.setStatus("请勾选有 Prompt 的断点或片段", "error");
      host.paintInspector();
      return;
    }
    if (host.runState.kind()) return;
    if (!requireApiReady()) return;
    const token = host.runState.begin("queue");
    beginUsage();
    let done = 0;
    host.paintInspector();
    try {
      for (const job of jobs) {
        if (!host.runState.isCurrent(token)) return;
        host.runState.setRunningJobKey(jobKey(job));
        const label = jobLabel(job, formatTime);
        host.startPendingWatch(`队列 ${done + 1}/${jobs.length}：${label}`);
        host.paintInspector();
        try {
          if (job.kind === "point") await runPointJob(job.id);
          else await runClipJob(job.id);
        } catch (error) {
          if (!host.runState.isCurrent(token)) return;
          if (handleApiFailure(error)) return;
          host.stopPendingWatch();
          if (job.kind === "point") host.selectBreakpoint(job.id);
          else host.focusClip(job.id, job.startMs);
          host.setStatus(`停在 ${label}：${error instanceof Error ? error.message : "修改失败"}`, "error");
          return;
        }
        done += 1;
        host.selectedJobs.delete(jobKey(job));
      }
      if (!host.runState.isCurrent(token)) return;
      host.stopPendingWatch();
      host.setStatus(done === 1 ? "一并发完成" : `一并发完成（${done}）`, "ok");
    } finally {
      endUsage();
      if (host.runState.finish(token)) host.paintInspector();
    }
  }

  async function reviseSubtitleSegments(
    prompt: string,
    segments: readonly { startMs: number; endMs: number }[],
  ): Promise<boolean> {
    if (segments.length === 0) return true;
    if (host.runState.kind()) {
      host.setStatus("当前有生成或修改任务在进行，请稍后再试", "error");
      return false;
    }
    if (!requireApiReady()) return false;
    const project = host.getProject();
    const multi = Boolean(project.scenes && project.scenes.length > 0);
    if (!multi && !project.code.trim()) {
      host.setStatus("当前没有可修改的动画", "error");
      return false;
    }
    type Job =
      | { kind: "film"; startMs: number; endMs: number }
      | { kind: "scene"; span: SceneSpan; startMs: number; endMs: number; revealMs: number };
    const jobs: Job[] = [];
    if (!multi) {
      for (const seg of segments) jobs.push({ kind: "film", startMs: seg.startMs, endMs: seg.endMs });
    } else {
      // 同一幕内的多个勾选段合并成一次局部修改，避免重复改同一幕。
      const byScene = new Map<string, { span: SceneSpan; startMs: number; endMs: number; revealMs: number }>();
      for (const seg of segments) {
        const target = locateScenesForClip(project.scenes!, seg.startMs, seg.endMs);
        if (!target) continue;
        const spans =
          target.kind === "single"
            ? [{ span: target.span, localStartMs: target.localStartMs, localEndMs: target.localEndMs }]
            : target.spans.map((span) => ({
                span,
                localStartMs: Math.max(0, Math.min(span.scene.durationMs, seg.startMs - span.startMs)),
                localEndMs: Math.max(0, Math.min(span.scene.durationMs, seg.endMs - span.startMs)),
              }));
        for (const item of spans) {
          const prev = byScene.get(item.span.scene.id);
          if (prev) {
            prev.startMs = Math.min(prev.startMs, item.localStartMs);
            prev.endMs = Math.max(prev.endMs, item.localEndMs);
          } else {
            byScene.set(item.span.scene.id, {
              span: item.span,
              startMs: item.localStartMs,
              endMs: item.localEndMs,
              revealMs: seg.startMs,
            });
          }
        }
      }
      for (const item of byScene.values()) jobs.push({ kind: "scene", ...item });
    }
    if (jobs.length === 0) {
      host.setStatus("找不到勾选字幕对应的画面时间段", "error");
      return false;
    }
    const token = host.runState.begin("revise-clip");
    beginUsage();
    host.startPendingWatch("按字幕局部重画");
    host.paintInspector();
    try {
      for (const job of jobs) {
        if (!host.runState.isCurrent(token)) return false;
        if (job.kind === "scene") {
          startProcessGroup("字幕局部重画 " + formatTime(job.revealMs), false);
          await runSceneLocalEdit(
            job.span,
            { mode: "revise-clip", startMs: job.startMs, endMs: job.endMs },
            prompt,
            job.revealMs,
          );
          continue;
        }
        startProcessGroup("字幕局部重画 " + formatTime(job.startMs) + "–" + formatTime(job.endMs), false);
        const current = host.getProject();
        const result = await runFilmAgent({
          mode: "revise-clip",
          prompt,
          startMs: job.startMs,
          endMs: job.endMs,
          durationMs: current.durationMs,
          code: current.code,
          cues: current.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title })),
          skills: current.skills,
          ...(await referencesOf(prompt)),
          ...((host.getWorkspaceFiles?.() ?? []).length > 0 ? { workspaceFiles: host.getWorkspaceFiles?.() } : {}),
        }, host.agentTools, processSink()).finally(collectUsage);
        if (!host.runState.isCurrent(token)) return false;
        applyFilmResult(result.code, result.cues);
      }
      host.setStatus("已按修改后的字幕局部重画 " + segments.length + " 段", "ok");
      return true;
    } catch (error) {
      if (!host.runState.isCurrent(token)) return false;
      if (handleApiFailure(error)) return false;
      host.setStatus(error instanceof Error ? error.message : "局部重画失败", "error");
      return false;
    } finally {
      endUsage();
      if (host.runState.finish(token)) host.paintInspector();
    }
  }

  return {
    applyFilmResult,
    flushSelectedPrompts,
    requireApiReady,
    handleApiFailure,
    runPointJob,
    runClipJob,
    onGenerate,
    onRevise,
    onReviseClip,
    onRunQueue,
    reviseSubtitleSegments,
  };
}

