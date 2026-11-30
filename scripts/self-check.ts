import type { IncomingMessage, ServerResponse } from "node:http";
import { finalizeModelCode, prepareSegmentCode } from "../src/code";
import { findBannedLibrary } from "../src/guard";
import { MISSING_API_KEY_MESSAGE } from "../src/messages";
import { MIN_GAP_MS } from "../src/constants";
import {
  addBreakpoint,
  createDefaultProject,
  indexAtTime,
  moveBreakpoint,
  parseProject,
  removeBreakpoint,
  segmentSpans,
  setDuration,
  setPrompt,
  setSegmentCode,
} from "../src/model";
import { DEEPSEEK_MODEL, DEEPSEEK_URL, extractMessageContent, parseGenerateRequest, resolveApiKey } from "../server/deepseek";
import { handleApi } from "../server/plugin";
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
assert(DEEPSEEK_URL === "https://api.deepseek.com/chat/completions", "url");
assert(SYSTEM_PROMPT.includes("anime.js"), "prompt library");
assert(/GSAP|gsap/.test(SYSTEM_PROMPT), "prompt ban");

const userMessage = buildUserMessage({
  prompt: "方块向右移动",
  startMs: 0,
  endMs: 4000,
  durationMs: 4000,
  nextPrompt: "标题落下",
});
assert(userMessage.includes("方块向右移动") && userMessage.includes("标题落下"), "user message");
assert(!userMessage.includes("segmentCode"), "user message has no code field");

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

const request = parseGenerateRequest({
  prompt: "  淡入  ",
  startMs: 0,
  endMs: 3000,
  durationMs: 3000,
  previousPrompt: "",
  nextPrompt: "下一步",
});
assert(request.prompt === "淡入" && request.durationMs === 3000 && request.nextPrompt === "下一步", "request");

let project = createDefaultProject();
const firstId = project.segments[0].id;
const firstAdd = addBreakpoint(project, 4_000);
assert(firstAdd.ok, "add first");
if (!firstAdd.ok) throw new Error("unreachable");
project = firstAdd.project;
const secondId = firstAdd.id;
const secondAdd = addBreakpoint(project, 8_000);
assert(secondAdd.ok, "add second");
if (!secondAdd.ok) throw new Error("unreachable");
project = secondAdd.project;
project = setPrompt(project, firstId, "第一段");
project = setSegmentCode(project, firstId, "code-a");
project = setSegmentCode(project, secondId, "code-b");
const untouched = project.segments[0];
const redone = setSegmentCode(project, secondId, "code-b2");
assert(redone.segments[0] === untouched, "other segment object preserved");
assert(untouched.code === "code-a" && untouched.prompt === "第一段", "other segment contents");
assert(redone.segments.find((segment) => segment.id === secondId)?.code === "code-b2", "redone code");

const spans = segmentSpans(redone);
assert(spans[0].endMs === 4_000 && spans[1].endMs === 8_000 && spans[2].endMs === 12_000, "spans");
assert(indexAtTime([0, 4000, 8000], 4000, 12000) === 1, "boundary");
assert(indexAtTime([0, 4000, 8000], 12000, 12000) === 2, "end");
assert(indexAtTime([0, 4000, 8000], 0, 12000) === 0, "start");

const moved = moveBreakpoint(redone, secondId, 10_000);
assert(moved.segments.find((segment) => segment.id === secondId)?.startMs === 8_000 - MIN_GAP_MS, "clamp move");
assert(moved.segments[0].code === "code-a", "move keeps code");
assert(moveBreakpoint(redone, firstId, 500) === redone, "fixed origin");

const removed = removeBreakpoint(moved, secondId);
assert(removed.ok, "remove");
if (!removed.ok) throw new Error("unreachable");
assert(removed.project.segments[0].code === "code-a", "remove keeps neighbor code");
assert(!removed.project.segments.some((segment) => segment.id === secondId), "removed id");
assert(!removeBreakpoint(removed.project, removed.project.segments[0].id).ok, "keep origin");

const tooShort = setDuration(redone, 3_000);
assert(!tooShort.ok, "duration guard");
const saved = parseProject(JSON.parse(JSON.stringify(redone)));
assert(saved?.segments[0].code === "code-a" && saved.segments[1].code === "code-b2", "roundtrip");
assert(parseProject({ version: 1, durationMs: 100, segments: [] }) === null, "reject invalid");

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

const statusResponse = mockResponse();
const handledStatus = await handleApi(
  { method: "GET", url: "/api/status" } as IncomingMessage,
  statusResponse as unknown as ServerResponse,
  "",
);
assert(handledStatus && statusResponse.statusCode === 200, "status status");
const statusBody = JSON.parse(statusResponse.body) as { hasApiKey: boolean; model: string };
assert(statusBody.hasApiKey === false && statusBody.model === "deepseek-flash", "status body");

const missingResponse = mockResponse();
const handledMissing = await handleApi(
  { method: "POST", url: "/api/generate" } as IncomingMessage,
  missingResponse as unknown as ServerResponse,
  "",
);
assert(handledMissing && missingResponse.statusCode === 400, "missing status");
const missingBody = JSON.parse(missingResponse.body) as { message: string; error: string };
assert(missingBody.error === "missing_api_key", "missing code");
assert(missingBody.message === MISSING_API_KEY_MESSAGE, "missing message");

const ignored = await handleApi(
  { method: "GET", url: "/index.html" } as IncomingMessage,
  mockResponse() as unknown as ServerResponse,
  "",
);
assert(ignored === false, "pass through");

console.log("self-check ok");
