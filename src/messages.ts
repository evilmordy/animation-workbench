export const MISSING_API_KEY_MESSAGE =
  "未配置 API 密钥。请设置环境变量 DEEPSEEK_API_KEY；如果它为空，会改用 AWB_VISION_API_KEY。修改后需要重新运行 pnpm dev。";

export function finishedStatus(mode: "create" | "revise" | "revise-clip", steps: number): string {
  const label = mode === "create" ? "已生成" : mode === "revise-clip" ? "已修改片段" : "已修改";
  if (steps > 1) return `${label} · ${steps} 步`;
  return label;
}
