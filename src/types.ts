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

export type Project = {
  version: 2;
  durationMs: number;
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
      durationMs: number;
      skills?: string[];
    }
  | {
      mode: "revise";
      prompt: string;
      timeMs: number;
      durationMs: number;
      code: string;
      cues: CueDraft[];
      skills?: string[];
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
