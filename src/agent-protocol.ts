// 模型一轮回复与对话消息的公共形状。浏览器插件与前端 agent 循环共用。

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
};

export const MAX_TOOL_ROUNDS = 6;
export const MAX_CAPTURE_FRAMES = 4;

export const AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "capture_frames",
      description:
        "截取当前成片在指定时刻的画面，返回截图。用来检查叠字、残影、黑屏、元素位置等问题。一次最多 4 个时刻。当前还没有成片代码时截到的是空画面。",
      parameters: {
        type: "object",
        properties: {
          timesMs: {
            type: "array",
            items: { type: "number" },
            description: "要截图的时刻，单位毫秒，最多 4 个",
          },
        },
        required: ["timesMs"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_preview_errors",
      description: "读取当前成片在预览里运行时报出的错误。没有错误时返回空。",
      parameters: { type: "object", properties: {} },
    },
  },
] as const;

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
