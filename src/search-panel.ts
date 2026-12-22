// 模型管理面板的「联网搜索」Tab：左列表（免 Key 默认搜索 + 已保存搜索源）右编辑，交互与语言大模型 / TTS 两个 Tab 一致。
import {
  activateSearchProvider,
  clearSearchKey,
  deleteSearchProvider,
  saveSearchProvider,
  setWebSearchEnabled,
  testSearchProvider,
  type ProviderList,
  type SearchKind,
  type SearchProviderInfo,
  type SearchResult,
} from "./api";
import { byId } from "./dom";
import { defaultSearchBase, kindLabel } from "./search";

type Mode = "keyless" | "edit" | "add";

const SEARCH_PRESETS: { label: string; name: string; kind: SearchKind; baseUrl: string }[] = [
  { label: "Tavily", name: "Tavily", kind: "tavily", baseUrl: "https://api.tavily.com" },
  { label: "博查 Bocha（国内直连）", name: "博查 Bocha", kind: "bocha", baseUrl: "https://api.bochaai.com" },
  { label: "Brave Search", name: "Brave Search", kind: "brave", baseUrl: "https://api.search.brave.com" },
  { label: "自建 SearXNG", name: "自建 SearXNG", kind: "searxng", baseUrl: "http://127.0.0.1:8080" },
];

const KEYLESS_LABEL = "免 Key 公开搜索（DuckDuckGo / Wikipedia）";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function copyName(name: string): string {
  const suffix = " 副本";
  return [...name].slice(0, 40 - [...suffix].length).join("") + suffix;
}

export type SearchPanel = {
  render: (catalog: ProviderList) => void;
  setTab: (active: boolean) => void;
  startAdd: () => void;
  reset: () => void;
  isAdding: () => boolean;
};

export function mountSearchPanel(apply: (next: ProviderList) => void): SearchPanel {
  const addBtn = byId<HTMLButtonElement>("mm-add-provider");
  const listEl = byId<HTMLDivElement>("mm-search-list");
  const main = byId<HTMLElement>("mm-search-main");
  const enabledInput = byId<HTMLInputElement>("search-enabled");
  const currentEl = byId<HTMLSpanElement>("search-current");
  const keylessCard = byId<HTMLDivElement>("search-keyless");
  const keylessBadge = byId<HTMLSpanElement>("search-keyless-badge");
  const keylessUse = byId<HTMLButtonElement>("search-keyless-use");
  const keylessTest = byId<HTMLButtonElement>("search-keyless-test");
  const keylessNote = byId<HTMLParagraphElement>("search-keyless-note");
  const keylessResults = byId<HTMLDivElement>("search-keyless-results");
  const editor = byId<HTMLDivElement>("search-editor");
  const modeEl = byId<HTMLSpanElement>("search-mode");
  const titleEl = byId<HTMLHeadingElement>("search-title");
  const badgeEl = byId<HTMLSpanElement>("search-badge");
  const activateBtn = byId<HTMLButtonElement>("search-activate-btn");
  const dupBtn = byId<HTMLButtonElement>("search-dup-btn");
  const deleteBtn = byId<HTMLButtonElement>("search-delete-btn");
  const cancelBtn = byId<HTMLButtonElement>("search-cancel-btn");
  const confirmEl = byId<HTMLSpanElement>("search-confirm");
  const confirmYes = byId<HTMLButtonElement>("search-confirm-yes");
  const confirmNo = byId<HTMLButtonElement>("search-confirm-no");
  const presetsEl = byId<HTMLDivElement>("search-presets");
  const presetChips = byId<HTMLDivElement>("search-preset-chips");
  const form = byId<HTMLFormElement>("search-form");
  const keySavedEl = byId<HTMLSpanElement>("search-key-saved");
  const nameInput = byId<HTMLInputElement>("search-name-input");
  const kindInput = byId<HTMLSelectElement>("search-kind-input");
  const baseInput = byId<HTMLInputElement>("search-base-input");
  const keyInput = byId<HTMLInputElement>("search-key-input");
  const keyHint = byId<HTMLSpanElement>("search-key-hint");
  const keyToggle = byId<HTMLButtonElement>("search-key-toggle");
  const keyClear = byId<HTMLButtonElement>("search-key-clear");
  const activateRow = byId<HTMLLabelElement>("search-activate-row");
  const activateNew = byId<HTMLInputElement>("search-activate-new");
  const noteEl = byId<HTMLParagraphElement>("search-note");
  const testBtn = byId<HTMLButtonElement>("search-test-btn");
  const saveBtn = byId<HTMLButtonElement>("search-save-btn");
  const resultsEl = byId<HTMLDivElement>("search-results");

  let catalog: ProviderList | null = null;
  let mode: Mode = "keyless";
  let selectedId = "";
  let copyFrom = "";
  let confirming = false;
  let busy = false;

  function setNote(el: HTMLElement, text: string, tone: "" | "info" | "ok" | "error") {
    el.textContent = text;
    if (tone) el.dataset.tone = tone;
    else delete el.dataset.tone;
  }

  function byIdIn(id: string): SearchProviderInfo | null {
    return catalog?.searchProviders.find((item) => item.id === id) ?? null;
  }

  function selected(): SearchProviderInfo | null {
    if (!catalog || mode !== "edit") return null;
    return byIdIn(selectedId) ?? byIdIn(catalog.activeSearchId) ?? catalog.searchProviders[0] ?? null;
  }

  function kind(): SearchKind {
    const v = kindInput.value;
    return v === "bocha" || v === "brave" || v === "searxng" ? v : "tavily";
  }

  function updateKeyPlaceholder() {
    const current = selected();
    keyHint.textContent = kind() === "searxng" ? "可选，实例没开鉴权可留空" : "";
    if (mode === "add" && copyFrom && byIdIn(copyFrom)?.hasKey) {
      keyInput.placeholder = "留空则沿用「" + byIdIn(copyFrom)!.name + "」已保存的密钥";
    } else if (mode === "edit" && current?.hasKey) {
      keyInput.placeholder = "已保存密钥（留空保持不变，输入新密钥可覆盖）";
    } else {
      keyInput.placeholder = kind() === "searxng" ? "可选" : "输入 API Key…";
    }
  }

  function clearResults() {
    for (const el of [resultsEl, keylessResults]) {
      el.hidden = true;
      el.replaceChildren();
    }
  }

  function showResults(el: HTMLElement, result: SearchResult) {
    el.replaceChildren();
    el.hidden = false;
    if (!result.ok) {
      const err = document.createElement("p");
      err.className = "mm-search-result-error";
      err.textContent = "搜索失败：" + (result.error || "未知错误");
      el.append(err);
      return;
    }
    const head = document.createElement("p");
    head.className = "mm-search-result-head";
    const source = result.provider === "duckduckgo" ? "DuckDuckGo" : result.provider === "wikipedia" ? "Wikipedia" : kindLabel(result.provider);
    head.textContent =
      "来源：" + source + " · " + result.results.length + " 条 · " + result.elapsedMs + " ms" +
      (result.fallbackUsed ? "（DuckDuckGo 无结果，已改用 Wikipedia）" : "");
    el.append(head);
    if (result.results.length === 0) {
      const empty = document.createElement("p");
      empty.className = "mm-search-result-snippet";
      empty.textContent = "接口连通，但没有返回结果。";
      el.append(empty);
    }
    for (const hit of result.results.slice(0, 3)) {
      const row = document.createElement("div");
      row.className = "mm-search-result";
      const title = document.createElement("div");
      title.className = "mm-search-result-title";
      title.textContent = hit.title;
      const url = document.createElement("div");
      url.className = "mm-search-result-url";
      url.textContent = hit.url;
      url.title = hit.url;
      row.append(title, url);
      if (hit.snippet) {
        const snippet = document.createElement("div");
        snippet.className = "mm-search-result-snippet";
        snippet.textContent = hit.snippet;
        row.append(snippet);
      }
      el.append(row);
    }
  }

  function item(opts: {
    name: string;
    sub: string;
    meta: string;
    ready: boolean;
    active: boolean;
    selected: boolean;
    id: string;
    onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mm-provider-item";
    btn.dataset.searchId = opts.id;
    btn.setAttribute("role", "option");
    btn.classList.toggle("is-selected", opts.selected);
    btn.setAttribute("aria-selected", String(opts.selected));
    const dot = document.createElement("span");
    dot.className = "mm-dot" + (opts.ready ? " is-ready" : "");
    const info = document.createElement("span");
    info.className = "mm-provider-info";
    const top = document.createElement("span");
    top.className = "mm-provider-top";
    const name = document.createElement("span");
    name.className = "mm-provider-name";
    name.textContent = opts.name;
    name.title = opts.name;
    top.append(name);
    if (opts.active) {
      const badge = document.createElement("span");
      badge.className = "mm-active-pill";
      badge.textContent = "当前使用";
      top.append(badge);
    }
    const sub = document.createElement("span");
    sub.className = "mm-provider-sub";
    sub.textContent = opts.sub;
    const meta = document.createElement("span");
    meta.className = "mm-provider-meta";
    meta.textContent = opts.meta;
    info.append(top, sub, meta);
    btn.append(dot, info);
    btn.addEventListener("click", opts.onClick);
    return btn;
  }

  function renderList() {
    if (!catalog) return;
    listEl.replaceChildren();
    const current = selected();
    listEl.append(
      item({
        id: "",
        name: "免 Key 默认搜索（内置）",
        sub: "DuckDuckGo / Wikipedia",
        meta: "无需 API Key",
        ready: true,
        active: !catalog.activeSearchId,
        selected: mode === "keyless",
        onClick: () => {
          mode = "keyless";
          copyFrom = "";
          confirming = false;
          setNote(keylessNote, "", "");
          clearResults();
          render();
        },
      }),
    );
    for (const provider of catalog.searchProviders) {
      listEl.append(
        item({
          id: provider.id,
          name: provider.name,
          sub: kindLabel(provider.kind),
          meta: hostOf(provider.baseUrl) + (provider.hasKey ? " · 已存密钥" : provider.kind === "searxng" ? " · 无密钥" : " · 未填密钥"),
          ready: provider.hasKey || provider.kind === "searxng",
          active: provider.id === catalog.activeSearchId,
          selected: mode === "edit" && provider.id === current?.id,
          onClick: () => {
            mode = "edit";
            selectedId = provider.id;
            copyFrom = "";
            confirming = false;
            setNote(noteEl, "", "");
            clearResults();
            render();
          },
        }),
      );
    }
  }

  function renderBar() {
    if (!catalog) return;
    enabledInput.checked = catalog.webSearchEnabled;
    const active = byIdIn(catalog.activeSearchId);
    const label = active ? active.name + "（" + kindLabel(active.kind) + "）" : KEYLESS_LABEL;
    currentEl.textContent = catalog.webSearchEnabled ? "当前：" + label : "联网已关闭 · 原设置：" + label;
    currentEl.classList.toggle("is-off", !catalog.webSearchEnabled);
  }

  function renderMain() {
    if (!catalog) return;
    keyInput.type = "password";
    keyToggle.textContent = "显示";
    keylessCard.hidden = mode !== "keyless";
    editor.hidden = mode === "keyless";
    if (mode === "keyless") {
      const active = !catalog.activeSearchId;
      keylessBadge.textContent = active ? "当前使用" : "备用";
      keylessBadge.className = "mm-status-badge" + (active ? " is-ready" : "");
      keylessUse.disabled = active;
      keylessUse.textContent = active ? "当前使用中" : "设为当前";
      return;
    }
    const adding = mode === "add";
    const current = selected();
    confirmEl.hidden = !confirming || adding;
    presetsEl.hidden = !adding;
    if (adding) {
      modeEl.textContent = "新增搜索源";
      modeEl.dataset.mode = "add";
      titleEl.textContent = copyFrom ? "复制自 " + (byIdIn(copyFrom)?.name ?? "") : "新的搜索源";
      badgeEl.hidden = true;
      for (const b of [activateBtn, dupBtn, deleteBtn]) b.hidden = true;
      cancelBtn.hidden = false;
      keySavedEl.hidden = true;
      keyClear.hidden = true;
      activateRow.hidden = false;
      saveBtn.textContent = "保存并添加";
      updateKeyPlaceholder();
      return;
    }
    if (!current) {
      mode = "keyless";
      renderMain();
      return;
    }
    selectedId = current.id;
    const active = current.id === catalog.activeSearchId;
    const ready = current.hasKey || current.kind === "searxng";
    modeEl.textContent = "编辑配置";
    modeEl.dataset.mode = "edit";
    titleEl.textContent = current.name;
    badgeEl.hidden = false;
    badgeEl.textContent = active ? "当前使用" : ready ? (current.hasKey ? "已配置" : "免密钥") : "未填密钥";
    badgeEl.className = "mm-status-badge" + (active || ready ? " is-ready" : "");
    for (const b of [activateBtn, dupBtn]) b.hidden = confirming;
    deleteBtn.hidden = confirming;
    cancelBtn.hidden = true;
    activateBtn.textContent = active ? "当前使用中" : "设为当前";
    activateBtn.disabled = active;
    keySavedEl.hidden = !current.hasKey;
    keyClear.hidden = !current.hasKey;
    activateRow.hidden = true;
    saveBtn.textContent = "保存修改";
    nameInput.value = current.name;
    kindInput.value = current.kind;
    baseInput.value = current.baseUrl;
    keyInput.value = "";
    updateKeyPlaceholder();
  }

  function render(next?: ProviderList) {
    if (next) {
      catalog = next;
      if (mode === "edit" && !byIdIn(selectedId)) {
        selectedId = byIdIn(next.activeSearchId)?.id ?? next.searchProviders[0]?.id ?? "";
        if (!selectedId) mode = "keyless";
      }
    }
    renderBar();
    renderList();
    renderMain();
  }

  function startAdd() {
    mode = "add";
    copyFrom = "";
    confirming = false;
    nameInput.value = "";
    kindInput.value = "tavily";
    baseInput.value = defaultSearchBase("tavily");
    keyInput.value = "";
    activateNew.checked = true;
    setNote(noteEl, "", "");
    clearResults();
    render();
    nameInput.focus();
  }

  for (const preset of SEARCH_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mm-preset-chip";
    btn.textContent = preset.label;
    btn.addEventListener("click", () => {
      if (mode !== "add") return;
      nameInput.value = preset.name;
      kindInput.value = preset.kind;
      baseInput.value = preset.baseUrl;
      updateKeyPlaceholder();
      keyInput.focus();
    });
    presetChips.append(btn);
  }

  kindInput.addEventListener("change", () => {
    const defaults = SEARCH_PRESETS.map((p) => p.baseUrl).concat([""]);
    if (mode === "add" && defaults.includes(baseInput.value.trim())) {
      baseInput.value = defaultSearchBase(kind());
    }
    updateKeyPlaceholder();
  });

  keyToggle.addEventListener("click", () => {
    const visible = keyInput.type === "password";
    keyInput.type = visible ? "text" : "password";
    keyToggle.textContent = visible ? "隐藏" : "显示";
  });

  enabledInput.addEventListener("change", () => {
    const enabled = enabledInput.checked;
    void setWebSearchEnabled(enabled)
      .then((next) => {
        apply(next);
        setNote(mode === "keyless" ? keylessNote : noteEl, enabled ? "已允许 AI 主动联网搜索" : "已关闭联网，AI 不会再搜索或读取网页", "ok");
      })
      .catch((error: unknown) => {
        enabledInput.checked = !enabled;
        setNote(keylessNote, error instanceof Error ? error.message : "无法保存", "error");
      });
  });

  function activate(id: string, message: string) {
    if (busy) return;
    busy = true;
    void activateSearchProvider(id)
      .then((next) => {
        apply(next);
        setNote(mode === "keyless" ? keylessNote : noteEl, message, "ok");
      })
      .catch((error: unknown) => setNote(mode === "keyless" ? keylessNote : noteEl, error instanceof Error ? error.message : "无法切换", "error"))
      .finally(() => {
        busy = false;
      });
  }

  keylessUse.addEventListener("click", () => {
    if (catalog?.activeSearchId) activate("", "已切回免 Key 默认搜索");
  });

  activateBtn.addEventListener("click", () => {
    const current = selected();
    if (current && current.id !== catalog?.activeSearchId) activate(current.id, "已设为当前搜索源：" + current.name);
  });

  dupBtn.addEventListener("click", () => {
    const current = selected();
    if (!current) return;
    mode = "add";
    copyFrom = current.id;
    confirming = false;
    nameInput.value = copyName(current.name);
    kindInput.value = current.kind;
    baseInput.value = current.baseUrl;
    keyInput.value = "";
    activateNew.checked = false;
    clearResults();
    setNote(noteEl, "已复制到新搜索源，改好后点「保存并添加」；原配置不会被改动", "info");
    render();
    nameInput.focus();
    nameInput.select();
  });

  cancelBtn.addEventListener("click", () => {
    mode = copyFrom || selectedId ? "edit" : "keyless";
    if (mode === "edit" && !byIdIn(selectedId)) {
      selectedId = copyFrom;
      if (!byIdIn(selectedId)) mode = "keyless";
    }
    copyFrom = "";
    setNote(noteEl, "", "");
    clearResults();
    render();
  });

  deleteBtn.addEventListener("click", () => {
    if (!selected()) return;
    confirming = true;
    renderMain();
  });
  confirmNo.addEventListener("click", () => {
    confirming = false;
    renderMain();
  });
  confirmYes.addEventListener("click", () => {
    const current = selected();
    if (!current || busy) return;
    busy = true;
    confirming = false;
    setNote(noteEl, "正在删除…", "info");
    void deleteSearchProvider(current.id)
      .then((next) => {
        selectedId = next.activeSearchId || next.searchProviders[0]?.id || "";
        if (!selectedId) mode = "keyless";
        apply(next);
        setNote(noteEl, "已删除「" + current.name + "」", "ok");
        if (mode === "keyless") setNote(keylessNote, "已删除「" + current.name + "」", "ok");
      })
      .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "无法删除", "error"))
      .finally(() => {
        busy = false;
      });
  });

  keyClear.addEventListener("click", () => {
    const current = selected();
    if (!current || busy) return;
    busy = true;
    setNote(noteEl, "正在清除密钥…", "info");
    void clearSearchKey(current.id)
      .then((next) => {
        apply(next);
        setNote(noteEl, "已清除密钥", "ok");
      })
      .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "无法清除", "error"))
      .finally(() => {
        busy = false;
      });
  });

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    const adding = mode === "add";
    const current = selected();
    if (!adding && !current) return;
    const baseUrl = baseInput.value.trim();
    if (!baseUrl && kind() === "searxng") {
      setNote(noteEl, "请填写 SearXNG 实例的 Base URL", "error");
      baseInput.focus();
      return;
    }
    const apiKey = keyInput.value.trim();
    const name = nameInput.value.trim();
    busy = true;
    setNote(noteEl, "正在保存…", "info");
    void saveSearchProvider({
      ...(adding ? {} : { id: current!.id }),
      name,
      kind: kind(),
      baseUrl,
      apiKey,
      ...(adding && copyFrom && !apiKey ? { copyKeyFrom: copyFrom } : {}),
      ...(adding ? { activate: activateNew.checked } : {}),
    })
      .then((next) => {
        if (adding) {
          const before = new Set(catalog?.searchProviders.map((p) => p.id) ?? []);
          selectedId = next.searchProviders.find((p) => !before.has(p.id))?.id ?? next.searchProviders.at(-1)?.id ?? "";
          mode = "edit";
          copyFrom = "";
        }
        apply(next);
        setNote(noteEl, adding ? "已添加「" + (name || hostOf(baseUrl || defaultSearchBase(kind()))) + "」" : "已保存修改", "ok");
      })
      .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "无法保存", "error"))
      .finally(() => {
        busy = false;
      });
  });

  async function runTest(button: HTMLButtonElement, note: HTMLElement, out: HTMLElement, input: Parameters<typeof testSearchProvider>[0]) {
    button.disabled = true;
    out.hidden = true;
    setNote(note, "正在测试搜索「HTML5 Canvas」…", "info");
    try {
      const result = await testSearchProvider(input);
      showResults(out, result);
      if (result.ok) setNote(note, "搜索成功，用时 " + result.elapsedMs + " ms", "ok");
      else setNote(note, result.error || "搜索失败", "error");
    } catch (error) {
      setNote(note, error instanceof Error ? error.message : "搜索测试失败", "error");
    } finally {
      button.disabled = false;
    }
  }

  keylessTest.addEventListener("click", () => {
    void runTest(keylessTest, keylessNote, keylessResults, { keyless: true });
  });

  testBtn.addEventListener("click", () => {
    const adding = mode === "add";
    const current = selected();
    const id = adding ? copyFrom : current?.id ?? "";
    void runTest(testBtn, noteEl, resultsEl, {
      id,
      kind: kind(),
      baseUrl: baseInput.value.trim(),
      apiKey: keyInput.value.trim(),
    });
  });

  return {
    render: (next) => render(next),
    setTab: (active) => {
      listEl.hidden = !active;
      main.hidden = !active;
      if (active) addBtn.textContent = "+ 新增搜索源";
    },
    startAdd,
    reset: () => {
      mode = "keyless";
      copyFrom = "";
      confirming = false;
      setNote(noteEl, "", "");
      setNote(keylessNote, "", "");
      clearResults();
    },
    isAdding: () => mode === "add",
  };
}
