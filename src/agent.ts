import {
  MAX_CAPTURE_FRAMES,
  MAX_TOOL_ROUNDS,
  type ChatMessage,
  type ContentPart,
  type ToolCall,
  type TurnResult,
} from "./agent-protocol";
import {
  interpret,
  MAX_HARNESS_STEPS,
  openingMessages,
  summarizeFailure,
  type HarnessResult,
} from "./harness";
import type { SkillText } from "./skills";
import type { GenerateRequest } from "./types";

export type TurnRequest = {
  messages: ChatMessage[];
  tools: boolean;
};

export type TurnComplete = (request: TurnRequest) => Promise<TurnResult>;

export type CapturedFrame = { timeMs: number; png?: string; error?: string };

export type AgentTools = {
  captureFrames: (timesMs: number[]) => Promise<CapturedFrame[]>;
  previewErrors: () => string[];
  durationMs: () => number;
};

export type ProcessRound = {
  step: number;
  thinking: string;
  output: string;
  problem: string;
  notes: string[];
};

export type ProcessSink = {
  note: (text: string) => void;
  round: (round: ProcessRound) => void;
};

function observation(problem: string): string {
  return "校验没有通过，代码没有写入。请对照最初给出的当前代码重新输出，不要解释。按问题里的具体数字改（可用 SEARCH/REPLACE）。\n\n问题：" + problem;
}

function outputSummary(reply: TurnResult): string {
  if (reply.toolCalls.length > 0) {
    return "调用工具：" + reply.toolCalls.map((call) => call.name + "(" + call.arguments.slice(0, 120) + ")").join("、");
  }
  const text = reply.content.trim();
  if (!text) return "（没有输出正文）";
  return text.length > 600 ? text.slice(0, 600) + "…" : text;
}

function readTimes(args: string, durationMs: number): number[] {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(args || "{}");
  } catch {
    parsed = null;
  }
  const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  const raw = Array.isArray(record.timesMs) ? record.timesMs : Array.isArray(parsed) ? parsed : [record.timeMs];
  const times: number[] = [];
  for (const item of raw) {
    const value = typeof item === "string" ? Number(item) : item;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    times.push(Math.round(Math.max(0, Math.min(durationMs, value))));
    if (times.length >= MAX_CAPTURE_FRAMES) break;
  }
  return times;
}

async function runTool(
  call: ToolCall,
  tools: AgentTools,
  imagesAllowed: boolean,
): Promise<{ text: string; images: { timeMs: number; png: string }[] }> {
  if (call.name === "get_preview_errors") {
    const errors = tools.previewErrors();
    return { text: errors.length ? "预览运行错误：\n" + errors.join("\n") : "预览没有报错。", images: [] };
  }
  if (call.name === "capture_frames") {
    const times = readTimes(call.arguments, tools.durationMs());
    if (times.length === 0) return { text: "没有给出有效的 timesMs（毫秒）。", images: [] };
    const frames = await tools.captureFrames(times);
    const images = imagesAllowed
      ? frames.filter((frame) => frame.png).map((frame) => ({ timeMs: frame.timeMs, png: frame.png as string }))
      : [];
    const lines = frames.map((frame) =>
      frame.png
        ? imagesAllowed
          ? frame.timeMs + "ms：已截图"
          : frame.timeMs + "ms：截到了图，但当前模型不能看图，图片没有发送"
        : frame.timeMs + "ms：截图失败" + (frame.error ? "（" + frame.error + "）" : ""),
    );
    return { text: lines.join("\n"), images };
  }
  return { text: "没有这个工具：" + call.name, images: [] };
}

function assistantMessage(reply: TurnResult): ChatMessage {
  const message: ChatMessage = {
    role: "assistant",
    content: reply.content || (reply.toolCalls.length ? null : ""),
  };
  if (reply.reasoning) message.reasoning_content = reply.reasoning;
  if (reply.toolCalls.length) {
    message.tool_calls = reply.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  return message;
}

export async function runAgent(
  input: GenerateRequest,
  complete: TurnComplete,
  skills: readonly SkillText[],
  tools: AgentTools,
  sink: ProcessSink,
  opening?: ChatMessage[],
): Promise<HarnessResult> {
  const messages: ChatMessage[] = opening ? opening.map((message) => ({ ...message })) : openingMessages(input, skills);
  let toolsEnabled = true;
  let imagesAllowed = true;
  let toolRounds = 0;
  let lastProblem = "仍未通过校验";
  for (let step = 1; step <= MAX_HARNESS_STEPS; step += 1) {
    let raw = "";
    let thinking = "";
    for (;;) {
      const reply = await complete({ messages: messages.map((message) => ({ ...message })), tools: toolsEnabled });
      for (const note of reply.notes) sink.note(note);
      if (reply.toolsDisabled) toolsEnabled = false;
      if (reply.imagesDisabled) imagesAllowed = false;
      if (reply.toolCalls.length > 0 && toolsEnabled) {
        sink.round({ step, thinking: reply.reasoning, output: outputSummary(reply), problem: "", notes: [] });
        messages.push(assistantMessage(reply));
        for (const call of reply.toolCalls) {
          toolRounds += 1;
          if (toolRounds > MAX_TOOL_ROUNDS) {
            messages.push({ role: "tool", tool_call_id: call.id, content: "工具调用次数已达上限，请直接输出代码。" });
            continue;
          }
          const result = await runTool(call, tools, imagesAllowed);
          const parts: ContentPart[] = [{ type: "text", text: result.text }];
          for (const image of result.images) parts.push({ type: "image_url", image_url: { url: image.png } });
          messages.push({ role: "tool", tool_call_id: call.id, content: parts.length > 1 ? parts : result.text });
          sink.note("执行 " + call.name + "：" + result.text.replace(/\n/g, "；"));
        }
        if (toolRounds > MAX_TOOL_ROUNDS) {
          toolsEnabled = false;
          sink.note("工具调用已达 " + MAX_TOOL_ROUNDS + " 次上限，后续不再提供工具。");
        }
        continue;
      }
      raw = reply.content;
      thinking = reply.reasoning;
      break;
    }
    const outcome = interpret(input, raw);
    if (outcome.ok) {
      sink.round({ step, thinking, output: raw.trim() ? (raw.length > 600 ? raw.slice(0, 600) + "…" : raw) : "（没有输出正文）", problem: "", notes: ["校验通过"] });
      return {
        ok: true,
        code: outcome.code,
        cues: outcome.cues,
        steps: step,
        mode: input.mode,
        durationMs: outcome.durationMs,
      };
    }
    lastProblem = outcome.problem;
    sink.round({ step, thinking, output: raw.trim() ? (raw.length > 600 ? raw.slice(0, 600) + "…" : raw) : "（没有输出正文）", problem: outcome.problem, notes: [] });
    messages.push({ role: "assistant", content: raw });
    messages.push({ role: "user", content: observation(outcome.problem) });
  }
  return {
    ok: false,
    message: summarizeFailure(lastProblem, MAX_HARNESS_STEPS),
    steps: MAX_HARNESS_STEPS,
    mode: input.mode,
  };
}
