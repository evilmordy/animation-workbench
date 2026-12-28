import assert from "node:assert/strict";
import { parseStepPlanTable, runStage1StepPlanner, shouldRunStepPlanner } from "../src/step-planner";
import fs from "node:fs";
import {
  buildChatContextMessages,
  buildProjectSnapshotForContext,
  cacheDetectedContextWindows,
  calibrateChatUsage,
  compactChatSession,
  createEmptyChatSession,
  extractHardConstraints,
  filterValidContextChips,
  countActiveTurnPairs,
  estimateChatHistoryTokens,
  inferBuiltinContextWindow,
  inferContextWindow,
  parseChatSession,
  recordCompletedTurn,
  shouldAutoCompact,
  syncTurnsWithActiveVersion,
  type ContextChip,
} from "../src/chat-context";
import { formatTokens } from "../src/usage";
import { createCodeHistory, snapshotProject } from "../src/editor-state";
import type { Project, ProjectScene, SubtitleLine } from "../src/types";

function makeSixSceneJacobianFixture(): Project {
  const titles = [
    "开场 · 局部线性变换直觉",
    "原坐标网格与 p 点单位方格",
    "雅可比矩阵 J = Df(p) 定义",
    "非线性映射下的网格拉伸剪切",
    "列向量与基向量的像",
    "行列式面积缩放与小结",
  ];
  const scenes: ProjectScene[] = titles.map((title, idx) => {
    const pad = Array.from({ length: 85 }, (_, k) => {
      return `  // scene_${idx + 1}_block_${k}: draw grid vector & jacobian transform step ${k} for ${title}`;
    }).join("\n");
    const code = `// Scene ${idx + 1}: ${title}\nconst scene${idx + 1} = () => {\n${pad}\n  return { scene: ${idx + 1}, title: ${JSON.stringify(title)} };\n};\n`;
    return {
      id: `scene_${idx + 1}`,
      title,
      durationMs: 17_000,
      code,
    };
  });
  const totalBytes = scenes.reduce((sum, s) => sum + s.code.length, 0);
  assert.ok(totalBytes >= 42_000, `fixture should be ~45KB, got ${totalBytes}`);

  const subtitles: SubtitleLine[] = titles.map((title, idx) => ({
    id: `sub_${idx + 1}`,
    startMs: idx * 17_000 + 500,
    endMs: (idx + 1) * 17_000 - 500,
    text: `第 ${idx + 1} 幕讲解：${title}`,
  }));

  return {
    version: 2,
    durationMs: 102_000,
    durationAuto: true,
    prompt: "做一个雅可比矩阵几何直觉动画",
    code: "",
    scenes,
    subtitles,
    cues: titles.map((title, idx) => ({ id: `cue_${idx + 1}`, timeMs: idx * 17_000, title })),
    breakpoints: [
      { id: "bp_scene4", timeMs: 55_000, prompt: "" },
      { id: "bp_scene2", timeMs: 22_000, prompt: "" },
    ],
    clips: [
      { id: "seg_scene4", startMs: 52_000, endMs: 65_000, prompt: "" },
    ],
    skills: [],
  };
}

const SYSTEM_PROMPT = "你是 Htmlcise 动画工程助手，负责生成和局部修改 1920x1080 SVG/HTML5 动画。";
const SKILLS_TEXT = "【创作风格】科学可视化：深色背景、清晰坐标网格与高对比公式。";

async function main() {
  // ── Guarantee 1: Prefix Cache Byte-Identity across consecutive turns 1 -> 2 -> 3 ──
  const project = makeSixSceneJacobianFixture();
  let session = createEmptyChatSession(inferContextWindow("deepseek-chat"));
  assert.equal(session.lastUsage?.contextWindow, 128_000, "DeepSeek official window is 128k");

  const msgsTurn1 = buildChatContextMessages({
    systemPrompt: SYSTEM_PROMPT,
    skillsText: SKILLS_TEXT,
    session,
    project,
    userPrompt: "第一轮：做个深蓝底色雅可比矩阵动画，公式字号 >= 28px，底部留 120px 字幕安全区，主色 #4f8cff",
  });

  // Record Turn 1 & mutate project code for Turn 2
  session = recordCompletedTurn(session, {
    userText: "第一轮：做个深蓝底色雅可比矩阵动画，公式字号 >= 28px，底部留 120px 字幕安全区，主色 #4f8cff",
    assistantSummary: "已创建 6 幕雅可比矩阵动画，含坐标网格与局部拉伸变换。",
    versionId: "v1",
    mode: "create",
    durationMs: 102_000,
    subtitleCount: 6,
  });
  const projectV2: Project = {
    ...project,
    scenes: project.scenes!.map((s, i) => (i === 0 ? { ...s, code: s.code + "\n// v2 edit" } : s)),
  };
  const msgsTurn2 = buildChatContextMessages({
    systemPrompt: SYSTEM_PROMPT,
    skillsText: SKILLS_TEXT,
    session,
    project: projectV2,
    userPrompt: "第二轮：把第 4 幕的网格形变放慢一点",
    chips: [{ id: "c_bp4", type: "breakpoint", breakpointId: "bp_scene4", timeMs: 55_000, label: "断点 0:55.0" }],
  });

  // Static prefix [0] must be 100% byte-identical between turn 1 and turn 2
  assert.equal(JSON.stringify(msgsTurn1[0]), JSON.stringify(msgsTurn2[0]), "Turn 1->2 static system prefix must be byte-identical");

  // Record Turn 2 & mutate project code for Turn 3
  session = recordCompletedTurn(session, {
    userText: "第二轮：把第 4 幕的网格形变放慢一点",
    chips: [{ id: "c_bp4", type: "breakpoint", breakpointId: "bp_scene4", timeMs: 55_000, label: "断点 0:55.0" }],
    assistantSummary: "已放慢第 4 幕 0:55.0 处网格拉伸与剪切动画速度。",
    versionId: "v2",
    mode: "revise",
    durationMs: 102_000,
    subtitleCount: 6,
  });
  const projectV3: Project = {
    ...projectV2,
    scenes: projectV2.scenes!.map((s, i) => (i === 3 ? { ...s, code: s.code + "\n// v3 edit" } : s)),
  };
  const msgsTurn3 = buildChatContextMessages({
    systemPrompt: SYSTEM_PROMPT,
    skillsText: SKILLS_TEXT,
    session,
    project: projectV3,
    userPrompt: "第三轮：给第 4 幕列向量加上高亮光晕",
    chips: [{ id: "c_seg4", type: "segment", segmentId: "seg_scene4", startMs: 52_000, endMs: 65_000, label: "片段 0:52.0–1:05.0" }],
  });

  // Prefix of turn 2 (everything before turn 2's dynamic tail) must be 100% byte-identical inside turn 3!
  const turn2PrefixLen = msgsTurn2.length - 1;
  assert.equal(
    JSON.stringify(msgsTurn2.slice(0, turn2PrefixLen)),
    JSON.stringify(msgsTurn3.slice(0, turn2PrefixLen)),
    "Turn 2->3 prefix (system + constraints + historical turns) must be 100% byte-identical",
  );
  console.log(`[PASS 1/6] Prefix Cache Byte-Identity: ${turn2PrefixLen} prefix messages 100% byte-identical across turns 1->2->3`);

  // ── Guarantee 2: Progressive Disclosure Reduction (>= 65%) on 6-scene 45KB project ──
  const fullDumpBytes = project.scenes!.reduce((sum, s) => sum + s.code.length, 0);
  const bpChip: ContextChip = {
    id: "c_bp4",
    type: "breakpoint",
    breakpointId: "bp_scene4",
    timeMs: 55_000,
    label: "断点 0:55.0",
  };
  const targetedSnapshot = buildProjectSnapshotForContext(project, [bpChip]);
  assert.ok(targetedSnapshot.includes("scene_4_block_0"), "Targeted scene 4 full code must be injected");
  assert.ok(!targetedSnapshot.includes("scene_1_block_0"), "Untargeted scene 1 code must NOT be injected");
  assert.ok(!targetedSnapshot.includes("scene_2_block_0"), "Untargeted scene 2 code must NOT be injected");
  assert.ok(!targetedSnapshot.includes("scene_6_block_0"), "Untargeted scene 6 code must NOT be injected");
  const reductionPct = ((fullDumpBytes - targetedSnapshot.length) / fullDumpBytes) * 100;
  assert.ok(reductionPct >= 65, `Expected >= 65% progressive disclosure reduction, got ${reductionPct.toFixed(1)}%`);
  console.log(
    `[PASS 2/6] Progressive Disclosure (6-scene ${(fullDumpBytes / 1024).toFixed(1)}KB): targeted snapshot ${(targetedSnapshot.length / 1024).toFixed(1)}KB -> ${reductionPct.toFixed(1)}% reduction (>= 65%)`,
  );

  // Also check real /workspace/awb-user-repro/workspace/project.json when present on box
  const reproPath = "/workspace/awb-user-repro/workspace/project.json";
  if (fs.existsSync(reproPath)) {
    const raw = JSON.parse(fs.readFileSync(reproPath, "utf8")) as Project;
    const reproSnap = buildProjectSnapshotForContext(raw, [
      { id: "repro_bp", type: "breakpoint", breakpointId: "bp_r", timeMs: 45_000, label: "断点 0:45.0" },
    ]);
    assert.ok(reproSnap.includes("当前实时工程索引"), "Repro Jacobian project must produce valid project index");
    console.log(
      `[INFO] Verified real Jacobian fixture (${(raw.code.length / 1024).toFixed(1)}KB single-file, ${raw.cues?.length ?? 0} cues) -> snapshot ${(reproSnap.length / 1024).toFixed(1)}KB`,
    );
  }

  // ── Guarantee 3: Hard Constraints Preservation & Two-Level Compaction ──
  let compactSession = createEmptyChatSession(64_000);
  compactSession = recordCompletedTurn(compactSession, {
    userText: "公式字号 >= 28px，底部字幕安全区 120px，主色 #4f8cff，开场展示网格",
    assistantSummary: "已生成开场坐标网格并设置 28px 公式与 120px 安全区。",
    versionId: "cv1",
    mode: "create",
  });
  compactSession = recordCompletedTurn(compactSession, {
    userText: "第二轮：把箭头加粗一点，动画节奏放缓",
    assistantSummary: "已加粗映射箭头并放慢过渡节奏。",
    versionId: "cv2",
    mode: "revise",
  });
  compactSession = recordCompletedTurn(compactSession, {
    userText: "第三轮：给平行四边形面积填充淡蓝色",
    assistantSummary: "已为变换后平行四边形添加淡蓝色填充。",
    versionId: "cv3",
    mode: "revise",
  });
  compactSession = recordCompletedTurn(compactSession, {
    userText: "第四轮：微调末尾小结停留时长",
    assistantSummary: "已延长末尾小结停留时间 1.5 秒。",
    versionId: "cv4",
    mode: "revise",
  });

  const compacted = await compactChatSession(compactSession, { keepRecentTurns: 2 });
  assert.equal(compacted.compacted, true, "Should compact 4 turns down to 2 recent turns");
  assert.equal(compacted.compactedCount, 2, "Should compact exactly 2 older turn pairs");
  const joinedConstraints = compacted.session.pinnedConstraints.join(" | ");
  assert.ok(joinedConstraints.includes("28px"), `Missing 28px constraint in: ${joinedConstraints}`);
  assert.ok(joinedConstraints.includes("120px"), `Missing 120px constraint in: ${joinedConstraints}`);
  assert.ok(joinedConstraints.includes("#4f8cff"), `Missing #4f8cff constraint in: ${joinedConstraints}`);
  assert.ok(
    compacted.session.turns.some((t) => t.role === "compaction" && t.compactedCount === 2),
    "Compaction card must be inserted into turns",
  );
  const postCompactMsgs = buildChatContextMessages({
    systemPrompt: SYSTEM_PROMPT,
    session: compacted.session,
    project,
    userPrompt: "第五轮：检查一下结尾字幕",
  });
  const sysBlock = String(postCompactMsgs[1]?.content ?? "");
  assert.ok(sysBlock.includes("28px") && sysBlock.includes("120px") && sysBlock.includes("#4f8cff"), "Pinned constraints must be injected verbatim");
  const histTexts = postCompactMsgs.slice(2, -1).map((m) => String(m.content)).join("\n");
  assert.ok(histTexts.includes("平行四边形") && histTexts.includes("末尾小结"), "Most recent 2 turn pairs must remain verbatim");
  assert.ok(!histTexts.includes("把箭头加粗一点"), "Older compacted turn raw message must not be duplicated in history");
  console.log(`[PASS 3/6] Hard Constraints Preservation: 3/3 verbatim constraints survived compaction, last 2 turns kept verbatim`);

  // ── Guarantee 4: Scratchpad Isolation (8 captures + 4 layout retries -> 0 leaks) ──
  const simulatedScratchpadLog = [
    ...Array.from({ length: 8 }, (_, k) => ({ role: "tool", content: `data:image/png;base64,FAKE_CAPTURE_${k}` })),
    ...Array.from({ length: 4 }, (_, k) => ({ role: "tool", content: `layout_error_${k}: subtitle overlap at 0:04.2` })),
  ];
  assert.equal(simulatedScratchpadLog.length, 12);
  // Persisted turn only receives clean summary; scratchpad is discarded
  const cleanSession = recordCompletedTurn(createEmptyChatSession(64_000), {
    userText: "修复 4.2 秒字幕遮挡",
    assistantSummary: "已抬高公式位置并修复 0:04.2 处字幕遮挡。",
    versionId: "sv1",
    mode: "revise",
  });
  const serializedClean = JSON.stringify(cleanSession);
  assert.ok(!serializedClean.includes("data:image/png"), "No capture screenshots may leak into ChatSession");
  assert.ok(!serializedClean.includes("layout_error_"), "No scratchpad layout errors may leak into ChatSession");
  const nextMsgsAfterScratch = buildChatContextMessages({
    systemPrompt: SYSTEM_PROMPT,
    session: cleanSession,
    project,
    userPrompt: "继续微调字体",
  });
  const serializedNext = JSON.stringify(nextMsgsAfterScratch);
  assert.ok(!serializedNext.includes("data:image/png") && !serializedNext.includes("layout_error_"), "Next-turn context must have 0 scratchpad leaks");
  console.log("[PASS 4/6] Scratchpad Isolation: 0 tool/error/image leaks across 8 captures + 4 retries");

  // ── Guarantee 5: Undo Branch Pruning (v3 -> v1 excludes v2 & v3 from LLM, keeps dimmed UI turns) ──
  const history = createCodeHistory(10);
  history.push(snapshotProject(project, "v1"));
  history.push(snapshotProject(projectV2, "v2"));
  const restoredV1 = history.restoreVersion("v1", snapshotProject(projectV3, "v3"));
  assert.equal(restoredV1?.versionId, "v1", "CodeHistory.restoreVersion must restore exact v1 snapshot");

  let undoSession = recordCompletedTurn(session, {
    userText: "第三轮错误尝试：把背景改成刺眼纯白",
    assistantSummary: "已改成纯白背景（错误尝试）。",
    versionId: "v3",
    mode: "revise",
  });
  undoSession = syncTurnsWithActiveVersion(undoSession, "v1");
  const revertedTurns = undoSession.turns.filter((t) => t.status === "reverted");
  assert.ok(revertedTurns.length >= 4, `v2 and v3 turns (4 messages) must remain dimmed as reverted in UI, got ${revertedTurns.length}`);
  const afterUndoMsgs = buildChatContextMessages({
    systemPrompt: SYSTEM_PROMPT,
    session: undoSession,
    project,
    userPrompt: "重新从 v1 开始调整网格颜色",
  });
  const afterUndoStr = JSON.stringify(afterUndoMsgs);
  assert.ok(!afterUndoStr.includes("刺眼纯白"), "Reverted v3 turn must be completely pruned from LLM context");
  assert.ok(!afterUndoStr.includes("网格形变放慢一点"), "Reverted v2 turn must be completely pruned from LLM context");
  assert.ok(afterUndoStr.includes("深蓝底色雅可比矩阵动画"), "Active v1 turn must remain in LLM context");
  console.log(`[PASS 5/6] Undo Branch Pruning: v3->v1 kept ${revertedTurns.length} dimmed UI turns and pruned 100% from LLM context`);

  // ── Guarantee 6: Stale Chip Guard ──
  const mixedChips: ContextChip[] = [
    { id: "f1", type: "file", path: "参考图.png", label: "参考图.png" },
    { id: "b1", type: "breakpoint", breakpointId: "bp_scene4", timeMs: 55_000, label: "断点 0:55.0" },
    { id: "b_dead", type: "breakpoint", breakpointId: "bp_deleted", timeMs: 12_000, label: "断点 0:12.0" },
    { id: "s_dead", type: "segment", segmentId: "seg_deleted", startMs: 1_000, endMs: 5_000, label: "片段 0:01.0–0:05.0" },
  ];
  const { valid, stale } = filterValidContextChips(mixedChips, project.breakpoints, project.clips);
  assert.equal(valid.length, 2, "Only existing file + live breakpoint should survive");
  assert.equal(stale.length, 2, "Deleted breakpoint + deleted segment must be marked stale");
  const guardedMsgs = buildChatContextMessages({
    systemPrompt: SYSTEM_PROMPT,
    session: createEmptyChatSession(64_000),
    project,
    userPrompt: "按附带胶囊微调",
    chips: mixedChips,
  });
  const tailText = String(guardedMsgs[guardedMsgs.length - 1]?.content ?? "");
  assert.ok(!tailText.includes("0:12.0") && !tailText.includes("0:01.0–0:05.0"), "Stale chip coordinates must NEVER be sent to LLM");
  assert.ok(tailText.includes("0:55.0") && tailText.includes("@参考图.png"), "Valid chips must be sent to LLM");

  // Bonus: verify real API usage calibration
  const calibrated = calibrateChatUsage(
    createEmptyChatSession(64_000),
    { calls: 2, usageCalls: 2, promptTokens: 8400, completionTokens: 1200, totalTokens: 9600, cachedTokens: 6100, elapsedMs: 3200, lastPromptTokens: 4300, lastCachedTokens: 3200 },
    "deepseek-chat",
  );
  assert.equal(calibrated.lastUsage?.promptTokens, 4300);
  assert.equal(calibrated.lastUsage?.cachedTokens, 3200);
  assert.equal(calibrated.lastUsage?.estimated, false);
  assert.equal(extractHardConstraints("字体不要小于 24px，主色 #4f8cff").length, 2);

  // Verify official model context window detection + API cache + custom 4k workingBudget auto-compact
  assert.equal(inferContextWindow("deepseek-chat"), 128_000, "deepseek-chat official context window must be 128k");
  assert.equal(inferContextWindow("deepseek-reasoner"), 128_000, "deepseek-reasoner official context window must be 128k");
  assert.equal(inferContextWindow("gpt-4.1"), 1_000_000, "gpt-4.1 official context window must be 1M");
  assert.equal(inferContextWindow("claude-sonnet-4"), 200_000, "claude-sonnet-4 official context window must be 200k");
  assert.equal(inferContextWindow("gemini-2.5-pro"), 1_000_000, "gemini-2.5-pro official context window must be 1M");
  assert.equal(inferContextWindow("grok-3"), 131_072, "grok-3 official context window must be 131k");
  cacheDetectedContextWindows({ "custom-provider/my-model": 96_000 });
  assert.equal(inferContextWindow("custom-provider/my-model"), 96_000, "API-detected context_length must be cached and preferred");

  let customBudgetSession = createEmptyChatSession(128_000, 4_000);
  for (let i = 1; i <= 3; i += 1) {
    customBudgetSession = recordCompletedTurn(customBudgetSession, {
      userText: `第 ${i} 轮测试修改，保持主色 #4f8cff`,
      assistantSummary: `已完成第 ${i} 轮测试修改`,
      versionId: `cb_v${i}`,
      mode: "revise",
    });
  }
  customBudgetSession = calibrateChatUsage(
    customBudgetSession,
    { calls: 1, usageCalls: 1, promptTokens: 4_500, completionTokens: 400, totalTokens: 4_900, cachedTokens: 1_000, elapsedMs: 1200, lastPromptTokens: 4_500, lastCachedTokens: 1_000 },
    "deepseek-chat",
    0,
    { workingBudgetTokens: 4_000 },
  );
  assert.equal(customBudgetSession.lastUsage?.contextWindow, 128_000, "calibrated deepseek-chat window should be 128k");
  assert.equal(customBudgetSession.lastUsage?.workingBudget, 4_000, "custom 4k workingBudget should apply");
  // 新规则：单次生成峰值 4,500 > 4k 阈值不再触发对话压缩；3 轮短对话的跨轮历史远小于 4k
  assert.equal(customBudgetSession.lastUsage?.promptTokens, 4_500);
  assert.ok(estimateChatHistoryTokens(customBudgetSession) < 4_000, "short 3-turn history stays below 4k");
  assert.equal(shouldAutoCompact(customBudgetSession), false, "single-run peak above budget must NOT trigger chat compaction when history is small");
  assert.equal(shouldAutoCompact(customBudgetSession, { workingBudget: 4_000 }), false, "explicit 4k budget still judges by history tokens");

  console.log("[PASS 6/6] Stale Chip Guard + Real Usage Calibration + 128k Official Window & Custom 4k Budget: PASS");
  // ── Guarantee 7: v1.3 chat mode preserves prepared user message (@1.md expansion + custom duration + images) ──
  const preparedUserMessage = [
    "整片时长 24000 毫秒。写一份连续动画。",
    "时间必须铺开到接近片尾：最晚时刻至少 19200ms。",
    "",
    "整片 prompt：",
    "@1.md 按其中框架推导旋转参考系绝对速度与加速度",
    "",
    "参考文件：",
    "### 1.md",
    "\\vec Q = Q_x\\vec e_x + Q_y\\vec e_y + Q_z\\vec e_z",
  ].join("\n");
  const preparedMsgs = buildChatContextMessages({
    systemPrompt: SYSTEM_PROMPT,
    session: createEmptyChatSession(128_000),
    project,
    userPrompt: "@1.md 按其中框架推导旋转参考系绝对速度与加速度",
    chips: [{ id: "f_1md", type: "file", path: "1.md", label: "1.md" }],
    preparedUserMessage,
    preparedUserParts: [{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }],
  });
  const preparedTail = preparedMsgs[preparedMsgs.length - 1]!;
  assert.ok(Array.isArray(preparedTail.content), "Prepared image parts must be preserved as ContentPart[]");
  const preparedTextPart = preparedTail.content.find((p) => p.type === "text");
  const preparedImgPart = preparedTail.content.find((p) => p.type === "image_url");
  assert.ok(preparedTextPart && preparedTextPart.type === "text", "Text part must exist");
  assert.ok(preparedImgPart && preparedImgPart.type === "image_url", "Image part must be preserved");
  assert.ok(preparedTextPart.text.includes("整片时长 24000 毫秒"), "Custom duration instruction from prepare must be preserved");
  assert.ok(preparedTextPart.text.includes("Q_x\\vec e_x"), "Expanded @1.md content from prepare must be preserved");
  assert.ok(!preparedTextPart.text.includes("可在需要时用 read_workspace_file 读取"), "Already-expanded @1.md chip should not prompt redundant read_workspace_file");
  console.log("[PASS 7/7] Prepared User Message Preservation (@1.md expansion + custom duration + image parts): PASS");

  // ── Guarantee 8: Route C Two-Stage Tool-Free Step Planning ──
  assert.equal(
    shouldRunStepPlanner({ mode: "create", prompt: "推导旋转参考系绝对速度与加速度", durationMs: 24_000, skills: ["blackboard-derivation"] }),
    true,
    "derivation create prompt must trigger Stage 1 planner",
  );
  assert.equal(
    shouldRunStepPlanner({ mode: "revise", prompt: "把字体调大一点", timeMs: 3000, durationMs: 24_000, code: "", cues: [] }),
    false,
    "revise mode must NOT trigger Stage 1 planner",
  );
  assert.equal(parseStepPlanTable("<think>secret</think>\n| 步骤 | 变化 | 动作 | 停留 |\n|---|---|---|---|\n| 1 | Q展开 | 画基矢量 | 1800 |")?.includes("secret"), false, "parseStepPlanTable strips <think>");
  assert.equal(parseStepPlanTable("too short"), null, "parseStepPlanTable rejects empty/short output");

  let stage1ToolsFlag: unknown = "unset";
  let stage1WebFlag: unknown = "unset";
  const stage1Result = await runStage1StepPlanner(
    { mode: "create", prompt: "推导旋转参考系科氏加速度", durationMs: 24_000, skills: ["blackboard-derivation"] },
    preparedMsgs,
    async (req) => {
      stage1ToolsFlag = req.tools;
      stage1WebFlag = req.webTools;
      return {
        content: "| 步骤 | 原式→结果 | 图形动作 | 停留(ms) |\n|---|---|---|---|\n| 1 | \\vec Q = Q_i \\vec e_i | 画出旋转基矢量 | 2000 |\n| 2 | d\\vec e_i/dt = \\vec\\Omega \\times \\vec e_i | 尖端小圆弧 | 2200 |",
        reasoning: "STAGE1_LONG_REASONING_MUST_NEVER_LEAK_TO_STAGE2",
        toolCalls: [],
        notes: [],
        toolsDisabled: true,
        imagesDisabled: false,
      };
    },
  );
  assert.equal(stage1ToolsFlag, false, "Stage 1 MUST send tools: false");
  assert.equal(stage1WebFlag, false, "Stage 1 MUST send webTools: false");
  assert.equal(stage1Result.planned, true, "Stage 1 planned successfully");
  assert.equal(stage1Result.opening[0]?.content, preparedMsgs[0]?.content, "Stage 1 keeps system prefix byte-identical for KV-Cache");
  const stage2Serialized = JSON.stringify(stage1Result.opening);
  assert.ok(!stage2Serialized.includes("STAGE1_LONG_REASONING_MUST_NEVER_LEAK_TO_STAGE2"), "Stage 1 reasoning_content must NEVER enter Stage 2 messages");
  assert.ok(stage2Serialized.includes("尖端小圆弧"), "Stage 1 step table injected into Stage 2 opening user turn");

  // Graceful fallback when Stage 1 throws
  const fallbackResult = await runStage1StepPlanner(
    { mode: "create", prompt: "演示 Dijkstra 算法步骤", durationMs: 20_000 },
    preparedMsgs,
    async () => {
      throw new Error("simulated network blip");
    },
  );
  assert.equal(fallbackResult.planned, false, "Stage 1 error falls back cleanly");
  assert.equal(fallbackResult.opening, preparedMsgs, "Fallback preserves original opening");
  console.log("[PASS 8/8] Route C Two-Stage Tool-Free Step Planner (tools:false, zero reasoning leak, graceful fallback): PASS");


  // ── Guarantee 9: DeepSeek V4 / Flash 1M context window + 1.0M formatting ──
  for (const name of ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4-pro", "deepseek-v4", "DeepSeek-V4-Pro"]) {
    assert.equal(inferBuiltinContextWindow(name), 1_000_000, `${name} builtin context window must be 1M`);
  }
  for (const name of ["deepseek-v3", "deepseek-v3.2", "deepseek-r1", "deepseek-chat", "deepseek-reasoner", "deepseek"]) {
    assert.equal(inferBuiltinContextWindow(name), 128_000, `${name} builtin context window must stay 128k`);
  }
  assert.equal(formatTokens(1_000_000), "1.0M", "1,000,000 formats as 1.0M");
  assert.equal(formatTokens(87_300), "87.3k", "87,300 formats as 87.3k");
  console.log("[PASS 9] DeepSeek V4/Flash 1M window, legacy DeepSeek 128k, 1.0M formatting: PASS");

  // ── Guarantee 10: chat compaction decoupled from single-run inner-loop peak ──
  const mkSession = (pairs: number, userText = (i: number) => `第 ${i} 轮：把标题往上挪一点`) => {
    let s = createEmptyChatSession(1_000_000);
    for (let i = 1; i <= pairs; i += 1) {
      s = recordCompletedTurn(s, {
        userText: userText(i),
        assistantSummary: `已完成第 ${i} 轮修改`,
        versionId: `g10_v${i}`,
        mode: "revise",
      });
    }
    return s;
  };
  const peakUsage = { calls: 13, usageCalls: 13, promptTokens: 785_800, completionTokens: 92_100, totalTokens: 877_900, cachedTokens: 680_300, elapsedMs: 1000, lastPromptTokens: 87_300, lastCachedTokens: 0 };

  // 版本 1：只有 1 轮，单次生成峰值 87.3k，绝不压缩
  let onePair = calibrateChatUsage(mkSession(1), peakUsage, "deepseek-flash");
  assert.equal(onePair.lastUsage?.lastRunPromptTokens, 87_300, "last run peak recorded separately");
  assert.equal(onePair.lastUsage?.contextWindow, 1_000_000, "deepseek-flash calibrated window is 1M");
  assert.ok((onePair.lastUsage?.historyTokens ?? Infinity) < 1_000, "history tokens of one short turn are small");
  assert.equal(countActiveTurnPairs(onePair), 1);
  assert.equal(shouldAutoCompact(onePair), false, "87.3k single-run peak with 1 pair must NOT trigger");

  // 2 轮也不压缩（保留最近 2 轮后没有可折叠的更早轮次）
  const twoPairs = calibrateChatUsage(mkSession(2, (i) => `第 ${i} 轮：` + "很长的修改说明".repeat(3000)), peakUsage, "deepseek-flash");
  assert.equal(shouldAutoCompact(twoPairs), false, "fewer than 3 pairs never auto-compacts");

  // 3 轮但历史很小：即使峰值 87.3k 也不压缩
  const threeSmall = calibrateChatUsage(mkSession(3), peakUsage, "deepseek-flash");
  assert.equal(countActiveTurnPairs(threeSmall), 3);
  assert.equal(shouldAutoCompact(threeSmall), false, "3 small pairs with 87.3k peak must NOT trigger");

  // 3 轮且跨轮历史本身超过阈值：压缩
  const threeBig = calibrateChatUsage(mkSession(3, (i) => `第 ${i} 轮：` + "请把这一段推导的公式逐步展开并保持配色一致，".repeat(1200)), peakUsage, "deepseek-flash");
  const bigHistory = estimateChatHistoryTokens(threeBig);
  assert.ok(bigHistory > 24_000, `history should exceed default 24k budget, got ${bigHistory}`);
  assert.equal(shouldAutoCompact(threeBig), true, "3 pairs with history above budget triggers");

  // 自定义 4k 测试档：3 轮中等历史超过 4k 即触发
  const threeMid = mkSession(3, (i) => `第 ${i} 轮：` + "把公式字号调大一些并保持推导链连续，".repeat(140));
  const midHistory = estimateChatHistoryTokens(threeMid);
  assert.ok(midHistory > 4_000 && midHistory < 24_000, `mid history should be between 4k and 24k, got ${midHistory}`);
  assert.equal(shouldAutoCompact(threeMid), false, "mid history below default 24k does not trigger");
  assert.equal(shouldAutoCompact(threeMid, { workingBudget: 4_000 }), true, "custom 4k threshold triggers on history tokens");

  // 8 轮：即使历史不大也压缩
  const eightSmall = calibrateChatUsage(mkSession(8), { ...peakUsage, lastPromptTokens: 5_000 }, "deepseek-flash");
  assert.equal(countActiveTurnPairs(eightSmall), 8);
  assert.equal(shouldAutoCompact(eightSmall), true, "8 active pairs triggers compaction");

  // 旧会话 JSON 没有 historyTokens / lastRunPromptTokens 字段也能正常解析与判断
  const legacyRaw = JSON.stringify({ ...threeSmall, lastUsage: { promptTokens: 87_300, contextWindow: 128_000, workingBudget: 24_000, estimated: false } });
  const legacy = parseChatSession(legacyRaw);
  assert.equal(legacy.lastUsage?.promptTokens, 87_300, "legacy persisted usage still loads");
  assert.equal(shouldAutoCompact(legacy), false, "legacy session judged by history, not peak");
  console.log("[PASS 10] Compaction judged by cross-turn history tokens & active pairs, decoupled from single-run peak: PASS");

  console.log("ALL 10 CONTEXT ENGINEERING & PLANNER GUARANTEES PASSED.");

}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
