// 生成后的字幕与配音编辑：纯状态 / 差异计算 + 时间轴下方的可折叠编辑面板。
import type { SubtitleLine } from "./types";

export type SrtRowState = "clean" | "edited" | "redraw";

export type SrtRowView = {
  id: string;
  index: number;
  startMs: number;
  endMs: number;
  originalText: string;
  text: string;
  textChanged: boolean;
  redraw: boolean;
  state: SrtRowState;
};

export type SrtEditSummary = {
  total: number;
  /** 文字有改动，或勾选了重做动画的行数。 */
  changed: number;
  /** 只改了文字、未勾选重做动画的行数。 */
  textOnly: number;
  /** 勾选「重做该段动画」的行数。 */
  redraw: number;
  dirty: boolean;
};

export type SrtDraft = { text?: string; redraw?: boolean };

/** 面板里的编辑草稿：只记录与已提交字幕不同的文字和勾选状态。 */
export class SrtEditDrafts {
  private drafts = new Map<string, SrtDraft>();

  rows(committed: readonly SubtitleLine[]): SrtRowView[] {
    return committed
      .filter((line) => line.text.trim().length > 0)
      .map((line, index) => {
        const draft = this.drafts.get(line.id);
        const text = draft?.text ?? line.text;
        const textChanged = text.trim() !== line.text.trim();
        const redraw = draft?.redraw === true;
        return {
          id: line.id,
          index: index + 1,
          startMs: line.startMs,
          endMs: line.endMs,
          originalText: line.text,
          text,
          textChanged,
          redraw,
          state: redraw ? "redraw" : textChanged ? "edited" : "clean",
        };
      });
  }

  setText(id: string, text: string) {
    const draft = this.drafts.get(id) ?? {};
    draft.text = text;
    this.drafts.set(id, draft);
  }

  setRedraw(id: string, redraw: boolean) {
    const draft = this.drafts.get(id) ?? {};
    draft.redraw = redraw;
    this.drafts.set(id, draft);
  }

  reset() {
    this.drafts.clear();
  }

  /** 已提交字幕被替换后，丢掉不存在的行；文字已与提交值一致的草稿也清掉。 */
  prune(committed: readonly SubtitleLine[]) {
    const byId = new Map(committed.map((line) => [line.id, line]));
    for (const [id, draft] of this.drafts) {
      const line = byId.get(id);
      if (!line) {
        this.drafts.delete(id);
        continue;
      }
      if (draft.text !== undefined && draft.text.trim() === line.text.trim()) delete draft.text;
      if (draft.text === undefined && !draft.redraw) this.drafts.delete(id);
    }
  }
}

export function summarizeSrtEdits(rows: readonly SrtRowView[]): SrtEditSummary {
  const textOnly = rows.filter((row) => row.textChanged && !row.redraw).length;
  const redraw = rows.filter((row) => row.redraw).length;
  const changed = rows.filter((row) => row.textChanged || row.redraw).length;
  return { total: rows.length, changed, textOnly, redraw, dirty: changed > 0 };
}

export function srtSummaryText(summary: SrtEditSummary): string {
  if (!summary.dirty) return `共 ${summary.total} 条 · 暂无修改`;
  return `共 ${summary.total} 条 · 已改 ${summary.changed} 条（${summary.textOnly} 条仅重配音，${summary.redraw} 条勾选重做动画）`;
}

export function srtBadgeText(summary: SrtEditSummary): string {
  if (!summary.dirty) return "";
  const parts = [`已改 ${summary.changed} 条`];
  if (summary.redraw > 0) parts.push(`${summary.redraw} 段待重画`);
  return parts.join(" · ");
}

export function srtApplyLabel(summary: SrtEditSummary): string {
  if (summary.redraw > 0) return `应用修改（重配音 ${summary.changed} 条 + 重画 ${summary.redraw} 段）`;
  if (summary.changed > 0) return "仅重新生成配音（0 动画 token）";
  return "应用修改";
}

export function srtRowBadge(state: SrtRowState): string {
  if (state === "redraw") return "文字与画面变化 · 将局部重画";
  if (state === "edited") return "已改文字 · 仅重配音";
  return "未修改";
}

/** 把草稿文字写回已提交字幕（保留时间与 id）。空文字视为未改。 */
export function commitSrtRows(committed: readonly SubtitleLine[], rows: readonly SrtRowView[]): SubtitleLine[] {
  const next = new Map(rows.map((row) => [row.id, row.text.trim()]));
  return committed.map((line) => {
    const text = next.get(line.id);
    return text && text !== line.text ? { ...line, text } : line;
  });
}

function clock(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalTenths = Math.round(safe / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${tenths}`;
}

export function formatSrtRange(startMs: number, endMs: number): string {
  return `${clock(startMs)} → ${clock(endMs)}`;
}

export type SrtRevisionSegment = {
  index: number;
  startMs: number;
  endMs: number;
  originalText: string;
  newText: string;
};

/** 只取勾选「重做该段动画」的行。 */
export function redrawSegments(rows: readonly SrtRowView[]): SrtRevisionSegment[] {
  return rows
    .filter((row) => row.redraw)
    .map((row) => ({
      index: row.index,
      startMs: row.startMs,
      endMs: row.endMs,
      originalText: row.originalText,
      newText: row.text.trim() || row.originalText,
    }));
}

export function buildLocalizedSrtRevisionPrompt(changes: readonly SrtRevisionSegment[]): string {
  const lines = changes.map(
    (seg) =>
      `- #${String(seg.index).padStart(2, "0")} 时间段 ${clock(seg.startMs)}–${clock(seg.endMs)}（${Math.round(seg.startMs)}ms–${Math.round(seg.endMs)}ms）\n` +
      `  原字幕：${seg.originalText.trim()}\n` +
      `  新字幕：${seg.newText.trim()}`,
  );
  return [
    "用户修改了以下字幕，请只局部重画这些时间段内的动画，让画面过程与新的旁白一致：",
    ...lines,
    "",
    "要求：",
    "1. 必须使用 patch 局部修改，只改上面列出的时间段（或其所在幕）里的动画，不要整份重写代码。",
    "2. 未列出的时间段保持原样，不要改动其中的元素、动画和节奏。",
    "3. 动画要演出新字幕正在讲的过程或变化，不要只把字幕文字贴到画面上。",
    "4. 不要修改字幕内容和字幕时间，字幕已由用户改好。",
  ].join("\n");
}

export type SrtEditorHost = {
  getSubtitles: () => readonly SubtitleLine[];
  getDurationMs: () => number;
  isBusy: () => boolean;
  /** 写入已提交字幕并持久化、同步预览 / 时间轴 / output。 */
  commitSubtitles: (next: SubtitleLine[]) => void;
  hasTts: () => boolean;
  runTts: () => Promise<void>;
  /** 局部重画勾选段；返回是否成功。 */
  reviseSegments: (prompt: string, segments: readonly SrtRevisionSegment[]) => Promise<boolean>;
  openImport: () => void;
  exportSrt: (subtitles: readonly SubtitleLine[]) => void;
  seek: (timeMs: number) => void;
  previewSegment: (startMs: number, endMs: number) => void;
  setStatus: (message: string, tone: "info" | "ok" | "error") => void;
};

export type SrtEditor = {
  refresh: () => void;
};

const DEFAULT_PANEL_HEIGHT = 300;
const MIN_PANEL_HEIGHT = 150;

export function mountSrtEditor(host: SrtEditorHost): SrtEditor {
  const timeline = document.querySelector<HTMLElement>(".timeline");
  const bar = document.querySelector<HTMLElement>(".tl-bar");
  const app = document.querySelector<HTMLElement>(".app");
  if (!timeline || !bar || !app) return { refresh: () => {} };

  const drafts = new SrtEditDrafts();
  let open = false;
  let applying = false;
  let panelHeight = DEFAULT_PANEL_HEIGHT;
  let renderedKey = "";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.id = "srt-editor-toggle";
  toggle.className = "btn btn-bordered srt-toggle";
  toggle.setAttribute("aria-controls", "srt-editor");
  toggle.setAttribute("aria-expanded", "false");
  toggle.innerHTML =
    '<svg class="btn-ico" width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="1.8" y="2.5" width="12.4" height="11" rx="2"/><path d="M4.5 6.5h7M4.5 9.5h4"/></svg>' +
    '<span class="srt-toggle-label">字幕编辑 (0)</span><span class="srt-toggle-state">已收起 ▴</span>';
  const badge = document.createElement("span");
  badge.id = "srt-editor-badge";
  badge.className = "srt-edit-badge";
  badge.hidden = true;
  badge.innerHTML = "<i></i><span></span>";
  const sep = document.createElement("span");
  sep.className = "tl-sep";
  sep.setAttribute("aria-hidden", "true");
  // 设计稿把「配音」「字幕」开关和「生成配音」放在时间轴工具栏右侧；只移动原节点，id 与事件不变。
  const moved = ["tts-synth", "tts-mute", "subtitle-toggle"]
    .map((id) => document.getElementById(id))
    .filter((el): el is HTMLElement => el !== null);
  bar.append(sep, ...moved, toggle, badge);

  const panel = document.createElement("section");
  panel.id = "srt-editor";
  panel.className = "srt-editor";
  panel.setAttribute("aria-label", "字幕与配音编辑");
  panel.hidden = true;
  panel.innerHTML =
    '<div class="srt-drag" role="separator" aria-orientation="horizontal" title="上下拖动调整字幕编辑区高度"><span></span></div>' +
    '<div class="srt-head"><div class="srt-heading"><div class="srt-title-line"><span class="srt-title">字幕与配音编辑</span><span class="srt-summary"></span></div>' +
    '<div class="srt-subhint">点击时间可跳转；直接修改文本框即可编辑字幕。文字与画面不符时，再勾选「重做该段动画」。</div></div>' +
    '<span class="spacer"></span>' +
    '<button type="button" class="btn btn-bordered srt-import"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 10V2M5 5l3-3 3 3M3 10v4h10v-4"/></svg>导入 .srt</button>' +
    '<button type="button" class="btn btn-bordered srt-export"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 2v8M5 7l3 3 3-3M3 10v4h10v-4"/></svg>导出 .srt</button>' +
    '<button type="button" class="btn btn-bordered srt-undo">撤销修改</button>' +
    '<button type="button" class="btn btn-primary srt-apply">应用修改</button>' +
    '<button type="button" class="btn btn-bordered srt-collapse">收起 ▾</button></div>' +
    '<div class="srt-list"></div>' +
    '<div class="srt-footer"><span><i class="blue"></i>仅改文字：保留原动画，只重新生成配音</span><span><i class="amber"></i>勾选重做：同步重新配音，并局部重画该段</span><span class="spacer"></span><span class="srt-caption">未勾选任何重做时，按钮显示为「仅重新生成配音（0 动画 token）」</span></div>';
  timeline.append(panel);

  const q = <T extends HTMLElement>(sel: string) => panel.querySelector<T>(sel)!;
  const summaryEl = q<HTMLElement>(".srt-summary");
  const listEl = q<HTMLElement>(".srt-list");
  const undoBtn = q<HTMLButtonElement>(".srt-undo");
  const applyBtn = q<HTMLButtonElement>(".srt-apply");
  const exportBtn = q<HTMLButtonElement>(".srt-export");
  const importBtn = q<HTMLButtonElement>(".srt-import");
  const collapseBtn = q<HTMLButtonElement>(".srt-collapse");
  const dragEl = q<HTMLElement>(".srt-drag");
  const toggleLabel = toggle.querySelector<HTMLElement>(".srt-toggle-label")!;
  const toggleState = toggle.querySelector<HTMLElement>(".srt-toggle-state")!;

  const rows = () => drafts.rows(host.getSubtitles());

  function applyHeight() {
    app!.style.setProperty("--srt-editor-height", `${panelHeight}px`);
  }

  function setOpen(next: boolean) {
    open = next;
    panel.hidden = !open;
    app!.classList.toggle("srt-editor-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.classList.toggle("is-open", open);
    toggleState.textContent = open ? "已展开 ▾" : "已收起 ▴";
    applyHeight();
    if (open) renderList(true);
    window.dispatchEvent(new Event("resize"));
  }

  function paintChrome() {
    const view = rows();
    const summary = summarizeSrtEdits(view);
    const busy = applying || host.isBusy();
    toggleLabel.textContent = `字幕编辑 (${summary.total})`;
    const badgeText = srtBadgeText(summary);
    badge.hidden = !badgeText;
    badge.querySelector("span")!.textContent = badgeText;
    summaryEl.textContent = summary.total === 0 ? "暂无字幕" : srtSummaryText(summary);
    undoBtn.disabled = !summary.dirty || busy;
    exportBtn.disabled = summary.total === 0;
    applyBtn.disabled = !summary.dirty || busy;
    applyBtn.textContent = busy && applying ? "正在应用…" : srtApplyLabel(summary);
    applyBtn.title =
      summary.redraw > 0
        ? "保存字幕修改，只局部重画勾选的时间段，并重新生成配音"
        : summary.changed > 0
          ? "保存字幕修改并重新生成配音，不调用动画模型"
          : "没有需要应用的修改";
    paintTimelineMarks(view);
  }

  function paintTimelineMarks(view: readonly SrtRowView[]) {
    const track = document.getElementById("track");
    const subTrack = document.getElementById("subtitle-track");
    if (!track || !subTrack) return;
    track.querySelectorAll(".srt-redraw-band").forEach((el) => el.remove());
    const duration = host.getDurationMs();
    const clips = Array.from(subTrack.querySelectorAll<HTMLElement>(".sub-clip"));
    const visible = view;
    clips.forEach((clip, i) => {
      const row = visible[i];
      clip.classList.toggle("srt-clip-edited", row?.state === "edited");
      clip.classList.toggle("srt-clip-redraw", row?.state === "redraw");
    });
    if (duration <= 0) return;
    for (const row of view) {
      if (!row.redraw) continue;
      const band = document.createElement("div");
      band.className = "srt-redraw-band";
      const left = Math.max(0, Math.min(100, (row.startMs / duration) * 100));
      const right = Math.max(left, Math.min(100, (row.endMs / duration) * 100));
      band.style.left = `${left}%`;
      band.style.width = `${Math.max(0.8, right - left)}%`;
      band.textContent = "待重画";
      band.title = `#${String(row.index).padStart(2, "0")} ${formatSrtRange(row.startMs, row.endMs)} 待重画`;
      subTrack.append(band);
    }
  }

  function paintRow(rowEl: HTMLElement, row: SrtRowView) {
    rowEl.classList.toggle("edited", row.state === "edited");
    rowEl.classList.toggle("redraw", row.state === "redraw");
    const status = rowEl.querySelector<HTMLElement>(".srt-status")!;
    status.innerHTML = "";
    const tag = document.createElement("span");
    if (row.state === "clean") {
      tag.className = "srt-unchanged";
    } else {
      tag.className = "srt-tag";
    }
    tag.textContent = srtRowBadge(row.state);
    status.append(tag);
    const check = rowEl.querySelector<HTMLElement>(".srt-check")!;
    check.dataset.state = row.redraw ? "on" : "off";
    const input = check.querySelector<HTMLInputElement>("input")!;
    if (input.checked !== row.redraw) input.checked = row.redraw;
  }

  function renderList(force = false) {
    const view = rows();
    const key = view.map((row) => `${row.id}|${row.startMs}|${row.endMs}`).join(";");
    if (!force && key === renderedKey && listEl.childElementCount > 0) {
      const rowEls = listEl.querySelectorAll<HTMLElement>(".srt-row");
      view.forEach((row, i) => {
        const el = rowEls[i];
        if (!el) return;
        const area = el.querySelector<HTMLTextAreaElement>("textarea")!;
        if (document.activeElement !== area && area.value !== row.text) area.value = row.text;
        paintRow(el, row);
      });
      paintChrome();
      return;
    }
    renderedKey = key;
    listEl.replaceChildren();
    if (view.length === 0) {
      const empty = document.createElement("div");
      empty.className = "srt-empty";
      const text = document.createElement("span");
      text.textContent = "当前工程还没有字幕。生成时开启「附带字幕 (.srt)」，或导入已有字幕后再编辑。";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn btn-bordered srt-import";
      btn.textContent = "导入 .srt";
      btn.addEventListener("click", () => host.openImport());
      empty.append(text, btn);
      listEl.append(empty);
      paintChrome();
      return;
    }
    for (const row of view) {
      const n = String(row.index).padStart(2, "0");
      const el = document.createElement("div");
      el.className = "srt-row";
      el.dataset.id = row.id;
      const index = document.createElement("span");
      index.className = "srt-index";
      index.textContent = `#${n}`;
      const time = document.createElement("button");
      time.type = "button";
      time.className = "srt-time";
      time.textContent = formatSrtRange(row.startMs, row.endMs);
      time.title = `跳转到 ${formatSrtRange(row.startMs, row.endMs)}`;
      time.addEventListener("click", () => host.seek(row.startMs));
      const play = document.createElement("button");
      play.type = "button";
      play.className = "srt-play";
      play.textContent = "▶";
      play.title = "试听并预览此段";
      play.setAttribute("aria-label", `试听并预览 #${n}`);
      play.addEventListener("click", () => host.previewSegment(row.startMs, row.endMs));
      const area = document.createElement("textarea");
      area.className = "srt-input";
      area.rows = 1;
      area.spellcheck = false;
      area.value = row.text;
      area.maxLength = 300;
      area.setAttribute("aria-label", `编辑字幕 #${n}`);
      area.addEventListener("input", () => {
        drafts.setText(row.id, area.value);
        const current = rows().find((item) => item.id === row.id);
        if (current) paintRow(el, current);
        paintChrome();
      });
      const status = document.createElement("div");
      status.className = "srt-status";
      const check = document.createElement("label");
      check.className = "stage-toggle srt-check";
      check.innerHTML =
        `<input type="checkbox" aria-label="#${n} 重做该段动画"><span class="stage-toggle-box" aria-hidden="true"></span><span>重做该段动画</span>`;
      check.querySelector("input")!.addEventListener("change", (event) => {
        drafts.setRedraw(row.id, (event.target as HTMLInputElement).checked);
        const current = rows().find((item) => item.id === row.id);
        if (current) paintRow(el, current);
        paintChrome();
      });
      el.append(index, time, play, area, status, check);
      paintRow(el, row);
      listEl.append(el);
    }
    paintChrome();
  }

  async function apply() {
    const view = rows();
    const summary = summarizeSrtEdits(view);
    if (!summary.dirty || applying || host.isBusy()) return;
    if (view.some((row) => row.text.trim().length === 0)) {
      host.setStatus("字幕文字不能为空；如需删除该句，请在左侧「分幕·字幕」里删除", "error");
      return;
    }
    const segments = redrawSegments(view);
    const committed = commitSrtRows(host.getSubtitles(), view);
    applying = true;
    paintChrome();
    try {
      host.commitSubtitles(committed);
      drafts.prune(committed);
      if (segments.length === 0) {
        if (host.hasTts()) {
          await host.runTts();
          drafts.reset();
          host.setStatus(`已保存字幕修改（${summary.changed} 条），配音已按新字幕重新生成；动画未改动`, "ok");
        } else {
          drafts.reset();
          host.setStatus(`已保存字幕修改（${summary.changed} 条）并更新预览字幕；尚未配置 TTS，配置后点「生成配音」即可重新配音`, "info");
        }
        return;
      }
      const prompt = buildLocalizedSrtRevisionPrompt(segments);
      const ok = await host.reviseSegments(prompt, segments);
      if (!ok) {
        host.setStatus("字幕修改已保存，但局部重画没有完成；勾选的待重画段已保留，可再次点击应用", "error");
        return;
      }
      drafts.reset();
      if (host.hasTts()) {
        await host.runTts();
        host.setStatus(`已局部重画 ${segments.length} 段，并按新字幕重新生成配音`, "ok");
      } else {
        host.setStatus(`已局部重画 ${segments.length} 段并保存字幕；尚未配置 TTS，配置后点「生成配音」即可重新配音`, "info");
      }
    } finally {
      applying = false;
      renderList(true);
    }
  }

  toggle.addEventListener("click", () => setOpen(!open));
  collapseBtn.addEventListener("click", () => setOpen(false));
  importBtn.addEventListener("click", () => host.openImport());
  exportBtn.addEventListener("click", () => {
    const committed = host.getSubtitles();
    host.exportSrt(commitSrtRows(committed, rows()));
  });
  undoBtn.addEventListener("click", () => {
    drafts.reset();
    renderList(true);
  });
  applyBtn.addEventListener("click", () => void apply());

  dragEl.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    const startY = event.clientY;
    const startH = panelHeight;
    dragEl.setPointerCapture(event.pointerId);
    document.body.classList.add("is-resizing");
    const move = (ev: PointerEvent) => {
      const max = Math.max(MIN_PANEL_HEIGHT, window.innerHeight - 260);
      panelHeight = Math.round(Math.min(max, Math.max(MIN_PANEL_HEIGHT, startH + (startY - ev.clientY))));
      applyHeight();
    };
    const up = () => {
      dragEl.removeEventListener("pointermove", move);
      dragEl.removeEventListener("pointerup", up);
      dragEl.removeEventListener("pointercancel", up);
      document.body.classList.remove("is-resizing");
      window.dispatchEvent(new Event("resize"));
    };
    dragEl.addEventListener("pointermove", move);
    dragEl.addEventListener("pointerup", up);
    dragEl.addEventListener("pointercancel", up);
  });

  applyHeight();
  paintChrome();

  return {
    refresh: () => {
      drafts.prune(host.getSubtitles());
      if (open) renderList(false);
      else {
        renderedKey = "";
        paintChrome();
      }
    },
  };
}
