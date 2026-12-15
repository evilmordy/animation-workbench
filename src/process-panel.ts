import type { ProcessRound, ProcessSink } from "./agent";

type Group = { label: string; notes: string[]; rounds: ProcessRound[] };

let groups: Group[] = [];
let panel: HTMLDetailsElement | null = null;
let body: HTMLElement | null = null;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function paint() {
  if (!panel || !body) return;
  const count = groups.reduce((sum, group) => sum + group.rounds.length, 0);
  panel.hidden = groups.length === 0;
  const summary = panel.querySelector("summary");
  if (summary) summary.textContent = count > 0 ? "过程（" + count + " 轮）" : "过程";
  body.replaceChildren();
  for (const group of groups) {
    const section = el("section", "process-group");
    if (groups.length > 1 || group.label !== "整片") section.append(el("h3", "process-label", group.label));
    for (const note of group.notes) section.append(el("p", "process-note", note));
    group.rounds.forEach((round, index) => {
      const item = el("div", "process-round");
      item.append(el("div", "process-round-head", "第 " + (index + 1) + " 次回复 · 校验第 " + round.step + " 轮"));
      if (round.thinking) {
        const think = el("details", "process-thinking");
        think.append(el("summary", "", "思考"));
        think.append(el("pre", "process-text", round.thinking));
        item.append(think);
      }
      if (round.output) {
        const out = el("details", "process-output");
        out.append(el("summary", "", "输出"));
        out.append(el("pre", "process-text", round.output));
        item.append(out);
      }
      for (const note of round.notes) item.append(el("p", "process-note", note));
      if (round.problem) item.append(el("p", "process-problem", "打回：" + round.problem));
      section.append(item);
    });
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
  groups.push({ label, notes: [], rounds: [] });
  if (panel) panel.open = true;
  paint();
}

export function processSink(): ProcessSink {
  const group = () => {
    if (groups.length === 0) groups.push({ label: "整片", notes: [], rounds: [] });
    return groups[groups.length - 1];
  };
  return {
    note(text) {
      group().notes.push(text);
      paint();
    },
    round(round) {
      group().rounds.push(round);
      paint();
    },
  };
}
