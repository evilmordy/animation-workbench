// v1.3 右侧多轮对话面板 UI 控制器：
// - 顶部紧凑控制条：真实 token 上下文水位条 + 手动「压缩」+「新对话」+ 时长弹出层 + 风格入口
// - 可滚动多轮对话流：用户气泡（三色胶囊）+ 助手版本卡（回退到此版本 / 当前版本 / 已撤销）+ 可展开压缩摘要卡
// - 输入框区：三色可删上下文胶囊（@ 文件 / ◆ 断点 / [ ] 片段）+ 附带字幕勾选框 + @ 文件 + 选当前时间 + 发送/撤销/重做/复制

import {
  calibrateChatUsage,
  compactChatSession,
  countActiveTurnPairs,
  createEmptyChatSession,
  estimateChatHistoryTokens,
  estimateMessagesTokens,
  filterValidContextChips,
  formatTimeShort,
  getActiveHistoryTurns,
  loadContextSettings,
  makeId,
  parseChatSession,
  recordCompletedTurn,
  resolveContextConfig,
  saveContextSettings,
  shouldAutoCompact,
  syncTurnsWithActiveVersion,
  buildChatContextMessages,
  type ChatSession,
  type ChatTurn,
  type ContextChip,
} from "./chat-context";
import { loadChatSessionRaw, saveChatSessionRaw } from "./storage";
import type { Project } from "./types";
import { formatTokens, type RunUsage } from "./usage";

export type ChatUiHost = {
  getProject: () => Project;
  getModelLabel: () => string;
  getPlayheadMs: () => number;
  isPending: () => boolean;
  hasVersionInHistory: (versionId: string) => boolean;
  onRevertToVersion: (versionId: string) => void;
  onAddCurrentTimeBreakpoint: () => { id: string; timeMs: number } | null;
  onStatus: (message: string, tone: "info" | "ok" | "error") => void;
};

export type ChatUiController = {
  loadFromDisk: () => Promise<void>;
  resetSession: (persistToDisk?: boolean) => Promise<void>;
  getSession: () => ChatSession;
  getActiveVersionId: () => string | null;
  setActiveVersionId: (versionId: string | null) => void;
  getChips: () => ContextChip[];
  getValidChips: () => ContextChip[];
  addFileChip: (path: string) => void;
  addBreakpointChip: (breakpointId: string, timeMs: number) => void;
  addSegmentChip: (segmentId: string, startMs: number, endMs: number) => void;
  clearChips: () => void;
  recordTurnAndCalibrate: (input: {
    userText: string;
    chips: ContextChip[];
    assistantSummary: string;
    versionId: string;
    mode: "create" | "revise" | "revise-clip";
    durationMs?: number;
    subtitleCount?: number;
    runUsage: RunUsage | null;
    estimatedPromptTokens: number;
  }) => Promise<void>;
  syncActiveVersion: (versionId: string | null) => void;
  compactNow: (manual?: boolean) => Promise<boolean>;
  /** 下一轮用户消息发出之前：按跨轮对话历史判断并执行自动压缩。 */
  autoCompactBeforeTurn: () => Promise<boolean>;
  paint: () => void;
  syncDurationPill: () => void;
};

export function mountChatUi(host: ChatUiHost): ChatUiController {
  const meterEl = document.getElementById("chat-context-meter") as HTMLButtonElement | null;
  const meterFillEl = document.getElementById("chat-meter-fill") as HTMLElement | null;
  const meterTextEl = document.getElementById("chat-meter-text") as HTMLElement | null;
  const compactBtn = document.getElementById("chat-compact-btn") as HTMLButtonElement | null;
  const newChatBtn = document.getElementById("chat-new-btn") as HTMLButtonElement | null;
  const durationPillBtn = document.getElementById("duration-pill-btn") as HTMLButtonElement | null;
  const durationPillLabel = document.getElementById("duration-pill-label") as HTMLElement | null;
  const durationPopover = document.getElementById("duration-popover") as HTMLElement | null;
  const ctxPopover = document.getElementById("context-settings-popover") as HTMLElement | null;
  const ctxSourceBadge = document.getElementById("ctx-source-badge") as HTMLElement | null;
  const ctxResetAutoBtn = document.getElementById("ctx-reset-auto") as HTMLButtonElement | null;
  const ctxMaxInput = document.getElementById("ctx-max-input") as HTMLInputElement | null;
  const ctxAutoHint = document.getElementById("ctx-auto-hint") as HTMLElement | null;
  const ctxBudgetInput = document.getElementById("ctx-budget-input") as HTMLInputElement | null;
  const ctxPresetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-ctx-budget]"));
  const streamEl = document.getElementById("chat-stream") as HTMLElement | null;
  const chipsRowEl = document.getElementById("chat-chips-row") as HTMLElement | null;
  const addTimeBtn = document.getElementById("chat-add-time-btn") as HTMLButtonElement | null;

  const initialCtx = resolveContextConfig(host.getModelLabel());
  let session: ChatSession = createEmptyChatSession(initialCtx.contextWindow, initialCtx.workingBudget);
  let chips: ContextChip[] = [];
  let activeVersionId: string | null = null;
  const expandedCompactions = new Set<string>();
  let saveChain: Promise<unknown> = Promise.resolve();

  function persistSession(next: ChatSession): Promise<void> {
    const serialized = next.turns.length > 0 || next.summary || next.pinnedConstraints.length > 0
      ? JSON.stringify(next, null, 2)
      : null;
    const job = saveChain.then(() => saveChatSessionRaw(serialized)).catch(() => false);
    saveChain = job;
    return job.then(() => undefined);
  }

  function clampPopoverInSidebar(popover: HTMLElement, anchor: HTMLElement) {
    popover.style.left = "0px";
    popover.style.right = "auto";
    const wrap = popover.parentElement;
    const sidebar = popover.closest(".chat-inspector") as HTMLElement | null;
    if (!wrap) return;
    const wrapRect = wrap.getBoundingClientRect();
    const popWidth = popover.offsetWidth || 240;
    const pad = 8;
    const minLeft = (sidebar ? Math.max(pad, sidebar.getBoundingClientRect().left + pad) : pad);
    const maxRight = (sidebar ? Math.min(window.innerWidth - pad, sidebar.getBoundingClientRect().right - pad) : window.innerWidth - pad);
    let desiredScreenLeft = wrapRect.left;
    if (desiredScreenLeft + popWidth > maxRight) {
      desiredScreenLeft = maxRight - popWidth;
    }
    if (desiredScreenLeft < minLeft) {
      desiredScreenLeft = minLeft;
    }
    const anchorLeft = anchor.getBoundingClientRect().left;
    const offset = Math.round(desiredScreenLeft - wrapRect.left);
    void anchorLeft;
    popover.style.left = `${offset}px`;
  }

  function paintContextSettingsPopover() {
    if (!ctxPopover) return;
    const modelName = host.getModelLabel();
    const resolved = resolveContextConfig(modelName);
    const hasOverride = resolved.windowSource === "manual" || resolved.budgetManual;
    if (ctxSourceBadge) {
      ctxSourceBadge.textContent = resolved.windowSource === "manual" ? "手动" : resolved.windowSource === "detected" ? "API 自动" : "自动";
      ctxSourceBadge.classList.toggle("is-manual", resolved.windowSource === "manual");
    }
    if (ctxResetAutoBtn) {
      ctxResetAutoBtn.hidden = !hasOverride;
    }
    if (ctxMaxInput && document.activeElement !== ctxMaxInput) {
      ctxMaxInput.value = String(Math.round(resolved.contextWindow / 1000));
    }
    if (ctxBudgetInput && document.activeElement !== ctxBudgetInput) {
      ctxBudgetInput.value = String(Math.round(resolved.workingBudget / 1000));
    }
    if (ctxAutoHint) {
      const sourceLabel = resolved.windowSource === "detected" ? "接口自动识别" : "官方模型表识别";
      ctxAutoHint.textContent = `${sourceLabel}：${formatTokens(resolved.autoWindow)}（${modelName || "默认模型"}）`;
    }
    for (const btn of ctxPresetButtons) {
      const val = Number(btn.dataset.ctxBudget ?? 0);
      btn.classList.toggle("is-active", Math.abs(resolved.workingBudget - val) < 500);
    }
  }

  function refreshEstimatedUsage() {
    const modelName = host.getModelLabel();
    const resolved = resolveContextConfig(modelName);
    if (session.lastUsage && !session.lastUsage.estimated && session.lastUsage.promptTokens > 0) {
      if (
        session.lastUsage.contextWindow !== resolved.contextWindow ||
        session.lastUsage.workingBudget !== resolved.workingBudget
      ) {
        session = {
          ...session,
          lastUsage: {
            ...session.lastUsage,
            contextWindow: resolved.contextWindow,
            workingBudget: resolved.workingBudget,
          },
        };
      }
      return;
    }
    const project = host.getProject();
    const msgs = buildChatContextMessages({
      systemPrompt: "Htmlcise",
      session,
      project,
      userPrompt: "",
      chips,
    });
    const est = estimateMessagesTokens(msgs);
    session = calibrateChatUsage(session, null, modelName, est);
  }

  function paintMeter() {
    if (!meterEl || !meterTextEl || !meterFillEl) return;
    refreshEstimatedUsage();
    const resolved = resolveContextConfig(host.getModelLabel());
    const usage = session.lastUsage;
    const lastRunPromptTokens = usage?.lastRunPromptTokens ?? usage?.promptTokens ?? 0;
    const historyTokens = estimateChatHistoryTokens(session);
    const ctxWindow = resolved.contextWindow;
    const budget = resolved.workingBudget;
    const cached = usage?.cachedTokens ?? 0;
    const ratio = lastRunPromptTokens / Math.max(1, ctxWindow);
    const pct = Math.min(100, Math.max(lastRunPromptTokens > 0 ? 4 : 0, Math.round(ratio * 100)));

    meterTextEl.textContent = `${formatTokens(lastRunPromptTokens)} / ${formatTokens(ctxWindow)}`;
    meterFillEl.style.width = `${pct}%`;
    // 压力颜色只看相对模型真实上下文窗口的占比，不再拿自动压缩阈值（默认 24k）当红色线
    meterEl.classList.toggle("is-warn", ratio >= 0.7 && ratio < 0.9);
    meterEl.classList.toggle("is-over", ratio >= 0.9);

    const modeNote = usage?.estimated ? "本地估算" : "服务端实测";
    const cacheNote = cached > 0 ? ` · 缓存命中 ${formatTokens(cached)}` : "";
    const pairs = countActiveTurnPairs(session);
    meterEl.title =
      `上次生成峰值：${formatTokens(lastRunPromptTokens)} / ${formatTokens(ctxWindow)}（${modeNote}${cacheNote}）
` +
      `下轮对话历史：${formatTokens(historyTokens)}（${pairs} 轮对话，不含单次生成里的草稿与思考）
` +
      `自动压缩阈值：${formatTokens(budget)}（按「下轮对话历史」判断，至少 3 轮对话后在下一次发送前压缩）· 点击配置最大上下文与自动压缩阈值`;
    paintContextSettingsPopover();

    if (compactBtn) {
      const canCompact = !host.isPending() && getActiveHistoryTurns(session).length > 4;
      compactBtn.disabled = !canCompact;
      compactBtn.title = canCompact
        ? "压缩早期对话轮次（原样保留硬约束与最近 2 轮原文）"
        : "至少有 3 轮活跃对话后可压缩";
    }
    if (newChatBtn) {
      newChatBtn.disabled = host.isPending();
    }
  }

  function syncDurationPill() {
    if (!durationPillLabel) return;
    const project = host.getProject();
    const sec = Math.round(project.durationMs / 1000);
    if (project.durationAuto && !(project.scenes && project.scenes.length > 0)) {
      durationPillLabel.textContent = "自动时长";
    } else {
      durationPillLabel.textContent = `${sec} 秒`;
    }
  }

  function createChipNode(chip: ContextChip, options: { removable?: boolean; stale?: boolean } = {}): HTMLElement {
    const span = document.createElement("span");
    span.className = `cc cc-${chip.type === "file" ? "file" : chip.type === "breakpoint" ? "bp" : "seg"}${options.stale ? " is-stale" : ""}`;

    if (chip.type === "file") {
      const b = document.createElement("b");
      b.textContent = "@";
      const txt = document.createElement("span");
      txt.textContent = chip.label;
      span.append(b, txt);
    } else if (chip.type === "breakpoint") {
      const dot = document.createElement("span");
      dot.className = "cc-dot";
      dot.textContent = "◆";
      const txt = document.createElement("span");
      txt.textContent = chip.label;
      span.append(dot, txt);
    } else {
      const bk = document.createElement("span");
      bk.className = "cc-bk";
      bk.textContent = "[ ]";
      const txt = document.createElement("span");
      txt.textContent = chip.label;
      span.append(bk, txt);
    }

    if (options.stale) {
      const tag = document.createElement("span");
      tag.className = "cc-stale-tag";
      tag.textContent = "已失效";
      span.append(tag);
    }

    if (options.removable) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cc-x";
      btn.setAttribute("aria-label", `移除 ${chip.label}`);
      btn.textContent = "×";
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        chips = chips.filter((c) => c.id !== chip.id);
        paintChips();
        paintMeter();
      });
      span.append(btn);
    }
    return span;
  }

  function paintChips() {
    if (!chipsRowEl) return;
    chipsRowEl.replaceChildren();
    if (chips.length === 0) {
      chipsRowEl.hidden = true;
      return;
    }
    const project = host.getProject();
    const checked = filterValidContextChips(chips, project.breakpoints, project.clips);
    // 断点 / 片段被删除后，对应的上下文胶囊直接移除，不留灰色失效胶囊。
    const gone = new Set(
      checked.stale.filter((c) => c.type === "breakpoint" || c.type === "segment").map((c) => c.id),
    );
    if (gone.size > 0) chips = chips.filter((c) => !gone.has(c.id));
    const { valid, stale } = filterValidContextChips(chips, project.breakpoints, project.clips);
    const staleIds = new Set(stale.map((c) => c.id));
    const liveMap = new Map(valid.map((c) => [c.id, c]));

    chipsRowEl.hidden = false;
    for (const chip of chips) {
      const resolved = liveMap.get(chip.id) ?? chip;
      chipsRowEl.append(createChipNode(resolved, { removable: true, stale: staleIds.has(chip.id) }));
    }
  }

  function modeTitle(mode?: ChatTurn["mode"]): string {
    if (mode === "revise") return "已局部修改断点";
    if (mode === "revise-clip") return "已局部修改片段";
    return "已更新整片动画";
  }

  function paintStream() {
    if (!streamEl) return;
    streamEl.replaceChildren();

    if (session.turns.length === 0) {
      const empty = document.createElement("div");
      empty.className = "chat-empty";
      empty.innerHTML = `
        <div class="chat-empty-title">多轮对话创作动画</div>
        <p class="chat-empty-desc">直接描述你想做的画面或局部修改；可输入 <code>@</code> 引用工作区文件，或在时间轴点「添加断点 / 标记片段」加入上下文胶囊。</p>
      `;
      streamEl.append(empty);
      return;
    }

    const latestAppliedAssistant = [...session.turns]
      .reverse()
      .find((t) => t.role === "assistant" && t.status !== "reverted" && t.status !== "error");
    const effectiveActiveVersion = activeVersionId ?? latestAppliedAssistant?.versionId ?? null;

    for (const turn of session.turns) {
      if (turn.role === "compaction") {
        const card = document.createElement("div");
        card.className = "chat-compaction-card";
        const expanded = expandedCompactions.has(turn.id);
        const toggle = document.createElement("button");
        toggle.type = "button";
        toggle.className = "chat-compaction-toggle";
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.textContent = `${turn.text} · ${expanded ? "收起详情" : "点击查看摘要与固定约束"}`;
        toggle.addEventListener("click", () => {
          if (expandedCompactions.has(turn.id)) expandedCompactions.delete(turn.id);
          else expandedCompactions.add(turn.id);
          paintStream();
        });
        card.append(toggle);

        if (expanded) {
          const detail = document.createElement("div");
          detail.className = "chat-compaction-detail";
          const constraints = turn.compactedConstraints ?? session.pinnedConstraints;
          if (constraints.length > 0) {
            const cTitle = document.createElement("div");
            cTitle.className = "chat-compaction-sub";
            cTitle.textContent = `固定硬约束（${constraints.length} 条原样保留）`;
            const ul = document.createElement("ul");
            ul.className = "chat-compaction-list";
            for (const c of constraints) {
              const li = document.createElement("li");
              li.textContent = c;
              ul.append(li);
            }
            detail.append(cTitle, ul);
          }
          const sumText = turn.compactedSummary || session.summary;
          if (sumText) {
            const sTitle = document.createElement("div");
            sTitle.className = "chat-compaction-sub";
            sTitle.textContent = "压缩摘要";
            const pre = document.createElement("pre");
            pre.className = "chat-compaction-summary";
            pre.textContent = sumText;
            detail.append(sTitle, pre);
          }
          card.append(detail);
        }
        streamEl.append(card);
        continue;
      }

      if (turn.role === "user") {
        const bubble = document.createElement("div");
        bubble.className = `chat-bubble-user${turn.status === "reverted" ? " is-reverted" : ""}`;
        if (turn.chips && turn.chips.length > 0) {
          const chipWrap = document.createElement("div");
          chipWrap.className = "chat-bubble-chips";
          for (const chip of turn.chips) {
            chipWrap.append(createChipNode(chip));
          }
          bubble.append(chipWrap);
        }
        const p = document.createElement("p");
        p.className = "chat-bubble-text";
        p.textContent = turn.text;
        bubble.append(p);
        streamEl.append(bubble);
        continue;
      }

      // assistant version card
      const isReverted = turn.status === "reverted";
      const isCurrent = !isReverted && Boolean(turn.versionId && turn.versionId === effectiveActiveVersion);
      const card = document.createElement("div");
      card.className = `chat-card-assistant${isReverted ? " is-reverted" : ""}${isCurrent ? " is-current" : ""}`;

      const hd = document.createElement("div");
      hd.className = "chat-card-hd";
      const icon = document.createElement("span");
      icon.className = "chat-card-ok";
      icon.innerHTML =
        '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="#34d399" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6.2 4.7 9 10 3.2"/></svg>';
      const title = document.createElement("span");
      title.textContent = modeTitle(turn.mode);
      hd.append(icon, title);

      if (typeof turn.durationMs === "number" && turn.durationMs > 0) {
        const sep = document.createElement("span");
        sep.className = "chat-card-sep";
        sep.textContent = "·";
        const dur = document.createElement("span");
        dur.className = "chat-card-meta mono";
        dur.textContent = `${(turn.durationMs / 1000).toFixed(1)}s`;
        hd.append(sep, dur);
      }
      if (typeof turn.subtitleCount === "number" && turn.subtitleCount > 0) {
        const sep = document.createElement("span");
        sep.className = "chat-card-sep";
        sep.textContent = "·";
        const sub = document.createElement("span");
        sub.className = "chat-card-meta";
        sub.textContent = `${turn.subtitleCount} 条字幕`;
        hd.append(sep, sub);
      }
      card.append(hd);

      const sum = document.createElement("p");
      sum.className = "chat-card-sum";
      sum.textContent = turn.summary || turn.text;
      card.append(sum);

      const ft = document.createElement("div");
      ft.className = "chat-card-ft";

      const leftMeta = document.createElement("span");
      leftMeta.className = "chat-card-ver mono";
      const verLabel = turn.versionNumber ? `版本 ${turn.versionNumber}` : "版本";
      leftMeta.textContent = verLabel;
      ft.append(leftMeta);

      const rightWrap = document.createElement("div");
      rightWrap.className = "chat-card-actions";
      if (isCurrent) {
        const badge = document.createElement("span");
        badge.className = "chat-badge-current";
        badge.textContent = "当前版本";
        rightWrap.append(badge);
      } else if (isReverted) {
        const badge = document.createElement("span");
        badge.className = "chat-badge-reverted";
        badge.textContent = "已撤销";
        rightWrap.append(badge);
      }

      if (turn.versionId && !isCurrent) {
        const revertBtn = document.createElement("button");
        revertBtn.type = "button";
        revertBtn.className = "chat-revert-btn";
        const canRestore = !host.isPending() && host.hasVersionInHistory(turn.versionId);
        revertBtn.disabled = !canRestore;
        revertBtn.title = canRestore ? "回退到该版本快照并同步 output/" : "该版本快照已滚出撤销栈";
        revertBtn.innerHTML =
          '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.5 3.8 2.8 6.5l2.7 2.7"/><path d="M2.8 6.5h6.4a3.6 3.6 0 0 1 0 7.2H6"/></svg><span>回退到此版本</span>';
        const targetId = turn.versionId;
        revertBtn.addEventListener("click", () => {
          host.onRevertToVersion(targetId);
        });
        rightWrap.append(revertBtn);
      }

      ft.append(rightWrap);
      card.append(ft);
      streamEl.append(card);
    }

    streamEl.scrollTop = streamEl.scrollHeight;
  }

  function paint() {
    paintMeter();
    paintChips();
    paintStream();
    syncDurationPill();
  }

  async function compactNow(manual = false): Promise<boolean> {
    if (host.isPending()) return false;
    const result = await compactChatSession(session, { keepRecentTurns: 2 });
    if (!result.compacted) {
      if (manual) host.onStatus("当前活跃轮次较少，无需压缩", "info");
      return false;
    }
    session = result.session;
    // 压缩后重新用最新消息估算 promptTokens，确保水位条立即回落可见
    const msgs = buildChatContextMessages({
      systemPrompt: "Htmlcise",
      session,
      project: host.getProject(),
      userPrompt: "",
      chips,
    });
    const nextEst = estimateMessagesTokens(msgs);
    const resolved = resolveContextConfig(host.getModelLabel());
    // 手动压缩不改变「上次生成峰值」，只刷新对话历史估算
    const prevPeak = session.lastUsage?.lastRunPromptTokens ?? session.lastUsage?.promptTokens ?? nextEst;
    session = {
      ...session,
      lastUsage: {
        promptTokens: prevPeak,
        lastRunPromptTokens: prevPeak,
        historyTokens: estimateChatHistoryTokens(session),
        cachedTokens: session.lastUsage?.cachedTokens ?? 0,
        completionTokens: session.lastUsage?.completionTokens ?? 0,
        contextWindow: resolved.contextWindow,
        workingBudget: resolved.workingBudget,
        estimated: session.lastUsage?.estimated ?? true,
      },
    };
    await persistSession(session);
    paint();
    host.onStatus(`已压缩前 ${result.compactedCount} 轮对话（保留 ${session.pinnedConstraints.length} 条固定约束）`, "ok");
    return true;
  }

  function closeDurationPopover() {
    if (!durationPopover || !durationPillBtn || durationPopover.hidden) return;
    durationPopover.hidden = true;
    durationPillBtn.setAttribute("aria-expanded", "false");
  }

  function closeContextPopover() {
    if (!ctxPopover || !meterEl || ctxPopover.hidden) return;
    ctxPopover.hidden = true;
    meterEl.setAttribute("aria-expanded", "false");
  }

  function applyContextSettings(patch: { maxContextTokens?: number | null; workingBudgetTokens?: number | null }) {
    const prev = loadContextSettings();
    saveContextSettings({
      maxContextTokens: "maxContextTokens" in patch ? patch.maxContextTokens : prev.maxContextTokens,
      workingBudgetTokens: "workingBudgetTokens" in patch ? patch.workingBudgetTokens : prev.workingBudgetTokens,
    });
    paintMeter();
  }

  // Bind controls
  compactBtn?.addEventListener("click", () => {
    void compactNow(true);
  });

  if (meterEl && ctxPopover) {
    meterEl.addEventListener("click", (event) => {
      event.stopPropagation();
      const willOpen = ctxPopover.hidden;
      closeDurationPopover();
      ctxPopover.hidden = !willOpen;
      meterEl.setAttribute("aria-expanded", String(willOpen));
      if (willOpen) {
        paintContextSettingsPopover();
        clampPopoverInSidebar(ctxPopover, meterEl);
      }
    });
    ctxPopover.addEventListener("click", (event) => {
      event.stopPropagation();
    });
    ctxMaxInput?.addEventListener("change", () => {
      const k = Number(ctxMaxInput.value);
      if (Number.isFinite(k) && k >= 4) {
        applyContextSettings({ maxContextTokens: Math.round(k * 1000) });
      } else {
        paintContextSettingsPopover();
      }
    });
    ctxBudgetInput?.addEventListener("change", () => {
      const k = Number(ctxBudgetInput.value);
      if (Number.isFinite(k) && k >= 2) {
        applyContextSettings({ workingBudgetTokens: Math.round(k * 1000) });
      } else {
        paintContextSettingsPopover();
      }
    });
    for (const btn of ctxPresetButtons) {
      btn.addEventListener("click", () => {
        const val = Number(btn.dataset.ctxBudget ?? 0);
        if (val >= 2_000) {
          applyContextSettings({ workingBudgetTokens: val });
          host.onStatus(`已将自动压缩阈值设为 ${formatTokens(val)}`, "info");
        }
      });
    }
    ctxResetAutoBtn?.addEventListener("click", () => {
      saveContextSettings({});
      paintMeter();
      host.onStatus("已恢复自动识别模型上下文与默认压缩阈值", "info");
    });
    document.addEventListener("click", (event) => {
      if (ctxPopover.hidden) return;
      const target = event.target as Node | null;
      if (target && (ctxPopover.contains(target) || meterEl.contains(target))) return;
      closeContextPopover();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !ctxPopover.hidden) {
        closeContextPopover();
      }
    });
  }

  newChatBtn?.addEventListener("click", () => {
    if (host.isPending()) return;
    void resetSession(true).then(() => {
      host.onStatus("已开启新对话（当前动画与 output/ 保持不变）", "info");
    });
  });

  if (durationPillBtn && durationPopover) {
    durationPillBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      const willOpen = durationPopover.hidden;
      closeContextPopover();
      durationPopover.hidden = !willOpen;
      durationPillBtn.setAttribute("aria-expanded", String(willOpen));
      if (willOpen) {
        clampPopoverInSidebar(durationPopover, durationPillBtn);
      }
    });
    document.addEventListener("click", (event) => {
      if (durationPopover.hidden) return;
      const target = event.target as Node | null;
      if (target && (durationPopover.contains(target) || durationPillBtn.contains(target))) return;
      closeDurationPopover();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !durationPopover.hidden) {
        closeDurationPopover();
      }
    });
  }

  window.addEventListener("resize", () => {
    if (durationPopover && durationPillBtn && !durationPopover.hidden) {
      clampPopoverInSidebar(durationPopover, durationPillBtn);
    }
    if (ctxPopover && meterEl && !ctxPopover.hidden) {
      clampPopoverInSidebar(ctxPopover, meterEl);
    }
  });

  addTimeBtn?.addEventListener("click", () => {
    const bp = host.onAddCurrentTimeBreakpoint();
    if (!bp) return;
    addBreakpointChip(bp.id, bp.timeMs);
    host.onStatus(`已将当前时间 ${formatTimeShort(bp.timeMs)} 加入对话胶囊`, "info");
  });

  function addFileChip(path: string) {
    const trimmed = path.trim();
    if (!trimmed) return;
    if (chips.some((c) => c.type === "file" && c.path === trimmed)) return;
    const label = trimmed.split("/").pop() || trimmed;
    chips = [...chips, { id: makeId("cf"), type: "file", path: trimmed, label }];
    paintChips();
    paintMeter();
  }

  function addBreakpointChip(breakpointId: string, timeMs: number) {
    const existing = chips.find((c) => c.type === "breakpoint" && c.breakpointId === breakpointId);
    if (existing) {
      chips = chips.map((c) =>
        c.id === existing.id && c.type === "breakpoint"
          ? { ...c, timeMs, label: `断点 ${formatTimeShort(timeMs)}` }
          : c,
      );
    } else {
      chips = [
        ...chips,
        {
          id: makeId("cb"),
          type: "breakpoint",
          breakpointId,
          timeMs,
          label: `断点 ${formatTimeShort(timeMs)}`,
        },
      ];
    }
    paintChips();
    paintMeter();
  }

  function addSegmentChip(segmentId: string, startMs: number, endMs: number) {
    const existing = chips.find((c) => c.type === "segment" && c.segmentId === segmentId);
    if (existing) {
      chips = chips.map((c) =>
        c.id === existing.id && c.type === "segment"
          ? { ...c, startMs, endMs, label: `片段 ${formatTimeShort(startMs)}–${formatTimeShort(endMs)}` }
          : c,
      );
    } else {
      chips = [
        ...chips,
        {
          id: makeId("cs"),
          type: "segment",
          segmentId,
          startMs,
          endMs,
          label: `片段 ${formatTimeShort(startMs)}–${formatTimeShort(endMs)}`,
        },
      ];
    }
    paintChips();
    paintMeter();
  }

  async function resetSession(persistToDisk = true) {
    const resolved = resolveContextConfig(host.getModelLabel());
    session = createEmptyChatSession(resolved.contextWindow, resolved.workingBudget);
    chips = [];
    activeVersionId = null;
    expandedCompactions.clear();
    if (persistToDisk) await persistSession(session);
    paint();
  }

  async function loadFromDisk() {
    const raw = await loadChatSessionRaw();
    const resolved = resolveContextConfig(host.getModelLabel());
    session = parseChatSession(raw, resolved.contextWindow);
    const latestApplied = [...session.turns]
      .reverse()
      .find((t) => t.role === "assistant" && t.status !== "reverted" && t.status !== "error");
    activeVersionId = latestApplied?.versionId ?? null;
    chips = [];
    expandedCompactions.clear();
    paint();
  }

  async function recordTurnAndCalibrate(input: {
    userText: string;
    chips: ContextChip[];
    assistantSummary: string;
    versionId: string;
    mode: "create" | "revise" | "revise-clip";
    durationMs?: number;
    subtitleCount?: number;
    runUsage: RunUsage | null;
    estimatedPromptTokens: number;
  }) {
    session = recordCompletedTurn(session, {
      userText: input.userText,
      chips: input.chips,
      assistantSummary: input.assistantSummary,
      versionId: input.versionId,
      mode: input.mode,
      durationMs: input.durationMs,
      subtitleCount: input.subtitleCount,
    });
    activeVersionId = input.versionId;
    session = calibrateChatUsage(session, input.runUsage, host.getModelLabel(), input.estimatedPromptTokens);
    chips = [];
    // 自动压缩不在本轮刚结束时执行，而是放到下一轮用户消息发出之前（autoCompactBeforeTurn）
    await persistSession(session);
    paint();
  }

  async function autoCompactBeforeTurn(): Promise<boolean> {
    const resolved = resolveContextConfig(host.getModelLabel());
    if (!shouldAutoCompact(session, { workingBudget: resolved.workingBudget })) return false;
    const result = await compactChatSession(session, { keepRecentTurns: 2 });
    if (!result.compacted) return false;
    session = result.session;
    if (session.lastUsage) {
      session = { ...session, lastUsage: { ...session.lastUsage, historyTokens: estimateChatHistoryTokens(session) } };
    }
    await persistSession(session);
    paint();
    host.onStatus(`发送前已自动压缩前 ${result.compactedCount} 轮对话（保留 ${session.pinnedConstraints.length} 条固定约束）`, "info");
    return true;
  }

  function syncActiveVersion(versionId: string | null) {
    activeVersionId = versionId;
    session = syncTurnsWithActiveVersion(session, versionId);
    void persistSession(session);
    paint();
  }

  paint();

  return {
    loadFromDisk,
    resetSession,
    getSession: () => session,
    getActiveVersionId: () => activeVersionId,
    setActiveVersionId: (id) => {
      activeVersionId = id;
    },
    getChips: () => chips,
    getValidChips: () => {
      const project = host.getProject();
      return filterValidContextChips(chips, project.breakpoints, project.clips).valid;
    },
    addFileChip,
    addBreakpointChip,
    addSegmentChip,
    clearChips: () => {
      chips = [];
      paintChips();
      paintMeter();
    },
    recordTurnAndCalibrate,
    syncActiveVersion,
    compactNow,
    autoCompactBeforeTurn,
    paint,
    syncDurationPill,
  };
}
