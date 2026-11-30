export type Segment = {
  id: string;
  startMs: number;
  prompt: string;
  code: string;
};

export type Project = {
  version: 1;
  durationMs: number;
  segments: Segment[];
};

export type GenerateRequest = {
  prompt: string;
  startMs: number;
  endMs: number;
  durationMs: number;
  previousPrompt?: string;
  nextPrompt?: string;
};

export type PreviewSegment = {
  id: string;
  startMs: number;
  endMs: number;
  code: string;
};

export type HostToPreview =
  | {
      type: "segments";
      revision: number;
      timeMs: number;
      segments: PreviewSegment[];
    }
  | {
      type: "time";
      timeMs: number;
    };

export type PreviewToHost =
  | { type: "ready" }
  | { type: "segment-error"; revision: number; id: string; message: string };
