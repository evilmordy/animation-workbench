import {
  activateProvider,
  activateTtsProvider,
  clearProviderKey,
  clearTtsKey,
  deleteProvider,
  deleteTtsProvider,
  fetchModels,
  fetchProviders,
  saveProviderConfig,
  saveTtsProvider,
  selectProviderModel,
  testProvider,
  testTtsProvider,
  toggleFavoriteModel,
  type ProviderInfo,
  type ProviderList,
  type TtsProviderInfo,
} from "./api";
import { byId } from "./dom";
import { mountSearchPanel } from "./search-panel";
import { activeGate, normalizeBaseUrl } from "./providers";

type Tab = "llm" | "tts" | "search";
type Mode = "edit" | "add";

const LLM_PRESETS = [
  { label: "DeepSeek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-flash" },
  { label: "OpenAI", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
  { label: "硅基流动", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", model: "deepseek-ai/DeepSeek-V3" },
  { label: "OpenRouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/auto" },
  { label: "本地 Ollama / vLLM", name: "本地 Ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "" },
];

const TTS_PRESETS = [
  { label: "OpenAI TTS", name: "OpenAI TTS", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini-tts", voice: "alloy" },
  {
    label: "硅基流动 CosyVoice",
    name: "硅基流动 CosyVoice",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "FunAudioLLM/CosyVoice2-0.5B",
    voice: "FunAudioLLM/CosyVoice2-0.5B:alex",
  },
  { label: "本地 Kokoro / Qwen3-TTS", name: "本地 Kokoro", baseUrl: "http://127.0.0.1:8880/v1", model: "kokoro", voice: "zf_xiaobei" },
];

function isLocalBaseUrl(url: string): boolean {
  try {
    return normalizeBaseUrl(url.replace(/\/audio\/speech\/?$/i, "")).local;
  } catch {
    return false;
  }
}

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

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1024 / 1024).toFixed(2) + " MB";
}

export type ModelState = {
  ready: boolean;
  label: string;
};

export type ModelPanel = {
  refresh: () => Promise<void>;
  open: (initialTab?: Tab) => void;
  close: () => void;
  toggle: () => void;
  apply: (next: ProviderList, focusId?: string) => void;
};

export type ModelPanelOptions = {
  onCatalog?: (catalog: ProviderList) => void;
  onChipClick?: () => void;
  onOpen?: () => void;
};

export function mountModelPanel(
  onChange: (state: ModelState) => void,
  onUnreachable: () => void,
  options?: ModelPanelOptions,
): ModelPanel {
  const chip = byId<HTMLButtonElement>("api-chip");
  const layer = byId<HTMLDivElement>("settings-layer");
  const panel = byId<HTMLDivElement>("settings-panel");
  const closeBtn = byId<HTMLButtonElement>("settings-close");
  const tabLlm = byId<HTMLButtonElement>("mm-tab-llm");
  const tabTts = byId<HTMLButtonElement>("mm-tab-tts");
  const tabLlmCount = byId<HTMLSpanElement>("mm-tab-llm-count");
  const tabTtsCount = byId<HTMLSpanElement>("mm-tab-tts-count");
  const tabSearch = byId<HTMLButtonElement>("mm-tab-search");
  const tabSearchCount = byId<HTMLSpanElement>("mm-tab-search-count");
  const addBtn = byId<HTMLButtonElement>("mm-add-provider");

  // 语言大模型
  const providerListEl = byId<HTMLDivElement>("mm-provider-list");
  const llmMain = byId<HTMLElement>("mm-llm-main");
  const modeEl = byId<HTMLSpanElement>("mm-mode");
  const providerTitleEl = byId<HTMLHeadingElement>("mm-provider-title");
  const providerBadgeEl = byId<HTMLSpanElement>("mm-provider-badge");
  const activateBtn = byId<HTMLButtonElement>("mm-activate-btn");
  const dupBtn = byId<HTMLButtonElement>("mm-dup-btn");
  const deleteBtn = byId<HTMLButtonElement>("mm-delete-btn");
  const cancelBtn = byId<HTMLButtonElement>("mm-cancel-btn");
  const confirmEl = byId<HTMLSpanElement>("mm-confirm");
  const confirmYes = byId<HTMLButtonElement>("mm-confirm-yes");
  const confirmNo = byId<HTMLButtonElement>("mm-confirm-no");
  const presetsEl = byId<HTMLDivElement>("mm-presets");
  const presetChips = byId<HTMLDivElement>("mm-preset-chips");
  const credForm = byId<HTMLFormElement>("mm-cred-form");
  const keySavedEl = byId<HTMLSpanElement>("mm-key-saved");
  const nameInput = byId<HTMLInputElement>("mm-name-input");
  const keyInput = byId<HTMLInputElement>("mm-key-input");
  const keyToggleBtn = byId<HTMLButtonElement>("mm-key-toggle");
  const keyClearBtn = byId<HTMLButtonElement>("mm-key-clear");
  const baseInput = byId<HTMLInputElement>("mm-base-input");
  const initModelRow = byId<HTMLDivElement>("mm-init-model-row");
  const initModelInput = byId<HTMLInputElement>("mm-init-model-input");
  const activateRow = byId<HTMLLabelElement>("mm-activate-row");
  const activateNew = byId<HTMLInputElement>("mm-activate-new");
  const noteEl = byId<HTMLParagraphElement>("mm-note");
  const testBtn = byId<HTMLButtonElement>("mm-test-btn");
  const saveBtn = byId<HTMLButtonElement>("mm-save-btn");
  const modelsCard = byId<HTMLDivElement>("mm-models-card");
  const modelsCountEl = byId<HTMLSpanElement>("mm-models-count");
  const refreshModelsBtn = byId<HTMLButtonElement>("mm-refresh-models");
  const modelSearchInput = byId<HTMLInputElement>("mm-model-search");
  const modelAddInput = byId<HTMLInputElement>("mm-model-add-input");
  const modelAddBtn = byId<HTMLButtonElement>("mm-model-add-btn");
  const modelListEl = byId<HTMLDivElement>("mm-model-list");
  const llmEmpty = byId<HTMLDivElement>("mm-llm-empty");
  const llmEmptyAdd = byId<HTMLButtonElement>("mm-empty-add");

  // TTS
  const ttsListEl = byId<HTMLDivElement>("mm-tts-list");
  const ttsFoot = byId<HTMLDivElement>("mm-tts-foot");
  const ttsDisableBtn = byId<HTMLButtonElement>("mm-tts-disable");
  const ttsMain = byId<HTMLElement>("mm-tts-main");
  const ttsModeEl = byId<HTMLSpanElement>("tts-mode");
  const ttsTitleEl = byId<HTMLHeadingElement>("tts-title");
  const ttsBadgeEl = byId<HTMLSpanElement>("tts-badge");
  const ttsActivateBtn = byId<HTMLButtonElement>("tts-activate-btn");
  const ttsDupBtn = byId<HTMLButtonElement>("tts-dup-btn");
  const ttsDeleteBtn = byId<HTMLButtonElement>("tts-delete-btn");
  const ttsCancelBtn = byId<HTMLButtonElement>("tts-cancel-btn");
  const ttsConfirmEl = byId<HTMLSpanElement>("tts-confirm");
  const ttsConfirmYes = byId<HTMLButtonElement>("tts-confirm-yes");
  const ttsConfirmNo = byId<HTMLButtonElement>("tts-confirm-no");
  const ttsPresetsEl = byId<HTMLDivElement>("tts-presets");
  const ttsPresetChips = byId<HTMLDivElement>("tts-preset-chips");
  const ttsForm = byId<HTMLFormElement>("tts-form");
  const ttsKeySavedEl = byId<HTMLSpanElement>("tts-key-saved");
  const ttsNameInput = byId<HTMLInputElement>("tts-name-input");
  const ttsBaseInput = byId<HTMLInputElement>("tts-base-input");
  const ttsKeyInput = byId<HTMLInputElement>("tts-key-input");
  const ttsKeyToggleBtn = byId<HTMLButtonElement>("tts-key-toggle");
  const ttsKeyClearBtn = byId<HTMLButtonElement>("tts-key-clear");
  const ttsModelInput = byId<HTMLInputElement>("tts-model-input");
  const ttsVoiceInput = byId<HTMLInputElement>("tts-voice-input");
  const ttsSpeedRange = byId<HTMLInputElement>("tts-speed-range");
  const ttsSpeedInput = byId<HTMLInputElement>("tts-speed-input");
  const ttsSpeedValue = byId<HTMLSpanElement>("tts-speed-value");
  const ttsFormatInput = byId<HTMLSelectElement>("tts-format-input");
  const ttsActivateRow = byId<HTMLLabelElement>("tts-activate-row");
  const ttsActivateNew = byId<HTMLInputElement>("tts-activate-new");
  const ttsNoteEl = byId<HTMLParagraphElement>("tts-note");
  const ttsTestBtn = byId<HTMLButtonElement>("tts-test-btn");
  const ttsSaveBtn = byId<HTMLButtonElement>("tts-save-btn");
  const ttsPreview = byId<HTMLDivElement>("tts-preview");
  const ttsAudio = byId<HTMLAudioElement>("tts-audio");
  const ttsEmpty = byId<HTMLDivElement>("tts-empty");
  const ttsEmptyAdd = byId<HTMLButtonElement>("tts-empty-add");

  const searchPanel = mountSearchPanel((next) => apply(next));

  let catalog: ProviderList = { activeId: "", providers: [], favorites: [], recentModels: [], ttsProviders: [], activeTtsId: "", searchProviders: [], activeSearchId: "", webSearchEnabled: true };
  let tab: Tab = "llm";
  let llmMode: Mode = "edit";
  let ttsMode: Mode = "edit";
  let selectedId = "";
  let ttsSelectedId = "";
  let copyFromLlm = "";
  let copyFromTts = "";
  let confirming: "" | "llm" | "tts" = "";
  let busy = false;
  let modelQuery = "";
  const extraModels = new Map<string, string[]>();

  function setNote(el: HTMLElement, text: string, tone: "" | "info" | "ok" | "error") {
    el.textContent = text;
    if (tone) el.dataset.tone = tone;
    else delete el.dataset.tone;
  }

  function providerById(id: string): ProviderInfo | null {
    return catalog.providers.find((p) => p.id === id) ?? null;
  }

  function ttsById(id: string): TtsProviderInfo | null {
    return catalog.ttsProviders.find((p) => p.id === id) ?? null;
  }

  function selectedProvider(): ProviderInfo | null {
    if (llmMode === "add") return null;
    return providerById(selectedId) ?? providerById(catalog.activeId) ?? catalog.providers[0] ?? null;
  }

  function selectedTts(): TtsProviderInfo | null {
    if (ttsMode === "add") return null;
    return ttsById(ttsSelectedId) ?? ttsById(catalog.activeTtsId) ?? catalog.ttsProviders[0] ?? null;
  }

  function modelsFor(provider: ProviderInfo): string[] {
    const merged = new Set<string>();
    if (provider.model) merged.add(provider.model);
    for (const m of provider.models) if (m.trim()) merged.add(m.trim());
    for (const m of extraModels.get(provider.id) ?? []) if (m.trim()) merged.add(m.trim());
    return [...merged];
  }

  function isFav(providerId: string, model: string): boolean {
    return catalog.favorites.some((f) => f.providerId === providerId && f.model === model);
  }

  function setKeyVisibility(input: HTMLInputElement, button: HTMLButtonElement, visible: boolean) {
    input.type = visible ? "text" : "password";
    button.textContent = visible ? "隐藏" : "显示";
  }

  function updateKeyPlaceholder() {
    const current = selectedProvider();
    if (isLocalBaseUrl(baseInput.value)) {
      keyInput.placeholder = "本地地址可留空";
    } else if (llmMode === "add" && copyFromLlm && providerById(copyFromLlm)?.hasKey) {
      keyInput.placeholder = "留空则沿用「" + providerById(copyFromLlm)!.name + "」已保存的密钥";
    } else if (llmMode === "edit" && current?.hasKey) {
      keyInput.placeholder = "已保存密钥（留空保持不变，输入新密钥可覆盖）";
    } else {
      keyInput.placeholder = "输入 API Key…";
    }
  }

  function updateTtsKeyPlaceholder() {
    const current = selectedTts();
    if (ttsMode === "add" && copyFromTts && ttsById(copyFromTts)?.hasKey) {
      ttsKeyInput.placeholder = "留空则沿用「" + ttsById(copyFromTts)!.name + "」已保存的密钥";
    } else if (ttsMode === "edit" && current?.hasKey) {
      ttsKeyInput.placeholder = "已保存密钥（留空保持不变，输入新密钥可覆盖）";
    } else {
      ttsKeyInput.placeholder = "可选，本地服务可留空";
    }
  }

  function listItem(opts: {
    name: string;
    sub: string;
    meta: string;
    ready: boolean;
    active: boolean;
    selected: boolean;
    onClick: () => void;
  }): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mm-provider-item";
    btn.setAttribute("role", "option");
    btn.classList.toggle("is-selected", opts.selected);
    btn.setAttribute("aria-selected", String(opts.selected));

    const dot = document.createElement("span");
    dot.className = "mm-dot";
    dot.classList.toggle("is-ready", opts.ready);
    dot.title = opts.ready ? "已配置" : "未配置";

    const info = document.createElement("span");
    info.className = "mm-provider-info";
    const top = document.createElement("span");
    top.className = "mm-provider-top";
    const nameSpan = document.createElement("span");
    nameSpan.className = "mm-provider-name";
    nameSpan.textContent = opts.name;
    nameSpan.title = opts.name;
    top.append(nameSpan);
    if (opts.active) {
      const badge = document.createElement("span");
      badge.className = "mm-active-pill";
      badge.textContent = "当前使用";
      top.append(badge);
    }
    const subSpan = document.createElement("span");
    subSpan.className = "mm-provider-sub";
    subSpan.textContent = opts.sub;
    subSpan.title = opts.sub;
    const metaSpan = document.createElement("span");
    metaSpan.className = "mm-provider-meta";
    metaSpan.textContent = opts.meta;
    metaSpan.title = opts.meta;
    info.append(top, subSpan, metaSpan);
    btn.append(dot, info);
    btn.addEventListener("click", opts.onClick);
    return btn;
  }

  function emptyList(text: string): HTMLDivElement {
    const empty = document.createElement("div");
    empty.className = "mm-list-empty";
    empty.textContent = text;
    return empty;
  }

  function renderLlmList() {
    providerListEl.replaceChildren();
    if (catalog.providers.length === 0) {
      providerListEl.append(emptyList("还没有配置"));
    }
    const selected = selectedProvider();
    for (const provider of catalog.providers) {
      providerListEl.append(
        listItem({
          name: provider.name,
          sub: provider.model || "未选模型",
          meta: hostOf(provider.baseUrl),
          ready: provider.hasKey || provider.local,
          active: provider.id === catalog.activeId,
          selected: llmMode === "edit" && provider.id === selected?.id,
          onClick: () => {
            llmMode = "edit";
            selectedId = provider.id;
            copyFromLlm = "";
            confirming = "";
            modelQuery = "";
            modelSearchInput.value = "";
            setNote(noteEl, "", "");
            renderAll();
          },
        }),
      );
    }
  }

  function renderTtsList() {
    ttsListEl.replaceChildren();
    if (catalog.ttsProviders.length === 0) {
      ttsListEl.append(emptyList("还没有 TTS 配置"));
    }
    const selected = selectedTts();
    for (const item of catalog.ttsProviders) {
      ttsListEl.append(
        listItem({
          name: item.name,
          sub: item.voice ? item.model + " · " + item.voice : item.model || "未填模型",
          meta: hostOf(item.baseUrl) + " · " + item.responseFormat.toUpperCase(),
          ready: item.hasKey || item.local,
          active: item.id === catalog.activeTtsId,
          selected: ttsMode === "edit" && item.id === selected?.id,
          onClick: () => {
            ttsMode = "edit";
            ttsSelectedId = item.id;
            copyFromTts = "";
            confirming = "";
            setNote(ttsNoteEl, "", "");
            clearPreview();
            renderAll();
          },
        }),
      );
    }
    const active = ttsById(catalog.activeTtsId);
    ttsDisableBtn.disabled = !active;
    ttsDisableBtn.textContent = active ? "停用 TTS（不使用）" : "TTS 未启用";
    ttsDisableBtn.title = active ? "当前 TTS：" + active.name : "当前没有启用的 TTS";
  }

  function renderModelsList(provider: ProviderInfo) {
    const all = modelsFor(provider);
    modelsCountEl.textContent = String(all.length);
    const q = modelQuery.trim().toLowerCase();
    const filtered = q ? all.filter((m) => m.toLowerCase().includes(q)) : all;

    // 收藏和当前使用排前面
    filtered.sort((a, b) => {
      const aActive = catalog.activeId === provider.id && provider.model === a ? 0 : 1;
      const bActive = catalog.activeId === provider.id && provider.model === b ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      const aFav = isFav(provider.id, a) ? 0 : 1;
      const bFav = isFav(provider.id, b) ? 0 : 1;
      if (aFav !== bFav) return aFav - bFav;
      return a.localeCompare(b);
    });

    modelListEl.replaceChildren();
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "mm-model-empty";
      empty.textContent = q ? "没有匹配的模型" : "暂无模型，可点击「刷新模型」或手动添加模型 ID";
      modelListEl.append(empty);
      return;
    }

    for (const modelId of filtered) {
      const row = document.createElement("div");
      row.className = "mm-model-row";
      row.setAttribute("role", "listitem");
      const active = catalog.activeId === provider.id && provider.model === modelId;
      row.classList.toggle("is-active", active);

      const favBtn = document.createElement("button");
      favBtn.type = "button";
      const fav = isFav(provider.id, modelId);
      favBtn.className = "mm-star";
      favBtn.classList.toggle("is-fav", fav);
      favBtn.textContent = fav ? "★" : "☆";
      favBtn.title = fav ? "取消收藏" : "收藏到快捷切换";
      favBtn.addEventListener("click", () => {
        if (busy) return;
        busy = true;
        void toggleFavoriteModel(provider.id, modelId)
          .then((next) => apply(next, provider.id))
          .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "操作失败", "error"))
          .finally(() => {
            busy = false;
          });
      });

      const idSpan = document.createElement("span");
      idSpan.className = "mm-model-id";
      idSpan.textContent = modelId;
      idSpan.title = modelId;
      row.append(favBtn, idSpan);

      if (active) {
        const badge = document.createElement("span");
        badge.className = "mm-active-pill";
        badge.textContent = "当前使用";
        row.append(badge);
      } else {
        const useBtn = document.createElement("button");
        useBtn.type = "button";
        useBtn.className = "btn btn-ghost btn-sm mm-use-btn";
        useBtn.textContent = "切换使用";
        useBtn.addEventListener("click", () => {
          if (busy) return;
          busy = true;
          setNote(noteEl, "正在切换到 " + modelId + "…", "info");
          void selectProviderModel(provider.id, modelId)
            .then((next) => {
              apply(next, provider.id);
              setNote(noteEl, "已切换到 " + provider.name + " · " + modelId, "ok");
            })
            .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "切换失败", "error"))
            .finally(() => {
              busy = false;
            });
        });
        row.append(useBtn);
      }
      modelListEl.append(row);
    }
  }

  function showActions(buttons: HTMLElement[], shown: boolean) {
    for (const button of buttons) button.hidden = !shown;
  }

  function renderLlmMain() {
    setKeyVisibility(keyInput, keyToggleBtn, false);
    const adding = llmMode === "add";
    const provider = selectedProvider();
    const empty = !adding && !provider;
    llmEmpty.hidden = !empty;
    credForm.hidden = empty;
    confirmEl.hidden = confirming !== "llm" || adding;
    presetsEl.hidden = !adding;

    if (adding) {
      modeEl.textContent = "新增配置";
      modeEl.dataset.mode = "add";
      modeEl.hidden = false;
      providerTitleEl.textContent = copyFromLlm ? "复制自 " + (providerById(copyFromLlm)?.name ?? "") : "新的语言大模型";
      providerBadgeEl.hidden = true;
      showActions([activateBtn, dupBtn, deleteBtn], false);
      cancelBtn.hidden = catalog.providers.length === 0 && !copyFromLlm;
      keySavedEl.hidden = true;
      keyClearBtn.hidden = true;
      initModelRow.hidden = false;
      activateRow.hidden = false;
      modelsCard.hidden = true;
      saveBtn.textContent = "保存并添加";
      updateKeyPlaceholder();
      return;
    }

    modeEl.textContent = "编辑配置";
    modeEl.dataset.mode = "edit";
    modeEl.hidden = empty;
    cancelBtn.hidden = true;
    if (!provider) {
      providerTitleEl.textContent = "";
      providerBadgeEl.hidden = true;
      showActions([activateBtn, dupBtn, deleteBtn], false);
      modelsCard.hidden = true;
      return;
    }
    selectedId = provider.id;
    const ready = provider.hasKey || provider.local;
    const active = provider.id === catalog.activeId;
    providerTitleEl.textContent = provider.name;
    providerBadgeEl.hidden = false;
    providerBadgeEl.textContent = active ? "当前使用" : ready ? (provider.local ? "本地免密钥" : "已配置") : "未配置";
    providerBadgeEl.className = "mm-status-badge" + (active || ready ? " is-ready" : "");
    showActions([activateBtn, dupBtn, deleteBtn], confirming !== "llm");
    activateBtn.textContent = active ? "当前使用中" : "设为当前";
    activateBtn.disabled = active;
    activateBtn.classList.toggle("is-current", active);
    deleteBtn.hidden = confirming === "llm";

    keySavedEl.hidden = !provider.hasKey;
    keyClearBtn.hidden = !provider.hasKey;
    initModelRow.hidden = true;
    activateRow.hidden = true;
    modelsCard.hidden = false;
    saveBtn.textContent = "保存修改";

    nameInput.value = provider.name;
    baseInput.value = provider.baseUrl;
    keyInput.value = "";
    updateKeyPlaceholder();
    renderModelsList(provider);
  }

  function setSpeed(value: number) {
    const clamped = Math.min(4, Math.max(0.25, Number.isFinite(value) ? value : 1));
    const rounded = Math.round(clamped * 100) / 100;
    ttsSpeedInput.value = String(rounded);
    ttsSpeedRange.value = String(rounded);
    ttsSpeedValue.textContent = rounded.toFixed(rounded * 10 === Math.round(rounded * 10) ? 1 : 2) + "×";
  }

  function renderTtsMain() {
    setKeyVisibility(ttsKeyInput, ttsKeyToggleBtn, false);
    const adding = ttsMode === "add";
    const item = selectedTts();
    const empty = !adding && !item;
    ttsEmpty.hidden = !empty;
    ttsForm.hidden = empty;
    ttsConfirmEl.hidden = confirming !== "tts" || adding;
    ttsPresetsEl.hidden = !adding;

    if (adding) {
      ttsModeEl.textContent = "新增配置";
      ttsModeEl.dataset.mode = "add";
      ttsModeEl.hidden = false;
      ttsTitleEl.textContent = copyFromTts ? "复制自 " + (ttsById(copyFromTts)?.name ?? "") : "新的 TTS 模型";
      ttsBadgeEl.hidden = true;
      showActions([ttsActivateBtn, ttsDupBtn, ttsDeleteBtn], false);
      ttsCancelBtn.hidden = catalog.ttsProviders.length === 0 && !copyFromTts;
      ttsKeySavedEl.hidden = true;
      ttsKeyClearBtn.hidden = true;
      ttsActivateRow.hidden = false;
      ttsSaveBtn.textContent = "保存并添加";
      updateTtsKeyPlaceholder();
      return;
    }

    ttsModeEl.textContent = "编辑配置";
    ttsModeEl.dataset.mode = "edit";
    ttsModeEl.hidden = empty;
    ttsCancelBtn.hidden = true;
    if (!item) {
      ttsTitleEl.textContent = "";
      ttsBadgeEl.hidden = true;
      showActions([ttsActivateBtn, ttsDupBtn, ttsDeleteBtn], false);
      return;
    }
    ttsSelectedId = item.id;
    const active = item.id === catalog.activeTtsId;
    const ready = item.hasKey || item.local;
    ttsTitleEl.textContent = item.name;
    ttsBadgeEl.hidden = false;
    ttsBadgeEl.textContent = active ? "当前使用" : ready ? (item.local && !item.hasKey ? "本地免密钥" : "已配置") : "未配置";
    ttsBadgeEl.className = "mm-status-badge" + (active || ready ? " is-ready" : "");
    showActions([ttsActivateBtn, ttsDupBtn, ttsDeleteBtn], confirming !== "tts");
    ttsActivateBtn.textContent = active ? "停用" : "设为当前";
    ttsActivateBtn.classList.toggle("is-current", active);
    ttsActivateBtn.title = active ? "停用 TTS，不使用语音合成" : "把这条设为当前 TTS";
    ttsKeySavedEl.hidden = !item.hasKey;
    ttsKeyClearBtn.hidden = !item.hasKey;
    ttsActivateRow.hidden = true;
    ttsSaveBtn.textContent = "保存修改";

    ttsNameInput.value = item.name;
    ttsBaseInput.value = item.baseUrl;
    ttsKeyInput.value = "";
    ttsModelInput.value = item.model;
    ttsVoiceInput.value = item.voice;
    setSpeed(item.speed);
    ttsFormatInput.value = item.responseFormat;
    updateTtsKeyPlaceholder();
  }

  function renderTabs() {
    tabLlmCount.textContent = String(catalog.providers.length);
    tabTtsCount.textContent = String(catalog.ttsProviders.length);
    tabLlm.classList.toggle("is-active", tab === "llm");
    tabTts.classList.toggle("is-active", tab === "tts");
    tabLlm.setAttribute("aria-selected", String(tab === "llm"));
    tabTts.setAttribute("aria-selected", String(tab === "tts"));
    const llmActive = providerById(catalog.activeId);
    const ttsActive = ttsById(catalog.activeTtsId);
    tabLlm.title = llmActive ? "当前使用：" + llmActive.name + " · " + llmActive.model : "尚未选择当前模型";
    tabTts.title = ttsActive ? "当前 TTS：" + ttsActive.name : "TTS 未启用";
    tabSearchCount.textContent = String(catalog.searchProviders.length);
    tabSearch.classList.toggle("is-active", tab === "search");
    tabSearch.setAttribute("aria-selected", String(tab === "search"));
    tabSearch.title = !catalog.webSearchEnabled
      ? "联网已关闭"
      : "当前搜索：" + (catalog.searchProviders.find((p) => p.id === catalog.activeSearchId)?.name ?? "免 Key 公开搜索");
    providerListEl.hidden = tab !== "llm";
    ttsListEl.hidden = tab !== "tts";
    ttsFoot.hidden = tab !== "tts";
    llmMain.hidden = tab !== "llm";
    ttsMain.hidden = tab !== "tts";
    searchPanel.setTab(tab === "search");
    if (tab !== "search") addBtn.textContent = "+ 新增配置";
    const adding = tab === "llm" ? llmMode === "add" : tab === "tts" ? ttsMode === "add" : searchPanel.isAdding();
    addBtn.classList.toggle("is-active", adding);
  }

  function renderAll() {
    renderTabs();
    renderLlmList();
    renderTtsList();
    renderLlmMain();
    renderTtsMain();
    searchPanel.render(catalog);
  }

  function resetLlmAddForm() {
    nameInput.value = "";
    baseInput.value = "";
    keyInput.value = "";
    initModelInput.value = "";
    activateNew.checked = !providerById(catalog.activeId);
  }

  function resetTtsAddForm() {
    ttsNameInput.value = "";
    ttsBaseInput.value = "";
    ttsKeyInput.value = "";
    ttsModelInput.value = "";
    ttsVoiceInput.value = "";
    setSpeed(1);
    ttsFormatInput.value = "mp3";
    ttsActivateNew.checked = !ttsById(catalog.activeTtsId);
    clearPreview();
  }

  function startAdd(kind: Tab) {
    confirming = "";
    if (kind === "search") {
      searchPanel.startAdd();
    } else if (kind === "llm") {
      llmMode = "add";
      copyFromLlm = "";
      resetLlmAddForm();
      setNote(noteEl, "", "");
      renderAll();
      nameInput.focus();
    } else {
      ttsMode = "add";
      copyFromTts = "";
      resetTtsAddForm();
      setNote(ttsNoteEl, "", "");
      renderAll();
      ttsNameInput.focus();
    }
  }

  function cancelAdd(kind: Tab) {
    if (kind === "llm") {
      llmMode = "edit";
      copyFromLlm = "";
      setNote(noteEl, "", "");
    } else {
      ttsMode = "edit";
      copyFromTts = "";
      setNote(ttsNoteEl, "", "");
      clearPreview();
    }
    renderAll();
  }

  function apply(next: ProviderList, focusId?: string) {
    catalog = next;
    const gate = activeGate(next);
    onChange({ ready: gate.ready, label: gate.label });
    options?.onCatalog?.(next);
    if (focusId && providerById(focusId)) {
      selectedId = focusId;
      llmMode = "edit";
    } else if (llmMode === "edit" && !providerById(selectedId)) {
      selectedId = providerById(next.activeId)?.id ?? next.providers[0]?.id ?? "";
    }
    if (ttsMode === "edit" && !ttsById(ttsSelectedId)) {
      ttsSelectedId = ttsById(next.activeTtsId)?.id ?? next.ttsProviders[0]?.id ?? "";
    }
    if (!layer.hidden) renderAll();
  }

  async function refresh() {
    try {
      apply(await fetchProviders(), llmMode === "edit" ? selectedId || undefined : undefined);
    } catch {
      onUnreachable();
    }
  }

  function open(initialTab?: Tab) {
    options?.onOpen?.();
    if (initialTab === "llm" || initialTab === "tts" || initialTab === "search") tab = initialTab;
    searchPanel.reset();
    setNote(noteEl, "", "");
    setNote(ttsNoteEl, "", "");
    llmMode = "edit";
    ttsMode = "edit";
    copyFromLlm = "";
    copyFromTts = "";
    confirming = "";
    modelQuery = "";
    modelSearchInput.value = "";
    clearPreview();
    layer.hidden = false;
    chip.setAttribute("aria-expanded", "true");
    renderAll();
    void refresh();
    queueMicrotask(() => {
      if (!layer.hidden && typeof panel.focus === "function") panel.focus({ preventScroll: true });
    });
  }

  function close() {
    if (layer.hidden) return;
    layer.hidden = true;
    ttsAudio.pause();
    chip.setAttribute("aria-expanded", "false");
    if (!chip.hidden) chip.focus();
  }

  function toggle() {
    if (layer.hidden) open();
    else close();
  }

  function switchTab(next: Tab) {
    if (tab === next) return;
    tab = next;
    confirming = "";
    renderAll();
  }

  tabLlm.addEventListener("click", () => switchTab("llm"));
  tabTts.addEventListener("click", () => switchTab("tts"));
  tabSearch.addEventListener("click", () => switchTab("search"));
  addBtn.addEventListener("click", () => startAdd(tab));
  llmEmptyAdd.addEventListener("click", () => startAdd("llm"));
  ttsEmptyAdd.addEventListener("click", () => startAdd("tts"));
  cancelBtn.addEventListener("click", () => cancelAdd("llm"));
  ttsCancelBtn.addEventListener("click", () => cancelAdd("tts"));

  // 预设只在新增模式下填表，不会改动任何已保存的配置。
  for (const preset of LLM_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mm-preset-chip";
    btn.textContent = preset.label;
    btn.addEventListener("click", () => {
      if (llmMode !== "add") return;
      nameInput.value = preset.name;
      baseInput.value = preset.baseUrl;
      initModelInput.value = preset.model;
      updateKeyPlaceholder();
      (preset.model ? keyInput : initModelInput).focus();
    });
    presetChips.append(btn);
  }
  for (const preset of TTS_PRESETS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "mm-preset-chip";
    btn.textContent = preset.label;
    btn.addEventListener("click", () => {
      if (ttsMode !== "add") return;
      ttsNameInput.value = preset.name;
      ttsBaseInput.value = preset.baseUrl;
      ttsModelInput.value = preset.model;
      ttsVoiceInput.value = preset.voice;
      updateTtsKeyPlaceholder();
      ttsKeyInput.focus();
    });
    ttsPresetChips.append(btn);
  }

  keyToggleBtn.addEventListener("click", () => setKeyVisibility(keyInput, keyToggleBtn, keyInput.type === "password"));
  baseInput.addEventListener("input", updateKeyPlaceholder);
  ttsKeyToggleBtn.addEventListener("click", () =>
    setKeyVisibility(ttsKeyInput, ttsKeyToggleBtn, ttsKeyInput.type === "password"),
  );
  ttsBaseInput.addEventListener("input", updateTtsKeyPlaceholder);
  ttsSpeedRange.addEventListener("input", () => setSpeed(Number(ttsSpeedRange.value)));
  ttsSpeedInput.addEventListener("change", () => setSpeed(Number(ttsSpeedInput.value)));

  credForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    const adding = llmMode === "add";
    const provider = selectedProvider();
    if (!adding && !provider) return;
    const apiKey = keyInput.value.trim();
    const name = nameInput.value.trim();
    const baseUrl = baseInput.value.trim();
    const model = adding ? initModelInput.value.trim() : provider?.model ?? "";
    if (!name) {
      setNote(noteEl, "请填写配置名称", "error");
      nameInput.focus();
      return;
    }
    if (!baseUrl) {
      setNote(noteEl, "请填写 Base URL", "error");
      baseInput.focus();
      return;
    }
    busy = true;
    setNote(noteEl, "正在保存…", "info");
    void saveProviderConfig({
      ...(adding ? {} : { id: provider!.id }),
      name,
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
      ...(adding && copyFromLlm && !apiKey ? { copyKeyFrom: copyFromLlm } : {}),
      activate: adding ? activateNew.checked : false,
    })
      .then((next) => {
        let focus = provider?.id ?? "";
        if (adding) {
          const before = new Set(catalog.providers.map((p) => p.id));
          focus = next.providers.find((p) => !before.has(p.id))?.id ?? next.activeId;
          llmMode = "edit";
          copyFromLlm = "";
        }
        apply(next, focus);
        setNote(noteEl, adding ? "已添加「" + name + "」" : "已保存修改", "ok");
      })
      .catch((error: unknown) => {
        setNote(noteEl, error instanceof Error ? error.message : "无法保存", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  activateBtn.addEventListener("click", () => {
    const provider = selectedProvider();
    if (busy || !provider || provider.id === catalog.activeId) return;
    busy = true;
    void activateProvider(provider.id)
      .then((next) => {
        apply(next, provider.id);
        setNote(noteEl, "已设为当前：" + provider.name + (provider.model ? " · " + provider.model : ""), "ok");
      })
      .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "无法切换", "error"))
      .finally(() => {
        busy = false;
      });
  });

  dupBtn.addEventListener("click", () => {
    const provider = selectedProvider();
    if (!provider) return;
    llmMode = "add";
    copyFromLlm = provider.id;
    confirming = "";
    nameInput.value = copyName(provider.name);
    baseInput.value = provider.baseUrl;
    keyInput.value = "";
    initModelInput.value = provider.model;
    activateNew.checked = false;
    setNote(noteEl, "已复制到新配置，改好后点「保存并添加」；原配置不会被改动", "info");
    renderAll();
    nameInput.focus();
    nameInput.select();
  });

  deleteBtn.addEventListener("click", () => {
    if (!selectedProvider()) return;
    confirming = "llm";
    renderLlmMain();
  });
  confirmNo.addEventListener("click", () => {
    confirming = "";
    renderLlmMain();
  });
  confirmYes.addEventListener("click", () => {
    const provider = selectedProvider();
    if (busy || !provider) return;
    busy = true;
    confirming = "";
    setNote(noteEl, "正在删除…", "info");
    void deleteProvider(provider.id)
      .then((next) => {
        selectedId = next.activeId || next.providers[0]?.id || "";
        apply(next, selectedId);
        setNote(noteEl, "已删除「" + provider.name + "」", "ok");
      })
      .catch((error: unknown) => {
        renderAll();
        setNote(noteEl, error instanceof Error ? error.message : "无法删除", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  keyClearBtn.addEventListener("click", () => {
    const provider = selectedProvider();
    if (busy || !provider) return;
    busy = true;
    setNote(noteEl, "正在清除密钥…", "info");
    void clearProviderKey(provider.id)
      .then((next) => {
        apply(next, provider.id);
        setNote(noteEl, "已清除密钥", "ok");
      })
      .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "无法清除", "error"))
      .finally(() => {
        busy = false;
      });
  });

  testBtn.addEventListener("click", () => {
    if (busy) return;
    const adding = llmMode === "add";
    const provider = selectedProvider();
    const apiKey = keyInput.value.trim();
    busy = true;
    const t0 = performance.now();
    setNote(noteEl, "正在测试连接…", "info");
    void testProvider({
      id: adding ? copyFromLlm || undefined : provider?.id,
      baseUrl: baseInput.value.trim(),
      model: adding ? initModelInput.value.trim() : provider?.model || "",
      ...(apiKey ? { apiKey } : {}),
    })
      .then((result) => {
        const ms = Math.round(performance.now() - t0);
        setNote(noteEl, result.ok ? result.message + " · " + ms + "ms" : result.message, result.ok ? "ok" : "error");
      })
      .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "无法连接", "error"))
      .finally(() => {
        busy = false;
      });
  });

  refreshModelsBtn.addEventListener("click", () => {
    const provider = selectedProvider();
    if (busy || !provider) return;
    const apiKey = keyInput.value.trim();
    busy = true;
    refreshModelsBtn.disabled = true;
    setNote(noteEl, "正在拉取模型…", "info");
    void fetchModels({ id: provider.id, baseUrl: baseInput.value.trim(), ...(apiKey ? { apiKey } : {}) })
      .then((result) => {
        if (!result.ok) {
          setNote(noteEl, result.message, "error");
          return;
        }
        extraModels.set(provider.id, result.models);
        renderAll();
        setNote(noteEl, "已拉取 " + result.models.length + " 个模型", "ok");
      })
      .catch((error: unknown) => setNote(noteEl, error instanceof Error ? error.message : "无法获取模型", "error"))
      .finally(() => {
        busy = false;
        refreshModelsBtn.disabled = false;
      });
  });

  modelSearchInput.addEventListener("input", () => {
    modelQuery = modelSearchInput.value;
    const provider = selectedProvider();
    if (provider) renderModelsList(provider);
  });

  function addCustomModel() {
    const provider = selectedProvider();
    const id = modelAddInput.value.trim();
    if (!provider || !id || busy) return;
    const cur = extraModels.get(provider.id) ?? [];
    if (!cur.includes(id)) extraModels.set(provider.id, [...cur, id]);
    modelAddInput.value = "";
    busy = true;
    setNote(noteEl, "正在添加并切换到 " + id + "…", "info");
    void selectProviderModel(provider.id, id)
      .then((next) => {
        apply(next, provider.id);
        setNote(noteEl, "已添加并切换到 " + id, "ok");
      })
      .catch((error: unknown) => {
        renderAll();
        setNote(noteEl, error instanceof Error ? error.message : "添加失败", "error");
      })
      .finally(() => {
        busy = false;
      });
  }

  modelAddBtn.addEventListener("click", addCustomModel);
  modelAddInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      addCustomModel();
    }
  });

  // ---- TTS ----
  function clearPreview() {
    ttsAudio.pause();
    ttsAudio.removeAttribute("src");
    ttsPreview.hidden = true;
  }

  function readSpeed(): number | null {
    const value = Number(ttsSpeedInput.value);
    if (!Number.isFinite(value) || value < 0.25 || value > 4) return null;
    return Math.round(value * 100) / 100;
  }

  ttsForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    const adding = ttsMode === "add";
    const item = selectedTts();
    if (!adding && !item) return;
    const name = ttsNameInput.value.trim();
    const baseUrl = ttsBaseInput.value.trim();
    const model = ttsModelInput.value.trim();
    const apiKey = ttsKeyInput.value.trim();
    const speed = readSpeed();
    if (!baseUrl) {
      setNote(ttsNoteEl, "请填写 Base URL", "error");
      ttsBaseInput.focus();
      return;
    }
    if (!model) {
      setNote(ttsNoteEl, "请填写模型名", "error");
      ttsModelInput.focus();
      return;
    }
    if (speed === null) {
      setNote(ttsNoteEl, "语速需在 0.25 到 4.0 之间", "error");
      ttsSpeedInput.focus();
      return;
    }
    busy = true;
    setNote(ttsNoteEl, "正在保存…", "info");
    void saveTtsProvider({
      ...(adding ? {} : { id: item!.id }),
      name,
      baseUrl,
      model,
      voice: ttsVoiceInput.value.trim(),
      speed,
      responseFormat: ttsFormatInput.value === "wav" ? "wav" : "mp3",
      ...(apiKey ? { apiKey } : {}),
      ...(adding && copyFromTts && !apiKey ? { copyKeyFrom: copyFromTts } : {}),
      ...(adding ? { activate: ttsActivateNew.checked } : {}),
    })
      .then((next) => {
        if (adding) {
          const before = new Set(catalog.ttsProviders.map((p) => p.id));
          ttsSelectedId = next.ttsProviders.find((p) => !before.has(p.id))?.id ?? next.ttsProviders.at(-1)?.id ?? "";
          ttsMode = "edit";
          copyFromTts = "";
        }
        apply(next);
        setNote(ttsNoteEl, adding ? "已添加「" + (name || hostOf(baseUrl)) + "」" : "已保存修改", "ok");
      })
      .catch((error: unknown) => setNote(ttsNoteEl, error instanceof Error ? error.message : "无法保存", "error"))
      .finally(() => {
        busy = false;
      });
  });

  function setTtsActive(id: string, message: string) {
    if (busy) return;
    busy = true;
    void activateTtsProvider(id)
      .then((next) => {
        apply(next);
        setNote(ttsNoteEl, message, "ok");
      })
      .catch((error: unknown) => setNote(ttsNoteEl, error instanceof Error ? error.message : "无法切换", "error"))
      .finally(() => {
        busy = false;
      });
  }

  ttsActivateBtn.addEventListener("click", () => {
    const item = selectedTts();
    if (!item) return;
    if (item.id === catalog.activeTtsId) setTtsActive("", "已停用 TTS");
    else setTtsActive(item.id, "已设为当前 TTS：" + item.name);
  });
  ttsDisableBtn.addEventListener("click", () => {
    if (!catalog.activeTtsId) return;
    setTtsActive("", "已停用 TTS");
  });

  ttsDupBtn.addEventListener("click", () => {
    const item = selectedTts();
    if (!item) return;
    ttsMode = "add";
    copyFromTts = item.id;
    confirming = "";
    ttsNameInput.value = copyName(item.name);
    ttsBaseInput.value = item.baseUrl;
    ttsKeyInput.value = "";
    ttsModelInput.value = item.model;
    ttsVoiceInput.value = item.voice;
    setSpeed(item.speed);
    ttsFormatInput.value = item.responseFormat;
    ttsActivateNew.checked = false;
    clearPreview();
    setNote(ttsNoteEl, "已复制到新配置，改好后点「保存并添加」；原配置不会被改动", "info");
    renderAll();
    ttsNameInput.focus();
    ttsNameInput.select();
  });

  ttsDeleteBtn.addEventListener("click", () => {
    if (!selectedTts()) return;
    confirming = "tts";
    renderTtsMain();
  });
  ttsConfirmNo.addEventListener("click", () => {
    confirming = "";
    renderTtsMain();
  });
  ttsConfirmYes.addEventListener("click", () => {
    const item = selectedTts();
    if (busy || !item) return;
    busy = true;
    confirming = "";
    setNote(ttsNoteEl, "正在删除…", "info");
    void deleteTtsProvider(item.id)
      .then((next) => {
        ttsSelectedId = next.activeTtsId || next.ttsProviders[0]?.id || "";
        clearPreview();
        apply(next);
        setNote(ttsNoteEl, "已删除「" + item.name + "」", "ok");
      })
      .catch((error: unknown) => {
        renderAll();
        setNote(ttsNoteEl, error instanceof Error ? error.message : "无法删除", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  ttsKeyClearBtn.addEventListener("click", () => {
    const item = selectedTts();
    if (busy || !item) return;
    busy = true;
    setNote(ttsNoteEl, "正在清除密钥…", "info");
    void clearTtsKey(item.id)
      .then((next) => {
        apply(next);
        setNote(ttsNoteEl, "已清除密钥", "ok");
      })
      .catch((error: unknown) => setNote(ttsNoteEl, error instanceof Error ? error.message : "无法清除", "error"))
      .finally(() => {
        busy = false;
      });
  });

  ttsTestBtn.addEventListener("click", () => {
    if (busy) return;
    const adding = ttsMode === "add";
    const item = selectedTts();
    const speed = readSpeed();
    if (speed === null) {
      setNote(ttsNoteEl, "语速需在 0.25 到 4.0 之间", "error");
      return;
    }
    const apiKey = ttsKeyInput.value.trim();
    const id = adding ? copyFromTts : item?.id ?? "";
    busy = true;
    ttsTestBtn.disabled = true;
    clearPreview();
    setNote(ttsNoteEl, "正在合成试听…", "info");
    void testTtsProvider({
      ...(id ? { id } : {}),
      baseUrl: ttsBaseInput.value.trim(),
      model: ttsModelInput.value.trim(),
      voice: ttsVoiceInput.value.trim(),
      speed,
      responseFormat: ttsFormatInput.value === "wav" ? "wav" : "mp3",
      ...(apiKey ? { apiKey } : {}),
    })
      .then(async (result) => {
        if (!result.ok || !result.audioBase64) {
          setNote(ttsNoteEl, result.message || "合成失败", "error");
          return;
        }
        ttsAudio.src = "data:" + (result.mimeType || "audio/mpeg") + ";base64," + result.audioBase64;
        ttsPreview.hidden = false;
        setNote(
          ttsNoteEl,
          "合成成功 · " + result.elapsedMs + "ms · " + formatBytes(result.bytes) + " · " + (result.mimeType || "audio"),
          "ok",
        );
        try {
          await ttsAudio.play();
        } catch {
          // 自动播放被拦截时，用户可点播放器手动播放
        }
      })
      .catch((error: unknown) => setNote(ttsNoteEl, error instanceof Error ? error.message : "无法合成", "error"))
      .finally(() => {
        busy = false;
        ttsTestBtn.disabled = false;
      });
  });

  chip.addEventListener("click", (event) => {
    event.stopPropagation();
    if (options?.onChipClick) options.onChipClick();
    else toggle();
  });
  closeBtn.addEventListener("click", () => close());
  layer.addEventListener("click", (event) => {
    if (event.target === layer) close();
  });
  panel.addEventListener("click", (event) => event.stopPropagation());

  return { refresh, open, close, toggle, apply };
}
