// 全仓共享常量、基础错误类型、短文案与 Unicode 码位工具。

export const MIN_GAP_MS = 250;
export const MIN_DURATION_MS = 2_000;
export const MAX_DURATION_MS = 180_000;
export const MAX_SCENE_DURATION_MS = MAX_DURATION_MS;
export const MAX_PROJECT_DURATION_MS = 3_600_000;
export const MAX_SCENES = 60;
export const MAX_SUBTITLES = 2_000;
export const MAX_SCENE_TITLE = 48;
export const MAX_SUBTITLE_TEXT = 300;
export const DEFAULT_DURATION_MS = 12_000;
export const MAX_BREAKPOINTS = 32;
export const MAX_CUES = 16;
export const MAX_CLIPS = 16;
export const MIN_CLIP_MS = 500;
export const DEFAULT_CLIP_MS = 2_000;
export const MAX_CUE_TITLE = 24;
export const MAX_PROMPT_CHARS = 4_000;
export const MAX_CODE_CHARS = 1_000_000;
export const MAX_SKILLS = 8;
export const MAX_SKILL_SLUG_CHARS = 64;
export const MAX_SKILL_FILE_BYTES = 32_768;
export const MAX_SKILL_DESCRIPTION_CHARS = 1_024;
export const MAX_SKILL_INJECT_CHARS = 24_000;
export const STAGE_WIDTH = 960;
export const STAGE_HEIGHT = 540;
export const STORAGE_KEY = "awb.v1";

export const MISSING_API_KEY_MESSAGE =
  "未配置 API 密钥。请在设置里填写服务商密钥；浏览器开发模式下也可设置环境变量 DEEPSEEK_API_KEY（空则回退 AWB_VISION_API_KEY）后重新运行 pnpm dev。";

export function finishedStatus(mode: "create" | "revise" | "revise-clip", steps: number): string {
  const label = mode === "create" ? "已生成" : mode === "revise-clip" ? "已修改片段" : "已修改";
  if (steps > 1) return `${label} · ${steps} 步`;
  return label;
}

export class AppError extends Error {
  readonly status: number;
  readonly errorCode: string;

  constructor(message: string, status: number, errorCode: string) {
    super(message);
    this.name = "AppError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

/** Unicode 码位长度（与 Rust `chars().count()` 对齐，避免中文/emoji 双端漂移）。 */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

/** 按 Unicode 码位截断。 */
export function codePointSlice(text: string, max: number): string {
  if (max <= 0) return "";
  return Array.from(text).slice(0, max).join("");
}
