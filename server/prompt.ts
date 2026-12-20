import prompts from "../shared/prompts.json";
import type { ContentPart } from "../src/agent-protocol";
import type { GenerateRequest, ReferenceAttachment } from "../src/types";

export const SYSTEM_PROMPT = prompts.systemPrompt;

function kindLabel(kind: ReferenceAttachment["kind"]): string {
  if (kind === "pdf") return "PDF";
  if (kind === "docx") return "Word";
  if (kind === "image") return "图片";
  return "文本";
}

function formatWorkspaceSection(files?: readonly string[]): string {
  if (!files || files.length === 0) return "";
  const lines: string[] = [
    "",
    prompts.workspaceFilesGuide,
    "",
    "当前工作区可读文件列表（直接调用 read_workspace_file 读取）：",
  ];
  for (const file of files.slice(0, 40)) {
    lines.push(`- ${file}`);
  }
  return lines.join("\n");
}

function formatReferencesSection(references?: readonly ReferenceAttachment[]): string {
  if (!references || references.length === 0) return "";
  const lines: string[] = ["", prompts.referenceFilesGuide, "", "附带的本地参考文件："];
  for (const ref of references) {
    if (ref.kind === "image") {
      lines.push(`- [${kindLabel(ref.kind)}] ${ref.name}（见随附图片）`);
    } else if (ref.text && ref.text.trim()) {
      lines.push(`--- 参考文件：${ref.name}（${kindLabel(ref.kind)}）---`);
      lines.push(ref.text.trim());
      lines.push(`--- 参考文件结束：${ref.name} ---`);
    }
  }
  return lines.join("\n");
}

export function buildUserMessage(input: GenerateRequest): string {
  const wsBlock = formatWorkspaceSection(input.workspaceFiles);
  const rawRefBlock = formatReferencesSection(input.references);
  const refBlock = [wsBlock, rawRefBlock].filter(Boolean).join("\n");
  if (input.mode === "create") {
    const promptText = input.prompt.trim();
    if (input.durationAuto) {
      return [
        "按时长内容自定整片时长，须在 2000–180000 毫秒之间。",
        '在 json 代码块里输出对象：{"durationMs":90000,"cues":[{"timeMs":0,"title":"开场"}]}（durationMs 为整片毫秒；cues 为参考分割）。',
        "时间轴与参考分割按该 durationMs 铺到至少约 80%、接近片尾；禁止单段 duration≈整片一次铺满。长片约每 30 秒一条参考分割，按推导步骤拆开，不要输出空 cues。",
        prompts.createVisualGuide,
        prompts.createPacingGuide,
        "",
        "整片 prompt：",
        promptText,
        refBlock,
        "",
        "若宿主提供工具，先调 plan_storyboard 规划分镜并通过 run_draft 试跑校验；最终代码放在 js 代码块里，时长与参考分割放在后面的 json 对象代码块里。",
      ].filter((line, index, arr) => !(line === "" && arr[index - 1] === "")).join("\n");
    }
    const floor = Math.floor(input.durationMs * 0.8);
    return [
      `整片时长 ${input.durationMs} 毫秒。写一份连续动画。`,
      `时间必须铺开到接近片尾：最后一处参考分割，以及 createTimeline / add 的最晚时刻（绝对毫秒或 "+=" 累加），都要到至少 ${floor}ms（约时长的 80%），并尽量靠近 ${input.durationMs}ms。`,
      `不要把步骤挤在前段、后半留空；不要用单段 duration≈${input.durationMs}ms 一次铺满。长片必须带够参考分割（约每 30 秒一条），按推导步骤拆开，不要输出空数组。`,
      prompts.createVisualGuide,
      prompts.createPacingGuide,
      "",
      "整片 prompt：",
      promptText,
      refBlock,
      "",
      "若宿主提供工具，先调 plan_storyboard 规划分镜并通过 run_draft 试跑校验；最终代码放在 js 代码块里，参考分割放在后面的 json 代码块里。",
    ].filter((line, index, arr) => !(line === "" && arr[index - 1] === "")).join("\n");
  }
  const cues = input.cues.map((cue) => ({ timeMs: cue.timeMs, title: cue.title }));
  const code = input.code.trim();
  const scopeHint = input.mode === "revise-clip" ? "只改这一段对应的代码" : "只改该时间附近需要动的代码";
  const guidance = code
    ? `优先用 SEARCH/REPLACE 局部补丁，${scopeHint}。SEARCH 必须和当前代码逐字相同，且只命中一处。可以按顺序写多块。只有必须重写整体时才输出完整 js 代码块。`
    : "当前还没有代码，请输出完整 js 代码块。";
  const focus =
    input.mode === "revise-clip"
      ? `这次是整段逻辑重写，针对 ${input.startMs} 到 ${input.endMs} 毫秒这一段的叙事和动画逻辑。\n区间外的画面和动画保持连贯，不要破坏：0 到 ${input.startMs} 毫秒，以及 ${input.endMs} 到 ${input.durationMs} 毫秒。`
      : `请修改整部连续动画，重点看 ${input.timeMs} 毫秒附近。`;
  const floor = Math.floor(input.durationMs * 0.8);
  return [
    `整片时长 ${input.durationMs} 毫秒。时间轴与参考分割仍须铺到至少 ${floor}ms、接近片尾；不要瞬时铺满全时长。`,
    focus,
    guidance,
    "参考分割放在最后的 json 代码块里；不改就输出 []。不要解释。若校验失败，按问题里的毫秒数字改。",
    "",
    "修改：",
    input.prompt.trim(),
    refBlock,
    "",
    "当前代码：",
    code || "（还没有代码）",
    "",
    "当前参考分割：",
    JSON.stringify(cues),
  ].filter((line, index, arr) => !(line === "" && arr[index - 1] === "")).join("\n");
}

export function buildUserContent(input: GenerateRequest): string | ContentPart[] {
  const text = buildUserMessage(input);
  const images = (input.references ?? []).filter(
    (ref) => ref.kind === "image" && typeof ref.imageUrl === "string" && ref.imageUrl.startsWith("data:image/"),
  );
  if (images.length === 0) return text;
  const parts: ContentPart[] = [{ type: "text", text }];
  for (const image of images) {
    parts.push({ type: "image_url", image_url: { url: image.imageUrl! } });
  }
  return parts;
}
