import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { finalizeModelCode, prepareSegmentCode } from "../src/code";
import { findBannedLibrary } from "../src/guard";
import { MISSING_API_KEY_MESSAGE } from "../src/messages";
import { MIN_CLIP_MS, MIN_GAP_MS } from "../src/constants";
import { parseFilmResponse } from "../src/film";
import {
  addBreakpoint,
  addClip,
  clipSpanAt,
  createDefaultProject,
  moveBreakpoint,
  moveClipEdge,
  parseProject,
  removeBreakpoint,
  removeClip,
  removeCue,
  renameCue,
  replaceCues,
  setClipPrompt,
  setCode,
  setDuration,
} from "../src/model";
import { DEEPSEEK_MODEL, DEEPSEEK_URL, extractMessageContent, parseGenerateRequest, resolveApiKey } from "../server/deepseek";
import { handleApi } from "../server/plugin";
import { createProviderStore } from "../server/provider-store";
import { SYSTEM_PROMPT, buildUserMessage } from "../server/prompt";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertEqualSecret(actual: string, expected: string, label: string) {
  if (actual !== expected) {
    throw new Error(`${label} mismatch (lengths ${actual.length} vs ${expected.length})`);
  }
}

const previousDeepseek = process.env.DEEPSEEK_API_KEY;
const previousFallback = process.env.AWB_VISION_API_KEY;
try {
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.AWB_VISION_API_KEY;
  assertEqualSecret(resolveApiKey({}), "", "empty");
  assertEqualSecret(resolveApiKey({ AWB_VISION_API_KEY: "from-file" }), "from-file", "file fallback");
  assertEqualSecret(
    resolveApiKey({ DEEPSEEK_API_KEY: " primary ", AWB_VISION_API_KEY: "other" }),
    "primary",
    "file primary",
  );
  process.env.AWB_VISION_API_KEY = "env-fallback";
  assertEqualSecret(resolveApiKey({}), "env-fallback", "env fallback");
  process.env.DEEPSEEK_API_KEY = "env-primary";
  assertEqualSecret(
    resolveApiKey({ DEEPSEEK_API_KEY: "file", AWB_VISION_API_KEY: "file-2" }),
    "env-primary",
    "env primary",
  );
} finally {
  if (previousDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = previousDeepseek;
  if (previousFallback === undefined) delete process.env.AWB_VISION_API_KEY;
  else process.env.AWB_VISION_API_KEY = previousFallback;
}

assert(DEEPSEEK_MODEL === "deepseek-flash", "model");
assert(DEEPSEEK_URL === "https://api.deepseek.com/v1/chat/completions", "url");
const rustProviders = readFileSync(path.join(process.cwd(), "src-tauri/src/providers.rs"), "utf8");
assert(rustProviders.includes('pub const PRESET_MODEL: &str = "deepseek-flash";'), "rust model");
assert(rustProviders.includes('pub const PRESET_BASE: &str = "https://api.deepseek.com";'), "rust preset");
assert(SYSTEM_PROMPT.includes("anime.js"), "prompt library");
assert(/GSAP|gsap/.test(SYSTEM_PROMPT), "prompt ban");
assert(SYSTEM_PROMPT.includes("<<<<<<< SEARCH"), "prompt patch");

const userMessage = buildUserMessage({ mode: "create", prompt: "方块向右移动", durationMs: 12_000 });
assert(userMessage.includes("方块向右移动") && userMessage.includes("参考分割"), "user message");
assert(!userMessage.includes("segmentCode"), "user message has no code field");
const reviseMessage = buildUserMessage({
  mode: "revise",
  prompt: "再快一点",
  timeMs: 4_000,
  durationMs: 12_000,
  code: "return root;",
  cues: [{ timeMs: 0, title: "开场" }],
});
assert(reviseMessage.includes("return root;") && reviseMessage.includes("再快一点") && reviseMessage.includes("4000"), "revise sees the film");
assert(reviseMessage.includes("SEARCH/REPLACE"), "revise asks for a patch");
const clipMessage = buildUserMessage({
  mode: "revise-clip",
  prompt: "重写讲解",
  startMs: 2_000,
  endMs: 6_000,
  durationMs: 12_000,
  code: "return root;",
  cues: [{ timeMs: 0, title: "开场" }],
});
assert(clipMessage.includes("整段逻辑重写") && clipMessage.includes("叙事和动画逻辑"), "clip rewrite");
assert(clipMessage.includes("保持连贯") && clipMessage.includes("2000") && clipMessage.includes("6000"), "clip range");
assert(clipMessage.includes("return root;") && clipMessage.includes("SEARCH/REPLACE"), "clip sees the film");
const rustPrompt = readFileSync(path.join(process.cwd(), "src-tauri/src/prompt.rs"), "utf8");
assert(rustPrompt.includes("<<<<<<< SEARCH"), "rust prompt patch");
assert(rustPrompt.includes("anime.timeline()"), "rust prompt anime");
assert(rustPrompt.includes("整段逻辑重写") && rustPrompt.includes("保持连贯"), "rust clip prompt");
const rustHarness = readFileSync(path.join(process.cwd(), "src-tauri/src/harness.rs"), "utf8");
assert(rustHarness.includes("const MAX_STEPS: u32 = 4"), "rust step cap");

const fenced = prepareSegmentCode("说明\n```js\nconst box = 1;\nreturn box;\n```\n");
assert(fenced === "const box = 1;\nreturn box;", "extract fence");
const unwrapped = prepareSegmentCode("function segment(root) {\n  return root;\n}");
assert(unwrapped === "return root;", "unwrap");

const valid = `
const box = document.createElement("div");
root.appendChild(box);
const tl = createTimeline({ autoplay: false });
tl.add(box, { x: 100, duration }, 0);
return tl;
`;
assert(finalizeModelCode("```javascript\n" + valid + "\n```") === valid.trim(), "finalize fence");
assert(findBannedLibrary("// 不要使用 gsap\n" + valid) === null, "comment mention");
assert(findBannedLibrary(valid) === null, "valid code");

let banned = false;
try {
  finalizeModelCode("gsap.to(root, { x: 10 });");
} catch (error) {
  banned = error instanceof Error && error.message.includes("禁止的库");
}
assert(banned, "reject gsap call");

let imported = false;
try {
  finalizeModelCode('import gsap from "gsap";\ngsap.to(root, { x: 1 });');
} catch (error) {
  imported = error instanceof Error && error.message.includes("禁止的库");
}
assert(imported, "reject gsap import");

let prose = false;
try {
  finalizeModelCode("这不是代码");
} catch {
  prose = true;
}
assert(prose, "reject prose");

const content = extractMessageContent({
  choices: [{ message: { content: "```js\nreturn root;\n```" } }],
});
assert(content.includes("return root;"), "message content");
let reasoning = false;
try {
  extractMessageContent({ choices: [{ message: { content: "", reasoning_content: "thinking" } }] });
} catch {
  reasoning = true;
}
assert(reasoning, "reasoning without code");

const request = parseGenerateRequest({ mode: "create", prompt: "  淡入  ", durationMs: 12_000 });
assert(request.mode === "create" && request.prompt === "淡入" && request.durationMs === 12_000, "create request");
const reviseRequest = parseGenerateRequest({
  mode: "revise",
  prompt: " 加快 ",
  timeMs: 1_500,
  durationMs: 12_000,
  code: "return root;",
  cues: [{ timeMs: 0, title: "开场" }, { title: "坏" }],
});
assert(
  reviseRequest.mode === "revise" &&
    reviseRequest.prompt === "加快" &&
    reviseRequest.code === "return root;" &&
    reviseRequest.cues.length === 1,
  "revise request",
);
const clipRequest = parseGenerateRequest({
  mode: "revise-clip",
  prompt: " 重写 ",
  startMs: 2_000,
  endMs: 6_000,
  durationMs: 12_000,
  code: "return root;",
  cues: [],
});
assert(
  clipRequest.mode === "revise-clip" && clipRequest.startMs === 2_000 && clipRequest.endMs === 6_000 && clipRequest.prompt === "重写",
  "clip request",
);
let badRange = false;
try {
  parseGenerateRequest({
    mode: "revise-clip",
    prompt: "越界",
    startMs: 11_000,
    endMs: 13_000,
    durationMs: 12_000,
    code: "return root;",
    cues: [],
  });
} catch (error) {
  badRange = error instanceof Error && error.message === "时间区间不对";
}
assert(badRange, "clip range rejected");
let shortRange = false;
try {
  parseGenerateRequest({
    mode: "revise-clip",
    prompt: "太短",
    startMs: 100,
    endMs: 200,
    durationMs: 12_000,
    code: "",
    cues: [],
  });
} catch {
  shortRange = true;
}
assert(shortRange, "short clip rejected");

const filmed = parseFilmResponse('```js\nreturn root;\n```\n```json\n[{"timeMs":0,"title":"开场"},{"timeMs":4000,"title":""}]\n```');
assert(filmed.code === "return root;" && filmed.cues?.length === 1 && filmed.cues[0].title === "开场", "film cues");
const bareFilm = parseFilmResponse("```js\nconst items = [1, 2];\nreturn root;\n```");
assert(bareFilm.cues === null && bareFilm.code.includes("return root;"), "film without cues");
const emptyCues = parseFilmResponse("```js\nreturn root;\n```\n```json\n[]\n```");
assert(emptyCues.cues?.length === 0, "empty cue list");

let project = createDefaultProject();
assert(project.code === "" && project.breakpoints.length === 0 && project.cues.length === 0 && project.clips.length === 0, "empty film");
const code = "return root;";
project = setCode(project, code);
const firstAdd = addBreakpoint(project, 4_000);
assert(firstAdd.ok, "add first");
if (!firstAdd.ok) throw new Error("unreachable");
project = firstAdd.project;
const firstId = firstAdd.id;
const secondAdd = addBreakpoint(project, 8_000);
assert(secondAdd.ok, "add second");
if (!secondAdd.ok) throw new Error("unreachable");
project = secondAdd.project;
const secondId = secondAdd.id;
const atStart = addBreakpoint(project, 0);
assert(atStart.ok, "breakpoint at start");
if (!atStart.ok) throw new Error("unreachable");
project = atStart.project;
assert(project.code === code, "breakpoints do not split code");

const moved = moveBreakpoint(project, firstId, 7_900);
assert(moved.breakpoints.find((item) => item.id === firstId)?.timeMs === 8_000 - MIN_GAP_MS, "clamp move");
assert(moved.code === code, "move keeps one code");
assert(moveBreakpoint(moved, secondId, 100_000).breakpoints.find((item) => item.id === secondId)?.timeMs === 12_000, "move to end");
const removed = removeBreakpoint(moved, firstId);
assert(removed.ok, "remove");
if (!removed.ok) throw new Error("unreachable");
assert(removed.project.code === code, "remove keeps code");
assert(!removed.project.breakpoints.some((item) => item.id === firstId), "removed id");
const origin = removed.project.breakpoints.find((item) => item.timeMs === 0);
assert(origin !== undefined, "start breakpoint can exist");
const removedOrigin = removeBreakpoint(removed.project, origin.id);
assert(removedOrigin.ok, "start breakpoint can be deleted");

project = replaceCues(removed.project, [
  { timeMs: 0, title: "开场" },
  { timeMs: 4_000, title: "滑入" },
  { timeMs: 999_999, title: "越界" },
]);
assert(project.cues.length === 2 && project.code === code, "cues stay out of the code");
const cueId = project.cues[1].id;
project = renameCue(project, cueId, "向右");
assert(project.cues.find((cue) => cue.id === cueId)?.title === "向右", "rename cue");
const withoutCue = removeCue(project, cueId);
assert(withoutCue.code === code && withoutCue.cues.length === 1, "delete cue keeps code");

const shortened = setDuration(project, 3_000);
assert(shortened.ok, "shorter duration");
if (!shortened.ok) throw new Error("unreachable");
assert(shortened.project.breakpoints.every((item) => item.timeMs <= 3_000), "drop late breakpoints");
assert(shortened.project.cues.every((cue) => cue.timeMs <= 3_000), "drop late cues");
assert(!setDuration(project, 1_000).ok, "duration guard");

const around = clipSpanAt(12_000, 0);
assert(around?.startMs === 0 && around.endMs === 2_000, "clip at start");
const atEnd = clipSpanAt(12_000, 12_000);
assert(atEnd?.startMs === 10_000 && atEnd.endMs === 12_000, "clip at end");
const addedClip = addClip(project, 8_000, 1_000);
assert(addedClip.ok, "add clip");
if (!addedClip.ok) throw new Error("unreachable");
let withClip = addedClip.project;
assert(withClip.code === code && withClip.clips[0]?.startMs === 1_000 && withClip.clips[0]?.endMs === 8_000, "clip normalized");
assert(!addClip(withClip, 100, 200).ok, "reject short clip");
const clipId = addedClip.id;
withClip = moveClipEdge(withClip, clipId, "start", 7_900);
assert(withClip.clips[0]?.startMs === 8_000 - MIN_CLIP_MS, "clip start clamp");
withClip = moveClipEdge(withClip, clipId, "end", 20_000);
assert(withClip.clips[0]?.endMs === 12_000, "clip end clamp");
withClip = setClipPrompt(withClip, clipId, "重讲");
assert(withClip.clips[0]?.prompt === "重讲" && withClip.code === code, "clip prompt keeps code");
const nearEnd = addClip(withClip, 10_800, 12_000);
assert(nearEnd.ok, "add late clip");
if (!nearEnd.ok) throw new Error("unreachable");
const trimmed = setDuration(nearEnd.project, 11_000);
assert(trimmed.ok, "trim duration");
if (!trimmed.ok) throw new Error("unreachable");
const kept = trimmed.project.clips.find((clip) => clip.id === clipId);
assert(kept?.startMs === 7_500 && kept.endMs === 11_000, "clip trimmed");
assert(!trimmed.project.clips.some((clip) => clip.id === nearEnd.id), "short remainder dropped");
const removedClip = removeClip(trimmed.project, clipId);
assert(removedClip.ok && removedClip.project.code === code && removedClip.project.clips.length === 0, "remove clip");

const legacy = parseProject({
  version: 2,
  durationMs: 12_000,
  prompt: "",
  code,
  cues: [],
  breakpoints: [],
});
assert(legacy?.clips.length === 0 && legacy.code === code, "missing clips");
assert(
  parseProject({
    version: 2,
    durationMs: 12_000,
    prompt: "",
    code,
    cues: [],
    breakpoints: [],
    clips: [{ id: "a", startMs: 100, endMs: 200, prompt: "" }],
  }) === null,
  "reject short stored clip",
);

const saved = parseProject(JSON.parse(JSON.stringify(project)));
assert(saved?.code === code && saved.version === 2 && Array.isArray(saved.clips), "roundtrip");
assert(parseProject({ version: 1, durationMs: 12_000, segments: [] }) === null, "reject segment project");

function mockResponse() {
  return {
    statusCode: 0,
    headersSent: false,
    body: "",
    setHeader() {},
    end(payload: string) {
      this.body = payload;
    },
  };
}

const isolatedKey = process.env.DEEPSEEK_API_KEY;
const isolatedFallback = process.env.AWB_VISION_API_KEY;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.AWB_VISION_API_KEY;
const store = createProviderStore({});
try {
  const statusResponse = mockResponse();
  const handledStatus = await handleApi(
    { method: "GET", url: "/api/status" } as IncomingMessage,
    statusResponse as unknown as ServerResponse,
    store,
  );
  assert(handledStatus && statusResponse.statusCode === 200, "status status");
  const statusBody = JSON.parse(statusResponse.body) as { hasApiKey: boolean; model: string };
  assert(statusBody.hasApiKey === false && statusBody.model === "deepseek-flash", "status body");

  const missingResponse = mockResponse();
  const handledMissing = await handleApi(
    { method: "POST", url: "/api/generate" } as IncomingMessage,
    missingResponse as unknown as ServerResponse,
    store,
  );
  assert(handledMissing && missingResponse.statusCode === 400, "missing status");
  const missingBody = JSON.parse(missingResponse.body) as { message: string; error: string };
  assert(missingBody.error === "missing_api_key", "missing code");
  assert(missingBody.message === MISSING_API_KEY_MESSAGE, "missing message");

  const ignored = await handleApi(
    { method: "GET", url: "/index.html" } as IncomingMessage,
    mockResponse() as unknown as ServerResponse,
    store,
  );
  assert(ignored === false, "pass through");
} finally {
  if (isolatedKey === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = isolatedKey;
  if (isolatedFallback === undefined) delete process.env.AWB_VISION_API_KEY;
  else process.env.AWB_VISION_API_KEY = isolatedFallback;
}

console.log("self-check ok");
