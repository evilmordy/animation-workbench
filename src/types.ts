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
    }
  | {
      type: "time";
      timeMs: number;
    };

export type PreviewToHost =
  | { type: "ready" }
  | { type: "error"; revision: number; message: string };
