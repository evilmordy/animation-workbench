// v1.3 多轮对话上下文工程引擎：
// 1. 静态→动态严格排布（保护 KV-Cache 前缀命中）
// 2. 多幕工程渐进披露（目录 + 按需加载命中幕，抗 Context Rot）
// 3. 结构化硬约束 pinnedConstraints 与叙事摘要分离的两级压缩
// 4. 真实 API usage.prompt_tokens 校准 + 有效工作水位
// 5. 草稿纸隔离 + Undo/Redo 分支剪枝 + 失效胶囊防护

import type { ChatMessage, ContentPart } from "./agent-protocol";
import type { Breakpoint, Clip, Project, ProjectScene, SubtitleLine } from "./types";
import type { RunUsage } from "./usage";

export type FileContextChip = {
  id: string;
  type: "file";
  path: string;
  label: string;
};

export type BreakpointContextChip = {
  id: string;
  type: "breakpoint";
  breakpointId: string;
  timeMs: number;
  label: string;
};

export type SegmentContextChip = {
  id: string;
  type: "segment";
  segmentId: string;
  startMs: number;
  endMs: number;
  label: string;
};

export type ContextChip = FileContextChip | BreakpointContextChip | SegmentContextChip;

export type ChatTurnStatus = "applied" | "reverted" | "error";

export type ChatTurn = {
  id: string;
  role: "user" | "assistant" | "compaction";
  text: string;
  chips?: ContextChip[];
  summary?: string;
  versionId?: string;
  versionNumber?: number;
  mode?: "create" | "revise" | "revise-clip";
  durationMs?: number;
  subtitleCount?: number;
  status?: ChatTurnStatus;
  compactedCount?: number;
  compactedSummary?: string;
  compactedConstraints?: string[];
  createdAt: number;
};

export type ChatUsage = {
  promptTokens: number;
  cachedTokens?: number;
  completionTokens?: number;
  contextWindow: number;
  workingBudget: number;
  estimated: boolean;
  /** 上次单次生成最后一轮的输入峰值（与 promptTokens 相同，语义更明确）。 */
  lastRunPromptTokens?: number;
  /** 下一轮会重发的跨轮对话历史 token（pinnedConstraints + summary + 活跃历史轮次）。 */
  historyTokens?: number;
};

export type ChatSession = {
  id: string;
  turns: ChatTurn[];
  summary: string;
  summaryUntilTurnId: string | null;
  pinnedConstraints: string[];
  lastUsage?: ChatUsage;
};

export type ExpandedFileChip = {
  path: string;
  summary?: string;
  text?: string;
};

export type BuildChatContextInput = {
  systemPrompt: string;
  skillsText?: string;
  session: ChatSession;
  project: Project;
  userPrompt: string;
  chips?: ContextChip[];
  expandedFiles?: Record<string, ExpandedFileChip>;
  /** 后端 prepare 阶段组装的本轮任务说明（包含时长指令、展开的 @file 内容与 create/revise 指引）。 */
  preparedUserMessage?: string;
  /** prepare 阶段附带的参考图片等非文本 ContentPart。 */
  preparedUserParts?: ContentPart[];
};

export type CompactOptions = {
  keepRecentTurns?: number;
  summarizer?: (input: {
    previousSummary: string;
    pinnedConstraints: string[];
    turnsToCompact: ChatTurn[];
  }) => Promise<string>;
};

export type CompactResult = {
  session: ChatSession;
  compacted: boolean;
  compactedCount: number;
  compactionTurn?: ChatTurn;
};

const MULTI_SCENE_FULL_THRESHOLD_CHARS = 12_000;
const DEFAULT_WORKING_BUDGET = 24_000;

export const CONTEXT_SETTINGS_KEY = "awb_context_settings";
export const DETECTED_CONTEXT_WINDOWS_KEY = "awb_model_context_windows";

export type ContextSettings = {
  maxContextTokens?: number | null;
  workingBudgetTokens?: number | null;
};

export type ResolvedContextConfig = {
  contextWindow: number;
  workingBudget: number;
  autoWindow: number;
  windowSource: "manual" | "detected" | "builtin";
  budgetManual: boolean;
};

let detectedContextCache: Record<string, number> = {};

function safeStorageGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // ignore storage quota errors
  }
}

function loadDetectedContextMap(): Record<string, number> {
  const raw = safeStorageGet(DETECTED_CONTEXT_WINDOWS_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "number" && Number.isFinite(v) && v >= 1024 && v <= 10_000_000) {
            detectedContextCache[k] = Math.floor(v);
          }
        }
      }
    } catch {
      // ignore invalid JSON
    }
  }
  return detectedContextCache;
}

export function cacheDetectedContextWindows(windows: Record<string, number>): void {
  const map = loadDetectedContextMap();
  let changed = false;
  for (const [k, v] of Object.entries(windows)) {
    const trimmed = k.trim();
    if (!trimmed) continue;
    if (typeof v === "number" && Number.isFinite(v) && v >= 1024 && v <= 10_000_000) {
      const floored = Math.floor(v);
      if (map[trimmed] !== floored) {
        map[trimmed] = floored;
        changed = true;
      }
    }
  }
  if (changed) {
    safeStorageSet(DETECTED_CONTEXT_WINDOWS_KEY, JSON.stringify(map));
  }
}

export function getDetectedContextWindow(modelName: string): number | null {
  const trimmed = (modelName || "").trim();
  if (!trimmed) return null;
  const map = loadDetectedContextMap();
  if (typeof map[trimmed] === "number") return map[trimmed];
  const lower = trimmed.toLowerCase();
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

export function loadContextSettings(): ContextSettings {
  const raw = safeStorageGet(CONTEXT_SETTINGS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: ContextSettings = {};
    if (typeof parsed.maxContextTokens === "number" && Number.isFinite(parsed.maxContextTokens) && parsed.maxContextTokens >= 4_000) {
      out.maxContextTokens = Math.min(10_000_000, Math.floor(parsed.maxContextTokens));
    }
    if (typeof parsed.workingBudgetTokens === "number" && Number.isFinite(parsed.workingBudgetTokens) && parsed.workingBudgetTokens >= 2_000) {
      out.workingBudgetTokens = Math.min(5_000_000, Math.floor(parsed.workingBudgetTokens));
    }
    return out;
  } catch {
    return {};
  }
}

export function saveContextSettings(settings: ContextSettings): ContextSettings {
  const clean: ContextSettings = {};
  if (typeof settings.maxContextTokens === "number" && Number.isFinite(settings.maxContextTokens) && settings.maxContextTokens >= 4_000) {
    clean.maxContextTokens = Math.min(10_000_000, Math.floor(settings.maxContextTokens));
  }
  if (typeof settings.workingBudgetTokens === "number" && Number.isFinite(settings.workingBudgetTokens) && settings.workingBudgetTokens >= 2_000) {
    clean.workingBudgetTokens = Math.min(5_000_000, Math.floor(settings.workingBudgetTokens));
  }
  safeStorageSet(CONTEXT_SETTINGS_KEY, JSON.stringify(clean));
  return clean;
}

export function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function createEmptyChatSession(contextWindow = 128_000, workingBudget?: number): ChatSession {
  return {
    id: makeId("chat"),
    turns: [],
    summary: "",
    summaryUntilTurnId: null,
    pinnedConstraints: [],
    lastUsage: {
      promptTokens: 0,
      cachedTokens: 0,
      completionTokens: 0,
      contextWindow,
      workingBudget: computeWorkingBudget(contextWindow, workingBudget),
      estimated: true,
    },
  };
}

/** 内置官方模型上下文窗口表（仅在 /models 未返回 context_length 时兜底）。 */
export function inferBuiltinContextWindow(modelName: string): number {
  const lower = (modelName || "").toLowerCase();
  if (!lower) return 128_000;
  if (lower.includes("gemini-2.5") || lower.includes("gemini-2.0") || lower.includes("gemini")) return 1_000_000;
  if (lower.includes("gpt-4.1")) return 1_000_000;
  if (lower.includes("grok-4")) return 256_000;
  if (
    lower.includes("claude-3-7") ||
    lower.includes("claude-3.7") ||
    lower.includes("claude-4") ||
    lower.includes("claude-sonnet") ||
    lower.includes("claude-opus") ||
    lower.includes("claude")
  ) {
    return 200_000;
  }
  if (lower.includes("o3") || lower.includes("o4-mini") || lower.includes("o4") || lower.includes("o1") || lower.includes("gpt-5")) {
    return 200_000;
  }
  if (lower.includes("grok-3") || lower.includes("grok") || lower.includes("qwen")) return 131_072;
  // DeepSeek V4 / Flash 官方上下文为 1M（含旧名 deepseek-v4-flash、deepseek-v4-flash-vision-exp）
  if (lower.includes("deepseek-flash") || lower.includes("deepseek-v4")) return 1_000_000;
  if (
    lower.includes("deepseek-chat") ||
    lower.includes("deepseek-reasoner") ||
    lower.includes("deepseek-v3") ||
    lower.includes("deepseek")
  ) {
    return 128_000;
  }
  if (lower.includes("gpt-4o")) return 128_000;
  return 64_000;
}

/** 按 /models 自动探测结果 + 官方模型表推断真实上下文窗口，绝不写死 32k。 */
export function inferContextWindow(modelName: string): number {
  const detected = getDetectedContextWindow(modelName);
  if (detected !== null) return detected;
  return inferBuiltinContextWindow(modelName);
}

/** 有效工作水位：优先保生成质量（默认 24k，不超过模型窗口 70%）；用户手动指定时允许低至 2k（如 4k 测试档）至窗口 90%。 */
export function computeWorkingBudget(contextWindow: number, customBudget?: number): number {
  const safeWindow = Math.max(4_000, Math.floor(contextWindow));
  if (typeof customBudget === "number" && Number.isFinite(customBudget) && customBudget > 0) {
    const cap = Math.max(2_000, Math.floor(safeWindow * 0.9));
    return Math.max(2_000, Math.min(Math.floor(customBudget), cap));
  }
  const cap = Math.max(2_000, Math.floor(safeWindow * 0.7));
  return Math.max(2_000, Math.min(DEFAULT_WORKING_BUDGET, cap));
}

export function resolveContextConfig(modelName: string, settings?: ContextSettings): ResolvedContextConfig {
  const effective = settings ?? loadContextSettings();
  const detected = getDetectedContextWindow(modelName);
  const autoWindow = detected ?? inferBuiltinContextWindow(modelName);
  const hasManualMax =
    typeof effective.maxContextTokens === "number" &&
    Number.isFinite(effective.maxContextTokens) &&
    effective.maxContextTokens >= 4_000;
  const contextWindow = hasManualMax ? Math.floor(effective.maxContextTokens!) : autoWindow;
  const hasManualBudget =
    typeof effective.workingBudgetTokens === "number" &&
    Number.isFinite(effective.workingBudgetTokens) &&
    effective.workingBudgetTokens >= 2_000;
  const workingBudget = computeWorkingBudget(
    contextWindow,
    hasManualBudget ? Math.floor(effective.workingBudgetTokens!) : undefined,
  );
  return {
    contextWindow,
    workingBudget,
    autoWindow,
    windowSource: hasManualMax ? "manual" : detected !== null ? "detected" : "builtin",
    budgetManual: hasManualBudget,
  };
}

/** 中英代码混合 token 估算（未收到服务端 usage 前用于兜底显示）。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk / 1.45 + other / 3.8);
}

export function estimateMessagesTokens(messages: readonly ChatMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += 6;
    if (typeof msg.content === "string") {
      total += estimateTokens(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text") total += estimateTokens(part.text);
        else total += 256;
      }
    }
  }
  return total;
}

export function formatTimeShort(ms: number): string {
  const clamped = Math.max(0, ms);
  const sec = clamped / 1000;
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const remStr = rem < 10 ? `0${rem.toFixed(1)}` : rem.toFixed(1);
  return `${mins}:${remStr}`;
}

/** 失效胶囊防护：过滤掉已在时间轴上被删除的断点/片段胶囊。 */
export function filterValidContextChips(
  chips: readonly ContextChip[],
  currentBreakpoints: readonly Breakpoint[],
  currentSegments: readonly Clip[],
): { valid: ContextChip[]; stale: ContextChip[] } {
  const bpMap = new Map(currentBreakpoints.map((bp) => [bp.id, bp]));
  const segMap = new Map(currentSegments.map((seg) => [seg.id, seg]));
  const valid: ContextChip[] = [];
  const stale: ContextChip[] = [];
  const seen = new Set<string>();

  for (const chip of chips) {
    const key =
      chip.type === "file"
        ? `file:${chip.path}`
        : chip.type === "breakpoint"
          ? `bp:${chip.breakpointId}`
          : `seg:${chip.segmentId}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (chip.type === "file") {
      if (chip.path.trim()) valid.push(chip);
      else stale.push(chip);
      continue;
    }
    if (chip.type === "breakpoint") {
      const live = bpMap.get(chip.breakpointId);
      if (!live) {
        stale.push(chip);
      } else {
        valid.push({
          ...chip,
          timeMs: live.timeMs,
          label: `断点 ${formatTimeShort(live.timeMs)}`,
        });
      }
      continue;
    }
    const live = segMap.get(chip.segmentId);
    if (!live) {
      stale.push(chip);
    } else {
      valid.push({
        ...chip,
        startMs: live.startMs,
        endMs: live.endMs,
        label: `片段 ${formatTimeShort(live.startMs)}–${formatTimeShort(live.endMs)}`,
      });
    }
  }
  return { valid, stale };
}

type SceneRange = {
  scene: ProjectScene;
  index: number;
  startMs: number;
  endMs: number;
};

function computeSceneRanges(scenes: readonly ProjectScene[]): SceneRange[] {
  const out: SceneRange[] = [];
  let cursor = 0;
  for (let i = 0; i < scenes.length; i += 1) {
    const scene = scenes[i]!;
    const dur = Math.max(0, Math.round(scene.durationMs || 0));
    out.push({ scene, index: i, startMs: cursor, endMs: cursor + dur });
    cursor += dur;
  }
  return out;
}

function subtitlesInRange(subtitles: readonly SubtitleLine[] | undefined, startMs: number, endMs: number): SubtitleLine[] {
  if (!subtitles || subtitles.length === 0) return [];
  return subtitles.filter((line) => line.startMs < endMs && line.endMs > startMs);
}

/**
 * 渐进披露工程快照（抗 Context Rot）：
 * - 始终提供极轻的全局工程索引（总时长、各幕标题、时间范围、字幕梗概）
 * - 多幕工程挂了断点/片段胶囊时，只精准注入命中幕的完整代码，其余幕仅保留目录
 * - 大型多幕工程未挂时间胶囊时，只注入全局目录与结构摘要，避免盲目灌入 45KB 无关代码
 */
export function buildProjectSnapshotForContext(
  project: Project,
  validChips: readonly ContextChip[],
): string {
  const lines: string[] = [];
  const totalSec = (Math.max(0, project.durationMs) / 1000).toFixed(1);
  const subs = project.subtitles ?? [];
  const scenes = project.scenes && project.scenes.length > 0 ? project.scenes : null;

  lines.push(`【当前实时工程索引】总时长：${totalSec}s | 字幕：${subs.length} 条`);

  const timeChips = validChips.filter(
    (c): c is BreakpointContextChip | SegmentContextChip => c.type === "breakpoint" || c.type === "segment",
  );

  if (scenes && scenes.length > 1) {
    const ranges = computeSceneRanges(scenes);
    lines.push(`共 ${ranges.length} 幕（多幕工程）：`);
    for (const r of ranges) {
      const sceneSubs = subtitlesInRange(subs, r.startMs, r.endMs);
      const brief = sceneSubs
        .slice(0, 2)
        .map((s) => s.text.trim())
        .filter(Boolean)
        .join(" / ");
      const briefNote = brief ? ` | 字幕：${brief.slice(0, 60)}` : "";
      lines.push(
        `- [${r.scene.id}] 第 ${r.index + 1} 幕「${r.scene.title}」${formatTimeShort(r.startMs)}–${formatTimeShort(r.endMs)}（代码 ${r.scene.code.length} 字符，${sceneSubs.length} 条字幕${briefNote}）`,
      );
    }

    const totalCodeChars = scenes.reduce((sum, s) => sum + s.code.length, 0);
    if (timeChips.length > 0) {
      const targeted = ranges.filter((r) =>
        timeChips.some((chip) => {
          if (chip.type === "breakpoint") {
            return chip.timeMs >= r.startMs && chip.timeMs <= r.endMs;
          }
          return chip.startMs < r.endMs && chip.endMs > r.startMs;
        }),
      );
      // 若断点正好落在总时长末尾之外，兜底命中最后一幕
      const selected = targeted.length > 0 ? targeted : [ranges[ranges.length - 1]!];
      lines.push("");
      lines.push(`【按需加载的命中幕完整代码（共 ${selected.length}/${ranges.length} 幕；其余未命中幕已省略以防干扰）】`);
      for (const r of selected) {
        lines.push(`### 幕 ${r.scene.id}「${r.scene.title}」(${formatTimeShort(r.startMs)}–${formatTimeShort(r.endMs)})`);
        lines.push("```js");
        lines.push(r.scene.code);
        lines.push("```");
      }
    } else if (totalCodeChars <= MULTI_SCENE_FULL_THRESHOLD_CHARS) {
      lines.push("");
      lines.push("【工程各幕完整代码】");
      for (const r of ranges) {
        lines.push(`### 幕 ${r.scene.id}「${r.scene.title}」(${formatTimeShort(r.startMs)}–${formatTimeShort(r.endMs)})`);
        lines.push("```js");
        lines.push(r.scene.code);
        lines.push("```");
      }
    } else {
      lines.push("");
      lines.push(
        `（多幕工程代码共 ${totalCodeChars} 字符，已按渐进披露仅展示全局目录；如需修改特定幕，请先定位目标幕或通过工具按需读取。）`,
      );
    }
    return lines.join("\n");
  }

  // 单幕工程
  if (project.cues.length > 0) {
    lines.push(`时间节点（${project.cues.length} 个）：`);
    for (const cue of project.cues) {
      lines.push(`- ${formatTimeShort(cue.timeMs)} ${cue.title}`);
    }
  }
  const code = scenes?.[0]?.code ?? project.code ?? "";
  if (!code.trim()) {
    lines.push("（当前画布尚无动画代码）");
    return lines.join("\n");
  }
  if (code.length > MULTI_SCENE_FULL_THRESHOLD_CHARS && timeChips.length > 0 && project.cues.length > 1) {
    // 大型单文件工程挂了时间胶囊：按目标时间对应的 cue 关键词抽取局部代码窗口，显著降低无关噪音
    const sortedCues = [...project.cues].sort((a, b) => a.timeMs - b.timeMs);
    const hitCues = sortedCues.filter((cue, idx) => {
      const nextTime = sortedCues[idx + 1]?.timeMs ?? project.durationMs;
      return timeChips.some((chip) =>
        chip.type === "breakpoint"
          ? chip.timeMs >= cue.timeMs && chip.timeMs <= nextTime
          : chip.startMs < nextTime && chip.endMs > cue.timeMs,
      );
    });
    const codeLines = code.split("\n");
    const matchedLineIdx: number[] = [];
    for (const cue of hitCues) {
      const token = cue.title.slice(0, 8);
      if (!token) continue;
      for (let i = 0; i < codeLines.length; i += 1) {
        if (codeLines[i]!.includes(token)) {
          matchedLineIdx.push(i);
          break;
        }
      }
    }
    if (matchedLineIdx.length > 0) {
      const startLine = Math.max(0, Math.min(...matchedLineIdx) - 15);
      const endLine = Math.min(codeLines.length, Math.max(...matchedLineIdx) + 60);
      const excerpt = codeLines.slice(startLine, endLine).join("\n");
      if (excerpt.length < code.length * 0.5) {
        lines.push("");
        lines.push(`【按需加载的局部代码窗口（第 ${startLine + 1}–${endLine} 行，共 ${codeLines.length} 行）】`);
        lines.push("```js");
        lines.push(excerpt);
        lines.push("```");
        return lines.join("\n");
      }
    }
  }
  lines.push("");
  lines.push("【当前最新工程代码】");
  lines.push("```js");
  lines.push(code);
  lines.push("```");
  return lines.join("\n");
}

function formatChipTag(chip: ContextChip): string {
  if (chip.type === "file") return `@${chip.path}`;
  if (chip.type === "breakpoint") return `◆断点 ${formatTimeShort(chip.timeMs)}`;
  return `[片段 ${formatTimeShort(chip.startMs)}–${formatTimeShort(chip.endMs)}]`;
}

function formatHistoricalUserTurn(turn: ChatTurn): string {
  const chipLine =
    turn.chips && turn.chips.length > 0
      ? `[附带上下文: ${turn.chips.map(formatChipTag).join(" | ")}]\n`
      : "";
  return `${chipLine}${turn.text.trim()}`;
}

function formatHistoricalAssistantTurn(turn: ChatTurn): string {
  const summary = (turn.summary || turn.text || "").trim();
  const ver = turn.versionNumber ? `（版本 ${turn.versionNumber}）` : "";
  return `${ver}${summary || "已更新动画"}`;
}

/**
 * 保证 1：严格按「最静态 → 最动态」构建消息数组，保护 Prompt Cache / KV-Cache 前缀稳定性：
 *   1. [system] 固定系统提示 + 已启用 Skills（静态前缀）
 *   2. [system] 固定硬约束 pinnedConstraints（原样明文）+ 早期叙事摘要（仅非空时出现）
 *   3. [user/assistant] 活跃历史轮次（仅追加、不含旧 HTML / 草稿纸报错 / 截帧 / 已撤销轮次）
 *   4. [user] 动态尾部：实时工程快照（渐进披露）+ 本轮展开胶囊 + 当前用户需求
 */
export function buildChatContextMessages(input: BuildChatContextInput): ChatMessage[] {
  const messages: ChatMessage[] = [];

  // 1. 静态前缀
  const staticSystem = input.skillsText?.trim()
    ? `${input.systemPrompt.trim()}\n\n${input.skillsText.trim()}`
    : input.systemPrompt.trim();
  messages.push({ role: "system", content: staticSystem });

  // 2. 固定硬约束 + 压缩摘要（结构化分离，仅在非空时输出）
  const hasConstraints = input.session.pinnedConstraints.length > 0;
  const hasSummary = input.session.summary.trim().length > 0;
  if (hasConstraints || hasSummary) {
    const parts: string[] = [];
    if (hasConstraints) {
      parts.push("【项目固定硬约束（原样保留，严禁违反或弱化）】");
      for (const c of input.session.pinnedConstraints) {
        parts.push(`- ${c}`);
      }
    }
    if (hasSummary) {
      if (parts.length > 0) parts.push("");
      parts.push("【早期对话压缩摘要】");
      parts.push(input.session.summary.trim());
    }
    messages.push({ role: "system", content: parts.join("\n") });
  }

  // 3. 活跃历史对话轮次（跳过已压缩、已撤销、出错与压缩卡片）
  const activeHistory = getActiveHistoryTurns(input.session);
  for (const turn of activeHistory) {
    if (turn.role === "user") {
      messages.push({ role: "user", content: formatHistoricalUserTurn(turn) });
    } else if (turn.role === "assistant") {
      messages.push({ role: "assistant", content: formatHistoricalAssistantTurn(turn) });
    }
  }

  // 4. 动态尾部：实时工程快照 + 本轮有效胶囊 + 当前用户消息
  const { valid: validChips } = filterValidContextChips(
    input.chips ?? [],
    input.project.breakpoints,
    input.project.clips,
  );
  const tailParts: string[] = [];
  tailParts.push(buildProjectSnapshotForContext(input.project, validChips));

  if (validChips.length > 0) {
    tailParts.push("");
    tailParts.push("【本轮附带的上下文胶囊】");
    for (const chip of validChips) {
      if (chip.type === "file") {
        const expanded = input.expandedFiles?.[chip.path];
        if (expanded?.text) {
          tailParts.push(`- 文件 @${chip.path}：\n${expanded.text}`);
        } else if (expanded?.summary) {
          tailParts.push(`- 文件 @${chip.path}：${expanded.summary}`);
        } else if (input.preparedUserMessage && input.preparedUserMessage.includes(chip.path)) {
          tailParts.push(`- 文件 @${chip.path}（正文已随下方本轮任务说明展开，无需重复读取）`);
        } else {
          tailParts.push(`- 文件 @${chip.path}（可在需要时用 read_workspace_file 读取）`);
        }
      } else if (chip.type === "breakpoint") {
        const nearSubs = subtitlesInRange(
          input.project.subtitles,
          Math.max(0, chip.timeMs - 1500),
          chip.timeMs + 1500,
        );
        const subNote = nearSubs.length > 0 ? `，附近字幕：${nearSubs.map((s) => s.text).join(" / ")}` : "";
        tailParts.push(`- 断点 ${formatTimeShort(chip.timeMs)}（${chip.timeMs}ms${subNote}）`);
      } else {
        const segSubs = subtitlesInRange(input.project.subtitles, chip.startMs, chip.endMs);
        const subNote = segSubs.length > 0 ? `，片段字幕：${segSubs.map((s) => s.text).join(" / ")}` : "";
        tailParts.push(
          `- 片段 ${formatTimeShort(chip.startMs)}–${formatTimeShort(chip.endMs)}（${chip.startMs}–${chip.endMs}ms${subNote}）`,
        );
      }
    }
  }

  tailParts.push("");
  const preparedText = input.preparedUserMessage?.trim() ?? "";
  const trimmedPrompt = input.userPrompt.trim();
  if (preparedText) {
    tailParts.push("【本轮任务说明与参考资料】");
    tailParts.push(preparedText);
    if (trimmedPrompt && !preparedText.includes(trimmedPrompt)) {
      tailParts.push("");
      tailParts.push("【本轮用户要求】");
      tailParts.push(trimmedPrompt);
    }
  } else {
    tailParts.push("【本轮用户要求】");
    tailParts.push(trimmedPrompt);
  }
  const tailText = tailParts.join("\n");
  const extraParts = (input.preparedUserParts ?? []).filter((part) => part.type !== "text");
  messages.push({
    role: "user",
    content: extraParts.length > 0 ? [{ type: "text", text: tailText }, ...extraParts] : tailText,
  });

  return messages;
}

/**
 * 只估算下一轮真正会重发的跨轮对话历史 token：
 * pinnedConstraints + 早期压缩摘要 + 活跃历史轮次（用户原话与助手摘要）。
 * 不含系统提示、工程快照、本轮需求，也与单次生成内部工具循环的峰值 lastPromptTokens 无关。
 */
export function estimateChatHistoryTokens(session: ChatSession): number {
  let total = 0;
  const hasConstraints = session.pinnedConstraints.length > 0;
  const hasSummary = session.summary.trim().length > 0;
  if (hasConstraints || hasSummary) {
    const parts: string[] = [];
    if (hasConstraints) {
      parts.push("【项目固定硬约束（原样保留，严禁违反或弱化）】");
      for (const c of session.pinnedConstraints) parts.push(`- ${c}`);
    }
    if (hasSummary) {
      if (parts.length > 0) parts.push("");
      parts.push("【早期对话压缩摘要】");
      parts.push(session.summary.trim());
    }
    total += 6 + estimateTokens(parts.join("\n"));
  }
  for (const turn of getActiveHistoryTurns(session)) {
    if (turn.role === "user") total += 6 + estimateTokens(formatHistoricalUserTurn(turn));
    else if (turn.role === "assistant") total += 6 + estimateTokens(formatHistoricalAssistantTurn(turn));
  }
  return total;
}

/** 活跃的完整「用户 + 助手」对话轮对数。 */
export function countActiveTurnPairs(session: ChatSession): number {
  const active = getActiveHistoryTurns(session);
  let pairs = 0;
  for (let i = 0; i + 1 < active.length; i += 1) {
    if (active[i]!.role === "user" && active[i + 1]!.role === "assistant") {
      pairs += 1;
      i += 1;
    }
  }
  return pairs;
}

/** 取出 summaryUntilTurnId 之后、且未被撤销/报错的活跃对话轮次。 */
export function getActiveHistoryTurns(session: ChatSession): ChatTurn[] {
  let startIdx = 0;
  if (session.summaryUntilTurnId) {
    const idx = session.turns.findIndex((t) => t.id === session.summaryUntilTurnId);
    if (idx >= 0) startIdx = idx + 1;
  }
  const out: ChatTurn[] = [];
  for (let i = startIdx; i < session.turns.length; i += 1) {
    const turn = session.turns[i]!;
    if (turn.role === "compaction") continue;
    if (turn.status === "reverted" || turn.status === "error") continue;
    out.push(turn);
  }
  return out;
}

/**
 * 提取明确数值/色值/安全区/硬规则约束（原样保留，禁止压缩时被改写丢失）。
 */
export function extractHardConstraints(text: string): string[] {
  if (!text || !text.trim()) return [];
  const clauses = text
    .split(/[。；;！!\n，,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 4 && s.length <= 80);

  const constraintPattern =
    /(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?\s*(?:px|pt|rem|em|ms|fps|%|秒)|rgba?\(|字号|字体|安全区|留白|配色|主色|底色|背景色|不要|禁止|严禁|必须|务必|保持|始终|别挡|不挡)/i;

  const out: string[] = [];
  const seen = new Set<string>();
  for (const clause of clauses) {
    if (!constraintPattern.test(clause)) continue;
    const norm = clause.replace(/\s+/g, " ");
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function mergeConstraints(existing: readonly string[], incoming: readonly string[]): string[] {
  const out: string[] = [...existing];
  const seen = new Set(existing.map((c) => c.trim()));
  for (const item of incoming) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function buildLocalIncrementalSummary(previousSummary: string, turns: readonly ChatTurn[]): string {
  const lines: string[] = [];
  if (previousSummary.trim()) {
    lines.push(previousSummary.trim());
  }
  for (const turn of turns) {
    if (turn.role === "user") {
      const chips = turn.chips && turn.chips.length > 0 ? `[${turn.chips.map(formatChipTag).join(", ")}] ` : "";
      lines.push(`- 用户：${chips}${turn.text.trim().slice(0, 100)}`);
    } else if (turn.role === "assistant") {
      const sum = (turn.summary || turn.text || "").trim().slice(0, 120);
      if (sum) lines.push(`  → 改动：${sum}`);
    }
  }
  return lines.join("\n");
}

/**
 * 保证 3：两级压缩（结构化硬约束原样保留 + 早期轮次增量摘要 + 保留最近 keepRecentTurns 轮原文）。
 */
export async function compactChatSession(
  session: ChatSession,
  options: CompactOptions = {},
): Promise<CompactResult> {
  const keepRecentTurns = Math.max(1, Math.floor(options.keepRecentTurns ?? 2));
  const active = getActiveHistoryTurns(session);

  // 将活跃轮次按「用户 + 助手」配对分组
  const pairs: ChatTurn[][] = [];
  let i = 0;
  while (i < active.length) {
    const cur = active[i]!;
    if (cur.role === "user" && active[i + 1]?.role === "assistant") {
      pairs.push([cur, active[i + 1]!]);
      i += 2;
    } else {
      pairs.push([cur]);
      i += 1;
    }
  }

  if (pairs.length <= keepRecentTurns) {
    return { session, compacted: false, compactedCount: 0 };
  }

  const pairsToCompact = pairs.slice(0, pairs.length - keepRecentTurns);
  const turnsToCompact = pairsToCompact.flat();
  const lastCompacted = turnsToCompact[turnsToCompact.length - 1]!;

  // 1. 提取并原样合并硬约束
  const extracted: string[] = [];
  for (const turn of turnsToCompact) {
    if (turn.role === "user") {
      extracted.push(...extractHardConstraints(turn.text));
    }
  }
  const nextConstraints = mergeConstraints(session.pinnedConstraints, extracted);

  // 2. 增量生成叙事摘要（支持 LLM 回调，失败或离线自动回退到本地确定性摘要）
  let nextSummary = "";
  if (options.summarizer) {
    try {
      const llmSummary = await options.summarizer({
        previousSummary: session.summary,
        pinnedConstraints: nextConstraints,
        turnsToCompact,
      });
      if (llmSummary && llmSummary.trim()) nextSummary = llmSummary.trim();
    } catch {
      // 回退到确定性压缩
    }
  }
  if (!nextSummary) {
    nextSummary = buildLocalIncrementalSummary(session.summary, turnsToCompact);
  }

  const compactionTurn: ChatTurn = {
    id: makeId("compact"),
    role: "compaction",
    text: `已压缩前 ${pairsToCompact.length} 轮对话`,
    compactedCount: pairsToCompact.length,
    compactedSummary: nextSummary,
    compactedConstraints: [...nextConstraints],
    createdAt: Date.now(),
  };

  // 将压缩卡片插入到被压缩的最后一轮之后（即保留轮次之前）
  const nextTurns = [...session.turns];
  const insertAt = nextTurns.findIndex((t) => t.id === lastCompacted.id);
  if (insertAt >= 0) {
    nextTurns.splice(insertAt + 1, 0, compactionTurn);
  } else {
    nextTurns.push(compactionTurn);
  }

  const nextSession: ChatSession = {
    ...session,
    turns: nextTurns,
    summary: nextSummary,
    summaryUntilTurnId: lastCompacted.id,
    pinnedConstraints: nextConstraints,
  };

  return {
    session: nextSession,
    compacted: true,
    compactedCount: pairsToCompact.length,
    compactionTurn,
  };
}

/**
 * 保证 5（草稿纸隔离）：仅把本轮干净的用户需求 + 最终生效摘要写入主对话流，
 * 绝不写入中间截帧、报错或工具调用草稿纸。
 */
export function recordCompletedTurn(
  session: ChatSession,
  input: {
    userText: string;
    chips?: ContextChip[];
    assistantSummary: string;
    versionId: string;
    mode: "create" | "revise" | "revise-clip";
    durationMs?: number;
    subtitleCount?: number;
  },
): ChatSession {
  const existingVersions = session.turns.filter((t) => t.role === "assistant" && typeof t.versionNumber === "number");
  const nextVersionNumber = existingVersions.length + 1;
  const now = Date.now();
  const cleanChips = input.chips?.map((c) => ({ ...c }));
  const extracted = extractHardConstraints(input.userText);
  const pinnedConstraints = mergeConstraints(session.pinnedConstraints, extracted);

  const userTurn: ChatTurn = {
    id: makeId("u"),
    role: "user",
    text: input.userText.trim(),
    ...(cleanChips && cleanChips.length > 0 ? { chips: cleanChips } : {}),
    status: "applied",
    createdAt: now,
  };
  const assistantTurn: ChatTurn = {
    id: makeId("a"),
    role: "assistant",
    text: input.assistantSummary.trim(),
    summary: input.assistantSummary.trim(),
    versionId: input.versionId,
    versionNumber: nextVersionNumber,
    mode: input.mode,
    ...(typeof input.durationMs === "number" ? { durationMs: input.durationMs } : {}),
    ...(typeof input.subtitleCount === "number" ? { subtitleCount: input.subtitleCount } : {}),
    status: "applied",
    createdAt: now + 1,
  };

  return {
    ...session,
    turns: [...session.turns, userTurn, assistantTurn],
    pinnedConstraints,
  };
}

/**
 * 保证 5（Undo / Redo 分支剪枝）：
 * 回退到 activeVersionId 时，将之后的轮次标为 reverted（UI 置灰、发给模型时彻底剪掉）；
 * 若用户重做回到更高版本，则对应轮次自动恢复为 applied。
 */
export function syncTurnsWithActiveVersion(session: ChatSession, activeVersionId: string | null): ChatSession {
  if (!activeVersionId) return session;
  const targetIdx = session.turns.findIndex((t) => t.role === "assistant" && t.versionId === activeVersionId);
  if (targetIdx < 0) return session;

  const nextTurns = session.turns.map((turn, idx) => {
    if (turn.role === "compaction" || turn.status === "error") return turn;
    if (idx > targetIdx) {
      return turn.status === "reverted" ? turn : { ...turn, status: "reverted" as const };
    }
    return turn.status === "reverted" ? { ...turn, status: "applied" as const } : turn;
  });

  return { ...session, turns: nextTurns };
}

/**
 * 保证 4：用真实 API 返回的 usage.prompt_tokens 与 cached_tokens 校准上下文水位。
 */
export function calibrateChatUsage(
  session: ChatSession,
  runUsage: RunUsage | null,
  modelName: string,
  fallbackEstimatedPromptTokens = 0,
  settings?: ContextSettings,
): ChatSession {
  const resolved = resolveContextConfig(modelName, settings);
  const contextWindow = resolved.contextWindow;
  const workingBudget = resolved.workingBudget;
  if (runUsage && runUsage.usageCalls > 0) {
    const promptTokens =
      typeof runUsage.lastPromptTokens === "number" && runUsage.lastPromptTokens > 0
        ? runUsage.lastPromptTokens
        : runUsage.promptTokens;
    const cachedTokens =
      typeof runUsage.lastCachedTokens === "number" ? runUsage.lastCachedTokens : runUsage.cachedTokens;
    return {
      ...session,
      lastUsage: {
        promptTokens,
        lastRunPromptTokens: promptTokens,
        historyTokens: estimateChatHistoryTokens(session),
        cachedTokens,
        completionTokens: runUsage.completionTokens,
        contextWindow,
        workingBudget,
        estimated: false,
      },
    };
  }
  return {
    ...session,
    lastUsage: {
      promptTokens: Math.max(0, Math.round(fallbackEstimatedPromptTokens)),
      lastRunPromptTokens: Math.max(0, Math.round(fallbackEstimatedPromptTokens)),
      historyTokens: estimateChatHistoryTokens(session),
      cachedTokens: 0,
      completionTokens: 0,
      contextWindow,
      workingBudget,
      estimated: true,
    },
  };
}

/**
 * 对话自动压缩条件：至少 3 对活跃完整对话（保留最近 2 对原文后仍有更早轮次可折叠），
 * 且跨轮对话历史本身超过自动压缩阈值，或活跃轮对 ≥ 8。
 * 绝不因为单次生成内部工具循环的峰值 promptTokens（如 87.3k）而触发。
 */
export function shouldAutoCompact(session: ChatSession, config?: { workingBudget?: number }): boolean {
  const pairs = countActiveTurnPairs(session);
  if (pairs < 3) return false;
  const budget =
    typeof config?.workingBudget === "number" && Number.isFinite(config.workingBudget) && config.workingBudget > 0
      ? config.workingBudget
      : session.lastUsage?.workingBudget ?? DEFAULT_WORKING_BUDGET;
  return estimateChatHistoryTokens(session) > budget || pairs >= 8;
}

export function parseChatSession(raw: string | null | undefined, defaultContextWindow = 64_000): ChatSession {
  if (!raw || !raw.trim()) return createEmptyChatSession(defaultContextWindow);
  try {
    const parsed = JSON.parse(raw) as Partial<ChatSession>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.turns)) {
      return createEmptyChatSession(defaultContextWindow);
    }
    return {
      id: typeof parsed.id === "string" && parsed.id ? parsed.id : makeId("chat"),
      turns: parsed.turns,
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      summaryUntilTurnId: typeof parsed.summaryUntilTurnId === "string" ? parsed.summaryUntilTurnId : null,
      pinnedConstraints: Array.isArray(parsed.pinnedConstraints)
        ? parsed.pinnedConstraints.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
        : [],
      ...(parsed.lastUsage ? { lastUsage: parsed.lastUsage } : {}),
    };
  } catch {
    return createEmptyChatSession(defaultContextWindow);
  }
}
