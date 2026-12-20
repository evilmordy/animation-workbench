import {
  clearProviderKey,
  deleteProvider,
  fetchModels,
  fetchProviders,
  saveProvider,
  selectProviderModel,
  testProvider,
  toggleFavoriteModel,
  type ProviderInfo,
  type ProviderList,
} from "./api";
import { byId } from "./dom";
import { activeGate, FACTORY_PRESETS, normalizeBaseUrl } from "./providers";

function isBuiltInProviderId(id: string): boolean {
  return FACTORY_PRESETS.some((preset) => preset.id === id);
}

function isLocalBaseUrl(url: string): boolean {
  try {
    return normalizeBaseUrl(url).local;
  } catch {
    return false;
  }
}

export type ModelState = {
  ready: boolean;
  label: string;
};

export type ModelPanel = {
  refresh: () => Promise<void>;
  open: () => void;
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

  const providerListEl = byId<HTMLDivElement>("mm-provider-list");
  const addProviderBtn = byId<HTMLButtonElement>("mm-add-provider");

  const providerTitleEl = byId<HTMLHeadingElement>("mm-provider-title");
  const providerBadgeEl = byId<HTMLSpanElement>("mm-provider-badge");
  const testBtn = byId<HTMLButtonElement>("mm-test-btn");
  const deleteBtn = byId<HTMLButtonElement>("mm-delete-btn");

  const credForm = byId<HTMLFormElement>("mm-cred-form");
  const keySavedEl = byId<HTMLSpanElement>("mm-key-saved");
  const nameRow = byId<HTMLDivElement>("mm-name-row");
  const nameInput = byId<HTMLInputElement>("mm-name-input");
  const keyInput = byId<HTMLInputElement>("mm-key-input");
  const keyToggleBtn = byId<HTMLButtonElement>("mm-key-toggle");
  const keyClearBtn = byId<HTMLButtonElement>("mm-key-clear");
  const baseInput = byId<HTMLInputElement>("mm-base-input");
  const initModelRow = byId<HTMLDivElement>("mm-init-model-row");
  const initModelInput = byId<HTMLInputElement>("mm-init-model-input");
  const noteEl = byId<HTMLParagraphElement>("mm-note");

  const modelsCard = byId<HTMLDivElement>("mm-models-card");
  const modelsCountEl = byId<HTMLSpanElement>("mm-models-count");
  const refreshModelsBtn = byId<HTMLButtonElement>("mm-refresh-models");
  const modelSearchInput = byId<HTMLInputElement>("mm-model-search");
  const modelAddInput = byId<HTMLInputElement>("mm-model-add-input");
  const modelAddBtn = byId<HTMLButtonElement>("mm-model-add-btn");
  const modelListEl = byId<HTMLDivElement>("mm-model-list");

  let catalog: ProviderList = { activeId: "", providers: [], favorites: [], recentModels: [] };
  let selectedId = "";
  let creatingCustom = false;
  let busy = false;
  let keyVisible = false;
  let modelQuery = "";
  const extraModels = new Map<string, string[]>();

  function setNote(text: string, tone: "" | "info" | "ok" | "error") {
    noteEl.textContent = text;
    if (tone) noteEl.dataset.tone = tone;
    else delete noteEl.dataset.tone;
  }

  function providerById(id: string): ProviderInfo | null {
    return catalog.providers.find((p) => p.id === id) ?? null;
  }

  function selectedProvider(): ProviderInfo | null {
    if (creatingCustom) return null;
    return providerById(selectedId) ?? providerById(catalog.activeId) ?? catalog.providers[0] ?? null;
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

  function updateKeyPlaceholder() {
    const current = selectedProvider();
    if (isLocalBaseUrl(baseInput.value)) {
      keyInput.placeholder = "本地地址可留空";
    } else if (current?.hasKey) {
      keyInput.placeholder = "已保存密钥（留空保持不变，输入新密钥可覆盖）";
    } else {
      keyInput.placeholder = "输入 API Key…";
    }
  }

  function setKeyVisibility(visible: boolean) {
    keyVisible = visible;
    keyInput.type = visible ? "text" : "password";
    keyToggleBtn.textContent = visible ? "隐藏" : "显示";
  }

  function renderSidebar() {
    providerListEl.replaceChildren();
    for (const provider of catalog.providers) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mm-provider-item";
      btn.setAttribute("role", "option");
      const isSelected = !creatingCustom && provider.id === selectedProvider()?.id;
      btn.classList.toggle("is-selected", isSelected);
      btn.setAttribute("aria-selected", String(isSelected));

      const ready = provider.hasKey || provider.local;
      const dot = document.createElement("span");
      dot.className = "mm-dot";
      dot.classList.toggle("is-ready", ready);
      dot.title = ready ? "已配置" : "未配置";

      const info = document.createElement("span");
      info.className = "mm-provider-info";
      const nameSpan = document.createElement("span");
      nameSpan.className = "mm-provider-name";
      nameSpan.textContent = provider.name;

      const subSpan = document.createElement("span");
      subSpan.className = "mm-provider-sub";
      const isActiveProvider = provider.id === catalog.activeId;
      subSpan.textContent = isActiveProvider
        ? `当前 · ${provider.model || "未选模型"}`
        : ready
          ? "已配置"
          : "未配置";
      info.append(nameSpan, subSpan);

      const count = document.createElement("span");
      count.className = "mm-provider-count";
      count.textContent = String(modelsFor(provider).length);

      btn.append(dot, info, count);
      btn.addEventListener("click", () => {
        creatingCustom = false;
        selectedId = provider.id;
        modelQuery = "";
        modelSearchInput.value = "";
        setNote("", "");
        renderAll();
      });
      providerListEl.append(btn);
    }
    addProviderBtn.classList.toggle("is-active", creatingCustom);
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
          .catch((error: unknown) => setNote(error instanceof Error ? error.message : "操作失败", "error"))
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
          setNote(`正在切换到 ${modelId}…`, "info");
          void selectProviderModel(provider.id, modelId)
            .then((next) => {
              apply(next, provider.id);
              setNote(`已切换到 ${provider.name} · ${modelId}`, "ok");
            })
            .catch((error: unknown) => setNote(error instanceof Error ? error.message : "切换失败", "error"))
            .finally(() => {
              busy = false;
            });
        });
        row.append(useBtn);
      }

      modelListEl.append(row);
    }
  }

  function renderMain() {
    setKeyVisibility(false);
    if (creatingCustom) {
      providerTitleEl.textContent = "添加自定义厂商";
      providerBadgeEl.textContent = "新建";
      providerBadgeEl.className = "mm-status-badge";
      testBtn.hidden = false;
      deleteBtn.hidden = true;
      keySavedEl.hidden = true;
      keyClearBtn.hidden = true;
      nameRow.hidden = false;
      initModelRow.hidden = false;
      modelsCard.hidden = true;
      nameInput.value = "";
      baseInput.value = "";
      keyInput.value = "";
      initModelInput.value = "";
      updateKeyPlaceholder();
      return;
    }

    const provider = selectedProvider();
    if (!provider) return;
    selectedId = provider.id;

    const builtin = isBuiltInProviderId(provider.id);
    const ready = provider.hasKey || provider.local;
    providerTitleEl.textContent = provider.name;
    providerBadgeEl.textContent = ready ? (provider.local ? "本地免密钥" : "已配置") : "未配置";
    providerBadgeEl.className = `mm-status-badge${ready ? " is-ready" : ""}`;
    testBtn.hidden = false;
    deleteBtn.hidden = builtin;

    keySavedEl.hidden = !provider.hasKey;
    keyClearBtn.hidden = !provider.hasKey;
    nameRow.hidden = builtin;
    initModelRow.hidden = true;
    modelsCard.hidden = false;

    nameInput.value = provider.name;
    baseInput.value = provider.baseUrl;
    keyInput.value = "";
    updateKeyPlaceholder();
    renderModelsList(provider);
  }

  function renderAll() {
    renderSidebar();
    renderMain();
  }

  function currentProbeInput() {
    const provider = selectedProvider();
    const apiKey = keyInput.value.trim();
    return {
      id: creatingCustom ? undefined : provider?.id,
      baseUrl: baseInput.value.trim(),
      model: creatingCustom ? initModelInput.value.trim() : provider?.model || "",
      ...(apiKey ? { apiKey } : {}),
    };
  }

  function apply(next: ProviderList, focusId?: string) {
    catalog = next;
    const gate = activeGate(next);
    onChange({ ready: gate.ready, label: gate.label });
    options?.onCatalog?.(next);
    if (focusId && providerById(focusId)) {
      selectedId = focusId;
      creatingCustom = false;
    } else if (!creatingCustom && !providerById(selectedId)) {
      selectedId = providerById(next.activeId)?.id ?? next.providers[0]?.id ?? "";
    }
    if (!layer.hidden) renderAll();
  }

  async function refresh() {
    try {
      apply(await fetchProviders(), selectedId || undefined);
    } catch {
      onUnreachable();
    }
  }

  function open() {
    options?.onOpen?.();
    setNote("", "");
    creatingCustom = false;
    modelQuery = "";
    modelSearchInput.value = "";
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
    chip.setAttribute("aria-expanded", "false");
    if (!chip.hidden) chip.focus();
  }

  function toggle() {
    if (layer.hidden) open();
    else close();
  }

  addProviderBtn.addEventListener("click", () => {
    creatingCustom = true;
    setNote("", "");
    renderAll();
    nameInput.focus();
  });

  keyToggleBtn.addEventListener("click", () => setKeyVisibility(!keyVisible));
  baseInput.addEventListener("input", updateKeyPlaceholder);

  credForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    const provider = selectedProvider();
    const apiKey = keyInput.value.trim();
    const name = creatingCustom || !provider || !isBuiltInProviderId(provider.id)
      ? nameInput.value.trim()
      : provider.name;
    const baseUrl = baseInput.value.trim();
    const model = creatingCustom ? initModelInput.value.trim() : provider?.model || "";
    if (!name) {
      setNote("请填写厂商名称", "error");
      nameInput.focus();
      return;
    }
    if (!baseUrl) {
      setNote("请填写 Base URL", "error");
      baseInput.focus();
      return;
    }
    if (creatingCustom && !model) {
      setNote("请填写至少一个默认模型 ID", "error");
      initModelInput.focus();
      return;
    }
    busy = true;
    setNote("正在保存…", "info");
    void saveProvider({
      id: creatingCustom ? undefined : provider?.id,
      name,
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
    })
      .then((next) => {
        const focus = creatingCustom ? next.activeId : provider?.id || next.activeId;
        creatingCustom = false;
        apply(next, focus);
        setNote("已保存", "ok");
      })
      .catch((error: unknown) => {
        setNote(error instanceof Error ? error.message : "无法保存", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  keyClearBtn.addEventListener("click", () => {
    const provider = selectedProvider();
    if (busy || !provider) return;
    busy = true;
    setNote("正在清除密钥…", "info");
    void clearProviderKey(provider.id)
      .then((next) => {
        apply(next, provider.id);
        setNote("已清除密钥", "ok");
      })
      .catch((error: unknown) => {
        setNote(error instanceof Error ? error.message : "无法清除", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  deleteBtn.addEventListener("click", () => {
    const provider = selectedProvider();
    if (busy || !provider || isBuiltInProviderId(provider.id)) return;
    if (!window.confirm(`删除自定义厂商「${provider.name}」并清除其本地密钥？`)) return;
    busy = true;
    setNote("正在删除…", "info");
    void deleteProvider(provider.id)
      .then((next) => {
        selectedId = next.activeId || next.providers[0]?.id || "";
        apply(next, selectedId);
        setNote("已删除厂商", "ok");
      })
      .catch((error: unknown) => {
        setNote(error instanceof Error ? error.message : "无法删除", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  testBtn.addEventListener("click", () => {
    if (busy) return;
    busy = true;
    const t0 = performance.now();
    setNote("正在测试连接…", "info");
    void testProvider(currentProbeInput())
      .then((result) => {
        const ms = Math.round(performance.now() - t0);
        setNote(result.ok ? `${result.message} · ${ms}ms` : result.message, result.ok ? "ok" : "error");
      })
      .catch((error: unknown) => {
        setNote(error instanceof Error ? error.message : "无法连接", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  refreshModelsBtn.addEventListener("click", () => {
    const provider = selectedProvider();
    if (busy || !provider) return;
    busy = true;
    refreshModelsBtn.disabled = true;
    setNote("正在获取模型列表…", "info");
    void fetchModels(currentProbeInput())
      .then((result) => {
        if (!result.ok) {
          setNote(result.message, "error");
          return;
        }
        extraModels.set(provider.id, result.models);
        renderAll();
        setNote(`已拉取 ${result.models.length} 个模型`, "ok");
      })
      .catch((error: unknown) => {
        setNote(error instanceof Error ? error.message : "无法获取模型", "error");
      })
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
    setNote(`正在添加并切换到 ${id}…`, "info");
    void selectProviderModel(provider.id, id)
      .then((next) => {
        apply(next, provider.id);
        setNote(`已添加并切换到 ${id}`, "ok");
      })
      .catch((error: unknown) => {
        renderAll();
        setNote(error instanceof Error ? error.message : "添加失败", "error");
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
