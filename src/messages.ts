export const MISSING_API_KEY_MESSAGE =
  "未配置 API 密钥。请在设置里填写服务商密钥；浏览器开发模式下也可设置环境变量 DEEPSEEK_API_KEY（空则回退 AWB_VISION_API_KEY）后重新运行 pnpm dev。";

export function finishedStatus(mode: "create" | "revise" | "revise-clip", steps: number): string {
  const label = mode === "create" ? "已生成" : mode === "revise-clip" ? "已修改片段" : "已修改";
  if (steps > 1) return `${label} · ${steps} 步`;
  return label;
}
