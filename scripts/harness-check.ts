import { SUPERSEDED_DRAFT_CODE_PLACEHOLDER, compactSupersededDraftArgs, compactSupersededLayoutReports, runAgent, type AgentTools, type ProcessToolEntry } from "../src/agent";
import { MAX_TOOL_ROUNDS, toolRoundsCapForScenes, type ChatMessage } from "../src/agent-protocol";
import { alignCuesWithStoryboard, detectStagnantPairs, summarizeLayoutFrames, validateStoryboard } from "../src/storyboard";
import { layoutCueLabels } from "../src/timeline-ui";
import { createDefaultProject, replaceCues, setDuration } from "../src/model";
import type { TurnResult } from "../src/agent-protocol";
import { finalizeModelCode } from "../src/film-code";
import { AppError } from "../src/shared";
import { findLegacyAnime } from "../src/film-code";
import {
  MAX_HARNESS_STEPS,
  interpret,
  openingMessages,
  reviseWindowOf,
  runHarness,
  summarizeFailure,
  type ModelComplete,
  type ModelTurn,
} from "../src/harness";
import { finishedStatus } from "../src/shared";
import { runFilmFixtures } from "../src/film-fixtures";
import {
  collectAbsoluteAddTimes,
  collectResolvedAddTimes,
  outsideWindowTimelineProblem,
  scanTimelineExtentMs,
  timelineCoverageProblem,
} from "../src/timeline";
import { applyPatches, parsePatches } from "../src/patch";
import { checkStructure } from "../src/syntax";
import type { GenerateRequest } from "../src/types";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const FILM = [
  'const box = document.createElement("div");',
  'box.style.cssText = "position:absolute;left:80px;top:180px;width:120px;height:120px;background:#d7dbe2;";',
  "root.appendChild(box);",
  'const label = document.createElement("div");',
  'label.textContent = "开场";',
  'label.style.cssText = "position:absolute;left:80px;top:80px;color:#f3f4f6;font-size:28px;";',
  "root.appendChild(label);",
  "const tl = createTimeline({ autoplay: false });",
  'tl.add(box, { x: 460, duration: 900, ease: "outCubic" }, 400);',
  "tl.add(label, { opacity: [0, 1], duration: 400 }, 200);",
  'tl.add(label, { opacity: 0, duration: 400 }, 10000);',
  "return tl;",
].join("\n");

const LINE = 'tl.add(box, { x: 460, duration: 900, ease: "outCubic" }, 400);';
const FASTER = 'tl.add(box, { x: 460, duration: 500, ease: "outCubic" }, 400);';
const CSS = 'box.style.cssText = "position:absolute;left:80px;top:180px;width:120px;height:120px;background:#d7dbe2;";';

function createInput(): GenerateRequest {
  return { mode: "create", prompt: "方块向右移动", durationMs: 12_000 };
}

function reviseInput(code = FILM): GenerateRequest {
  return {
    mode: "revise",
    prompt: "再快一点",
    timeMs: 400,
    durationMs: 12_000,
    code,
    cues: [{ timeMs: 0, title: "开场" }],
  };
}

function fenced(code: string, cues = '[{"timeMs":0,"title":"开场"},{"timeMs":10000,"title":"收尾"}]'): string {
  return `\`\`\`js\n${code}\n\`\`\`\n\`\`\`json\n${cues}\n\`\`\``;
}

function patch(search: string, replace: string, cues?: string): string {
  const block = `<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`;
  if (!cues) return block;
  return `${block}\n\`\`\`json\n${cues}\n\`\`\``;
}

function scripted(responses: string[]) {
  const seen: ModelTurn[][] = [];
  let cursor = 0;
  const complete: ModelComplete = async (messages) => {
    seen.push(messages.map((message) => ({ role: message.role, content: message.content })));
    const next = responses[cursor];
    cursor += 1;
    if (next === undefined) throw new Error(`意外的第 ${cursor} 次模型调用`);
    return next;
  };
  return { complete, seen, calls: () => cursor };
}

async function check(name: string, run: () => Promise<void> | void) {
  await run();
  console.log(`ok ${name}`);
}

await check("structure accepts the film", () => {
  assert(checkStructure(FILM) === null, "film structure");
  assert(finalizeModelCode(FILM) === FILM, "film finalize");
  assert(findLegacyAnime("// anime.timeline() 不要这样写\n" + FILM) === false, "commented anime");
  assert(finalizeModelCode("// anime() 只是注释\n" + FILM).includes("return tl;"), "commented anime finalizes");
});

await check("structure rejects truncated and empty shells", () => {
  assert(checkStructure(`${FILM}\nconst label = "`) === "代码不完整：字符串或模板没有结束。", "string");
  assert(checkStructure("const label = `第${1}步`;\nreturn root;") === null, "template");
  assert(checkStructure("function setup() {}\nreturn root;") === "有空函数体。请写完整语句，不要留空壳。", "empty fn");
  assert(checkStructure("const run = () => {};\nreturn root;") === "有空函数体。请写完整语句，不要留空壳。", "empty arrow");
  assert(checkStructure("/* { ` \" */\nreturn root;") === null, "comment noise");
  const open = checkStructure(FILM.replace("}, 400);", "}, 400;"));
  assert(open === "代码不完整：括号没有成对。", `open paren: ${open}`);
});

await check("patches apply in order and reject bad search", () => {
  const sequential = applyPatches("one two", [
    { search: "one", replace: "ONE" },
    { search: "ONE", replace: "TWO" },
  ]);
  assert(sequential.ok && sequential.code === "TWO two", "sequential");
  const missed = applyPatches(FILM, [{ search: "tl.add(box, { x: 1 }, 0);", replace: FASTER }]);
  assert(!missed.ok && missed.problem.includes("第 1 块 SEARCH 没有命中原代码"), "miss");
  const duplicated = FILM.replace("root.appendChild(box);", "root.appendChild(box);\nroot.appendChild(box);");
  const many = applyPatches(duplicated, [{ search: "root.appendChild(box);", replace: "root.appendChild(label);" }]);
  assert(!many.ok && many.problem.includes("命中了 2 处"), "multi");
  const parsed = parsePatches(patch(LINE, FASTER));
  assert(parsed.ok && parsed.patches.length === 1 && parsed.patches[0]?.replace === FASTER, "parse one");
});

await check("create passes on the first step", async () => {
  const model = scripted([fenced(FILM)]);
  const result = await runHarness(createInput(), model.complete);
  assert(result.ok, "create ok");
  if (!result.ok) return;
  assert(result.steps === 1 && result.mode === "create", "create meta");
  assert(result.code === FILM, "create code");
  assert(result.cues?.length === 2 && result.cues[0]?.title === "开场", "create cues");
  assert(model.calls() === 1, "create calls");
  assert(model.seen[0]?.[0]?.content.includes("<<<<<<< SEARCH"), "system asks for patches");
});

await check("revise patch passes on the first step", async () => {
  const before = reviseInput();
  const model = scripted([
    patch(LINE, FASTER, '[{"timeMs":0,"title":"开场"},{"timeMs":400,"title":"滑过"},{"timeMs":10000,"title":"收尾"}]') +
      "\n" +
      patch('label.textContent = "开场";', 'label.textContent = "滑过";'),
  ]);
  const result = await runHarness(before, model.complete);
  assert(result.ok, "revise ok");
  if (!result.ok) return;
  assert(result.steps === 1 && result.mode === "revise", "revise meta");
  assert(result.code.includes("duration: 500"), "duration changed");
  assert(result.code.includes('label.textContent = "滑过";'), "label changed");
  assert(result.code.includes("createTimeline"), "rest remains");
  assert(!result.code.includes("duration: 900"), "old duration gone");
  assert(result.cues?.some((cue) => cue.title === "滑过"), "cues updated");
  assert(before.mode === "revise" && before.code === FILM, "input code untouched");
});

await check("search miss is fed back and then repaired", async () => {
  const model = scripted([patch("tl.add(box, { x: 1 }, 0);", FASTER), patch(LINE, FASTER)]);
  const result = await runHarness(reviseInput(), model.complete);
  assert(result.ok && result.steps === 2, "miss repaired");
  if (!result.ok) return;
  assert(result.code.includes("duration: 500"), "miss result");
  const feedback = model.seen[1]?.find((message) => message.role === "user" && message.content.includes("校验没有通过"));
  assert(feedback?.content.includes("没有命中原代码"), "miss observation");
  assert(model.seen[1]?.some((message) => message.role === "assistant" && message.content.includes("x: 1")), "assistant kept");
});

await check("repeated search is fed back and then repaired", async () => {
  const duplicated = FILM.replace("root.appendChild(box);", "root.appendChild(box);\nroot.appendChild(box);");
  const model = scripted([
    patch("root.appendChild(box);", "root.appendChild(label);"),
    patch("root.appendChild(box);\nroot.appendChild(box);", "root.appendChild(box);"),
  ]);
  const result = await runHarness(reviseInput(duplicated), model.complete);
  assert(result.ok && result.steps === 2, "multi repaired");
  if (!result.ok) return;
  assert(result.code.split("root.appendChild(box);").length === 2, "one append left");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("命中了 2 处"), "multi observation");
});

await check("truncated patch is fed back and then repaired", async () => {
  const broken = patch(LINE, 'tl.add(box, { x: 460, duration: 500, ease: "outCubic" }, 400;');
  const model = scripted([broken, patch(LINE, FASTER)]);
  const result = await runHarness(reviseInput(), model.complete);
  assert(result.ok && result.steps === 2, "syntax repaired");
  if (!result.ok) return;
  assert(result.code.includes("duration: 500"), "syntax result");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("括号没有成对"), "syntax observation");
});


await check("engine parse error is fed back then repaired", async () => {
  // checkStructure 放行、new Function 才拒：证明前端二次解析会回灌 harness。
  const broken = fenced(
    "const x = ;\nconst box = document.createElement(\"div\");\nroot.appendChild(box);\nconst tl = createTimeline({ autoplay: false, duration: 10000 });\ntl.add(box, { x: 10, duration: 500 }, 0);\nreturn tl;",
  );
  const model = scripted([broken, fenced(FILM)]);
  const result = await runHarness(createInput(), model.complete);
  assert(result.ok && result.steps === 2, "engine syntax repaired");
  if (!result.ok) return;
  assert(result.code.includes("createTimeline"), "engine syntax result");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("无法解析"), "engine parse observation");
});

await check("gsap is rejected, then a clean program is kept", async () => {
  const banned = fenced(`const box = document.createElement("div");\nroot.appendChild(box);\ngsap.to(box, { x: 120, duration: 400 });\nreturn root;`);
  const model = scripted([banned, fenced(FILM)]);
  const result = await runHarness(createInput(), model.complete);
  assert(result.ok && result.steps === 2, "gsap repaired");
  if (!result.ok) return;
  assert(!result.code.includes("gsap") && result.code.includes("createTimeline"), "gsap gone");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("禁止的库"), "gsap observation");
});

await check("legacy anime api is rejected and the original stays the base", async () => {
  const legacy = patch("const tl = createTimeline({ autoplay: false });", "const tl = anime.timeline({ autoplay: false });");
  const model = scripted([legacy, patch(LINE, 'tl.add(box, { x: 460, duration: 700, ease: "outCubic" }, 400);')]);
  const result = await runHarness(reviseInput(), model.complete);
  assert(result.ok && result.steps === 2, "anime repaired");
  if (!result.ok) return;
  assert(result.code.includes("duration: 700"), "second patch saw the original");
  assert(result.code.includes("createTimeline") && !result.code.includes("anime"), "anime gone");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("旧版 anime"), "anime observation");
});

await check("an oversized patch must be narrowed", async () => {
  const model = scripted([patch(FILM, FILM.replace("duration: 900", "duration: 500")), patch(LINE, FASTER)]);
  const result = await runHarness(reviseInput(), model.complete);
  assert(result.ok && result.steps === 2, "scope repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("几乎是整片"), "scope observation");
});

await check("a deleting patch and a hollow rewrite are rejected", async () => {
  const deleted = scripted([patch(CSS, ""), patch(LINE, FASTER)]);
  const deletedResult = await runHarness(reviseInput(), deleted.complete);
  assert(deletedResult.ok && deletedResult.steps === 2, "delete repaired");
  assert((deleted.seen[1]?.map((message) => message.content).join("\n") ?? "").includes("删掉了"), "delete observation");

  const hollow = scripted([fenced("return root;"), patch(LINE, FASTER)]);
  const hollowResult = await runHarness(reviseInput(), hollow.complete);
  assert(hollowResult.ok && hollowResult.steps === 2, "shell repaired");
  assert((hollow.seen[1]?.map((message) => message.content).join("\n") ?? "").includes("截成空壳"), "shell observation");
});

await check("the loop stops at four steps and does not invent code", async () => {
  const broken = patch(LINE, 'tl.add(box, { x: 460, duration: 500, ease: "outCubic" }, 400;');
  const input = reviseInput();
  const model = scripted([broken, broken, broken, broken]);
  const result = await runHarness(input, model.complete);
  assert(!result.ok, "stopped");
  if (result.ok) return;
  assert(result.steps === MAX_HARNESS_STEPS, "step cap");
  assert(result.message.startsWith("已重试 3 次，语法仍有错，已保留原代码"), result.message);
  assert(!("code" in result), "no replacement code");
  assert(input.mode === "revise" && input.code === FILM, "caller code preserved");
  assert(model.calls() === 4, "four calls");
});

await check("a transport error stops the loop", async () => {
  let calls = 0;
  const complete: ModelComplete = async () => {
    calls += 1;
    if (calls === 1) return patch("missing", "x");
    throw new AppError("请求超时", 504, "timeout");
  };
  let message = "";
  try {
    await runHarness(reviseInput(), complete);
  } catch (error) {
    message = error instanceof Error ? error.message : "";
  }
  assert(message === "请求超时" && calls === 2, "timeout stops");
});

await check("a same-sized full rewrite is still accepted", async () => {
  const rewritten = FILM.replace("duration: 900", "duration: 500");
  const model = scripted([fenced(rewritten, "[]")]);
  const result = await runHarness(reviseInput(), model.complete);
  assert(result.ok && result.steps === 1, "full rewrite");
  if (!result.ok) return;
  assert(result.code.includes("duration: 500") && result.code.includes("return tl;"), "rewritten film");
});

function clipInput(code = FILM): GenerateRequest {
  return {
    mode: "revise-clip",
    prompt: "这段重讲",
    startMs: 2_000,
    endMs: 6_000,
    durationMs: 12_000,
    code,
    cues: [{ timeMs: 0, title: "开场" }],
  };
}

await check("revise-clip patch passes and a miss is repaired", async () => {
  const before = clipInput();
  const hit = scripted([patch(LINE, FASTER)]);
  const result = await runHarness(before, hit.complete);
  assert(result.ok && result.steps === 1 && result.mode === "revise-clip", "clip hit");
  if (!result.ok) return;
  assert(result.code.includes("duration: 500") && result.code.includes("createTimeline"), "clip patched");
  assert(before.mode === "revise-clip" && before.code === FILM, "clip input untouched");
  const user = hit.seen[0]?.find((message) => message.role === "user")?.content ?? "";
  assert(user.includes("整段逻辑重写") && user.includes("保持连贯") && user.includes(FILM), "clip prompt");

  const missed = scripted([patch("tl.add(box, { x: 1 }, 0);", FASTER), patch(LINE, FASTER)]);
  const repaired = await runHarness(clipInput(), missed.complete);
  assert(repaired.ok && repaired.steps === 2, "clip miss repaired");
  const feedback = missed.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("没有命中原代码"), "clip miss observation");
});

await check("revise-clip rejects a hollow rewrite and an oversized patch", async () => {
  const hollow = scripted([fenced("return root;", "[]"), patch(LINE, FASTER)]);
  const hollowResult = await runHarness(clipInput(), hollow.complete);
  assert(hollowResult.ok && hollowResult.steps === 2, "clip shell repaired");
  assert((hollow.seen[1]?.map((message) => message.content).join("\n") ?? "").includes("截成空壳"), "clip shell observation");

  const wide = scripted([patch(FILM, FILM.replace("duration: 900", "duration: 500")), patch(LINE, FASTER)]);
  const wideResult = await runHarness(clipInput(), wide.complete);
  assert(wideResult.ok && wideResult.steps === 2, "clip scope repaired");
  assert((wide.seen[1]?.map((message) => message.content).join("\n") ?? "").includes("几乎是整片"), "clip scope observation");
});

await check("revise-clip stops at four steps and keeps the original", async () => {
  const broken = patch(LINE, 'tl.add(box, { x: 460, duration: 500, ease: "outCubic" }, 400;');
  const input = clipInput();
  const model = scripted([broken, broken, broken, broken]);
  const result = await runHarness(input, model.complete);
  assert(!result.ok, "clip stopped");
  if (result.ok) return;
  assert(result.steps === MAX_HARNESS_STEPS && result.mode === "revise-clip", "clip step cap");
  assert(result.message.startsWith("已重试 3 次，语法仍有错，已保留原代码"), result.message);
  assert(!("code" in result), "clip has no replacement");
  assert(input.mode === "revise-clip" && input.code === FILM, "clip caller preserved");
});

await check("only the selected skill body is injected", async () => {
  const messages = openingMessages(createInput(), [{ name: "geometric-intuition", body: "数值刻度要能读" }]);
  assert(messages[0].content.includes("数值刻度要能读"), "selected");
  assert(!messages[0].content.includes("左推导右示意图"), "unselected blackboard");
  assert(!messages[0].content.includes("留白大于装饰"), "unselected diagram");
  assert(!messages[1].content.includes("数值刻度要能读"), "user message stays the request");
  const model = scripted([fenced(FILM, "[]")]);
  const result = await runHarness(createInput(), model.complete, [{ name: "geometric-intuition", body: "数值刻度要能读" }]);
  assert(result.ok && result.steps === 1, "skill does not change the loop");
  assert(model.seen[0][0].content.includes("数值刻度要能读"), "harness keeps the skill");
  assert(!model.seen[0][0].content.includes("留白大于装饰"), "harness omits other skills");
});

await check("revise-clip injects only the selected skill", async () => {
  const input = clipInput();
  const skills = [{ name: "geometric-intuition", body: "数值刻度要能读" }];
  const messages = openingMessages(input, skills);
  assert(messages[0].content.includes("数值刻度要能读"), "clip selected skill");
  assert(!messages[0].content.includes("左推导右示意图"), "clip unselected blackboard");
  assert(!messages[0].content.includes("留白大于装饰"), "clip unselected diagram");
  assert(messages[1].content.includes("整段逻辑重写") && messages[1].content.includes("保持连贯"), "clip focus");
  assert(!messages[1].content.includes("数值刻度要能读"), "clip user omits the skill body");
  const model = scripted([patch(LINE, FASTER)]);
  const result = await runHarness(input, model.complete, skills);
  assert(result.ok && result.steps === 1 && result.mode === "revise-clip", "clip with skill");
  assert(model.seen[0][0].content.includes("数值刻度要能读"), "clip harness skill");
  assert(!model.seen[0][0].content.includes("留白大于装饰"), "clip harness omits other skills");
});

await check("status copy stays short", () => {
  assert(finishedStatus("create", 1) === "已生成", "create once");
  assert(finishedStatus("revise", 2) === "已修改 · 2 步", "revise twice");
  assert(finishedStatus("revise-clip", 2) === "已修改片段 · 2 步", "clip twice");
});

await check("timeline coverage rejects early cues then accepts a spread film", async () => {
  const early = fenced(FILM, '[{"timeMs":0,"title":"开场"},{"timeMs":2000,"title":"前段"}]');
  const good = fenced(FILM);
  const model = scripted([early, good]);
  const result = await runHarness(createInput(), model.complete);
  assert(result.ok && result.steps === 2, "coverage repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("参考分割"), "coverage observation");
});

await check("timeline coverage rejects short add positions", async () => {
  const short = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    'tl.add(box, { x: 40, duration: 400 }, 200);',
    "return tl;",
  ].join("\n");
  const model = scripted([fenced(short, "[]"), fenced(FILM, "[]")]);
  const result = await runHarness(createInput(), model.complete);
  assert(result.ok && result.steps === 2, "short timeline repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("时间轴"), "short timeline observation");
});

await check("relative += chain spans a long film", () => {
  const lines = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
  ];
  for (let index = 0; index < 100; index += 1) {
    lines.push('tl.add(box, { x: 10, duration: 200 }, "+=1000");');
  }
  lines.push("return tl;");
  const code = lines.join("\n");
  const extent = scanTimelineExtentMs(code);
  assert(extent !== null && extent >= 100_000, "relative extent");
  assert(
    timelineCoverageProblem(120_000, code, [
      { timeMs: 0, title: "开场" },
      { timeMs: 30000, title: "展开" },
      { timeMs: 60000, title: "深入" },
      { timeMs: 100000, title: "收尾" },
    ]) === null,
    "relative coverage ok",
  );
});

await check("short relative chain is rejected then repaired", async () => {
  const short = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    'tl.add(box, { x: 10, duration: 200 }, "+=1000");',
    'tl.add(box, { x: 10, duration: 200 }, "+=1000");',
    "return tl;",
  ].join("\n");
  const spread = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    'tl.add(box, { x: 10, duration: 200 }, 400);',
    'tl.add(box, { x: 20, duration: 800 }, 100000);',
    "return tl;",
  ].join("\n");
  const model = scripted([
    fenced(short, "[]"),
    fenced(
      spread,
      '[{"timeMs":0,"title":"开场"},{"timeMs":30000,"title":"展开"},{"timeMs":60000,"title":"深入"},{"timeMs":100000,"title":"收尾"}]',
    ),
  ]);
  const result = await runHarness({ mode: "create", prompt: "铺开", durationMs: 120_000 }, model.complete);
  assert(result.ok && result.steps === 2, "relative short repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("时间轴"), "relative observation");
});

await check("missing createTimeline is rejected then repaired", async () => {
  const bare = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "return box;",
  ].join("\n");
  const fixed = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    'tl.add(box, { x: 10, duration: 400 }, 200);',
    'tl.add(box, { x: 20, duration: 800 }, 10000);',
    "return tl;",
  ].join("\n");
  const model = scripted([fenced(bare, "[]"), fenced(fixed, "[]")]);
  const result = await runHarness(createInput(), model.complete);
  assert(result.ok && result.steps === 2, "createTimeline repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("createTimeline"), "createTimeline observation");
});

await check("single duration blanket is rejected then repaired", async () => {
  const blanket = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    'tl.add(box, { opacity: 1, duration: 110000 }, 0);',
    "return tl;",
  ].join("\n");
  const fixed = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    'tl.add(box, { opacity: [0, 1], duration: 800 }, 400);',
    'tl.add(box, { x: 40, duration: 900 }, 100000);',
    "return tl;",
  ].join("\n");
  const cues =
    '[{"timeMs":0,"title":"开场"},{"timeMs":30000,"title":"展开"},{"timeMs":60000,"title":"深入"},{"timeMs":100000,"title":"收尾"}]';
  const model = scripted([fenced(blanket, cues), fenced(fixed, cues)]);
  const result = await runHarness({ mode: "create", prompt: "铺开", durationMs: 120_000 }, model.complete);
  assert(result.ok && result.steps === 2, "blanket repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("单段 duration"), "blanket observation has number");
  assert(feedback.includes("110000"), "blanket observation literal");
});

await check("sparse cues on long film are rejected then repaired", async () => {
  const code = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    'tl.add(box, { x: 10, duration: 400 }, 200);',
    'tl.add(box, { x: 20, duration: 800 }, 100000);',
    "return tl;",
  ].join("\n");
  const sparse = '[{"timeMs":0,"title":"开场"},{"timeMs":100000,"title":"收尾"}]';
  const dense =
    '[{"timeMs":0,"title":"开场"},{"timeMs":30000,"title":"展开"},{"timeMs":60000,"title":"深入"},{"timeMs":100000,"title":"收尾"}]';
  const model = scripted([fenced(code, sparse), fenced(code, dense)]);
  const result = await runHarness({ mode: "create", prompt: "铺开", durationMs: 120_000 }, model.complete);
  assert(result.ok && result.steps === 2, "sparse cues repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("参考分割只有"), "sparse observation");
  assert(feedback.includes("至少需要 4"), "sparse need count");
});

await check("create prompt asks to spread near the end", () => {
  const messages = openingMessages({ mode: "create", prompt: "祖暅", durationMs: 120_000 });
  const user = messages.find((message) => message.role === "user")?.content ?? "";
  const system = messages.find((message) => message.role === "system")?.content ?? "";
  assert(user.includes("接近片尾"), "user near end");
  assert(user.includes("96000"), "user floor number");
  assert(system.includes("保留推导链") && system.includes("window.AWB"), "system derivation first principles and AWB helper");
  assert(system.includes("反 PPT") && system.includes("图式同步"), "system anti-PPT derivation continuity");
  assert(user.includes("保留推导链") && user.includes("PPT"), "user derivation continuity");
  assert(!system.includes("方块向右"), "old short demo gone");
});

await check("unscannable relative marker is not false-rejected", () => {
  const code = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    'tl.add(box, { x: 10, duration: 200 }, "+=1000");',
    'tl.add(box, { x: 10, duration: 200 }, "<");',
    "return tl;",
  ].join("\n");
  assert(scanTimelineExtentMs(code) === null, "unscannable extent");
  assert(timelineCoverageProblem(12_000, code, []) === null, "no false reject");
});




await check("film fixtures stay red/green", () => {
  const { ok, results } = runFilmFixtures();
  assert(ok, results.filter((item) => !item.ok).map((item) => `${item.id}: ${item.detail}`).join("; ") || "fixtures failed");
  assert(results.length >= 6, "fixture count");
  const ids = new Set(results.map((item) => item.id));
  for (const id of [
    "bad-missing-createTimeline",
    "bad-single-duration-blanket",
    "bad-cues-clustered-in-first-30s",
    "bad-cues-sparse",
    "bad-cues-empty",
    "good-spread-multistep",
  ]) {
    assert(ids.has(id), `missing fixture ${id}`);
  }
});

await check("summarizeFailure keeps concrete numbers", () => {
  const message = summarizeFailure(
    "时间轴里扫到的最晚时刻约 1200ms，整片 120000ms；请把 createTimeline / add 的位置铺开到至少 96000ms（接近片尾），不要把后半段留空。",
    4,
  );
  assert(message.includes("已重试 3 次"), "retry count");
  assert(message.includes("时间轴仍未铺满"), "kind");
  assert(message.includes("1200ms") && message.includes("96000ms"), "numbers kept");
});

await check("outside absolute times are conserved across a clip window", () => {
  const times = collectAbsoluteAddTimes(FILM);
  assert(times && times.includes(200) && times.includes(400) && times.includes(10000), "collect abs");
  const droppedTail = FILM.replace(
    'tl.add(label, { opacity: 0, duration: 400 }, 10000);',
    'tl.add(label, { opacity: 0, duration: 400 }, 200);',
  );
  const mid = outsideWindowTimelineProblem(FILM, droppedTail, 2_000, 6_000);
  assert(mid && mid.includes("圈定范围外") && mid.includes("10000"), `mid: ${mid}`);
  const lateWindow = outsideWindowTimelineProblem(
    FILM,
    FILM.replace("}, 200);", "}, 9000);"),
    8_000,
    12_000,
  );
  assert(lateWindow && lateWindow.includes("200"), `head: ${lateWindow}`);
  const local = FILM.replace("duration: 900", "duration: 500");
  assert(outsideWindowTimelineProblem(FILM, local, 0, 2_000) === null, "local ok");
  const window = reviseWindowOf(reviseInput());
  assert(window && window.startMs === 0 && window.endMs === 8_400, `near window ${JSON.stringify(window)}`);
});

await check("revise-clip rejects wiping the tail outside the window", async () => {
  const bad = patch(
    'tl.add(label, { opacity: 0, duration: 400 }, 10000);',
    'tl.add(label, { opacity: 0, duration: 400 }, 200);',
  );
  const good = patch(LINE, FASTER);
  const model = scripted([bad, good]);
  const result = await runHarness(clipInput(), model.complete);
  assert(result.ok && result.steps === 2, "tail wipe repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("圈定范围外") && feedback.includes("10000"), feedback);
  if (!result.ok) return;
  assert(result.code.includes("duration: 500") && result.code.includes("10000"), "kept tail");
});

await check("revise rejects wiping the head outside the near window", async () => {
  const bad = patch(
    "tl.add(label, { opacity: [0, 1], duration: 400 }, 200);",
    "tl.add(label, { opacity: [0, 1], duration: 400 }, 9000);",
  );
  const good = patch(LINE, FASTER);
  // focus near the end so 200 is outside the 8s radius
  const input: GenerateRequest = {
    mode: "revise",
    prompt: "收尾再亮一点",
    timeMs: 10_000,
    durationMs: 12_000,
    code: FILM,
    cues: [{ timeMs: 0, title: "开场" }],
  };
  const model = scripted([bad, good]);
  const result = await runHarness(input, model.complete);
  assert(result.ok && result.steps === 2, "head wipe repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("圈定范围外") && feedback.includes("200"), feedback);
});

await check("revise keeps a good local replace inside the near window", async () => {
  const model = scripted([patch(LINE, FASTER)]);
  const result = await runHarness(reviseInput(), model.complete);
  assert(result.ok && result.steps === 1, "local revise");
  if (!result.ok) return;
  assert(result.code.includes("duration: 500") && result.code.includes("}, 10000)"), "tail kept");
});

const REL_FILM = [
  'const box = document.createElement("div");',
  "root.appendChild(box);",
  "const tl = createTimeline({ autoplay: false });",
  'tl.add(box, { x: 1, duration: 400 }, 200);',
  'tl.add(box, { x: 2, duration: 400 }, "+=1800");',
  'tl.add(box, { x: 3, duration: 400 }, "+=8000");',
  "return tl;",
].join("\n");

await check("outside relative += times are conserved across a clip window", () => {
  const times = collectResolvedAddTimes(REL_FILM);
  assert(times && times.join(",") === "200,2000,10000", `resolved ${times}`);
  const droppedTail = REL_FILM.replace(', "+=8000");', ', "+=100");');
  const mid = outsideWindowTimelineProblem(REL_FILM, droppedTail, 500, 2_500);
  assert(mid && mid.includes("圈定范围外") && mid.includes("10000"), `mid: ${mid}`);
  const local = REL_FILM.replace('duration: 400 }, "+=1800")', 'duration: 200 }, "+=1800")');
  assert(outsideWindowTimelineProblem(REL_FILM, local, 500, 2_500) === null, "local relative ok");
  const noisy = `${REL_FILM}\ntl.add(box, { x: 9, duration: 200 }, "<");`;
  assert(collectResolvedAddTimes(noisy) === null, "noisy unresolved");
  assert(outsideWindowTimelineProblem(REL_FILM, noisy, 500, 2_500) === null, "unresolved abandons");
});

await check("revise-clip rejects wiping a relative outside node", async () => {
  const bad = patch(', "+=8000");', ', "+=100");');
  const good = patch('duration: 400 }, "+=1800")', 'duration: 200 }, "+=1800")');
  const input: GenerateRequest = {
    mode: "revise-clip",
    prompt: "中段再快一点",
    startMs: 500,
    endMs: 2_500,
    durationMs: 12_000,
    code: REL_FILM,
    cues: [{ timeMs: 0, title: "开场" }],
  };
  const model = scripted([bad, good]);
  const result = await runHarness(input, model.complete);
  assert(result.ok && result.steps === 2, "relative wipe repaired");
  const feedback = model.seen[1]?.map((message) => message.content).join("\n") ?? "";
  assert(feedback.includes("圈定范围外") && feedback.includes("10000"), feedback);
  if (!result.ok) return;
  assert(result.code.includes("duration: 200") && result.code.includes('"+=8000"'), "kept relative tail");
});


await check("auto create requires durationMs in json object", async () => {
  const film = [
    'const box = document.createElement("div");',
    "root.appendChild(box);",
    "const tl = createTimeline({ autoplay: false });",
    "tl.add(box, { x: 10, duration: 400 }, 200);",
    "tl.add(box, { x: 20, duration: 800 }, 50000);",
    "return tl;",
  ].join("\n");
  const without = fenced(film, '[{"timeMs":0,"title":"开场"},{"timeMs":50000,"title":"收尾"}]');
  const withDuration = fenced(
    film,
    '{"durationMs":60000,"cues":[{"timeMs":0,"title":"开场"},{"timeMs":50000,"title":"收尾"}]}',
  );
  const input: GenerateRequest = {
    mode: "create",
    prompt: "自定时长",
    durationMs: 12_000,
    durationAuto: true,
  };
  const missing = interpret(input, without);
  assert(!missing.ok && missing.problem.includes("durationMs"), "auto missing duration");
  const model = scripted([without, withDuration]);
  const result = await runHarness(input, model.complete);
  assert(result.ok && result.steps === 2 && result.durationMs === 60_000, "auto reports duration");
  const autoOpen = openingMessages(input);
  assert(autoOpen[1]?.content.includes("自定整片时长"), "auto opening prompt");
});

await check("manual create ignores model durationMs", async () => {
  const raw = fenced(
    FILM,
    '{"durationMs":90000,"cues":[{"timeMs":0,"title":"开场"},{"timeMs":10000,"title":"收尾"}]}',
  );
  const outcome = interpret(createInput(), raw);
  assert(outcome.ok && outcome.durationMs === undefined, "manual ignores model duration");
  const model = scripted([raw]);
  const result = await runHarness(createInput(), model.complete);
  assert(result.ok && result.durationMs === undefined, "manual response omits duration");
});

await check("agent tools closed loop: run_draft, inspect_layout, capture_frames(current/draft), skills", async () => {
  const seenTargets: string[] = [];
  const toolEntries: ProcessToolEntry[] = [];
  const tools: AgentTools = {
    async trialDraft(code, _dur, _times) {
      if (code.includes("RUNTIME_BOOM")) return { ok: false, runtimeErrors: ["ReferenceError: RUNTIME_BOOM"] };
      return { ok: true, runtimeErrors: [] };
    },
    async inspectLayout(code, _dur, times) {
      seenTargets.push(code.includes("DRAFT_V1") ? "inspect:draft" : "inspect:current");
      return times.map((timeMs) => ({
        timeMs,
        emptyStage: false,
        visibleCount: 3,
        overflows: [],
        overlaps: [],
        zeroSizeSvgs: [],
      }));
    },
    async captureFrames(code, _dur, times) {
      seenTargets.push(code.includes("DRAFT_V1") ? "capture:draft" : "capture:current");
      return times.map((timeMs) => ({ timeMs, png: "data:image/png;base64,AA==" }));
    },
    previewErrors: () => [],
    listSkills: async () => ({
      skills: [{ slug: "clean-diagram", name: "clean-diagram", description: "图解规范", source: "builtin" }],
      errors: [],
    }),
    readSkill: async (slug) => (slug === "clean-diagram" ? "用清晰标注" : Promise.reject(new Error("not found"))),
    currentCode: () => FILM,
    durationMs: () => 12_000,
  };
  const draftCode = FILM.replace("开场", "DRAFT_V1");
  const turns: TurnResult[] = [
    {
      content: "",
      reasoning: "",
      notes: [],
      toolsDisabled: false,
      imagesDisabled: false,
      toolCalls: [
        { id: "c1", name: "list_skills", arguments: "{}" },
        { id: "c2", name: "read_skill", arguments: JSON.stringify({ slug: "clean-diagram" }) },
        { id: "c3", name: "capture_frames", arguments: JSON.stringify({ timesMs: [500], target: "current" }) },
      ],
    },
    {
      content: "",
      reasoning: "",
      notes: [],
      toolsDisabled: false,
      imagesDisabled: false,
      toolCalls: [
        { id: "c4", name: "run_draft", arguments: JSON.stringify({ code: "const x = (;" }) },
        { id: "c5", name: "run_draft", arguments: JSON.stringify({ code: draftCode }) },
      ],
    },
    {
      content: "",
      reasoning: "",
      notes: [],
      toolsDisabled: false,
      imagesDisabled: false,
      toolCalls: [
        { id: "c6", name: "inspect_layout", arguments: JSON.stringify({ timesMs: [500, 5000], target: "draft" }) },
        { id: "c7", name: "capture_frames", arguments: JSON.stringify({ timesMs: [500], target: "draft" }) },
      ],
    },
    {
      content: fenced(draftCode, '[{"timeMs":0,"title":"开场"},{"timeMs":10000,"title":"收尾"}]'),
      reasoning: "",
      notes: [],
      toolsDisabled: false,
      imagesDisabled: false,
      toolCalls: [],
    },
  ];
  let idx = 0;
  const result = await runAgent(
    createInput(),
    async () => turns[idx++]!,
    [],
    tools,
    { note: () => {}, round: () => {}, tool: (e) => toolEntries.push(e) },
  );
  assert(result.ok && result.code.includes("DRAFT_V1"), "agent closed loop succeeds");
  assert(seenTargets.includes("capture:current") && seenTargets.includes("capture:draft") && seenTargets.includes("inspect:draft"), "targets routed correctly");
  assert(toolEntries.some((e) => e.name === "run_draft" && e.status === "error"), "syntax error draft reported");
  assert(toolEntries.some((e) => e.name === "run_draft" && e.status === "ok"), "valid draft saved");
  assert(toolEntries.some((e) => e.name === "read_skill" && e.status === "ok"), "skill read ok");
});

await check("plan_storyboard rejects pure black, overlapping zones, large gaps, missing exitElements and accepts valid plan", async () => {
  const validBase = () => ({
    totalDurationMs: 30_000,
    palette: { background: "#0d1320", primary: "#e8edf5", secondary: "#7dd3fc", accent: "#f59e0b" },
    zones: [
      { id: "left-derivation", label: "左侧推导", x: 36, y: 40, width: 420, height: 460 },
      { id: "right-diagram", label: "右侧几何图", x: 484, y: 40, width: 440, height: 460 },
    ],
    scenes: [
      {
        id: "s1",
        title: "引入问题",
        startMs: 0,
        endMs: 9000,
        concept: "等高截面积相等",
        visual: "画出半球与掏空圆柱骨架",
        exitElements: [],
        checkTimesMs: [3500, 8000],
      },
      {
        id: "s2",
        title: "截面推导",
        startMs: 9400,
        endMs: 20000,
        concept: "π(R²-h²) = πR² - πh²",
        visual: "水平截面上下扫描并同步高亮公式",
        exitElements: ["开场副标题"],
        checkTimesMs: [14000, 18500],
      },
      {
        id: "s3",
        title: "球体体积结论",
        startMs: 20500,
        endMs: 29200,
        concept: "V = 4/3 πR³",
        visual: "淡出草稿，居中展示最终公式",
        exitElements: ["扫描截面与中间推导行"],
        checkTimesMs: [24500, 28500],
      },
    ],
  });

  const ok = validateStoryboard(validBase(), { durationAuto: true });
  assert(ok.ok && ok.recommendedCheckTimesMs.length >= 3 && ok.recommendedCheckTimesMs.length <= 6, "valid storyboard passes");

  const black = validBase();
  black.palette.background = "#000000";
  const rBlack = validateStoryboard(black, { durationAuto: true });
  assert(!rBlack.ok && rBlack.problems.some((p) => p.includes("纯黑")), "rejects pure black background");

  const overlap = validBase();
  overlap.zones[1] = { id: "right-diagram", label: "右侧几何图", x: 100, y: 40, width: 440, height: 460 };
  const rOverlap = validateStoryboard(overlap, { durationAuto: true });
  assert(!rOverlap.ok && rOverlap.problems.some((p) => p.includes("重叠")), "rejects overlapping zones");

  const gap = validBase();
  gap.scenes[1].startMs = 11_000;
  const rGap = validateStoryboard(gap, { durationAuto: true });
  assert(!rGap.ok && rGap.problems.some((p) => p.includes("空档")), "rejects >800ms inter-scene gap");

  const noExit = validBase();
  noExit.scenes[1].exitElements = [];
  const rNoExit = validateStoryboard(noExit, { durationAuto: true });
  assert(!rNoExit.ok && rNoExit.problems.some((p) => p.includes("exitElements")), "rejects missing exitElements from scene 2");
});

await check("agent closed loop with plan_storyboard -> run_draft -> inspect_layout -> final", async () => {
  const entries: ProcessToolEntry[] = [];
  const tools: AgentTools = {
    captureFrames: async () => [],
    trialDraft: async () => ({ ok: true, runtimeErrors: [] }),
    inspectLayout: async (_c, _d, times) =>
      times.map((t) => ({ timeMs: t, emptyStage: false, visibleCount: 4, coverageRatio: 0.42, overflows: [], overlaps: [], zeroSizeSvgs: [] })),
    previewErrors: () => [],
    listSkills: async () => ({ skills: [], errors: [] }),
    readSkill: async () => "",
    currentCode: () => "",
    durationMs: () => 12_000,
  };
  const validCode = [
    'const a = document.createElement("div");',
    "root.appendChild(a);",
    "const tl = createTimeline({ autoplay: false });",
    "tl.add(a, { opacity: [0, 1], duration: 1000 }, 0);",
    "tl.add(a, { x: [0, 120], duration: 1500 }, 10_200);",
    "return tl;",
  ].join("\n");
  const sbArgs = JSON.stringify({
    totalDurationMs: 12_000,
    palette: { background: "#0d1320", primary: "#f1f5f9" },
    zones: [
      { id: "left", label: "左侧", x: 30, y: 40, width: 420, height: 460 },
      { id: "right", label: "右侧", x: 490, y: 40, width: 440, height: 460 },
    ],
    scenes: [
      { id: "s1", title: "第一幕", startMs: 0, endMs: 5600, concept: "引入", visual: "骨架", exitElements: [], checkTimesMs: [2500] },
      { id: "s2", title: "第二幕", startMs: 6000, endMs: 11500, concept: "收尾", visual: "结论", exitElements: ["第一幕标题"], checkTimesMs: [9500] },
    ],
  });
  const turns = [
    { content: "", reasoning: "先做分镜", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls: [{ id: "t1", name: "plan_storyboard", arguments: sbArgs }] },
    { content: "", reasoning: "写草稿", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls: [{ id: "t2", name: "run_draft", arguments: JSON.stringify({ code: validCode, durationMs: 12_000 }) }] },
    { content: "", reasoning: "按推荐时刻查布局", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls: [{ id: "t3", name: "inspect_layout", arguments: JSON.stringify({ timesMs: [2500, 9500], target: "draft" }) }] },
    { content: "```js\n" + validCode + "\n```\n```json\n[]\n```", reasoning: "输出成片", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls: [] },
  ];
  let idx = 0;
  const res = await runAgent(
    createInput(),
    async () => turns[idx++]!,
    [],
    tools,
    { note: () => {}, round: () => {}, tool: (e) => entries.push(e) },
  );
  assert(res.ok, "plan_storyboard closed loop ok");
  assert(entries.some((e) => e.name === "plan_storyboard" && e.status === "ok" && Boolean(e.storyboard)), "storyboard entry captured for process panel");
});


// --- 新增：分镜 cues 对齐、静止段检测、时间轴防叠字、run_draft 继承时长与内嵌 layoutCheck ---
{
  const sb = validateStoryboard(
    {
      totalDurationMs: 93_000,
      palette: { background: "#07080a", primary: "#e9e5d8" },
      zones: [
        { id: "left", label: "左栏", x: 40, y: 96, width: 400, height: 400 },
        { id: "right", label: "右栏", x: 480, y: 96, width: 440, height: 400 },
      ],
      scenes: [
        { id: "s1", title: "开场", startMs: 0, endMs: 10_000, concept: "引入", visual: "骨架", exitElements: [], checkTimesMs: [7000] },
        { id: "s2", title: "构造", startMs: 10_000, endMs: 30_000, concept: "构造", visual: "圆柱圆锥", exitElements: ["开场"], checkTimesMs: [20_000] },
        { id: "s3", title: "截面", startMs: 30_000, endMs: 60_000, concept: "截面", visual: "扫描", exitElements: ["构造"], checkTimesMs: [45_000] },
        { id: "s4", title: "结论", startMs: 60_000, endMs: 93_000, concept: "收尾", visual: "居中结论", exitElements: ["截面"], checkTimesMs: [88_000] },
      ],
    },
    { durationAuto: true },
  );
  assert(sb.ok, "93s storyboard valid");

  // 仅覆盖前 9s 的残缺 cues 应被自动补齐覆盖分镜各幕，同时保留不冲突的细粒度节点（3800ms）
  const aligned = alignCuesWithStoryboard(
    [
      { timeMs: 0, title: "开场" },
      { timeMs: 3800, title: "细粒度节点" },
      { timeMs: 9000, title: "邻近构造" },
    ],
    sb.plan,
    93_000,
  );
  assert(aligned.some((c) => c.timeMs === 60_000 && c.title === "结论"), "missing tail scene cue restored");
  assert(aligned.some((c) => c.timeMs === 3800 && c.title === "细粒度节点"), "non-conflicting model cue preserved");
  assert(aligned.length >= 4, "aligned cues cover all storyboard scenes");

  // 已完整覆盖分镜的 cues 应保持原样
  const fullCues = [
    { timeMs: 0, title: "A" },
    { timeMs: 25_000, title: "B" },
    { timeMs: 55_000, title: "C" },
    { timeMs: 80_000, title: "D" },
  ];
  const kept = alignCuesWithStoryboard(fullCues, sb.plan, 93_000);
  assert(kept.length === 4 && kept[3]!.title === "D", "well-covered cues preserved as-is");

  // 验证 setDuration 先于 replaceCues 时，Auto 长片 >12s 的 cues 不会被裁掉
  const proj0 = createDefaultProject();
  const resized = setDuration(proj0, 93_000);
  assert(resized.ok, "setDuration 93s ok");
  const withCues = replaceCues(resized.project, aligned);
  assert(withCues.cues.length === aligned.length && withCues.cues[withCues.cues.length - 1]!.timeMs === 60_000, "cues > 12s preserved after setDuration");
}

{
  // detectStagnantPairs: 整体静止 >= 8s 与 主图示静止 >= 12s
  const stagnant = detectStagnantPairs([
    { timeMs: 10_000, emptyStage: false, visibleCount: 10, coverageRatio: 0.6, graphicCount: 5, graphicHash: "aaaa1111", sceneHash: "ssss1111", overflows: [], overlaps: [], zeroSizeSvgs: [] },
    { timeMs: 20_000, emptyStage: false, visibleCount: 10, coverageRatio: 0.6, graphicCount: 5, graphicHash: "aaaa1111", sceneHash: "ssss1111", overflows: [], overlaps: [], zeroSizeSvgs: [] },
    { timeMs: 36_000, emptyStage: false, visibleCount: 12, coverageRatio: 0.62, graphicCount: 5, graphicHash: "aaaa1111", sceneHash: "ssss2222", overflows: [], overlaps: [], zeroSizeSvgs: [] },
    { timeMs: 52_000, emptyStage: false, visibleCount: 14, coverageRatio: 0.65, graphicCount: 6, graphicHash: "bbbb2222", sceneHash: "ssss3333", overflows: [], overlaps: [], zeroSizeSvgs: [] },
  ]);
  assert(stagnant.length === 2, "detects both scene and graphics stagnation");
  assert(stagnant[0]!.kind === "scene" && stagnant[0]!.fromMs === 10_000 && stagnant[0]!.toMs === 20_000, "scene stagnation pair");
  assert(stagnant[1]!.kind === "graphics" && stagnant[1]!.fromMs === 20_000 && stagnant[1]!.toMs === 36_000, "graphics stagnation pair");

  const summary = summarizeLayoutFrames(
    [
      { timeMs: 10_000, emptyStage: false, visibleCount: 2, coverageRatio: 0.15, graphicCount: 1, graphicHash: "g1", sceneHash: "s1", overflows: [], overlaps: [], zeroSizeSvgs: [] },
      { timeMs: 88_000, emptyStage: false, visibleCount: 2, coverageRatio: 0.18, graphicCount: 0, graphicHash: "", sceneHash: "s2", overflows: [], overlaps: [], zeroSizeSvgs: [] },
    ],
    93_000,
  );
  assert(summary.lowCoverageTimesMs.length === 1 && summary.lowCoverageTimesMs[0] === 10_000, "low coverage only flags non-final frame");
}

{
  // layoutCueLabels: 密集 cues 自动裁剪/折叠防重叠，稀疏 cues 保持宽标签
  const map = layoutCueLabels(
    [
      { id: "c1", timeMs: 0 },
      { id: "c2", timeMs: 2_000 },
      { id: "c3", timeMs: 30_000 },
      { id: "c4", timeMs: 85_000 },
    ],
    93_000,
    900,
  );
  assert(map.get("c1")!.collapsed === true, "0s->2s (~19px) cue collapses label");
  assert(map.get("c2")!.collapsed === false && map.get("c2")!.maxWidthPx === 220, "2s->30s cue gets full 220px");
  assert(map.get("c4")!.isEnd === false && map.get("c4")!.collapsed === false, "85s cue label stays left-to-right inside its own span");
  // 回归：靠近片尾的相邻 cue（旧逻辑一个右对齐向左伸、一个向左对齐向右伸）各自宽度不得越过下一段起点
  {
    const dur = 94_000;
    const width = 1500;
    const dense = [
      { id: "a", timeMs: 70_000 },
      { id: "b", timeMs: 76_000 },
      { id: "c", timeMs: 79_000 },
      { id: "d", timeMs: 86_000 },
    ];
    const m = layoutCueLabels(dense, dur, width);
    for (let i = 0; i < dense.length; i += 1) {
      const x = (dense[i]!.timeMs / dur) * width;
      const nextX = i + 1 < dense.length ? (dense[i + 1]!.timeMs / dur) * width : width;
      const lay = m.get(dense[i]!.id)!;
      assert(!lay.isEnd, "cue labels never right-align into previous label");
      assert(lay.collapsed || x + 8 + lay.maxWidthPx <= nextX, `cue ${dense[i]!.id} label stays before next cue`);
    }
  }
}

await (async () => {
  // run_draft 在 Auto 模式下自动继承分镜时长（即使省略或误传 12000ms），自动附带 layoutCheck，并自动对齐最终 cues
  let inspectCalls = 0;
  let lastDraftDuration = 0;
  const entries: ProcessToolEntry[] = [];
  const tools: AgentTools = {
    captureFrames: async () => [],
    trialDraft: async (_code, dur) => {
      lastDraftDuration = dur;
      return { ok: true, runtimeErrors: [] };
    },
    inspectLayout: async (_code, _dur, times) => {
      inspectCalls += 1;
      return times.map((t, i) => ({
        timeMs: t,
        emptyStage: false,
        visibleCount: 8 + i,
        coverageRatio: 0.65,
        graphicCount: 4,
        graphicHash: "gh-" + i,
        sceneHash: "sh-" + i,
        overflows: [],
        overlaps: [],
        zeroSizeSvgs: [],
      }));
    },
    previewErrors: () => [],
    listSkills: async () => ({ dir: "", skills: [], errors: [] }),
    readSkill: async () => "",
    currentCode: () => "",
    durationMs: () => 12_000,
  };
  const valid60sCode = [
    'const a = document.createElement("div");',
    'a.textContent = "演示";',
    "root.appendChild(a);",
    "const tl = createTimeline({ autoplay: false });",
    "tl.add(a, { opacity: [0, 1], duration: 500 }, 0);",
    "tl.add(a, { x: [0, 120], duration: 1500 }, 52_000);",
    "return tl;",
  ].join("\n");
  const sbArgs = JSON.stringify({
    totalDurationMs: 60_000,
    palette: { background: "#0d1320", primary: "#f1f5f9" },
    zones: [
      { id: "left", label: "左侧", x: 30, y: 40, width: 420, height: 460 },
      { id: "right", label: "右侧", x: 490, y: 40, width: 440, height: 460 },
    ],
    scenes: [
      { id: "s1", title: "开场", startMs: 0, endMs: 18_000, concept: "引入", visual: "骨架", exitElements: [], checkTimesMs: [8000] },
      { id: "s2", title: "展开", startMs: 18_000, endMs: 50_000, concept: "推导", visual: "图形变化", exitElements: ["开场"], checkTimesMs: [30_000] },
      { id: "s3", title: "收尾", startMs: 50_000, endMs: 60_000, concept: "结论", visual: "聚焦", exitElements: ["展开"], checkTimesMs: [55_000] },
    ],
  });
  const turns: TurnResult[] = [
    { content: "", reasoning: "先分镜", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls: [{ id: "t1", name: "plan_storyboard", arguments: sbArgs }] },
    // 故意不传 durationMs，验证自动继承分镜 60000ms 并自动运行内置 layoutCheck
    { content: "", reasoning: "试跑", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls: [{ id: "t2", name: "run_draft", arguments: JSON.stringify({ code: valid60sCode }) }] },
    // 故意误传默认 12000ms，验证仍继承 60000ms
    { content: "", reasoning: "补丁试跑", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls: [{ id: "t3", name: "run_draft", arguments: JSON.stringify({ patch: patch("tl.add(a, { x: [0, 120], duration: 1500 }, 52_000);", "tl.add(a, { x: [0, 160], duration: 1500 }, 52_000);"), durationMs: 12_000 }) }] },
    // 最终输出合法 60s JSON（含 2 条 cues 满足 density，但故意少于 3 幕且末条刚过 80%）
    {
      content: '```js\n' + valid60sCode + '\n```\n```json\n{"durationMs":60000,"cues":[{"timeMs":0,"title":"开场"},{"timeMs":50000,"title":"收尾"}]}\n```',
      reasoning: "输出",
      notes: [],
      toolsDisabled: false,
      imagesDisabled: false,
      toolCalls: [],
    },
  ];
  let idx = 0;
  const res = await runAgent(
    { mode: "create", prompt: "测试分镜闭环", durationMs: 12_000, durationAuto: true },
    async () => turns[idx++]!,
    [],
    tools,
    { note: () => {}, round: () => {}, tool: (e) => entries.push(e) },
  );
  assert(res.ok, "auto duration inherited closed loop ok");
  assert(lastDraftDuration === 60_000, "run_draft inherited 60s duration even when omitted or defaulted to 12s");
  assert(inspectCalls === 2, "run_draft automatically executed built-in inspectLayout on each passing draft");
  assert(entries.some((e) => e.name === "run_draft" && e.summary.includes("布局 0 问题")), "run_draft summary reports built-in layoutCheck");
})();

// --- token 优化：过期截图清理 + commit_draft 直接定稿 ---
{
  const turn = (toolCalls: TurnResult["toolCalls"], content = ""): TurnResult => ({
    content, reasoning: "", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls,
  });
  const imageCount = (m: ChatMessage) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url").length : 0);
  const textOf = (m: ChatMessage) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n") : String(m.content ?? ""));
  const toolMsg = (messages: ChatMessage[], id: string) => messages.find((m) => m.role === "tool" && m.tool_call_id === id)!;
  const makeTools = (extra: Partial<AgentTools> = {}): AgentTools => ({
    captureFrames: async (_c, _d, times) => times.map((timeMs) => ({ timeMs, png: "data:image/png;base64,CAP" + timeMs })),
    trialDraft: async () => ({ ok: true, runtimeErrors: [] }),
    inspectLayout: async (_c, _d, times) => times.map((timeMs) => ({ timeMs, emptyStage: false, visibleCount: 3, overflows: [], overlaps: [], zeroSizeSvgs: [] })),
    previewErrors: () => [],
    listSkills: async () => ({ skills: [], errors: [] }),
    readSkill: async () => "",
    listWorkspaceFiles: async () => ({ workspaceOpen: true, workspaceName: "ws", files: [{ path: "layout.png", type: "image", sizeBytes: 10 }] }),
    readWorkspaceFile: async (path) => ({ path, kind: "image", dataUrl: "data:image/png;base64,WORKSPACE", mime: "image/png" }),
    currentCode: () => FILM,
    durationMs: () => 12_000,
    ...extra,
  });
  const draftFilm = FILM.replace("开场", "DRAFT_COMMIT");
  const goodCues = [{ timeMs: 0, title: "开场" }, { timeMs: 10000, title: "收尾" }];

  await check("capture_frames: 新一轮截图返回后省略更早轮次截图，工作区图片保留", async () => {
    const snapshots: ChatMessage[][] = [];
    const turns = [
      turn([{ id: "w1", name: "read_workspace_file", arguments: JSON.stringify({ path: "layout.png" }) }]),
      turn([
        { id: "d1", name: "run_draft", arguments: JSON.stringify({ code: draftFilm }) },
        { id: "cap1", name: "capture_frames", arguments: JSON.stringify({ timesMs: [500, 6000], target: "draft" }) },
      ]),
      turn([{ id: "cap2", name: "capture_frames", arguments: JSON.stringify({ timesMs: [1000, 9000], target: "draft" }) }]),
      turn([{ id: "cap3", name: "capture_frames", arguments: JSON.stringify({ timesMs: [11000], target: "draft" }) }]),
      turn([{ id: "k1", name: "commit_draft", arguments: "{}" }]),
    ];
    let idx = 0;
    const entries: ProcessToolEntry[] = [];
    const res = await runAgent(
      createInput(),
      async (req) => {
        snapshots.push(req.messages);
        return turns[idx++]!;
      },
      [],
      makeTools(),
      { note: () => {}, round: () => {}, tool: (e) => entries.push(e) },
    );
    assert(res.ok && res.code.includes("DRAFT_COMMIT"), "commit_draft finalizes the draft");
    const afterFirst = snapshots[2]!;
    assert(imageCount(toolMsg(afterFirst, "cap1")) === 2, "1st capture_frames keeps its images");
    const afterSecond = snapshots[3]!;
    assert(imageCount(toolMsg(afterSecond, "cap1")) === 0, "2nd capture_frames prunes 1st capture images");
    assert(textOf(toolMsg(afterSecond, "cap1")).includes("500ms（draft）：已截图"), "pruned message keeps text summary");
    assert(textOf(toolMsg(afterSecond, "cap1")).includes("更早轮次的草稿截图已省略"), "pruned message gets placeholder");
    assert(imageCount(toolMsg(afterSecond, "cap2")) === 2, "2nd capture_frames images stay intact");
    const afterThird = snapshots[4]!;
    assert(imageCount(toolMsg(afterThird, "cap1")) === 0 && imageCount(toolMsg(afterThird, "cap2")) === 0, "3rd round prunes all earlier captures");
    assert(imageCount(toolMsg(afterThird, "cap3")) === 1, "latest capture images stay");
    for (const snap of [afterFirst, afterSecond, afterThird]) {
      assert(imageCount(toolMsg(snap, "w1")) === 1, "read_workspace_file image untouched across capture rounds");
    }
    assert(entries.some((e) => e.name === "commit_draft" && e.status === "ok"), "commit_draft tool entry recorded");
  });

  await check("commit_draft: 没有 draft 时拒绝，时间轴覆盖不合格时拒绝，合格时立即定稿", async () => {
    let results: string[] = [];
    let turns = [turn([{ id: "n1", name: "commit_draft", arguments: "{}" }]), turn([], fenced(draftFilm))];
    let idx = 0;
    let res = await runAgent(createInput(), async (req) => {
      const last = req.messages[req.messages.length - 1]!;
      if (last.role === "tool") results.push(textOf(last));
      return turns[idx++]!;
    }, [], makeTools(), { note: () => {}, round: () => {} });
    assert(results.some((t) => t.includes("请先调用 run_draft")), "commit without draft rejected");
    assert(res.ok, "falls back to normal final output");

    // 覆盖不合格：draft 的 cues 全挤在前段
    results = [];
    const entries: ProcessToolEntry[] = [];
    turns = [
      turn([{ id: "d1", name: "run_draft", arguments: JSON.stringify({ code: draftFilm, cues: [{ timeMs: 0, title: "开场" }, { timeMs: 1500, title: "早" }] }) }]),
      turn([{ id: "k1", name: "commit_draft", arguments: "{}" }]),
      turn([{ id: "k2", name: "commit_draft", arguments: JSON.stringify({ cues: goodCues, summary: "补上收尾分割" }) }]),
    ];
    idx = 0;
    res = await runAgent(createInput(), async (req) => {
      const last = req.messages[req.messages.length - 1]!;
      if (last.role === "tool" && last.tool_call_id === "k1") results.push(textOf(last));
      return turns[idx++]!;
    }, [], makeTools(), { note: () => {}, round: () => {}, tool: (e) => entries.push(e) });
    assert(results.length === 1 && JSON.parse(results[0]!).ok === false && results[0]!.includes("validationErrors"), "invalid coverage rejected with validationErrors");
    assert(entries.some((e) => e.name === "commit_draft" && e.status === "error"), "rejected commit recorded as error");
    assert(res.ok && res.code.includes("DRAFT_COMMIT"), "cues override lets commit pass");
    assert(res.ok && res.cues?.some((c) => c.timeMs === 10000), "commit uses overridden cues");
    assert(idx === 3, "commit ends the loop without another model turn");
  });
}

// --- 工具上限改为无进展熔断 + draft 兜底定稿 + 收敛提示 ---
{
  const turn = (toolCalls: TurnResult["toolCalls"], content = ""): TurnResult => ({
    content, reasoning: "", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls,
  });
  const textOf = (m: ChatMessage) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n") : String(m.content ?? ""));
  const makeTools = (extra: Partial<AgentTools> = {}): AgentTools => ({
    captureFrames: async (_c, _d, times) => times.map((timeMs) => ({ timeMs, png: "data:image/png;base64,CAP" + timeMs })),
    trialDraft: async () => ({ ok: true, runtimeErrors: [] }),
    inspectLayout: async (_c, _d, times) => times.map((timeMs) => ({ timeMs, emptyStage: false, visibleCount: 3, overflows: [], overlaps: [], zeroSizeSvgs: [] })),
    previewErrors: () => [],
    listSkills: async () => ({ skills: [], errors: [] }),
    readSkill: async () => "",
    currentCode: () => FILM,
    durationMs: () => 12_000,
    ...extra,
  });
  const draftFilm = FILM.replace("开场", "DRAFT_FALLBACK");
  const goodCues = [{ timeMs: 0, title: "开场" }, { timeMs: 10000, title: "收尾" }];
  const draftArgs = JSON.stringify({ code: draftFilm, cues: goodCues });

  await check("工具调用：正常推进超过 20 次不再被一刀切掐断，commit_draft 仍可定稿", async () => {
    const turns: TurnResult[] = [turn([{ id: "d0", name: "run_draft", arguments: draftArgs }])];
    // 交替截图与改进草稿，避免触发无进展熔断
    for (let i = 1; i <= 24; i += 1) {
      turns.push(turn([{ id: "t" + i, name: i % 2 ? "capture_frames" : "get_preview_errors", arguments: JSON.stringify({ timesMs: [500], target: "draft" }) }]));
    }
    turns.push(turn([{ id: "k", name: "commit_draft", arguments: "{}" }]));
    let idx = 0;
    const toolsSeen: boolean[] = [];
    const notes: string[] = [];
    const res = await runAgent(createInput(), async (req) => {
      toolsSeen.push(req.tools);
      return turns[idx++]!;
    }, [], makeTools(), { note: (t) => notes.push(t), round: () => {} });
    assert(res.ok && res.code.includes("DRAFT_FALLBACK"), "commit after >20 tool calls succeeds");
    assert(toolsSeen.every(Boolean), "tools stay enabled past 20 calls");
    assert(!notes.some((n) => n.includes("上限")), "no tool limit note");
  });

  await check("无进展熔断：连续 4 次 run_draft 无改善进入收尾模式，只保留 commit_draft", async () => {
    const turns: TurnResult[] = [];
    for (let i = 0; i < 5; i += 1) turns.push(turn([{ id: "d" + i, name: "run_draft", arguments: draftArgs }]));
    turns.push(turn([{ id: "c1", name: "capture_frames", arguments: JSON.stringify({ timesMs: [500], target: "draft" }) }]));
    turns.push(turn([{ id: "k1", name: "commit_draft", arguments: "{}" }]));
    let idx = 0;
    const notes: string[] = [];
    const refused: string[] = [];
    const toolsSeen: boolean[] = [];
    const res = await runAgent(createInput(), async (req) => {
      toolsSeen.push(req.tools);
      const last = req.messages[req.messages.length - 1]!;
      if (last.role === "tool" && last.tool_call_id === "c1") refused.push(textOf(last));
      return turns[idx++]!;
    }, [], makeTools(), { note: (t) => notes.push(t), round: () => {} });
    assert(notes.some((n) => n.includes("进入收尾模式")), "stall enters closing mode");
    assert(refused.length === 1 && refused[0]!.includes("只开放 commit_draft"), "capture refused in closing mode");
    assert(toolsSeen.every(Boolean), "tools (commit_draft) remain available in closing mode");
    assert(res.ok && res.code.includes("DRAFT_FALLBACK"), "commit_draft still finalizes in closing mode");
  });

  await check("兜底定稿：最终回复为 DSML 文本或截断代码时自动采用最近通过校验的 draft", async () => {
    for (const bad of [
      '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="commit_draft">\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>',
      "```js\nconst box = document.createElement(\"div\");\nbox.textContent = \"未结束",
    ]) {
      let idx = 0;
      const turns = [turn([{ id: "d0", name: "run_draft", arguments: draftArgs }]), turn([], bad)];
      const notes: string[] = [];
      const res = await runAgent(createInput(), async () => turns[idx++]!, [], makeTools(), { note: (t) => notes.push(t), round: () => {} });
      assert(res.ok && res.code.includes("DRAFT_FALLBACK"), "fallback adopts passing draft: " + bad.slice(0, 20));
      assert(notes.some((n) => n.includes("自动采用最近一份通过校验的 draft")), "fallback noted");
      assert(idx === 2, "fallback ends without extra retries");
    }
  });

  await check("兜底定稿：没有通过校验的 draft 时不兜底，仍按原流程失败", async () => {
    let idx = 0;
    const bad = "```js\nconst x = \"未结束";
    const res = await runAgent(createInput(), async () => {
      idx += 1;
      return turn([], bad);
    }, [], makeTools(), { note: () => {}, round: () => {} });
    assert(!res.ok, "no draft means failure as before");
    assert(idx === MAX_HARNESS_STEPS, "uses all retries");
  });

  await check("收敛提示：draft 布局 0 问题且截图后，capture_frames 返回提示可直接 commit_draft", async () => {
    const turns = [
      turn([{ id: "d0", name: "run_draft", arguments: draftArgs }]),
      turn([{ id: "c0", name: "capture_frames", arguments: JSON.stringify({ timesMs: [500], target: "draft" }) }]),
      turn([{ id: "k0", name: "commit_draft", arguments: "{}" }]),
    ];
    let idx = 0;
    let capText = "";
    const res = await runAgent(createInput(), async (req) => {
      const last = req.messages[req.messages.length - 1]!;
      if (last.role === "tool" && last.tool_call_id === "c0") capText = textOf(last);
      return turns[idx++]!;
    }, [], makeTools(), { note: () => {}, round: () => {} });
    assert(res.ok, "commit ok");
    assert(capText.includes("可直接调用 commit_draft 收尾"), "convergence hint appended: " + capText);

    // 布局有问题时不提示
    idx = 0;
    capText = "";
    await runAgent(createInput(), async (req) => {
      const last = req.messages[req.messages.length - 1]!;
      if (last.role === "tool" && last.tool_call_id === "c0") capText = textOf(last);
      return turns[idx++]!;
    }, [], makeTools({
      inspectLayout: async (_c, _d, times) => times.map((timeMs) => ({ timeMs, emptyStage: true, visibleCount: 0, overflows: [], overlaps: [], zeroSizeSvgs: [] })),
    }), { note: () => {}, round: () => {} });
    assert(!capText.includes("可直接调用 commit_draft 收尾"), "no hint when layout has issues: " + capText);
  });
  await check("多幕长片闭环：set_script_plan -> 按 sceneId 逐幕 run_draft + commit_draft -> 自动定稿多幕与字幕", async () => {
    const validSceneCode = (label: string) =>
      `const box = document.createElement("div"); box.textContent = "${label}"; root.append(box); const tl = createTimeline(); tl.add(box, { opacity: [0, 1], duration: 800 }, 0); tl.add(box, { translateX: [0, 80], duration: 1200 }, duration - 1200); return tl;`;
    const turns: TurnResult[] = [
      {
        content: "",
        reasoning: "",
        toolCalls: [
          {
            id: "sp1",
            name: "set_script_plan",
            arguments: JSON.stringify({
              scenes: [
                { id: "intro", title: "开场", lines: [{ text: "欢迎来到控制理论。", durationMs: 2500 }] },
                { id: "step", title: "阶跃响应", lines: [{ text: "观察系统阶跃曲线。", durationMs: 3000 }] },
              ],
            }),
          },
        ],
        notes: [], toolsDisabled: false, imagesDisabled: false,
      },
      {
        content: "",
        reasoning: "",
        toolCalls: [{ id: "rd1", name: "run_draft", arguments: JSON.stringify({ sceneId: "intro", code: validSceneCode("开场") }) }],
        notes: [], toolsDisabled: false, imagesDisabled: false,
      },
      {
        content: "",
        reasoning: "",
        toolCalls: [{ id: "cm1", name: "commit_draft", arguments: JSON.stringify({ sceneId: "intro" }) }],
        notes: [], toolsDisabled: false, imagesDisabled: false,
      },
      {
        content: "",
        reasoning: "",
        toolCalls: [{ id: "rd2", name: "run_draft", arguments: JSON.stringify({ sceneId: "step", code: validSceneCode("阶跃") }) }],
        notes: [], toolsDisabled: false, imagesDisabled: false,
      },
      {
        content: "",
        reasoning: "",
        toolCalls: [{ id: "cm2", name: "commit_draft", arguments: JSON.stringify({ sceneId: "step" }) }],
        notes: [], toolsDisabled: false, imagesDisabled: false,
      },
    ];
    let idx = 0;
    const res = await runAgent(
      createInput(),
      async () => turns[idx++]!,
      [],
      makeTools(),
      { note: () => {}, round: () => {} },
    );
    assert(res.ok, "multi-scene agent run succeeds");
    assert(Array.isArray(res.scenes) && res.scenes.length === 2, "returns 2 committed scenes");
    assert(res.scenes![0]!.id === "intro" && res.scenes![1]!.id === "step", "scenes ordered per timetable");
    assert(Array.isArray(res.subtitles) && res.subtitles.length === 2, "returns 2 subtitle lines");
    assert(res.subtitles![0]!.text === "欢迎来到控制理论。" && res.subtitles![1]!.sceneId === "step", "subtitles bound to scenes");
    assert(typeof res.durationMs === "number" && res.durationMs > 5000, "total duration reflects timetable");
  });

  await check("多幕工具上限与分幕收敛提示：按幕数扩展上限，capture_frames 提示按 sceneId 定稿", async () => {
    assert(toolRoundsCapForScenes(1) === MAX_TOOL_ROUNDS, "single scene keeps base cap");
    assert(toolRoundsCapForScenes(8) === 170, "8 scenes scales to 170 tool calls");
    assert(toolRoundsCapForScenes(50) === 600, "caps at 600");

    const validSceneCode = (label: string) =>
      `const box = document.createElement("div"); box.textContent = "${label}"; root.append(box); const tl = createTimeline(); tl.add(box, { opacity: [0, 1], duration: 800 }, 0); tl.add(box, { translateX: [0, 80], duration: 1200 }, duration - 1200); return tl;`;
    const turns: TurnResult[] = [
      turn([{
        id: "sp1",
        name: "set_script_plan",
        arguments: JSON.stringify({
          scenes: [
            { id: "s1", title: "第一幕", lines: [{ text: "第一幕字幕。", durationMs: 2500 }] },
            { id: "s2", title: "第二幕", lines: [{ text: "第二幕字幕。", durationMs: 2500 }] },
          ],
        }),
      }]),
      turn([{ id: "r1", name: "run_draft", arguments: JSON.stringify({ sceneId: "s1", code: validSceneCode("S1") }) }]),
      turn([{ id: "c1", name: "capture_frames", arguments: JSON.stringify({ sceneId: "s1", target: "draft", timesMs: [500] }) }]),
      turn([{ id: "k1", name: "commit_draft", arguments: JSON.stringify({ sceneId: "s1" }) }]),
      turn([{ id: "r2", name: "run_draft", arguments: JSON.stringify({ sceneId: "s2", code: validSceneCode("S2") }) }]),
      turn([{ id: "k2", name: "commit_draft", arguments: JSON.stringify({ sceneId: "s2" }) }]),
    ];
    let idx = 0;
    let capText = "";
    const res = await runAgent(
      createInput(),
      async (req) => {
        const last = req.messages[req.messages.length - 1]!;
        if (last.role === "tool" && last.tool_call_id === "c1") capText = textOf(last);
        return turns[idx++]!;
      },
      [],
      makeTools(),
      { note: () => {}, round: () => {} },
    );
    assert(res.ok && res.scenes?.length === 2, "2-scene run ok");
    assert(capText.includes('commit_draft({ sceneId: "s1" })'), "scene-specific convergence hint: " + capText);
  });


}


// --- Step 2: Superseded draft HTML compaction, layout report compaction, reasoning_content preservation & compact JSON ---
await check("inner-loop compaction omits superseded run_draft HTML & layout reports while preserving reasoning_content and compact JSON", async () => {
  const bigHtml1 = "const tl = createTimeline({ autoplay: false });\n" + "// v1 ".repeat(120) + "\nreturn tl;";
  const bigHtml2 = "const tl = createTimeline({ autoplay: false });\n" + "// v2 ".repeat(120) + "\nreturn tl;";
  const msgs: ChatMessage[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "make film" },
    {
      role: "assistant",
      content: "",
      reasoning_content: "DEEPSEEK_REASONING_ROUND_1_MUST_SURVIVE",
      tool_calls: [
        { id: "d1", type: "function", function: { name: "run_draft", arguments: JSON.stringify({ code: bigHtml1, durationMs: 12000 }) } },
      ],
    },
    { role: "tool", tool_call_id: "d1", content: JSON.stringify({ ok: true, savedAsDraft: true, layoutCheck: { issues: ["overlap"], frames: Array(6).fill({ timeMs: 1000, visibleCount: 12, coverageRatio: 0.5, details: "x".repeat(40) }) } }) },
    {
      role: "assistant",
      content: "",
      reasoning_content: "DEEPSEEK_REASONING_ROUND_2_MUST_SURVIVE",
      tool_calls: [
        { id: "d2", type: "function", function: { name: "run_draft", arguments: JSON.stringify({ code: bigHtml2, durationMs: 12000 }) } },
      ],
    },
  ];
  const draftCompacted = compactSupersededDraftArgs(msgs, "d2");
  assert(draftCompacted === 1, "exactly 1 superseded draft code compacted");
  const a1 = msgs[2]!;
  const a2 = msgs[4]!;
  assert(a1.reasoning_content === "DEEPSEEK_REASONING_ROUND_1_MUST_SURVIVE", "round 1 reasoning_content strictly preserved");
  assert(a2.reasoning_content === "DEEPSEEK_REASONING_ROUND_2_MUST_SURVIVE", "round 2 reasoning_content strictly preserved");
  const a1Args = JSON.parse(a1.tool_calls![0]!.function.arguments);
  const a2Args = JSON.parse(a2.tool_calls![0]!.function.arguments);
  assert(a1Args.code === SUPERSEDED_DRAFT_CODE_PLACEHOLDER, "old draft HTML replaced with stub");
  assert(a2Args.code === bigHtml2, "latest draft HTML kept intact");

  const layoutIds = new Set(["d1", "d2"]);
  const layoutCompacted = compactSupersededLayoutReports(msgs, layoutIds, "d2");
  assert(layoutCompacted === 1, "old layout report compacted");
  const t1 = String(msgs[3]!.content);
  assert(!t1.includes("\n  "), "compacted report is single-line JSON without pretty-print indentation");
  const t1Parsed = JSON.parse(t1);
  assert(t1Parsed.compacted === true && t1Parsed.layoutIssues === 1, "compacted layout report preserves issue count");
});

// --- run_draft 已有校验通过草稿后只允许 patch（含失败回退与用户要求重写） ---
await check("run_draft rejects full code after a validated draft, falls back after 2 failed patches, and honors rewrite requests", async () => {
  const turn = (toolCalls: TurnResult["toolCalls"], content = ""): TurnResult => ({
    content, reasoning: "", notes: [], toolsDisabled: false, imagesDisabled: false, toolCalls,
  });
  const textOf = (m: ChatMessage) => (Array.isArray(m.content) ? m.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n") : String(m.content ?? ""));
  const makeTools = (): AgentTools => ({
    captureFrames: async (_c, _d, times) => times.map((timeMs) => ({ timeMs, png: "data:image/png;base64,CAP" })),
    trialDraft: async () => ({ ok: true, runtimeErrors: [] }),
    inspectLayout: async (_c, _d, times) => times.map((timeMs) => ({ timeMs, emptyStage: false, visibleCount: 3, overflows: [], overlaps: [], zeroSizeSvgs: [] })),
    previewErrors: () => [],
    listSkills: async () => ({ skills: [], errors: [] }),
    readSkill: async () => "",
    currentCode: () => "",
    durationMs: () => 12_000,
  });
  const base = FILM.replace("开场", "GUARD_BASE");
  const rewrite = FILM.replace("开场", "GUARD_REWRITE");
  const cues = [{ timeMs: 0, title: "开场" }, { timeMs: 10000, title: "收尾" }];
  const run = async (prompt: string, calls: { id: string; name: string; arguments: string }[][]) => {
    const turns: TurnResult[] = calls.map((c) => turn(c));
    turns.push(turn([{ id: "kk", name: "commit_draft", arguments: "{}" }]));
    let idx = 0;
    const replies = new Map<string, string>();
    const res = await runAgent({ mode: "create", prompt, durationMs: 12_000 }, async (req) => {
      for (const m of req.messages) if (m.role === "tool" && m.tool_call_id) replies.set(m.tool_call_id, textOf(m));
      return turns[idx++]!;
    }, [], makeTools(), { note: () => {}, round: () => {} });
    return { res, replies };
  };
  const draft = (id: string, args: object) => ({ id, name: "run_draft", arguments: JSON.stringify(args) });

  // 1) 已有校验通过草稿后整份 code 被拒，草稿保持不变
  const a = await run("方块向右移动", [
    [draft("g1", { code: base, cues })],
    [draft("g2", { code: rewrite, cues })],
  ]);
  assert(a.replies.get("g2")?.includes("rejectedFullCode"), "full code after validated draft rejected: " + a.replies.get("g2"));
  assert(a.replies.get("g2")?.includes("patch"), "rejection tells model to use patch");
  assert(a.res.ok && a.res.code.includes("GUARD_BASE") && !a.res.code.includes("GUARD_REWRITE"), "validated draft untouched after rejected overwrite");

  // 2) 连续 2 次 patch 失败后允许整份 code 回退，避免死循环
  const b = await run("方块向右移动", [
    [draft("g1", { code: base, cues })],
    [draft("g2", { patch: patch("THIS_TEXT_DOES_NOT_EXIST", "x") })],
    [draft("g3", { patch: patch("THIS_TEXT_DOES_NOT_EXIST_EITHER", "x") })],
    [draft("g4", { code: rewrite, cues })],
  ]);
  assert(!b.replies.get("g4")?.includes("rejectedFullCode"), "full code allowed after 2 failed patches: " + b.replies.get("g4"));
  assert(b.res.ok && b.res.code.includes("GUARD_REWRITE"), "fallback full rewrite applied");

  // 3) 用户明确要求重写时允许整份 code
  const c = await run("请从头重写整个动画", [
    [draft("g1", { code: base, cues })],
    [draft("g2", { code: rewrite, cues })],
  ]);
  assert(!c.replies.get("g2")?.includes("rejectedFullCode"), "explicit rewrite request allows full code");
  assert(c.res.ok && c.res.code.includes("GUARD_REWRITE"), "rewrite applied");

  // 4) 正常 patch 修改仍然通过
  const d = await run("方块向右移动", [
    [draft("g1", { code: base, cues })],
    [draft("g2", { patch: patch("GUARD_BASE", "GUARD_PATCHED") })],
  ]);
  assert(d.res.ok && d.res.code.includes("GUARD_PATCHED"), "patch edit still works after validated draft");
});

console.log("harness-check ok");
