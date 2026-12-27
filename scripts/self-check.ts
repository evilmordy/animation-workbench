import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { finalizeModelCode, prepareSegmentCode } from "../src/film-code";
import { buildFilmHtml } from "../src/export";
import { buildMp4ExportPlan } from "../src/mp4-export";
import { normalizeSegmentFrames } from "../server/mp4-export";
import {
  buildScriptTimetable,
  formatSrt,
  getActiveSubtitle,
  parseMarkedScript,
  parseSrt,
  resolveSceneAt,
} from "../src/subtitles";
import { runFilmFixtures } from "../src/film-fixtures";
import { timelineCoverageProblem } from "../src/timeline";
import { parseTimeInput } from "../src/time";
import { findBannedLibrary } from "../src/film-code";
import { MAX_CUE_TITLE, MIN_CLIP_MS, MIN_GAP_MS } from "../src/shared";
import { scopeProblem } from "../src/patch";
import { codePointLength, codePointSlice } from "../src/shared";
import { parseFilmResponse } from "../src/film-code";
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
  setDurationAuto,
  setSkills,
  duplicateBreakpoint,
  setBreakpointPrompt,
  duplicateClip,
  DUPLICATE_OFFSET_MS,
} from "../src/model";
import {
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_INJECT_CHARS,
  SKILL_NAME_INVALID,
  composeSystemPrompt,
  isSkillSlug,
  parseSkillMarkdown,
} from "../src/skills";
import { listSkills, loadSkillTexts } from "../server/skills";
import { DEEPSEEK_MODEL, DEEPSEEK_URL, extractMessageContent, parseGenerateRequest, resolveApiKey } from "../server/deepseek";
import { handleApi } from "../server/plugin";
import { createProviderStore } from "../server/provider-store";
import { createCodeHistory } from "../src/editor-state";
import { createSaveState, shouldWarnBeforeLeave } from "../src/editor-state";
import { adjacentBreakpoint, adjacentMarker, advancePlayhead, isRateToggleKey, markerJumpDirection, nextPreviewRate, previewRateLabel, nudgeMarkerTarget, nudgeMarkerTime, snapPlayhead, snapThresholdMs, stepDirection, stepPlayhead, timeMarkers, STEP_LARGE_MS, STEP_MS } from "../src/playback";
import { buildQueueJobs, jobKey, selectedQueueJobs } from "../src/queue";
import { formatByteSize } from "../src/storage";
import { APP_TITLE, documentTitleFor } from "../src/desktop-workspace";
import { NO_FILM_CODE_MESSAGE, SHORTCUT_HELP_ROWS, copyCodeStatus, hasFilmCode, helpKeyAction, isDeleteSelectionKey, isHelpToggleKey, writeClipboardText } from "../src/shortcuts";
import { TIMELINE_ZOOM_MAX, TIMELINE_ZOOM_MIN, TIMELINE_ZOOM_STEPS, clampTimelineZoom, isRulerDoubleClick, scrollLeftForZoomAnchor, timeFromTrackX, timelineZoomLabel, zoomAfterWheel } from "../src/timeline-ui";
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
assert(userMessage.includes("接近片尾") && userMessage.includes("9600"), "user message near end");
assert(SYSTEM_PROMPT.includes("createElementNS") && SYSTEM_PROMPT.includes("图文并茂"), "system dual-column example");
assert(SYSTEM_PROMPT.includes("板面代谢") && SYSTEM_PROMPT.includes("清场"), "system board metabolism");
assert(SYSTEM_PROMPT.includes("单段 duration"), "system bans blanket duration");
assert(SYSTEM_PROMPT.includes("也可以是对象") && SYSTEM_PROMPT.includes("durationMs"), "system allows duration object json");
assert(userMessage.includes("图文并茂") && userMessage.includes("只有文字淡入的幻灯"), "create asks for visual density");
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
const sharedPrompts = readFileSync(path.join(process.cwd(), "shared/prompts.json"), "utf8");
assert(rustPrompt.includes("shared/prompts.json"), "rust shares prompts.json");
assert(sharedPrompts.includes("<<<<<<< SEARCH"), "shared prompt patch");
assert(sharedPrompts.includes("anime.timeline()"), "shared prompt anime");
assert(rustPrompt.includes("整段逻辑重写") && rustPrompt.includes("保持连贯"), "rust clip prompt");
const rustHarness = readFileSync(path.join(process.cwd(), "src-tauri/src/harness.rs"), "utf8");
assert(rustHarness.includes("const MAX_STEPS: u32 = 4"), "rust step cap");

const fenced = prepareSegmentCode("说明\n```js\nconst box = 1;\nreturn box;\n```\n");
assert(fenced === "const box = 1;\nreturn box;", "extract fence");
const unwrapped = prepareSegmentCode("function segment(root) {\n  return root;\n}");
assert(unwrapped === "return root;", "unwrap");
const arrowUnwrapped = prepareSegmentCode("const run = (root) => {\n  return root;\n};");
assert(arrowUnwrapped === "return root;", "unwrap arrow");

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
assert(request.mode === "create" && !request.durationAuto, "create default not auto");
const autoRequest = parseGenerateRequest({ mode: "create", prompt: "淡入", durationAuto: true });
assert(autoRequest.mode === "create" && autoRequest.durationAuto === true && autoRequest.durationMs === 12_000, "auto create omits scaffold");
const autoMsg = buildUserMessage({ mode: "create", prompt: "淡入", durationMs: 12_000, durationAuto: true });
assert(autoMsg.includes("自定整片时长") && autoMsg.includes('"durationMs"') && !autoMsg.includes("整片时长 12000"), "auto create prompt");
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
  clipRequest.mode === "revise-clip" &&
    clipRequest.startMs === 2_000 &&
    clipRequest.endMs === 6_000 &&
    clipRequest.prompt === "重写" &&
    clipRequest.skills?.length === 0,
  "clip request",
);
const skilledClip = parseGenerateRequest({
  mode: "revise-clip",
  prompt: "重写",
  startMs: 2_000,
  endMs: 6_000,
  durationMs: 12_000,
  code: "return root;",
  cues: [],
  skills: ["geometric-intuition"],
});
assert(skilledClip.mode === "revise-clip" && skilledClip.skills?.[0] === "geometric-intuition", "clip request skills");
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
{
  const longTitle = "标".repeat(30);
  const truncated = parseFilmResponse(
    "```js\nreturn root;\n```\n```json\n" + JSON.stringify([{ timeMs: 0, title: longTitle }]) + "\n```",
  );
  const cueTitle = truncated.cues?.[0]?.title ?? "";
  assert(
    truncated.cues?.length === 1 &&
      cueTitle === "标".repeat(MAX_CUE_TITLE) &&
      codePointLength(cueTitle) === MAX_CUE_TITLE,
    "cue title truncates by code points",
  );
  assert(codePointSlice("😀".repeat(10), 3) === "😀😀😀", "emoji code point slice");
  // 50 ASCII + 40 汉字 = 90 码位；SEARCH 35 汉字。
  // 按 UTF-8 字节会 >0.6 误拒；按码位约 0.39，且不足 DELETE_MIN，应放行。
  const ascii = "a".repeat(50);
  const chineseTail = "中".repeat(40);
  const original = ascii + chineseTail;
  const search = "注".repeat(35);
  assert(codePointLength(original) === 90 && codePointLength(search) === 35, "fixture lengths");
  assert(
    Buffer.byteLength(search, "utf8") > Buffer.byteLength(original, "utf8") * 0.6,
    "byte ratio would reject",
  );
  assert(scopeProblem(original, [{ search, replace: "x" }]) === null, "chinese SEARCH scoped by code points");
  assert(
    scopeProblem("码".repeat(100), [{ search: "块".repeat(61), replace: "y".repeat(20) }])?.includes("几乎是整片") === true,
    "large chinese SEARCH still rejected",
  );
}

const bareFilm = parseFilmResponse("```js\nconst items = [1, 2];\nreturn root;\n```");
assert(bareFilm.cues === null && bareFilm.code.includes("return root;"), "film without cues");
const emptyCues = parseFilmResponse("```js\nreturn root;\n```\n```json\n[]\n```");
assert(emptyCues.cues?.length === 0, "empty cue list");

{
  const objectFilm = parseFilmResponse(
    '```js\nreturn root;\n```\n```json\n{"durationMs":90000,"cues":[{"timeMs":0,"title":"开场"},{"timeMs":80000,"title":"收尾"}]}\n```',
  );
  assert(
    objectFilm.cues?.length === 2 && objectFilm.durationMs === 90_000 && objectFilm.cues[0].title === "开场",
    "film object json with duration",
  );
  const arrayCompat = parseFilmResponse('```js\nreturn root;\n```\n```json\n[{"timeMs":0,"title":"开场"}]\n```');
  assert(arrayCompat.durationMs === null && arrayCompat.cues?.length === 1, "film array json has no duration");
}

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
assert(legacy?.clips.length === 0 && legacy.skills.length === 0 && legacy.code === code, "missing clips and skills");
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
{
  const withAuto = parseProject({
    version: 2,
    durationMs: 12_000,
    durationAuto: true,
    prompt: "",
    code: "",
    cues: [],
    breakpoints: [],
    clips: [],
    skills: [],
  });
  assert(withAuto?.durationAuto === true, "parseProject reads durationAuto");
  const withoutAuto = parseProject({
    version: 2,
    durationMs: 12_000,
    prompt: "",
    code: "",
    cues: [],
    breakpoints: [],
    clips: [],
    skills: [],
  });
  assert(withoutAuto?.durationAuto === false, "parseProject defaults durationAuto false");
  assert(createDefaultProject().durationAuto === false, "default project is manual");
  const flipped = setDurationAuto(createDefaultProject(), true);
  assert(flipped.durationAuto === true && flipped.durationMs === createDefaultProject().durationMs, "setDurationAuto keeps ms");
}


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
  assert(statusBody.hasApiKey === false && statusBody.model === "", "status body: first start has no active model");

  const missingResponse = mockResponse();
  const handledMissing = await handleApi(
    { method: "POST", url: "/api/generate" } as IncomingMessage,
    missingResponse as unknown as ServerResponse,
    store,
  );
  assert(handledMissing && missingResponse.statusCode === 400, "missing status");
  const missingBody = JSON.parse(missingResponse.body) as { message: string; error: string };
  assert(missingBody.error === "missing_api_key", "missing code");
  assert(missingBody.message === "未配置模型", "missing message: first start is unconfigured");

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

assert(isSkillSlug("blackboard-derivation") && isSkillSlug("a"), "slug ok");
for (const slug of ["../secret", "..", "a/b", "a\\b", "a--b", "-bad", "bad-", "Bad", ""]) {
  assert(!isSkillSlug(slug), `slug reject ${slug}`);
}
const skillFile = (slug: string, body: string, description = `${slug} 的说明`) =>
  `---\nname: ${slug}\ndescription: ${description}\n---\n${body}\n`;
function skillError(text: string, slug: string): string {
  const parsed = parseSkillMarkdown(text, slug);
  return parsed.ok ? "" : parsed.message;
}

const parsedSkill = parseSkillMarkdown(skillFile("clean-diagram", "留白大于装饰。"), "clean-diagram");
assert(parsedSkill.ok && parsedSkill.body.includes("留白大于装饰"), "frontmatter");
assert(skillError("没有头", "clean-diagram") === "frontmatter 不完整", "missing frontmatter");
assert(skillError("---\nname: clean-diagram\n", "clean-diagram") === "frontmatter 不完整", "unclosed frontmatter");
assert(skillError("---\nname: clean-diagram\n---\n正文\n", "clean-diagram") === "缺少 description", "missing description");
assert(skillError("---\ndescription: 说明\n---\n正文\n", "clean-diagram") === "缺少 name", "missing name");
assert(
  skillError("---\nname: other\ndescription: 说明\n---\n正文\n", "clean-diagram") === "name 与目录不一致",
  "name mismatch",
);
assert(
  skillError("---\nname: clean-diagram\n  bad: 1\ndescription: 说明\n---\n正文\n", "clean-diagram") === "frontmatter 无法解析",
  "indented frontmatter",
);
assert(skillError("---\nname: clean-diagram\ndescription: 说明\n---\n\n", "clean-diagram") === "SKILL.md 缺少正文", "empty body");
const quotedSkill = parseSkillMarkdown('---\nname: "clean-diagram"\ndescription: \'结构图\'\n---\n正文\n', "clean-diagram");
assert(quotedSkill.ok && quotedSkill.description === "结构图", "quoted frontmatter");

const scratch = mkdtempSync(path.join(tmpdir(), "awb-skills-"));
const builtinDir = path.join(scratch, "builtin");
const userDir = path.join(scratch, "user");
const outside = path.join(scratch, "outside");
const putSkill = (root: string, slug: string, body: string) => {
  const dir = path.join(root, slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "SKILL.md"), skillFile(slug, body));
};
mkdirSync(builtinDir);
mkdirSync(userDir);
mkdirSync(path.join(outside, "hidden"), { recursive: true });
writeFileSync(path.join(outside, "hidden", "SKILL.md"), skillFile("hidden", "SECRET_OUTSIDE_BODY"));
symlinkSync(path.join(outside, "hidden"), path.join(builtinDir, "hidden"));
mkdirSync(path.join(builtinDir, "alias"));
symlinkSync(path.join(outside, "hidden", "SKILL.md"), path.join(builtinDir, "alias", "SKILL.md"));
putSkill(builtinDir, "clean-diagram", "BUILTIN_BODY_SENTINEL");
putSkill(builtinDir, "geometric-intuition", "GEOMETRY_BODY_SENTINEL");
putSkill(userDir, "clean-diagram", "USER_BODY_SENTINEL");
putSkill(builtinDir, "big-body", "x".repeat(MAX_SKILL_INJECT_CHARS + 1));
putSkill(builtinDir, "huge-file", `${"x".repeat(MAX_SKILL_FILE_BYTES)}尾`);

const traversal = await loadSkillTexts(builtinDir, null, ["../hidden"]);
assert(!traversal.ok && traversal.message === SKILL_NAME_INVALID, "traversal slug");
assert(!JSON.stringify(traversal).includes("SECRET_OUTSIDE_BODY"), "traversal leak");
const escapedDir = await loadSkillTexts(builtinDir, null, ["hidden"]);
assert(!escapedDir.ok && escapedDir.message.includes("拒绝路径穿越"), `dir symlink ${JSON.stringify(escapedDir)}`);
assert(!JSON.stringify(escapedDir).includes("SECRET_OUTSIDE_BODY"), "dir symlink leak");
const escapedFile = await loadSkillTexts(builtinDir, null, ["alias"]);
assert(!escapedFile.ok && escapedFile.message.includes("拒绝路径穿越"), `file symlink ${JSON.stringify(escapedFile)}`);
const missingSkill = await loadSkillTexts(builtinDir, null, ["not-a-skill"]);
assert(!missingSkill.ok && missingSkill.message === "找不到风格 Skill：not-a-skill", "missing skill");
const tooBig = await loadSkillTexts(builtinDir, null, ["huge-file"]);
assert(!tooBig.ok && tooBig.message.includes("SKILL.md 太大"), "file cap");
const bodyCap = await loadSkillTexts(builtinDir, null, ["big-body"]);
assert(!bodyCap.ok && bodyCap.message.includes("SKILL.md 太大"), "body cap");

const catalog = await listSkills(builtinDir, userDir);
const catalogJson = JSON.stringify(catalog);
assert(!catalogJson.includes("USER_BODY_SENTINEL") && !catalogJson.includes("GEOMETRY_BODY_SENTINEL"), "list metadata");
const clean = catalog.skills.find((skill) => skill.slug === "clean-diagram");
const geometry = catalog.skills.find((skill) => skill.slug === "geometric-intuition");
assert(clean?.source === "user" && geometry?.source === "builtin", "user override");
assert(catalog.skills.every((skill) => !("body" in skill)), "no body field");
const selected = await loadSkillTexts(builtinDir, userDir, ["clean-diagram"]);
assert(selected.ok, "load selected");
if (!selected.ok) throw new Error("unreachable");
const injected = composeSystemPrompt(SYSTEM_PROMPT, selected.skills);
assert(injected.ok, "compose");
if (!injected.ok) throw new Error("unreachable");
assert(injected.prompt.includes("USER_BODY_SENTINEL"), "selected body");
assert(!injected.prompt.includes("BUILTIN_BODY_SENTINEL"), "overridden body");
assert(!injected.prompt.includes("GEOMETRY_BODY_SENTINEL"), "unselected body");
assert(injected.prompt.startsWith(SYSTEM_PROMPT), "base prompt stays");
const emptyPrompt = composeSystemPrompt(SYSTEM_PROMPT, []);
assert(emptyPrompt.ok && emptyPrompt.prompt === SYSTEM_PROMPT, "empty skills");
const overBudget = composeSystemPrompt("", [
  { name: "one", body: "a".repeat(MAX_SKILL_INJECT_CHARS) },
  { name: "two", body: "b" },
]);
assert(!overBudget.ok && overBudget.message === "风格 Skill 太大", "inject cap");
rmSync(scratch, { recursive: true, force: true });

const repoSkills = await listSkills(path.join(process.cwd(), "skills"));
assert(
  repoSkills.skills.map((skill) => skill.slug).join(",") === "blackboard-derivation,clean-diagram,geometric-intuition",
  `repo skills ${repoSkills.errors.map((issue) => issue.message).join(";")}`,
);
assert(repoSkills.errors.length === 0, "repo skill errors");
const repoSelected = await loadSkillTexts(path.join(process.cwd(), "skills"), null, ["geometric-intuition"]);
assert(repoSelected.ok, "repo load");
if (!repoSelected.ok) throw new Error("unreachable");
const repoPrompt = composeSystemPrompt(SYSTEM_PROMPT, repoSelected.skills);
assert(repoPrompt.ok && repoPrompt.prompt.includes("数值刻度要能读"), "selected geometry");
if (!repoPrompt.ok) throw new Error("unreachable");
assert(!repoPrompt.prompt.includes("左推导右示意图"), "unselected blackboard");
assert(!repoPrompt.prompt.includes("留白大于装饰"), "unselected diagram");
for (const skill of repoSkills.skills) {
  const text = readFileSync(path.join(process.cwd(), "skills", skill.slug, "SKILL.md"), "utf8");
  assert(!/gsap|greensock/i.test(text), "skill mentions a banned library");
}

const legacyProject = parseProject({
  version: 2,
  durationMs: 12_000,
  prompt: "旧项目",
  code: "",
  cues: [],
  breakpoints: [],
});
assert(
  legacyProject?.skills.length === 0 && legacyProject.clips.length === 0 && legacyProject.prompt === "旧项目",
  "legacy project",
);
assert(parseProject({ ...legacyProject, skills: ["../secret"] }) === null, "bad stored skill");
assert(parseProject({ ...legacyProject, skills: ["clean-diagram", "clean-diagram"] }) === null, "duplicate stored skill");
const withSkill = setSkills(legacyProject ?? createDefaultProject(), ["geometric-intuition", "not a slug", "geometric-intuition"]);
assert(withSkill.skills.length === 1 && withSkill.skills[0] === "geometric-intuition", "set skills");
const stored = parseProject(JSON.parse(JSON.stringify(withSkill)));
assert(stored?.skills[0] === "geometric-intuition", "skills roundtrip");

let badSlug = false;
try {
  parseGenerateRequest({ mode: "create", prompt: "淡入", durationMs: 12_000, skills: ["../secret"] });
} catch (error) {
  badSlug = error instanceof Error && error.message === SKILL_NAME_INVALID;
}
assert(badSlug, "request slug");
const skilledRequest = parseGenerateRequest({
  mode: "revise",
  prompt: "加快",
  timeMs: 400,
  durationMs: 12_000,
  code: "return root;",
  cues: [],
  skills: ["geometric-intuition"],
});
assert(skilledRequest.skills?.length === 1 && skilledRequest.skills[0] === "geometric-intuition", "request skills");
const plainRequest = parseGenerateRequest({ mode: "create", prompt: "淡入", durationMs: 12_000 });
assert(plainRequest.skills?.length === 0, "request without skills");

const skillsResponse = mockResponse();
const handledSkills = await handleApi(
  { method: "GET", url: "/api/skills" } as IncomingMessage,
  skillsResponse as unknown as ServerResponse,
  store,
  path.join(process.cwd(), "skills"),
);
assert(handledSkills && skillsResponse.statusCode === 200, "skills status");
const skillsBody = JSON.parse(skillsResponse.body) as { skills: { slug: string; description: string }[] };
assert(skillsBody.skills.length === 3 && !skillsResponse.body.includes("数值刻度要能读"), "skills endpoint");

const rustSkills = readFileSync(path.join(process.cwd(), "src-tauri/src/skills.rs"), "utf8");
assert(rustSkills.includes("const MAX_SKILLS: usize = 8"), "rust skill cap");
assert(rustSkills.includes("const MAX_SKILL_FILE_BYTES: usize = 32_768"), "rust file cap");
assert(rustSkills.includes("const MAX_SKILL_INJECT_CHARS: usize = 24_000"), "rust inject cap");
assert(rustSkills.includes(SKILL_NAME_INVALID), "rust slug message");
const capability = JSON.parse(readFileSync(path.join(process.cwd(), "src-tauri/capabilities/default.json"), "utf8")) as {
  permissions: string[];
};
assert(
  capability.permissions.includes("allow-list-providers") &&
    capability.permissions.includes("allow-save-provider") &&
    capability.permissions.includes("allow-list-skills") &&
    capability.permissions.includes("allow-skills-dir") &&
    capability.permissions.includes("allow-list-workspace-files") &&
    capability.permissions.includes("allow-open-workspace-file"),
  "provider and skill permissions",
);
assert(
  capability.permissions.every((name) => !name.includes("fs") && !name.includes("shell")),
  "no broad permissions",
);


{
  let queued = createDefaultProject();
  queued = setCode(queued, "return root;");
  const first = addBreakpoint(queued, 1000);
  assert(first.ok, "queue breakpoint");
  if (!first.ok) throw new Error("unreachable");
  queued = first.project;
  const firstId = first.id;
  const second = addBreakpoint(queued, 4000);
  assert(second.ok, "queue second breakpoint");
  if (!second.ok) throw new Error("unreachable");
  queued = second.project;
  const secondId = second.id;
  const clip = addClip(queued, 2000, 5000);
  assert(clip.ok, "queue clip");
  if (!clip.ok) throw new Error("unreachable");
  queued = setClipPrompt(clip.project, clip.id, "改片段");
  const clipId = clip.id;
  queued = {
    ...queued,
    breakpoints: queued.breakpoints.map((point) =>
      point.id === firstId ? { ...point, prompt: "改断点一" } : point.id === secondId ? { ...point, prompt: "改断点二" } : point,
    ),
  };
  const jobs = buildQueueJobs(queued);
  assert(jobs.length === 3, "queue jobs include points and clips");
  assert(jobs[0]?.kind === "point" && jobs[0].id === firstId, "queue sorts by time");
  assert(jobs[1]?.kind === "clip" && jobs[1].id === clipId, "clip between points");
  assert(jobs[2]?.kind === "point" && jobs[2].id === secondId, "later point last");
  const picked = selectedQueueJobs(jobs, new Set([jobKey(jobs[0]!), jobKey(jobs[2]!)]));
  assert(picked.length === 2 && picked[0]?.id === firstId && picked[1]?.id === secondId, "selected queue preserves order");
  const emptyPick = selectedQueueJobs(jobs, new Set([jobKey({ kind: "point", id: "missing", timeMs: 0, prompt: "x" })]));
  assert(emptyPick.length === 0, "missing selection ignored");
  assert(formatByteSize(800) === "800 B", "byte size bytes");
  assert(formatByteSize(2048) === "2.0 KB" || formatByteSize(2048) === "2 KB", "byte size kb");
}



{
  const history = createCodeHistory(1);
  history.push({ code: "a", cues: [{ id: "1", timeMs: 0, title: "x" }] });
  history.push({ code: "b", cues: [] });
  assert(history.canUndo(), "history can undo");
  const one = history.undo();
  assert(one && one.code === "b", "history keeps last");
  assert(!history.canUndo(), "history depth 1");
  history.push({ code: "c", cues: [] });
  history.clear();
  assert(!history.canUndo() && history.undo() === null, "history clear");
}

{
  // 默认 10 步：推 12 次只留最近 10 个，超出丢最旧。
  const history = createCodeHistory();
  for (let i = 1; i <= 12; i += 1) history.push({ code: `v${i}`, cues: [] });
  const undone: string[] = [];
  for (let snapshot = history.undo(); snapshot; snapshot = history.undo()) undone.push(snapshot.code);
  assert(undone.length === 10, "history default depth 10");
  assert(undone[0] === "v12" && undone[9] === "v3", "history drops oldest beyond 10");
  const capped = createCodeHistory(50);
  for (let i = 1; i <= 12; i += 1) capped.push({ code: `v${i}`, cues: [] });
  let count = 0;
  while (capped.undo()) count += 1;
  assert(count === 10, "history limit capped at 10");
}

{
  // 重做：undo 把当前状态存进 redo；redo 把当前状态压回 undo；新 push 清空 redo；clear 两栈都清。
  const history = createCodeHistory();
  history.push({ code: "a", cues: [{ id: "1", timeMs: 0, title: "A" }] });
  history.push({ code: "b", cues: [] });
  assert(!history.canRedo() && history.redo({ code: "c", cues: [] }) === null, "redo empty initially");

  const u1 = history.undo({ code: "c", cues: [] });
  assert(u1?.code === "b", "undo returns latest snapshot");
  assert(history.canRedo(), "undo stores current for redo");

  const r1 = history.redo({ code: "b", cues: [] });
  assert(r1?.code === "c", "redo restores undone state");
  assert(!history.canRedo(), "redo empties redo stack");
  assert(history.canUndo(), "redo pushes current back to undo");

  const u2 = history.undo({ code: "c", cues: [] });
  assert(u2?.code === "b", "undo after redo returns same snapshot");
  const u3 = history.undo({ code: "b", cues: [] });
  assert(u3?.code === "a" && u3.cues[0]?.title === "A", "undo continues to older snapshot");
  assert(!history.canUndo(), "undo stack drained");
  const r2 = history.redo({ code: "a", cues: [] });
  const r3 = history.redo({ code: "b", cues: [] });
  assert(r2?.code === "b" && r3?.code === "c", "redo walks forward in order");
  assert(!history.canRedo() && history.redo() === null, "redo drained");

  // push 新快照清空 redo
  history.undo({ code: "c", cues: [] });
  assert(history.canRedo(), "redo available before push");
  history.push({ code: "d", cues: [] });
  assert(!history.canRedo() && history.redo() === null, "push clears redo");

  // clear 两栈都清
  history.undo({ code: "e", cues: [] });
  assert(history.canUndo() === false || history.canRedo(), "state before clear");
  history.clear();
  assert(!history.canUndo() && !history.canRedo(), "clear clears both stacks");
}

{
  // 超限：undo 侧最多 10 步；全部撤销后再全部重做，可回到最新状态，且 undo 侧仍 ≤ 10。
  const history = createCodeHistory();
  for (let i = 0; i <= 11; i += 1) history.push({ code: `s${i}`, cues: [] });
  // 当前状态 s12；undo 栈 s2..s11（s0、s1 已被挤掉）。
  let current = "s12";
  const undone: string[] = [];
  for (let snapshot = history.undo({ code: current, cues: [] }); snapshot; snapshot = history.undo({ code: current, cues: [] })) {
    current = snapshot.code;
    undone.push(snapshot.code);
  }
  assert(undone.length === 10 && undone[0] === "s11" && undone[9] === "s2", "undo depth stays 10");
  assert(current === "s2", "fully undone state");
  const redone: string[] = [];
  for (let snapshot = history.redo({ code: current, cues: [] }); snapshot; snapshot = history.redo({ code: current, cues: [] })) {
    current = snapshot.code;
    redone.push(snapshot.code);
  }
  assert(redone.length === 10 && redone[0] === "s3" && redone[9] === "s12", "redo walks forward back to s12");
  assert(!history.canRedo(), "redo drained after full redo");
  let undoCount = 0;
  while (history.undo()) undoCount += 1;
  assert(undoCount === 10, "undo side limit 10 after redo");
}

{
  const state = createSaveState();
  assert(state.label() === "", "save state starts hidden");
  const first = state.touch();
  assert(state.label() === "未保存", "save state dirty after edit");
  state.confirm(first);
  assert(state.label() === "已保存", "save state saved after write");
  state.touch();
  state.confirm(first);
  assert(state.label() === "未保存", "stale write does not mark saved");
  state.confirm(state.version());
  assert(state.label() === "已保存", "latest write marks saved");
  state.touch();
  state.reset();
  assert(state.label() === "", "save state reset hides");
  // 离开提示：只有「未保存」时拦；初始 / 已保存 / 打开清空后为空都不拦。
  assert(!shouldWarnBeforeLeave(""), "leave: hidden label does not warn");
  assert(shouldWarnBeforeLeave("未保存"), "leave: unsaved warns");
  assert(!shouldWarnBeforeLeave("已保存"), "leave: saved does not warn");
  state.touch();
  assert(shouldWarnBeforeLeave(state.label()), "leave: dirty edit warns");
  state.reset();
  assert(!shouldWarnBeforeLeave(state.label()), "leave: after open/clear reset no warn");
}

{
  const { ok, results } = runFilmFixtures();
  assert(ok, results.filter((item) => !item.ok).map((item) => `${item.id}: ${item.detail}`).join("; ") || "film fixtures failed");
  assert(results.some((item) => item.id === "bad-missing-createTimeline" && item.ok), "fixture missing createTimeline");
  assert(results.some((item) => item.id === "bad-single-duration-blanket" && item.ok), "fixture blanket");
  assert(results.some((item) => item.id === "bad-cues-clustered-in-first-30s" && item.ok), "fixture early cues");
  assert(results.some((item) => item.id === "bad-cues-sparse" && item.ok), "fixture sparse");
  assert(results.some((item) => item.id === "bad-cues-empty" && item.ok), "fixture empty");
  assert(results.some((item) => item.id === "good-spread-multistep" && item.ok), "fixture good");
  // 保留一条直接调用，防止夹具模块与 timeline API 脱节
  const missing = timelineCoverageProblem(12000, "root.appendChild(document.createElement(\"div\"));\nreturn root;", []);
  assert(missing && missing.includes("createTimeline"), "timeline API still rejects missing createTimeline");
}

const exported = buildFilmHtml({
  version: 2,
  durationMs: 2000,
  durationAuto: false,
  prompt: "",
  code: "root.textContent = 'ok';\nreturn root;",
  cues: [],
  breakpoints: [],
  clips: [],
  skills: [],
});
assert(exported.includes("<!doctype html>"), "export html shell");
assert(!exported.includes("cdn.jsdelivr.net"), "export offline no cdn");
assert(exported.includes("globalThis.anime") || exported.includes("anime.umd") || exported.includes("Anime.js"), "export embeds anime");
assert(exported.includes("createTimeline"), "export createTimeline");
assert(exported.includes("root.textContent"), "export code");

{
  // 导出成片：图标化播控组（片头 / 上一个断点 / 播放 / 下一个断点 / 片尾）与倍速按钮，键盘步进与倍速
  const controlsStart = exported.indexOf('<div class="controls">');
  const controls = exported.slice(controlsStart, exported.indexOf("<script>", controlsStart));
  const order = ["id=\"jump-start\"", "id=\"prev-breakpoint\"", "id=\"play\"", "id=\"next-breakpoint\"", "id=\"jump-end\"", "id=\"rate\"", "id=\"seek\""].map((id) => controls.indexOf(id));
  assert(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), "export controls order: jump-start, prev-breakpoint, play, next-breakpoint, jump-end, rate, seek");
  assert(controls.includes('class="icon icon-play"') && controls.includes('class="icon icon-pause"'), "export play/pause uses SVG icons");
  assert(!exported.includes("step-back") && !exported.includes("step-forward") && !controls.includes("0.1"), "export no longer has 0.1s step buttons");
  assert(exported.includes("const breakpoints = [];"), "export embeds breakpoint times (none here)");
  const withPoints = buildFilmHtml({ version: 2, durationMs: 9000, durationAuto: false, prompt: "", code: "root.textContent = 'ok';", cues: [], breakpoints: [{ id: "b2", timeMs: 6000, prompt: "" }, { id: "b1", timeMs: 1500, prompt: "" }], clips: [], skills: [] });
  assert(withPoints.includes("const breakpoints = [1500,6000];"), "export embeds sorted breakpoint times");
  assert(controls.includes('aria-label="倍速 1×">1×</button>'), "export rate button defaults to 1×");
  assert(exported.includes("const RATES = [0.5, 1, 2];") && exported.includes("rate = RATES[(index + 1) % RATES.length];"), "export rate cycles 0.5 -> 1 -> 2 -> 0.5");
  assert(exported.includes("let rate = 1;"), "export rate starts at 1");
  assert(exported.includes("playhead + (now - last) * rate"), "export playback scales by rate");
  assert(exported.includes("const STEP_MS = 100;") && exported.includes("const STEP_LARGE_MS = 1000;"), "export step sizes 0.1s / 1s");
  assert(exported.includes("const step = large ? STEP_LARGE_MS : STEP_MS;"), "export step ignores rate");
  const jumpBody = exported.slice(exported.indexOf("function jumpTo("), exported.indexOf("function stepBy("));
  assert(jumpBody.includes("stop();"), "export jumps pause playback first");
  assert(exported.includes('jumpStartButton.addEventListener("click", () => jumpTo(0));'), "export 片头 jumps to 0");
  assert(exported.includes('jumpEndButton.addEventListener("click", () => jumpTo(durationMs));'), "export 片尾 jumps to duration");
  const seekBody = exported.slice(exported.indexOf('seekInput.addEventListener("input"'));
  assert(seekBody.slice(0, seekBody.indexOf("});")).includes("stop();"), "export seek drag pauses playback first");
  const keyBody = exported.slice(exported.indexOf('window.addEventListener("keydown"'));
  assert(keyBody.includes('event.key === " " || event.code === "Space"') && keyBody.includes("togglePlay();"), "export space toggles play");
  assert(keyBody.includes('event.key === "ArrowLeft" ? -1 : 1, event.shiftKey'), "export arrows step, shift = 1s");
  const backslashLiteral = 'event.key === "' + String.fromCharCode(92, 92) + '"';
  const doubleBackslashLiteral = 'event.key === "' + String.fromCharCode(92, 92, 92, 92) + '"';
  assert(keyBody.includes(backslashLiteral) && !keyBody.includes(doubleBackslashLiteral), "export backslash cycles rate (single backslash literal)");
  assert(keyBody.includes("isTypingTarget(event.target)"), "export keys skip typing targets");
  assert(exported.includes("const durationMs = 2000;"), "export duration embedded");
}

{
  assert(stepDirection("ArrowLeft", "ArrowLeft") === -1, "arrow left steps back");
  assert(stepDirection("ArrowRight", "ArrowRight") === 1, "arrow right steps forward");
  assert(stepDirection(",", "Comma") === -1, "comma steps back");
  assert(stepDirection("<", "Comma") === -1, "shift+comma steps back");
  assert(stepDirection(".", "Period") === 1, "period steps forward");
  assert(stepDirection(">", "Period") === 1, "shift+period steps forward");
  assert(stepDirection("，", "") === 0, "fullwidth comma is not a step key");
  assert(stepDirection(" ", "Space") === 0, "space is not a step key");
  assert(stepPlayhead(1000, 1, false, 12000) === 1100, "step forward 100ms");
  assert(stepPlayhead(1000, -1, false, 12000) === 900, "step back 100ms");
  assert(stepPlayhead(1000, 1, true, 12000) === 2000, "shift step forward 1s");
  assert(stepPlayhead(1000, -1, true, 12000) === 0, "shift step back clamps to 0");
  assert(stepPlayhead(50, -1, false, 12000) === 0, "step back clamps to 0");
  assert(stepPlayhead(11950, 1, false, 12000) === 12000, "step forward clamps to duration");
  assert(stepPlayhead(1234.5, 1, false, 12000) === 1334.5, "fractional playhead keeps offset");
}

{
  // 选中标记 Alt 微调：步长与步进一致，夹到 [0, durationMs]。
  assert(STEP_MS === 100 && STEP_LARGE_MS === 1000, "marker nudge uses 0.1s / 1s steps");
  assert(nudgeMarkerTime(5000, 1, false, 12000) === 5100, "alt+right nudges marker +0.1s");
  assert(nudgeMarkerTime(5000, -1, false, 12000) === 4900, "alt+left nudges marker -0.1s");
  assert(nudgeMarkerTime(5000, 1, true, 12000) === 6000, "alt+shift+right nudges marker +1s");
  assert(nudgeMarkerTime(5000, -1, true, 12000) === 4000, "alt+shift+left nudges marker -1s");
  assert(nudgeMarkerTime(50, -1, false, 12000) === 0, "nudge back clamps to 0");
  assert(nudgeMarkerTime(500, -1, true, 12000) === 0, "large nudge back clamps to 0");
  assert(nudgeMarkerTime(11950, 1, false, 12000) === 12000, "nudge forward clamps to duration");
  assert(nudgeMarkerTime(11500, 1, true, 12000) === 12000, "large nudge forward clamps to duration");
  assert(nudgeMarkerTime(12000, 1, true, 12000) === 12000, "nudge at end stays at duration");
  assert(nudgeMarkerTime(3000, 1, true, 0) === 0, "zero duration clamps to 0");

  const bp = nudgeMarkerTarget({ panel: "point", breakpointId: "b1", cueId: "c1" });
  assert(bp?.kind === "breakpoint" && bp.id === "b1", "point mode prefers the selected breakpoint over a cue");
  const cueInPoint = nudgeMarkerTarget({ panel: "point", breakpointId: null, cueId: "c1" });
  assert(cueInPoint?.kind === "cue" && cueInPoint.id === "c1", "point mode without breakpoint falls back to cue");
  const cueInFilm = nudgeMarkerTarget({ panel: "film", breakpointId: "b1", cueId: "c1" });
  assert(cueInFilm?.kind === "cue", "outside point mode the selected cue is nudged");
  const cueInClip = nudgeMarkerTarget({ panel: "clip", breakpointId: null, cueId: "c1" });
  assert(cueInClip?.kind === "cue", "clip mode still nudges a selected cue");
  assert(nudgeMarkerTarget({ panel: "clip", breakpointId: null, cueId: null }) === null, "clip selection alone is not nudged");
  assert(nudgeMarkerTarget({ panel: "film", breakpointId: null, cueId: null }) === null, "no selected marker means no nudge target");

  const labels = SHORTCUT_HELP_ROWS.map((row) => `${row.keys.join(" ")} ${row.label}`).join("\n");
  assert(labels.includes("Alt + ← / → 选中的断点 / 参考分割微调"), "shortcut help mentions alt+arrow marker nudge");
}

{
  const markers = timeMarkers(
    [
      { id: "b2", timeMs: 6000 },
      { id: "b1", timeMs: 2000 },
    ],
    [
      { id: "c1", timeMs: 4000 },
      { id: "c-same", timeMs: 6000 },
      { id: "c2", timeMs: 9000 },
    ],
  );
  assert(markers.map((m) => m.timeMs).join(",") === "2000,4000,6000,9000", "markers merged and sorted by time");
  assert(markers[2].kind === "breakpoint" && markers[2].id === "b2", "coincident cue yields to breakpoint");
  assert(adjacentMarker(markers, 0, 1)?.id === "b1", "next from start is first marker");
  assert(adjacentMarker(markers, 2000, 1)?.id === "c1", "next skips marker under playhead");
  assert(adjacentMarker(markers, 5000, -1)?.id === "c1", "previous marker before playhead");
  assert(adjacentMarker(markers, 6000, -1)?.id === "c1", "previous skips marker under playhead");
  assert(adjacentMarker(markers, 6000, 1)?.kind === "cue", "next after breakpoint is cue");
  assert(adjacentMarker(markers, 9000, 1) === null, "no next marker past last");
  assert(adjacentMarker(markers, 2000, -1) === null, "no previous marker before first");
  assert(adjacentMarker([], 1000, 1) === null && adjacentMarker([], 1000, -1) === null, "no markers is noop");
  assert(markerJumpDirection("[") === -1 && markerJumpDirection("]") === 1, "brackets jump markers");
  assert(markerJumpDirection("{") === 0 && markerJumpDirection("}") === 0, "shift brackets are not marker keys");
  assert(markerJumpDirection("n") === 0 && markerJumpDirection("ArrowLeft") === 0, "other keys are not marker keys");
  const points = [
    { id: "p2", timeMs: 6000 },
    { id: "p1", timeMs: 2000 },
    { id: "p3", timeMs: 9000 },
  ];
  assert(adjacentBreakpoint(points, 0, 1)?.id === "p1", "next breakpoint from start");
  assert(adjacentBreakpoint(points, 2000, 1)?.id === "p2", "next breakpoint skips the one under playhead");
  assert(adjacentBreakpoint(points, 2000.2, -1) === null, "standing on a breakpoint: no previous before first");
  assert(adjacentBreakpoint(points, 6000, -1)?.id === "p1", "previous breakpoint skips the one under playhead");
  assert(adjacentBreakpoint(points, 7000, -1)?.id === "p2", "previous breakpoint before playhead");
  assert(adjacentBreakpoint(points, 9000, 1) === null, "no next breakpoint past last");
  assert(adjacentBreakpoint([], 3000, 1) === null && adjacentBreakpoint([], 3000, -1) === null, "no breakpoints: no target");
}

{
  assert(nextPreviewRate(0.5) === 1 && nextPreviewRate(1) === 2 && nextPreviewRate(2) === 0.5, "preview rate cycles 0.5 -> 1 -> 2 -> 0.5");
  assert(previewRateLabel(0.5) === "0.5×" && previewRateLabel(1) === "1×" && previewRateLabel(2) === "2×", "preview rate label uses ×");
  assert(isRateToggleKey("\\"), "backslash toggles preview rate");
  assert(!isRateToggleKey("|") && !isRateToggleKey("r") && !isRateToggleKey("[") && !isRateToggleKey("]"), "other keys are not rate keys");
  // 倍速只缩放播放推进的时间差；步进仍是绝对 0.1 / 1 秒。
  assert(advancePlayhead(0, 16 * 2, 12000, null, false).playheadMs === 32, "2x doubles playback advance");
  assert(advancePlayhead(0, 16 * 0.5, 12000, null, false).playheadMs === 8, "0.5x halves playback advance");
  assert(stepPlayhead(0, 1, false, 12000) === 100 && stepPlayhead(0, 1, true, 12000) === 1000, "stepping ignores preview rate");
}

{
  // Alt 吸附：阈值 = max(400ms, 时长 1%)。
  assert(snapThresholdMs(12000) === 400, "short film uses 400ms snap threshold");
  assert(snapThresholdMs(40000) === 400, "40s film threshold is exactly 400ms");
  assert(snapThresholdMs(180000) === 1800, "long film uses 1% of duration");
  assert(snapPlayhead(5000, [], 12000) === 5000, "no markers: playhead unchanged");
  const markers = timeMarkers(
    [
      { id: "b1", timeMs: 2000 },
      { id: "b2", timeMs: 6000 },
    ],
    [
      { id: "c1", timeMs: 4000 },
      { id: "c-same", timeMs: 6000 },
      { id: "c2", timeMs: 9000 },
    ],
  );
  assert(snapPlayhead(2300, markers, 12000) === 2000, "snap to breakpoint within 400ms");
  assert(snapPlayhead(4200, markers, 12000) === 4000, "snap to cue within 400ms");
  assert(snapPlayhead(2400, markers, 12000) === 2000, "snap at exactly 400ms threshold");
  assert(snapPlayhead(2401, markers, 12000) === 2401, "beyond threshold: no snap");
  assert(snapPlayhead(3000, markers, 12000) === 3000, "midway between markers outside threshold: no snap");
  assert(snapPlayhead(3000, markers, 180000) === 2000, "long film: 1000ms within 1800ms threshold snaps");
  assert(snapPlayhead(6300, markers, 12000) === 6000, "coincident cue/breakpoint snaps to that time");
  assert(markers.find((m) => m.timeMs === 6000)?.kind === "breakpoint", "coincident marker is the breakpoint");
  assert(snapPlayhead(3000, timeMarkers([{ id: "b", timeMs: 2000 }], [{ id: "c", timeMs: 4000 }]), 180000) === 2000, "equidistant markers pick the earlier one");
}


{
  // 页面标题：有工作区名时「{name} · Htmlcise」，否则「Htmlcise」。
  assert(APP_TITLE === "Htmlcise", "app title base");
  assert(documentTitleFor("demo") === "demo · Htmlcise", "title with workspace name");
  assert(documentTitleFor(null) === "Htmlcise", "title without workspace (null)");
  assert(documentTitleFor(undefined) === "Htmlcise", "title without workspace (undefined)");
  assert(documentTitleFor("") === "Htmlcise", "title with empty name");
  assert(documentTitleFor("   ") === "Htmlcise", "title with blank name");
}

{
  // 快捷键帮助：? 打开 / 关闭；输入框里、设置层开着时不抢；帮助开着时 Esc 只关帮助。
  assert(isHelpToggleKey("?"), "? toggles shortcut help");
  assert(!isHelpToggleKey("/") && !isHelpToggleKey("？") && !isHelpToggleKey("h"), "slash / fullwidth question mark are not help keys");
  const base = { helpOpen: false, settingsOpen: false, typing: false };
  assert(helpKeyAction({ ...base, key: "?" }) === "open", "? opens help");
  assert(helpKeyAction({ ...base, key: "?", helpOpen: true }) === "close", "? closes open help");
  assert(helpKeyAction({ ...base, key: "?", typing: true }) === "none", "? in a text field types a question mark");
  assert(helpKeyAction({ ...base, key: "?", settingsOpen: true }) === "none", "? does not steal while settings open");
  assert(helpKeyAction({ ...base, key: "?", helpOpen: true, typing: true }) === "close", "? closes help even if focus is editable");
  assert(helpKeyAction({ ...base, key: "?", ctrlKey: true }) === "none", "ctrl+? is not help");
  assert(helpKeyAction({ ...base, key: "?", metaKey: true }) === "none", "cmd+? is not help");
  assert(helpKeyAction({ ...base, key: "?", altKey: true }) === "none", "alt+? is not help");
  assert(helpKeyAction({ ...base, key: "?", composing: true }) === "none", "IME composing ? is not help");
  assert(helpKeyAction({ ...base, key: "Escape", helpOpen: true }) === "close", "escape closes open help");
  assert(helpKeyAction({ ...base, key: "Escape", helpOpen: true, composing: true }) === "close", "escape closes help while composing");
  assert(helpKeyAction({ ...base, key: "Escape" }) === "none", "escape with help closed keeps old behavior");
  assert(helpKeyAction({ ...base, key: " ", helpOpen: true }) === "none", "space is not a help key");
  const labels = SHORTCUT_HELP_ROWS.map((row) => `${row.keys.join(" ")} ${row.label}`).join("\n");
  for (const needle of ["空格", "← / →", ", / .", "Shift", "[ / ]", "\\", "Home / End", "Delete", "Ctrl/Cmd+Z", "Ctrl/Cmd+Shift+Z", "Ctrl/Cmd+Y", "Ctrl/Cmd+S", "Ctrl/Cmd+O", "Esc", "Alt + 拖时间轴", "?"]) {
    assert(labels.includes(needle), `shortcut help lists ${needle}`);
  }
  const html = readFileSync(path.join(process.cwd(), "index.html"), "utf8");
  assert(html.includes('id="help-layer"') && html.includes('id="help-toggle"') && html.includes('id="help-list"'), "help overlay and topbar ? button exist");
}

{
  // 预览 iframe 不吞快捷键：不进 Tab 序列，且点击穿透到 .frame（焦点不会掉进 iframe）。
  const html = readFileSync(path.join(process.cwd(), "index.html"), "utf8");
  const tag = html.match(/<iframe id="preview"[^>]*>/)?.[0] ?? "";
  assert(tag.includes('tabindex="-1"'), "preview iframe has tabindex=-1");
  assert(tag.includes('sandbox="allow-scripts"') && !tag.includes("allow-same-origin"), "preview iframe sandbox unchanged");
  const css = readFileSync(path.join(process.cwd(), "src/style.css"), "utf8");
  const rule = css.match(/\.frame iframe \{[^}]*\}/)?.[0] ?? "";
  assert(/pointer-events:\s*none/.test(rule), "preview iframe lets pointer events through to .frame");
}

{
  // 复制成片代码 + Backspace 删除。
  assert(isDeleteSelectionKey("Delete") && isDeleteSelectionKey("Backspace"), "Delete and Backspace both delete the selection");
  assert(!isDeleteSelectionKey("Back") && !isDeleteSelectionKey(" "), "other keys are not delete keys");
  assert(!hasFilmCode("") && !hasFilmCode("  \n\t "), "blank film code counts as no code");
  assert(hasFilmCode("root.x"), "non-empty film code counts");
  assert(NO_FILM_CODE_MESSAGE === "还没有成片代码", "empty copy message");
  assert(copyCodeStatus(true).tone === "ok" && copyCodeStatus(true).message === "已复制成片代码", "copy success status");
  assert(copyCodeStatus(false).tone === "error", "copy failure is an error status");

  const labels = SHORTCUT_HELP_ROWS.map((row) => `${row.keys.join(" ")} ${row.label}`).join("\n");
  assert(labels.includes("Delete / Backspace"), "shortcut help lists Backspace");
  assert(labels.includes("复制代码按钮"), "shortcut help lists the copy-code button");

  const html = readFileSync(path.join(process.cwd(), "index.html"), "utf8");
  const exportMenuAt = html.indexOf('id="export-menu"');
  const copyAt = html.indexOf('id="copy-code"');
  assert(exportMenuAt > 0 && copyAt > exportMenuAt, "copy-code button sits inside export-menu");

  // clipboard API 成功：直接用，不走降级。
  const written: string[] = [];
  assert(await writeClipboardText("abc", { writeText: async (t) => void written.push(t) }, undefined), "clipboard API write succeeds");
  assert(written.join("") === "abc", "clipboard API receives the text");

  // clipboard API 被拒：降级到临时 textarea + execCommand("copy")，并移除 textarea、还原焦点。
  function fakeDoc(execOk: boolean) {
    const removed: string[] = [];
    const commands: string[] = [];
    let focusedBack = 0;
    const area = {
      value: "",
      style: {} as Record<string, string>,
      setAttribute() {},
      select() {},
      setSelectionRange() {},
      remove() {
        removed.push("area");
      },
    };
    const doc = {
      activeElement: { focus: () => void (focusedBack += 1) },
      body: { appendChild() {} },
      createElement: () => area,
      execCommand: (cmd: string) => {
        commands.push(`${cmd}:${area.value}`);
        return execOk;
      },
    } as unknown as Document;
    return { doc, removed, commands, focusedBack: () => focusedBack };
  }
  const rejected = { writeText: async () => Promise.reject(new Error("denied")) };
  const f1 = fakeDoc(true);
  assert(await writeClipboardText("code-1", rejected, f1.doc), "falls back to textarea when clipboard API rejects");
  assert(f1.commands.join(",") === "copy:code-1", "fallback copies the textarea content");
  assert(f1.removed.length === 1 && f1.focusedBack() === 1, "fallback removes textarea and restores focus");
  const f2 = fakeDoc(false);
  assert((await writeClipboardText("code-2", undefined, f2.doc)) === false, "no clipboard API and execCommand false reports failure");
  const f3 = fakeDoc(true);
  assert(await writeClipboardText("code-3", undefined, f3.doc), "no clipboard API falls back to textarea");
}

{
  // 点击时间输入精确位置：解析秒数与 分:秒，夹到 [0, durationMs]，非法返回 null。
  const D = 180000;
  const cases: Array<[string, number | null]> = [
    ["12", 12000],
    ["12.5", 12500],
    ["0", 0],
    [".5", 500],
    ["  3  ", 3000],
    ["1:05", 65000],
    ["1:05.2", 65200],
    ["2:59.9", 179900],
    ["0:00", 0],
    ["0:05.2", 5200],
    ["0:5", 5000],
    ["0:00.25", 250],
    ["", null],
    ["   ", null],
    ["abc", null],
    ["-1", null],
    ["1:60", null],
    ["1:75", null],
    ["1:2:03", null],
    ["1:", null],
    [":05", null],
    ["1.2.3", null],
    ["12s", null],
    ["1e1", null],
    ["1:05.", null],
  ];
  for (const [text, want] of cases) {
    const got = parseTimeInput(text, D);
    assert(got === want, `parseTimeInput(${JSON.stringify(text)}) = ${got}, want ${want}`);
  }
  assert(parseTimeInput("12.5", 12000) === 12000, "seconds beyond duration clamp to duration");
  assert(parseTimeInput("999", D) === D, "large seconds clamp to duration");
  assert(parseTimeInput("10:00", D) === D, "clock beyond duration clamps to duration");
  assert(parseTimeInput("5", 0) === 0, "zero duration clamps to 0");
  assert(parseTimeInput("0:11.9996", 12000) === 12000, "rounds to nearest ms then clamps");
  assert(parseTimeInput("0:01.2345", D) === 1235, "fractional seconds round to nearest ms");

  const html = readFileSync(path.join(process.cwd(), "index.html"), "utf8");
  for (const id of ["now", "monitor-time"]) {
    const re = new RegExp(`<span class="time-jump"><span id="${id}"[^>]*class="[^"]*time-jump-label|<span class="time-jump"><span id="${id}"`);
    assert(re.test(html), `#${id} is wrapped as a clickable time-jump label`);
  }
  assert((html.match(/class="time-jump-input[ "]/g) ?? []).length === 2, "two inline time inputs exist");
  const labels = SHORTCUT_HELP_ROWS.map((row) => `${row.keys.join(" ")} ${row.label}`).join("\n");
  assert(labels.includes("点击时间 可输入精确位置"), "shortcut help mentions clicking the time to type an exact position");
}


{
  // 时间轴滚轮缩放：倍率夹取、档位、锚点 scrollLeft、zoom≠1 时 clientX→时间。
  assert(TIMELINE_ZOOM_MIN === 1 && TIMELINE_ZOOM_MAX === 8, "timeline zoom range is 1×～8×");
  assert(TIMELINE_ZOOM_STEPS[0] === 1 && TIMELINE_ZOOM_STEPS[TIMELINE_ZOOM_STEPS.length - 1] === 8, "zoom steps start at 1 and end at 8");
  assert(clampTimelineZoom(0) === 1 && clampTimelineZoom(-3) === 1, "zoom below min clamps to 1");
  assert(clampTimelineZoom(99) === 8 && clampTimelineZoom(8.1) === 8, "zoom above max clamps to 8");
  assert(clampTimelineZoom(2.5) === 2.5, "in-range zoom unchanged");
  assert(clampTimelineZoom(Number.NaN) === 1 && clampTimelineZoom(Number.POSITIVE_INFINITY) === 1, "non-finite zoom clamps to min");
  assert(zoomAfterWheel(1, -100) === 1.25, "wheel up from 1× goes to 1.25×");
  assert(zoomAfterWheel(1.25, -1) === 1.5, "wheel up steps to next zoom");
  assert(zoomAfterWheel(8, -1) === 8, "wheel up at max stays 8×");
  assert(zoomAfterWheel(1.25, 1) === 1, "wheel down steps to previous zoom");
  assert(zoomAfterWheel(1, 1) === 1, "wheel down at min stays 1×");
  assert(zoomAfterWheel(2.2, -1) === 2.5, "between steps: wheel up picks next higher step");
  assert(zoomAfterWheel(2.2, 1) === 2, "between steps: wheel down picks next lower step");
  assert(zoomAfterWheel(2, 0) === 2, "zero deltaY leaves zoom unchanged");

  // 指针在可视区中点：1×→2× 时 scrollLeft 应变为半个视口，中点时间不变。
  assert(
    scrollLeftForZoomAnchor({ viewportWidth: 1000, oldZoom: 1, newZoom: 2, scrollLeft: 0, pointerOffsetX: 500 }) === 500,
    "zoom 1→2 at center anchors with scrollLeft 500",
  );
  assert(
    scrollLeftForZoomAnchor({ viewportWidth: 1000, oldZoom: 2, newZoom: 1, scrollLeft: 500, pointerOffsetX: 500 }) === 0,
    "zoom 2→1 at center returns scrollLeft 0",
  );
  // 指针贴左缘放大：锚在内容起点附近，scroll 仍为 0。
  assert(
    scrollLeftForZoomAnchor({ viewportWidth: 800, oldZoom: 1, newZoom: 4, scrollLeft: 0, pointerOffsetX: 0 }) === 0,
    "zoom in at left edge keeps scrollLeft 0",
  );
  // 指针贴右缘、已滚到头：缩小时夹到 maxScroll。
  assert(
    scrollLeftForZoomAnchor({ viewportWidth: 1000, oldZoom: 4, newZoom: 2, scrollLeft: 3000, pointerOffsetX: 1000 }) === 1000,
    "zoom out clamps scrollLeft to new max",
  );
  assert(
    scrollLeftForZoomAnchor({ viewportWidth: 0, oldZoom: 1, newZoom: 2, scrollLeft: 0, pointerOffsetX: 0 }) === 0,
    "zero viewport yields scrollLeft 0",
  );

  // zoom=2、scrollLeft=500、视口宽 1000 → contentLeft = trackLeft - 500。
  // 点视口中点（相对 track 左 +500）应对应内容 1000/2000 = 一半时长。
  assert(
    timeFromTrackX({ clientX: 1500, contentLeft: 500, contentWidth: 2000, durationMs: 12000 }) === 6000,
    "zoom 2 scrolled: mid viewport maps to mid duration",
  );
  assert(
    timeFromTrackX({ clientX: 500, contentLeft: 500, contentWidth: 2000, durationMs: 12000 }) === 0,
    "content left edge maps to 0",
  );
  assert(
    timeFromTrackX({ clientX: 2500, contentLeft: 500, contentWidth: 2000, durationMs: 12000 }) === 12000,
    "content right edge maps to duration",
  );
  assert(
    timeFromTrackX({ clientX: 1000, contentLeft: 0, contentWidth: 1000, durationMs: 10000 }) === 10000,
    "zoom 1 right edge maps to duration",
  );
  assert(timeFromTrackX({ clientX: 100, contentLeft: 0, contentWidth: 0, durationMs: 12000 }) === 0, "zero content width → 0");
  assert(timeFromTrackX({ clientX: 100, contentLeft: 0, contentWidth: 1000, durationMs: 0 }) === 0, "zero duration → 0");

  // 锚点换算：放大前后同一 pointerOffset 应对同一时间（用 timeFromTrackX 模拟）。
  {
    const viewport = 1000;
    const duration = 10000;
    const pointerOffsetX = 400;
    const oldZoom = 1;
    const newZoom = 2;
    const oldScroll = 0;
    const oldContentLeft = 0; // trackLeft=0
    const oldTime = timeFromTrackX({
      clientX: pointerOffsetX,
      contentLeft: oldContentLeft - oldScroll,
      contentWidth: viewport * oldZoom,
      durationMs: duration,
    });
    const newScroll = scrollLeftForZoomAnchor({
      viewportWidth: viewport,
      oldZoom,
      newZoom,
      scrollLeft: oldScroll,
      pointerOffsetX,
    });
    const newTime = timeFromTrackX({
      clientX: pointerOffsetX,
      contentLeft: 0 - newScroll,
      contentWidth: viewport * newZoom,
      durationMs: duration,
    });
    assert(oldTime === 4000 && newTime === 4000, `anchor keeps time under pointer (old=${oldTime}, new=${newTime})`);
  }

  const labels = SHORTCUT_HELP_ROWS.map((row) => `${row.keys.join(" ")} ${row.label}`).join("\n");
  assert(labels.includes("Ctrl/Cmd + 滚轮 时间轴横向缩放"), "shortcut help mentions timeline ctrl/cmd wheel zoom");
}

{
  // 复制断点：源断点 + 1 秒，prompt 一并复制，原断点不动。
  assert(DUPLICATE_OFFSET_MS === 1_000, "duplicate offset is 1s");
  let base = createDefaultProject();
  const a = addBreakpoint(base, 3_000);
  assert(a.ok, "dup setup breakpoint");
  if (!a.ok) throw new Error("unreachable");
  base = setBreakpointPrompt(a.project, a.id, "红球弹起");
  const dup = duplicateBreakpoint(base, a.id);
  assert(dup.ok, "duplicate breakpoint ok");
  if (!dup.ok) throw new Error("unreachable");
  const copy = dup.project.breakpoints.find((item) => item.id === dup.id);
  assert(copy?.timeMs === 4_000, `duplicate breakpoint at +1s (got ${copy?.timeMs})`);
  assert(copy?.prompt === "红球弹起", "duplicate breakpoint copies prompt");
  assert(dup.id !== a.id && dup.project.breakpoints.length === 2, "duplicate breakpoint adds a new id");
  assert(dup.project.breakpoints.find((item) => item.id === a.id)?.timeMs === 3_000, "source breakpoint unchanged");
  assert(parseProject(JSON.parse(JSON.stringify(dup.project))) !== null, "duplicated breakpoints parse back");

  // 源在片尾：+1s 越界，往回夹；片尾离源太近，取源左侧最近空位（源 - 250ms）。
  let tail = createDefaultProject();
  const t = addBreakpoint(tail, 12_000);
  assert(t.ok, "tail setup");
  if (!t.ok) throw new Error("unreachable");
  const tailDup = duplicateBreakpoint(t.project, t.id);
  assert(tailDup.ok, "duplicate tail breakpoint ok");
  if (!tailDup.ok) throw new Error("unreachable");
  assert(
    tailDup.project.breakpoints.find((item) => item.id === tailDup.id)?.timeMs === 12_000 - MIN_GAP_MS,
    "tail duplicate clamps back to nearest free slot",
  );

  // 右侧 +1s 被别的断点占住、且右侧更挤：取最近空位。
  let crowd = createDefaultProject();
  for (const time of [3_000, 4_000, 4_250]) {
    const added = addBreakpoint(crowd, time);
    assert(added.ok, `crowd setup ${time}`);
    if (!added.ok) throw new Error("unreachable");
    crowd = added.project;
  }
  const crowdSource = crowd.breakpoints.find((item) => item.timeMs === 3_000)!;
  const crowdDup = duplicateBreakpoint(crowd, crowdSource.id);
  assert(crowdDup.ok, "crowd duplicate ok");
  if (!crowdDup.ok) throw new Error("unreachable");
  const crowdCopy = crowdDup.project.breakpoints.find((item) => item.id === crowdDup.id)!;
  // 候选空位：2750（左）、3750（3s 与 4s 之间）、4500（4.25s 右侧）。离 4000 最近的是 3750。
  assert(crowdCopy.timeMs === 3_750, `crowd duplicate nearest free slot (got ${crowdCopy.timeMs})`);
  assert(parseProject(JSON.parse(JSON.stringify(crowdDup.project))) !== null, "crowd duplicate keeps min gap");

  assert(!duplicateBreakpoint(createDefaultProject(), "missing").ok, "duplicate missing breakpoint fails");

  // 复制片段：整体右移 1 秒，时长不变，prompt 复制。
  let clips = createDefaultProject();
  const c = addClip(clips, 2_000, 4_000);
  assert(c.ok, "dup setup clip");
  if (!c.ok) throw new Error("unreachable");
  clips = setClipPrompt(c.project, c.id, "镜头推进");
  const clipDup = duplicateClip(clips, c.id);
  assert(clipDup.ok, "duplicate clip ok");
  if (!clipDup.ok) throw new Error("unreachable");
  const clipCopy = clipDup.project.clips.find((clip) => clip.id === clipDup.id);
  assert(clipCopy?.startMs === 3_000 && clipCopy.endMs === 5_000, "duplicate clip shifts +1s keeping length");
  assert(clipCopy?.prompt === "镜头推进", "duplicate clip copies prompt");
  assert(clipDup.id !== c.id && clipDup.project.clips.length === 2, "duplicate clip adds a new id");

  // 片段贴片尾：越界整体往回夹到片尾对齐。
  const endClip = addClip(createDefaultProject(), 10_500, 12_000);
  assert(endClip.ok, "end clip setup");
  if (!endClip.ok) throw new Error("unreachable");
  const endDup = duplicateClip(endClip.project, endClip.id);
  assert(endDup.ok, "duplicate end clip ok");
  if (!endDup.ok) throw new Error("unreachable");
  const endCopy = endDup.project.clips.find((clip) => clip.id === endDup.id);
  assert(endCopy?.startMs === 10_500 && endCopy.endMs === 12_000, "end clip duplicate clamps back to film end");
  assert(!duplicateClip(createDefaultProject(), "missing").ok, "duplicate missing clip fails");

  // 双击标尺判定与倍率文字。
  assert(isRulerDoubleClick({ offsetY: 0, onMarker: false }), "ruler top is ruler");
  assert(isRulerDoubleClick({ offsetY: 21, onMarker: false }), "ruler bottom edge is ruler");
  assert(!isRulerDoubleClick({ offsetY: 22, onMarker: false }), "cue row is not ruler");
  assert(!isRulerDoubleClick({ offsetY: 10, onMarker: true }), "marker on ruler is not ruler reset");
  assert(!isRulerDoubleClick({ offsetY: -1, onMarker: false }), "above track is not ruler");
  assert(timelineZoomLabel(1) === "1×" && timelineZoomLabel(2) === "2×", "zoom label integers");
  assert(timelineZoomLabel(1.25) === "1.25×" && timelineZoomLabel(2.5) === "2.5×", "zoom label fractions");

  const labels = SHORTCUT_HELP_ROWS.map((row) => `${row.keys.join(" ")} ${row.label}`).join("\n");
  assert(labels.includes("双击标尺 复位时间轴缩放"), "shortcut help mentions ruler double-click zoom reset");
  assert(labels.includes("Ctrl/Cmd+D 复制选中的片段 / 断点"), "shortcut help mentions duplicate selection");
}

{
  // MP4 导出 API：参数校验与取消接口
  const mp4Store = createProviderStore({});
  const postMp4 = async (url: string, body: unknown) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: "POST", url });
    const res = mockResponse();
    const handled = await handleApi(req as unknown as IncomingMessage, res as unknown as ServerResponse, mp4Store);
    assert(handled, `mp4 route handled: ${url}`);
    return res;
  };
  const badStart = await postMp4("/api/export/mp4/start", { fps: 30, width: 961, height: 540, totalFrames: 30 });
  assert(badStart.statusCode === 400, "mp4 start rejects odd width");
  const tooMany = await postMp4("/api/export/mp4/start", { fps: 30, width: 1920, height: 1080, totalFrames: 99999 });
  assert(tooMany.statusCode === 400, "mp4 start rejects excessive totalFrames");
  const cancelRes = await postMp4("/api/export/mp4/cancel", { sessionId: "nonexistent" });
  assert(cancelRes.statusCode === 200, "mp4 cancel is idempotent");
}

{
  // Skill CRUD REST API：新建、读取、更新、删除、防路径穿越、禁止删除内置预设
  const skillStore = createProviderStore({});
  const tmpUserDir = path.join(tmpdir(), `awb-skills-check-${Date.now()}`);
  const callSkills = async (method: string, url: string, body?: unknown) => {
    const req = Object.assign(
      Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
      { method, url },
    );
    const res = mockResponse();
    const handled = await handleApi(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
      skillStore,
      undefined,
      tmpUserDir,
    );
    assert(handled, `skill route handled: ${method} ${url}`);
    return { status: res.statusCode, json: JSON.parse(res.body || "{}") as Record<string, unknown> };
  };

  const created = await callSkills("POST", "/api/skills", {
    slug: "test-neon-hud",
    description: "赛博霓虹 HUD 风格",
    body: "# 霓虹规范\n- 高对比度青紫配色",
  });
  assert(created.status === 200 && created.json.editable === true && created.json.source === "user", "create custom skill");

  const list = await callSkills("GET", "/api/skills");
  const skillsArr = (list.json.skills as { slug: string; editable?: boolean; source: string }[]) ?? [];
  assert(skillsArr.some((s) => s.slug === "test-neon-hud" && s.editable === true), "list includes custom skill");
  assert(skillsArr.some((s) => s.slug === "clean-diagram" && s.editable === false), "builtin skill is not editable");

  const updated = await callSkills("PUT", "/api/skills/test-neon-hud", {
    description: "更新后的简介",
    body: "# 新规范\n- 细网格",
  });
  assert(updated.status === 200 && updated.json.description === "更新后的简介", "update custom skill");

  const trav = await callSkills("POST", "/api/skills", { slug: "../escape", description: "x", body: "y" });
  assert(trav.status === 400, "reject path traversal slug");

  const delBuiltin = await callSkills("DELETE", "/api/skills/clean-diagram");
  assert(delBuiltin.status === 403, "reject deleting builtin skill");

  const delCustom = await callSkills("DELETE", "/api/skills/test-neon-hud");
  assert(delCustom.status === 200, "delete custom skill succeeds");
}


{
  // --- 多幕长片、独立字幕时间真值表、.srt 互转与分段 MP4 计划 ---
  const marked = `<!-- step:1 开场引入 -->
今天我们来拆解自动控制中的二阶系统。
先看它的标准传递函数。

<!-- step:2 阶跃响应 -->
阻尼比决定了超调量与调节时间。
`;
  const parsedScript = parseMarkedScript(marked);
  assert(parsedScript.length === 2, "parseMarkedScript detects 2 scenes");
  assert(parsedScript[0]!.id === "scene-1" && parsedScript[0]!.title === "开场引入", "scene 1 id and title");
  assert(parsedScript[0]!.lines.length === 2 && parsedScript[1]!.lines.length === 1, "lines grouped per scene");

  // 真实 durationMs 优先于语速估算
  const tt = buildScriptTimetable([
    { id: "intro", title: "开场", lines: [{ text: "第一句", durationMs: 2500 }, { text: "第二句", durationMs: 3000 }] },
    { id: "body", title: "核心", lines: [{ text: "第三句", durationMs: 4000 }] },
  ]);
  assert(tt.scenes.length === 2, "2 scenes in timetable");
  assert(tt.subtitles.length === 3, "3 subtitles in timetable");
  assert(tt.subtitles[0]!.startMs === 0 && tt.subtitles[0]!.endMs === 2500, "sub 1 exact timing");
  assert(tt.subtitles[1]!.startMs === 2950 && tt.subtitles[1]!.endMs === 5950, "sub 2 includes 450ms line gap");
  assert(tt.scenes[0]!.durationMs === 6800, "scene 1 includes 850ms scene gap");
  assert(tt.scenes[1]!.startMs === 6800 && tt.subtitles[2]!.startMs === 6800 && tt.subtitles[2]!.endMs === 10800, "scene 2 aligned");
  assert(tt.totalDurationMs === 10800, "total duration sums scenes");

  // 30 分钟长片（15 幕 × 120s = 1,800,000ms）时间表与 parseProject 校验
  const longScenesInput = Array.from({ length: 15 }, (_, i) => ({
    id: `ch-${i + 1}`,
    title: `第 ${i + 1} 章`,
    minDurationMs: 120_000,
    lines: [{ text: `这是第 ${i + 1} 章的讲解内容。`, durationMs: 5_000 }],
  }));
  const longTt = buildScriptTimetable(longScenesInput);
  assert(longTt.totalDurationMs === 1_800_000, "30-minute timetable totals 1,800,000ms");

  const longProjectRaw = {
    ...createDefaultProject(),
    durationMs: longTt.totalDurationMs,
    scenes: longTt.scenes.map((s) => ({ id: s.id, title: s.title, durationMs: s.durationMs, code: "" })),
    subtitles: longTt.subtitles,
    showSubtitles: true,
    cues: longTt.cues.map((c, i) => ({ id: `cue-${i}`, timeMs: c.timeMs, title: c.title })),
  };
  const parsedLong = parseProject(longProjectRaw);
  assert(parsedLong !== null && parsedLong.durationMs === 1_800_000 && parsedLong.scenes?.length === 15, "parseProject accepts 30-min multi-scene project");

  // 向后兼容：旧版无 scenes/subtitles 单文件项目照常解析，且超 180s 单文件仍被拒
  const legacyOk = parseProject(createDefaultProject());
  assert(legacyOk !== null && legacyOk.scenes === undefined && legacyOk.subtitles === undefined, "legacy v2 single-file project compatible");
  assert(parseProject({ ...createDefaultProject(), durationMs: 200_000 }) === null, "single-file project still rejects > 180s");

  // resolveSceneAt & getActiveSubtitle
  const scenes3 = [
    { id: "s1", title: "一", durationMs: 5000, code: "/*1*/" },
    { id: "s2", title: "二", durationMs: 6000, code: "/*2*/" },
    { id: "s3", title: "三", durationMs: 4000, code: "/*3*/" },
  ];
  const r0 = resolveSceneAt(scenes3, 0);
  const r1 = resolveSceneAt(scenes3, 5000);
  const r2 = resolveSceneAt(scenes3, 12500);
  assert(r0?.scene.id === "s1" && r0.localMs === 0, "resolveSceneAt 0 -> s1@0");
  assert(r1?.scene.id === "s2" && r1.localMs === 0, "resolveSceneAt 5000 -> s2@0");
  assert(r2?.scene.id === "s3" && r2.localMs === 1500, "resolveSceneAt 12500 -> s3@1500");

  assert(getActiveSubtitle(tt.subtitles, 1000)?.text === "第一句", "active subtitle at 1000ms");
  assert(getActiveSubtitle(tt.subtitles, 2700) === null, "gap between lines has no subtitle");
  assert(getActiveSubtitle(tt.subtitles, 7000)?.text === "第三句", "active subtitle in scene 2");

  // .srt 格式化与解析往返
  const srt = formatSrt(tt.subtitles);
  assert(srt.includes("00:00:00,000 --> 00:00:02,500") && srt.includes("第三句"), "formatSrt valid timestamps and text");
  const roundtrip = parseSrt(srt);
  assert(roundtrip.length === 3 && roundtrip[2]!.startMs === 6800 && roundtrip[2]!.text === "第三句", "parseSrt roundtrip exact");

  // 导出 HTML 嵌入多幕与字幕
  const multiHtml = buildFilmHtml({
    ...createDefaultProject(),
    durationMs: 15_000,
    scenes: scenes3,
    subtitles: tt.subtitles,
    showSubtitles: true,
  });
  assert(multiHtml.includes("const SCENES =") && multiHtml.includes("const SUBTITLES ="), "exported HTML embeds SCENES and SUBTITLES");
  assert(multiHtml.includes("subtitle-toggle") && multiHtml.includes("第一句"), "exported HTML includes subtitle toggle and text");

  // 分段 MP4 导出计划与 30 分钟帧数校验
  const plan3 = buildMp4ExportPlan({ ...createDefaultProject(), durationMs: 15_000, scenes: scenes3 }, 30);
  assert(plan3.length === 3 && plan3[0]!.frameCount === 150 && plan3[1]!.frameCount === 180 && plan3[2]!.frameCount === 120, "buildMp4ExportPlan splits by scene");
  const plan30m = buildMp4ExportPlan(parsedLong!, 30);
  const segFrames30m = plan30m.map((s) => s.frameCount);
  const total30m = segFrames30m.reduce((a, b) => a + b, 0);
  assert(total30m === 54_000 && segFrames30m.length === 15, "30-minute plan has 54,000 frames across 15 segments");
  assert(normalizeSegmentFrames(total30m, segFrames30m).length === 15, "server normalizeSegmentFrames accepts 30-min multi-segment plan");
}

console.log("self-check ok");
