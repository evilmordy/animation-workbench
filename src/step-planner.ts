// Route C: 无工具两阶段步骤规划（Stage 1 Tool-Free Derivation / Algorithm Step Planner）。
// 阶段一不带 tools 调用模型，只输出紧凑的推导/状态步骤表；其 reasoning_content 绝不进入阶段二上下文。

import type { ChatMessage, ContentPart, TurnResult } from "./agent-protocol";
import type { GenerateRequest } from "./types";

const DERIVATION_PROMPT_RE =
  /推导|证明|公式|方程|求导|微积分|积分|参考系|旋转系|矢量|向量|矩阵|科氏|加速度|定理|定律|算法|排序|动态规划|状态转移|二叉树|链表|图论|最短路|(?:dp|bfs|dfs|dijkstra|a*|derivation|proof|theorem|algorithm|ode|pde)/i;

const STEP_PLANNER_SYSTEM = [
  "你是数理推导与算法教学分步规划师。",
  "只输出一份紧凑的 Markdown 步骤表（不要写 HTML/JS 代码，不要客套话），严格锁定数学/算法正确性与逐步节奏。",
  "格式：",
  "| 步骤 | 原式/状态 → 变形理由 → 结果式/新状态 | 同步几何/图形动作（含同色项） | 停留(ms) |",
  "|---|---|---|---|",
  "要求：",
  "1. 展开所有关键中间步骤，不跳步、不把最终结论直接摆出来。",
  "2. 每步只引入一个变化，标注需要保留并平滑移位的共有项与新增高亮项。",
  "3. 遵守用户给出的符号约定与总时长预算（若未指定时长，按步骤给出合理停留毫秒数，一般每步 1200–2800ms）。",
  "4. 最多 12 行，总字数精炼。",
].join("\n");

export function shouldRunStepPlanner(input: GenerateRequest): boolean {
  if (input.mode !== "create") return false;
  const prompt = (input.prompt ?? "").trim();
  if (!prompt) return false;
  if (DERIVATION_PROMPT_RE.test(prompt)) return true;
  const skills = Array.isArray(input.skills) ? input.skills : [];
  const hasDerivationSkill = skills.includes("blackboard-derivation");
  return hasDerivationSkill && prompt.length >= 12;
}

export function buildStepPlannerMessages(input: GenerateRequest, preparedUserText?: string): ChatMessage[] {
  const parts: string[] = [];
  if (input.mode === "create") {
    if (input.durationAuto) {
      parts.push("目标时长：由内容节奏自定（2000–180000ms）。");
    } else if (typeof input.durationMs === "number" && input.durationMs > 0) {
      parts.push(`目标总时长：${Math.round(input.durationMs)}ms。`);
    }
  }
  const sourceText = preparedUserText?.trim() ? preparedUserText.trim() : input.prompt.trim();
  // 截取参考资料与要求，避免阶段一输入过长
  parts.push(sourceText.length > 6000 ? sourceText.slice(0, 6000) + "\n…（已截断）" : sourceText);
  return [
    { role: "system", content: STEP_PLANNER_SYSTEM },
    { role: "user", content: parts.join("\n\n") },
  ];
}

export function parseStepPlanTable(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^\s*```(?:markdown|md)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  if (cleaned.length < 40) return null;
  return cleaned.length > 3500 ? cleaned.slice(0, 3500) + "\n…" : cleaned;
}

/**
 * 将阶段一的步骤表注入阶段二 opening 的最后一条 user 消息中。
 * 保持 system 前缀字节不变（保护 KV-Cache），且绝不携带任何 reasoning_content。
 */
export function injectStepPlanIntoOpening(opening: ChatMessage[], stepTable: string): ChatMessage[] {
  const table = stepTable.trim();
  if (!table) return opening;
  const block =
    "\n\n【阶段一已锁定的推导/状态步骤表（请按此顺序与节奏生成动画：保留推导链、旧行降对比、使用 window.AWB 做项级变形与图式同步）】\n" +
    table;
  const next = opening.map((m) => ({ ...m }));
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const msg = next[i]!;
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") {
      next[i] = { ...msg, content: msg.content + block };
    } else if (Array.isArray(msg.content)) {
      const parts: ContentPart[] = [...msg.content, { type: "text", text: block }];
      next[i] = { ...msg, content: parts };
    }
    return next;
  }
  next.push({ role: "user", content: block.trim() });
  return next;
}

export type Stage1Caller = (request: {
  messages: ChatMessage[];
  tools: false;
  webTools: false;
}) => Promise<TurnResult>;

export async function runStage1StepPlanner(
  input: GenerateRequest,
  opening: ChatMessage[],
  callModel: Stage1Caller,
  preparedUserText?: string,
  onNote?: (note: string) => void,
): Promise<{ opening: ChatMessage[]; planned: boolean; stepTable: string | null }> {
  if (!shouldRunStepPlanner(input)) {
    return { opening, planned: false, stepTable: null };
  }
  const plannerMessages = buildStepPlannerMessages(input, preparedUserText);
  try {
    onNote?.("阶段一（无工具）：正在规划步步推导/状态表…");
    const reply = await callModel({
      messages: plannerMessages,
      tools: false,
      webTools: false,
    });
    // 刻意丢弃 reply.reasoning，确保阶段一思考内容绝不进入阶段二上下文
    const table = parseStepPlanTable(reply.content);
    if (!table) {
      onNote?.("阶段一步骤表为空，直接进入阶段二生成。");
      return { opening, planned: false, stepTable: null };
    }
    onNote?.(`阶段一完成：已锁定步骤表（${table.split("\n").length} 行），进入阶段二编写动画。`);
    return {
      opening: injectStepPlanIntoOpening(opening, table),
      planned: true,
      stepTable: table,
    };
  } catch (err) {
    // 若为用户主动取消则向上抛出；其余网络/模型错误安全回退到直接阶段二
    if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "cancelled") {
      throw err;
    }
    onNote?.("阶段一规划跳过（已回退直出阶段二）。");
    return { opening, planned: false, stepTable: null };
  }
}
