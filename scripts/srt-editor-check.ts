import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  SrtEditDrafts,
  buildLocalizedSrtRevisionPrompt,
  commitSrtRows,
  formatSrtRange,
  redrawSegments,
  srtApplyLabel,
  srtBadgeText,
  srtSummaryText,
  summarizeSrtEdits,
} from "../src/srt-editor";
import type { SubtitleLine } from "../src/types";

// 1. 内置 natural-lecture SKILL
const skillPath = path.join(process.cwd(), "skills", "natural-lecture", "SKILL.md");
assert(existsSync(skillPath), "skills/natural-lecture/SKILL.md exists");
const skillText = readFileSync(skillPath, "utf8");
const fm = /^---\n([\s\S]*?)\n---\n/.exec(skillText);
assert(fm, "skill frontmatter");
const fields = Object.fromEntries(
  fm![1]!.split("\n").map((line) => {
    const i = line.indexOf(":");
    return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
  }),
);
const skill = { name: fields.name ?? "", description: fields.description ?? "" };
assert.equal(skill.name, "natural-lecture");
assert(skill.description.includes("自然讲课口吻"), "skill description");
const body = skillText.replace(/^---[\s\S]*?---/, "");
const nonSpace = body.replace(/\s/g, "").length;
assert(nonSpace < 400, "skill body concise: " + nonSpace);
for (const phrase of ["同一件事", "只讲一件事", "其实是同一个", "其实"]) assert(body.includes(phrase), "skill mentions " + phrase);
assert(!body.includes("先具体，后抽象"), "no rigid concrete-first rule");

// 2. SRT 编辑状态
const subs: SubtitleLine[] = [
  { id: "sub-0001", startMs: 0, endMs: 6200, text: "先想象你坐在旋转木马上" },
  { id: "sub-0002", startMs: 6200, endMs: 12400, text: "往外滚一个小球，你会发现它的路线慢慢弯了。" },
  { id: "sub-0003", startMs: 12400, endMs: 17800, text: "看，箭头随坐标轴转过 Δθ。" },
  { id: "sub-0004", startMs: 17800, endMs: 23600, text: "所以速度变化会多出两项。" },
  { id: "sub-0005", startMs: 23600, endMs: 28900, text: "先让木马匀速转。" },
];
const drafts = new SrtEditDrafts();
let rows = drafts.rows(subs);
let sum = summarizeSrtEdits(rows);
assert.equal(sum.total, 5);
assert(!sum.dirty, "clean initially");
assert.equal(srtSummaryText(sum), "共 5 条 · 暂无修改");
assert.equal(srtBadgeText(sum), "");
assert(rows.every((r) => r.state === "clean"), "all clean");

drafts.setText("sub-0003", "看这个箭头，它跟着坐标轴转过 Δθ，指向也变了。");
rows = drafts.rows(subs);
assert.equal(rows[2]!.state, "edited");
sum = summarizeSrtEdits(rows);
assert.equal(srtApplyLabel(sum), "仅重新生成配音（0 动画 token）");
assert.equal(srtBadgeText(sum), "已改 1 条");

drafts.setRedraw("sub-0004", true);
rows = drafts.rows(subs);
assert.equal(rows[3]!.state, "redraw");
sum = summarizeSrtEdits(rows);
assert.equal(sum.changed, 2);
assert.equal(sum.textOnly, 1);
assert.equal(sum.redraw, 1);
assert.equal(srtSummaryText(sum), "共 5 条 · 已改 2 条（1 条仅重配音，1 条勾选重做动画）");
assert.equal(srtBadgeText(sum), "已改 2 条 · 1 段待重画");
assert.equal(srtApplyLabel(sum), "应用修改（重配音 2 条 + 重画 1 段）");

// 改回原文不算修改
drafts.setText("sub-0002", subs[1]!.text);
assert.equal(drafts.rows(subs)[1]!.state, "clean");

const committed = commitSrtRows(subs, drafts.rows(subs));
assert.equal(committed[2]!.text, "看这个箭头，它跟着坐标轴转过 Δθ，指向也变了。");
assert.equal(committed[2]!.startMs, 12400);
assert.equal(committed[3]!.text, subs[3]!.text, "checked row without text change keeps text");
drafts.prune(committed);
rows = drafts.rows(committed);
assert.equal(rows[2]!.state, "clean", "committed text no longer edited");
assert.equal(rows[3]!.state, "redraw", "redraw checkbox kept after commit when revision pending");

const segments = redrawSegments(rows);
assert.equal(segments.length, 1);
const prompt = buildLocalizedSrtRevisionPrompt([
  ...segments,
]);
assert(prompt.includes("17800ms–23600ms"), "prompt has ms interval");
assert(prompt.includes("00:17.8–00:23.6"), "prompt has clock interval");
assert(prompt.includes("原字幕：所以速度变化会多出两项。"), "prompt has original text");
assert(prompt.includes("patch"), "prompt asks for patch");
assert(!prompt.includes("看这个箭头"), "prompt excludes unchecked edited row");
assert(!prompt.includes("旋转木马"), "prompt excludes unchanged rows");

const prompt2 = buildLocalizedSrtRevisionPrompt(
  redrawSegments(
    (() => {
      const d = new SrtEditDrafts();
      d.setRedraw("sub-0004", true);
      d.setText("sub-0004", "小球一边往外滚，坐标轴一边转。");
      d.setText("sub-0003", "只改文字不重画");
      return d.rows(subs);
    })(),
  ),
);
assert(prompt2.includes("新字幕：小球一边往外滚，坐标轴一边转。"), "prompt has new text");
assert(!prompt2.includes("只改文字不重画"), "unchecked edited row excluded");

drafts.reset();
rows = drafts.rows(committed);
assert(rows.every((r) => r.state === "clean"), "undo resets");
assert(!summarizeSrtEdits(rows).dirty, "undo clean");
assert.equal(formatSrtRange(6200, 12400), "00:06.2 → 00:12.4");

console.log("srt-editor-check: ok (skill body " + nonSpace + " non-space chars)");
