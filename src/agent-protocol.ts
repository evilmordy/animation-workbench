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

export const MAX_TOOL_ROUNDS = 14;
export const MAX_CAPTURE_FRAMES = 4;
export const MAX_INSPECT_TIMES = 6;

export const AGENT_TOOLS = [
  {
    type: "function",
    function: {
      name: "plan_storyboard",
      description:
        "新建整片写代码前先提交结构化分镜计划（总时长、配色方案、960×540 功能分区、各幕时间表、退场清理清单与抽查时刻）。每幕 visual 须包含主图示/画面的推进变化，避免仅换文字而主图长期静止。宿主会免费硬校验幕数、连续性、分区重叠与板面代谢，通过后返回 recommendedCheckTimesMs。",
      parameters: {
        type: "object",
        properties: {
          totalDurationMs: { type: "number", description: "整片总时长（毫秒）" },
          palette: {
            type: "object",
            properties: {
              background: { type: "string", description: "舞台底色（拒绝纯黑 #000/#000000/black）" },
              primary: { type: "string", description: "主色（文字或核心图形）" },
              secondary: { type: "string", description: "辅助色（可选）" },
              accent: { type: "string", description: "强调色（可选）" },
            },
            required: ["background", "primary"],
          },
          zones: {
            type: "array",
            description: "960×540 舞台上的主要功能分区（至少 2 个，互不明显重叠）",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                label: { type: "string" },
                x: { type: "number" },
                y: { type: "number" },
                width: { type: "number" },
                height: { type: "number" },
              },
              required: ["id", "label", "x", "y", "width", "height"],
            },
          },
          scenes: {
            type: "array",
            description: "2–10 幕分镜，时间连续铺满整片；第 2 幕起必须声明 exitElements 说明退场/替换的旧元素",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                title: { type: "string" },
                startMs: { type: "number" },
                endMs: { type: "number" },
                concept: { type: "string" },
                visual: { type: "string" },
                exitElements: { type: "array", items: { type: "string" } },
                checkTimesMs: { type: "array", items: { type: "number" } },
              },
              required: ["id", "title", "startMs", "endMs", "concept", "visual", "exitElements", "checkTimesMs"],
            },
          },
        },
        required: ["totalDurationMs", "palette", "zones", "scenes"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_draft",
      description:
        "把草稿代码（或基于当前代码/最新草稿的 SEARCH/REPLACE 补丁）放进隔离环境试跑，并运行语法、禁库与时间轴覆盖校验；绝不覆盖用户当前成片。Auto 模式下未传 durationMs 会自动沿用分镜或上一版草稿时长。试跑通过后会自动暂存为 draft 并附带关键时刻的 layoutCheck 摘要（越界、叠字、空白帧、零尺寸 SVG 与静止段检测），layoutCheck 为 0 问题时无需再单独调 inspect_layout。",
      parameters: {
        type: "object",
        properties: {
          code: {
            type: "string",
            description: "完整函数体 JS 代码（新建整片或整体重写时提供）",
          },
          patch: {
            type: "string",
            description: "SEARCH/REPLACE 局部补丁文本（修改已有代码或最新草稿时提供）",
          },
          durationMs: {
            type: "number",
            description: "草稿总时长（毫秒），自定时长新建时建议提供",
          },
          cues: {
            type: "array",
            items: {
              type: "object",
              properties: {
                timeMs: { type: "number" },
                title: { type: "string" },
              },
              required: ["timeMs", "title"],
            },
            description: "可选参考分割列表，用于一并检查时间轴与分割覆盖",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "inspect_layout",
      description:
        "在 960×540 隔离舞台中跳到指定时刻，量化测量可见 DOM/SVG 的边界框与跨帧变化，返回是否空白舞台、越界元素、可见文本/块重叠、零尺寸 SVG 及 stagnantPairs（画面或主图示长时间静止段）。纯 JSON 返回，一次最多 6 个时刻。",
      parameters: {
        type: "object",
        properties: {
          timesMs: {
            type: "array",
            items: { type: "number" },
            description: "要检查的时刻，单位毫秒，最多 6 个",
          },
          target: {
            type: "string",
            enum: ["current", "draft"],
            description: "检查对象：current 表示用户当前成片，draft 表示最近一次 run_draft 暂存的草稿。省略时若已有 draft 则默认 draft，否则为 current。",
          },
        },
        required: ["timesMs"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "capture_frames",
      description:
        "截取指定时刻的舞台画面，返回 PNG 截图。支持截取修改前的当前成片（current）或 run_draft 暂存的新草稿（draft）。一次最多 4 个时刻；建议一次传 3–4 个关键时刻即可，不要拆成多次零散截帧。",
      parameters: {
        type: "object",
        properties: {
          timesMs: {
            type: "array",
            items: { type: "number" },
            description: "要截图的时刻，单位毫秒，最多 4 个",
          },
          target: {
            type: "string",
            enum: ["current", "draft"],
            description: "截图对象：current 表示用户当前成片，draft 表示最近一次 run_draft 暂存的草稿。省略时若已有 draft 则默认 draft，否则为 current。",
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
  {
    type: "function",
    function: {
      name: "list_skills",
      description: "列出可用的画法/风格 Skill（名称、slug、简介），便于按需查阅，不必靠猜。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "read_skill",
      description: "按 slug 读取指定画法/风格 Skill 的完整正文规范。",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "list_skills 返回的 skill slug",
          },
        },
        required: ["slug"],
      },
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
