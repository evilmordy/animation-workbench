import agentTools from "../shared/agent-tools.json";
import webTools from "../shared/web-tools.json";
// 模型一轮回复、工具定义与隔离检查结果的公共类型。浏览器插件与前端 agent 循环共用。

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export type ToolCall = {
  id: string;
  name: string;
  arguments: string;
};

export type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  reasoning_content?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

export type ModelReply = {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
};

export type TurnResult = ModelReply & {
  notes: string[];
  toolsDisabled: boolean;
  imagesDisabled: boolean;
  /** 上游响应的 usage 原样透传，由 usage.ts 解析。 */
  usage?: unknown;
};

export type CapturedFrame = { timeMs: number; png?: string; error?: string };

export type DraftTrialResult = {
  ok: boolean;
  runtimeErrors: string[];
};

export type LayoutOverflow = {
  element: string;
  text: string;
  grid?: string;
  outPx: { left: number; top: number; right: number; bottom: number };
  rect: { left: number; top: number; width: number; height: number };
};

export type LayoutOverlap = {
  a: { element: string; text: string; grid?: string };
  b: { element: string; text: string; grid?: string };
  overlapWidth: number;
  overlapHeight: number;
  overlapArea: number;
};

export type LayoutZeroSvg = {
  element: string;
  width: number;
  height: number;
};

export type LayoutStagnantPair = {
  fromMs: number;
  toMs: number;
  kind: "scene" | "graphics";
  note: string;
};

export type LayoutFrameReport = {
  timeMs: number;
  emptyStage: boolean;
  visibleCount: number;
  coverageRatio?: number;
  graphicCount?: number;
  graphicHash?: string;
  sceneHash?: string;
  overflows: LayoutOverflow[];
  overlaps: LayoutOverlap[];
  zeroSizeSvgs: LayoutZeroSvg[];
  error?: string;
};

/** 宽松的工具调用安全上限，只防极端异常；正常推进不会被掐断。 */
export const MAX_TOOL_ROUNDS = 60;
/** 多幕长片模式下每幕分配的工具调用预算。 */
export const MAX_TOOL_ROUNDS_PER_SCENE = 20;

export function toolRoundsCapForScenes(sceneCount: number): number {
  if (sceneCount <= 1) return MAX_TOOL_ROUNDS;
  return Math.min(600, Math.max(MAX_TOOL_ROUNDS, sceneCount * MAX_TOOL_ROUNDS_PER_SCENE + 10));
}
/** 连续多少次 run_draft 没有减少问题数，视为无进展并进入收尾模式。 */
export const STALL_RUN_DRAFTS = 4;
export const MAX_CAPTURE_FRAMES = 4;
export const MAX_INSPECT_TIMES = 6;

export const AGENT_TOOLS = agentTools;
/** 联网工具：只在用户允许联网、且不在收尾模式时随 AGENT_TOOLS 一起提供给模型。 */
export const WEB_TOOLS = webTools;
/** 单次生成里 web_search + fetch_url 的调用上限，防止模型一直搜索而不写动画。 */
export const MAX_WEB_TOOL_CALLS = 6;

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    })
    .join("\n");
}

function reasoningOf(message: Record<string, unknown>): string {
  for (const key of ["reasoning_content", "reasoning"]) {
    const value = message[key];
    if (typeof value === "string" && value.trim()) return value;
    if (value && typeof value === "object" && typeof (value as { content?: unknown }).content === "string") {
      const text = (value as { content: string }).content;
      if (text.trim()) return text;
    }
  }
  return "";
}

/** 解析 chat/completions 回复。正文为空不算错误：可能是工具调用，也可能只有思考。 */
export function readModelReply(payload: unknown): ModelReply {
  const choices = payload && typeof payload === "object" ? (payload as { choices?: unknown }).choices : null;
  const first = Array.isArray(choices) ? choices[0] : null;
  const message = first && typeof first === "object" ? (first as { message?: unknown }).message : null;
  if (!message || typeof message !== "object") {
    return { content: "", reasoning: "", toolCalls: [] };
  }
  const record = message as Record<string, unknown>;
  const toolCalls: ToolCall[] = [];
  if (Array.isArray(record.tool_calls)) {
    record.tool_calls.forEach((item, index) => {
      if (!item || typeof item !== "object") return;
      const call = item as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
      const name = typeof call.function?.name === "string" ? call.function.name : "";
      if (!name) return;
      const args = call.function?.arguments;
      toolCalls.push({
        id: typeof call.id === "string" && call.id ? call.id : "call_" + index,
        name,
        arguments: typeof args === "string" ? args : args && typeof args === "object" ? JSON.stringify(args) : "",
      });
    });
  }
  return {
    content: contentText(record.content).trim(),
    reasoning: reasoningOf(record).trim(),
    toolCalls,
  };
}

export function hasImageParts(messages: readonly ChatMessage[]): boolean {
  return messages.some(
    (message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image_url"),
  );
}

export function hasToolImageParts(messages: readonly ChatMessage[]): boolean {
  return messages.some(
    (message) =>
      message.role === "tool" &&
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === "image_url"),
  );
}

/** 把 tool 消息里的图片挪到紧随其后的 user 消息里。 */
export function moveToolImagesToUser(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role !== "tool" || !Array.isArray(message.content)) {
      out.push(message);
      continue;
    }
    const images = message.content.filter((part) => part.type === "image_url");
    if (images.length === 0) {
      out.push(message);
      continue;
    }
    const text = contentText(message.content);
    out.push({ ...message, content: text });
    out.push({ role: "user", content: [{ type: "text", text: "以上工具返回的截图：" }, ...images] });
  }
  return out;
}

export function stripImages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const text = contentText(message.content);
    return { ...message, content: text || "（截图已省略）" };
  });
}

export function stripReasoning(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    if (message.reasoning_content === undefined) return message;
    const { reasoning_content: _drop, ...rest } = message;
    return rest;
  });
}

export function hasReasoning(messages: readonly ChatMessage[]): boolean {
  return messages.some((message) => typeof message.reasoning_content === "string");
}


