export const MISSING_API_KEY_MESSAGE =
  "未配置 API 密钥。请在模型设置里填写当前模型的密钥，或设置对应的环境变量。";

export function finishedStatus(mode: "create" | "revise" | "revise-clip", steps: number): string {
  const label = mode === "create" ? "已生成" : mode === "revise-clip" ? "已修改片段" : "已修改";
  if (steps > 1) return `${label} · ${steps} 步`;
  return label;
}
