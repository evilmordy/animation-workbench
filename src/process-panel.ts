import type { ProcessRound, ProcessSink, ProcessToolEntry } from "./agent";

// 过程面板：把每轮思考、工具调用（试跑结果/布局问题数/帧缩略图/Skill）与校验状态折叠展示。

type Group = {
  label: string;
  entries: ({ kind: "note"; text: string } | { kind: "tool"; entry: ProcessToolEntry } | { kind: "round"; round: ProcessRound; index: number })[];
  roundCount: number;
};

let panel: HTMLDetailsElement | null = null;
let body: HTMLDivElement | null = null;
let groups: Group[] = [];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderTool(entry: ProcessToolEntry): HTMLDivElement {
  const box = el("div", `process-tool is-${entry.status}`);
  const head = el("div", "process-tool-head");
  head.append(el("span", "process-tool-name", entry.name), el("span", "process-tool-summary", entry.summary));
  box.append(head);
  if (entry.frames && entry.frames.length > 0) {
    const strip = el("div", "process-thumbs");
    for (const frame of entry.frames) {
      const fig = el("figure", "process-thumb");
      const img = document.createElement("img");
      img.src = frame.png;
      img.alt = `${frame.timeMs}ms`;
      fig.append(img, el("figcaption", "", `${frame.timeMs}ms`));
      strip.append(fig);
    }
    box.append(strip);
  }
  return box;
}

function paint() {
  if (!panel || !body) return;
  panel.hidden = groups.length === 0;
  body.replaceChildren();
  for (const group of groups) {
    const section = el("div", "process-group");
    section.append(el("div", "process-label", group.label));
    for (const item of group.entries) {
      if (item.kind === "note") {
        section.append(el("p", "process-note", item.text));
      } else if (item.kind === "tool") {
        section.append(renderTool(item.entry));
      } else {
        const { round, index } = item;
        const box = el("div", "process-round");
        box.append(el("div", "process-round-head", `第 ${index} 次回复 · 校验第 ${round.step} 轮`));
        if (round.thinking) {
          const think = el("details", "process-thinking");
          think.append(el("summary", "", "思考"), el("pre", "process-text", round.thinking));
          box.append(think);
        }
        if (round.output) {
          const out = el("details", "process-output");
          out.append(el("summary", "", "输出"), el("pre", "process-text", round.output));
          box.append(out);
        }
        for (const note of round.notes) box.append(el("p", "process-note", note));
        if (round.problem) box.append(el("p", "process-problem", "打回：" + round.problem));
        section.append(box);
      }
    }
    body.append(section);
  }
  body.scrollTop = body.scrollHeight;
}

export function mountProcessPanel(host: HTMLElement) {
  panel = document.createElement("details");
  panel.className = "process-panel";
  panel.hidden = true;
  const summary = document.createElement("summary");
  summary.textContent = "过程";
  body = el("div", "process-body");
  panel.append(summary, body);
  host.append(panel);
}

export function startProcessGroup(label: string, append: boolean) {
  if (!append) groups = [];
  groups.push({ label, entries: [], roundCount: 0 });
  if (panel) panel.open = true;
  paint();
}

export function processSink(): ProcessSink {
  const group = () => {
    if (groups.length === 0) groups.push({ label: "整片", entries: [], roundCount: 0 });
    return groups[groups.length - 1];
  };
  return {
    note(text) {
      group().entries.push({ kind: "note", text });
      paint();
    },
    tool(entry) {
      group().entries.push({ kind: "tool", entry });
      paint();
    },
    round(round) {
      const g = group();
      g.roundCount += 1;
      g.entries.push({ kind: "round", round, index: g.roundCount });
      paint();
    },
  };
}
