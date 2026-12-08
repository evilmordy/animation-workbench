import type { CueDraft } from "./types";
import { timelineCoverageProblem } from "./timeline";

/** 差片 / 好片固定样例：harness 与 self-check 共用，红绿必须稳定。 */
export type FilmFixture = {
  id: string;
  /** reject = 必须硬拒；accept = 必须通过 */
  expect: "reject" | "accept";
  durationMs: number;
  code: string;
  cues: CueDraft[];
  /** reject 时问题文案必须包含的片段 */
  mustInclude?: string[];
};

const SPREAD_CODE = [
  'const box = document.createElement("div");',
  "root.appendChild(box);",
  "const tl = createTimeline({ autoplay: false });",
  "tl.add(box, { x: 10, duration: 400 }, 200);",
  "tl.add(box, { x: 20, duration: 800 }, 100000);",
  "return tl;",
].join("\n");

const DENSE_CUES: CueDraft[] = [
  { timeMs: 0, title: "开场" },
  { timeMs: 30000, title: "展开" },
  { timeMs: 60000, title: "深入" },
  { timeMs: 100000, title: "收尾" },
];

export const FILM_FIXTURES: readonly FilmFixture[] = [
  {
    id: "bad-missing-createTimeline",
    expect: "reject",
    durationMs: 12_000,
    code: [
      'const box = document.createElement("div");',
      "root.appendChild(box);",
      "return box;",
    ].join("\n"),
    cues: [],
    mustInclude: ["createTimeline"],
  },
  {
    id: "bad-single-duration-blanket",
    expect: "reject",
    durationMs: 120_000,
    code: [
      'const box = document.createElement("div");',
      "root.appendChild(box);",
      "const tl = createTimeline({ autoplay: false });",
      "tl.add(box, { opacity: 1, duration: 100000 }, 0);",
      "return tl;",
    ].join("\n"),
    cues: DENSE_CUES,
    mustInclude: ["单段 duration", "100000"],
  },
  {
    id: "bad-cues-clustered-in-first-30s",
    expect: "reject",
    durationMs: 120_000,
    code: SPREAD_CODE,
    cues: [
      { timeMs: 0, title: "开场" },
      { timeMs: 10000, title: "前段甲" },
      { timeMs: 20000, title: "前段乙" },
      { timeMs: 28000, title: "前段丙" },
    ],
    mustInclude: ["参考分割"],
  },
  {
    id: "bad-cues-sparse",
    expect: "reject",
    durationMs: 120_000,
    code: SPREAD_CODE,
    cues: [
      { timeMs: 0, title: "开场" },
      { timeMs: 100000, title: "收尾" },
    ],
    mustInclude: ["参考分割只有", "至少需要 4"],
  },
  {
    id: "bad-cues-empty",
    expect: "reject",
    durationMs: 120_000,
    code: SPREAD_CODE,
    cues: [],
    mustInclude: ["参考分割为空"],
  },
  {
    id: "good-spread-multistep",
    expect: "accept",
    durationMs: 120_000,
    code: SPREAD_CODE,
    cues: DENSE_CUES,
  },
];

export type FixtureResult = {
  id: string;
  ok: boolean;
  detail: string;
};

/** 跑完全部夹具；全部符合 expect 时 ok=true。 */
export function runFilmFixtures(): { ok: boolean; results: FixtureResult[] } {
  const results: FixtureResult[] = [];
  let ok = true;
  for (const fixture of FILM_FIXTURES) {
    const problem = timelineCoverageProblem(fixture.durationMs, fixture.code, fixture.cues);
    if (fixture.expect === "accept") {
      if (problem) {
        ok = false;
        results.push({ id: fixture.id, ok: false, detail: `应通过，却被拒：${problem}` });
      } else {
        results.push({ id: fixture.id, ok: true, detail: "accept" });
      }
      continue;
    }
    if (!problem) {
      ok = false;
      results.push({ id: fixture.id, ok: false, detail: "应硬拒，却通过" });
      continue;
    }
    const missing = (fixture.mustInclude ?? []).filter((needle) => !problem.includes(needle));
    if (missing.length) {
      ok = false;
      results.push({
        id: fixture.id,
        ok: false,
        detail: `问题文案缺 ${missing.join(" / ")}；实际：${problem}`,
      });
      continue;
    }
    results.push({ id: fixture.id, ok: true, detail: problem });
  }
  return { ok, results };
}
