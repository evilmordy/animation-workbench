export type Cue = {
  id: string;
  timeMs: number;
  title: string;
};

export type CueDraft = {
  timeMs: number;
  title: string;
};

export type Breakpoint = {
  id: string;
  timeMs: number;
  prompt: string;
};

export type Clip = {
  id: string;
  startMs: number;
  endMs: number;
  prompt: string;
};

export type ProjectScene = {
  id: string;
  title: string;
  durationMs: number;
  code: string;
};

export type SubtitleLine = {
  id: string;
  sceneId?: string;
  startMs: number;
  endMs: number;
  text: string;
};

export type ReferenceFileKind = "image" | "pdf" | "docx" | "text";

export type ReferenceAttachment = {
  name: string;
  kind: ReferenceFileKind;
  text?: string;
  imageUrl?: string;
};

export type ReferenceFile = {
  id: string;
  name: string;
  kind: ReferenceFileKind;
  sizeBytes: number;
  text?: string;
  imageUrl?: string;
  summary?: string;
  error?: string;
};

export type Project = {
  version: 2;
  durationMs: number;
  /** 整片时长是否由模型自定；缺省/false 为手填。 */
  durationAuto: boolean;
  prompt: string;
  code: string;
  cues: Cue[];
  breakpoints: Breakpoint[];
  clips: Clip[];
  skills: string[];
  /** 多幕长片场景列表；省略或为空时视为经典单文件模式。 */
  scenes?: ProjectScene[];
  /** 独立字幕/旁白时间真值表（纯数据层）。 */
  subtitles?: SubtitleLine[];
  /** 预览、抓帧与导出时是否显示底部字幕条（默认 true）。 */
  showSubtitles?: boolean;
};

export type GenerateRequest =
  | {
      mode: "create";
      prompt: string;
      /** 手填目标，或 Auto 时的脚手架毫秒（不作为硬目标）。 */
      durationMs: number;
      durationAuto?: boolean;
      skills?: string[];
      references?: ReferenceAttachment[];
      workspaceFiles?: string[];
    }
  | {
      mode: "revise";
      prompt: string;
      timeMs: number;
      durationMs: number;
      code: string;
      cues: CueDraft[];
      skills?: string[];
      references?: ReferenceAttachment[];
      workspaceFiles?: string[];
    }
  | {
      mode: "revise-clip";
      prompt: string;
      startMs: number;
      endMs: number;
      durationMs: number;
      code: string;
      cues: CueDraft[];
      skills?: string[];
      references?: ReferenceAttachment[];
      workspaceFiles?: string[];
    };

export type HostToPreview =
  | {
      type: "film";
      revision: number;
      timeMs: number;
      durationMs: number;
      code: string;
      scenes?: ProjectScene[];
      subtitles?: SubtitleLine[];
      showSubtitles?: boolean;
    }
  | {
      type: "time";
      timeMs: number;
    };

export type PreviewToHost =
  | { type: "ready" }
  | { type: "error"; revision: number; message: string };
