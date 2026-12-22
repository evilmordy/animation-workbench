// OpenCode 风格模型快切面板（Ctrl/Cmd+K 或点顶栏模型胶囊）：模糊搜索、↑↓/Enter 切换、收藏 ★、最近使用、刷新厂商模型、支持自定义模型 ID。
import {
  fetchModels,
  fetchProviders,
  selectProviderModel,
  toggleFavoriteModel,
  type ProviderInfo,
  type ProviderList,
} from "./api";
import { byId } from "./dom";

export type ModelPickerOptions = {
  onCatalogChange: (catalog: ProviderList) => void;
  onStatus: (message: string, tone: "info" | "ok" | "error" | "") => void;
  onOpenSettings: () => void;
};

export type ModelPicker = {
  open: () => void;
  close: () => void;
  isOpen: () => boolean;
  setCatalog: (catalog: ProviderList) => void;
};

type FlatItem = {
  providerId: string;
  providerName: string;
  model: string;
  isCustom?: boolean;
  ready: boolean;
};

export function createModelPicker(options: ModelPickerOptions): ModelPicker {
  const layer = byId<HTMLDivElement>("model-picker-layer");
  const dialog = byId<HTMLDivElement>("model-picker");
  const searchInput = byId<HTMLInputElement>("model-picker-search");
  const listEl = byId<HTMLDivElement>("model-picker-list");
  const manageBtn = byId<HTMLButtonElement>("model-picker-manage");
  const noteEl = byId<HTMLSpanElement>("model-picker-note");

  let catalog: ProviderList = { activeId: "", providers: [], favorites: [], recentModels: [], ttsProviders: [], activeTtsId: "", searchProviders: [], activeSearchId: "", webSearchEnabled: true };
  let query = "";
  let cursor = 0;
  let flatItems: FlatItem[] = [];
  let refreshingId = "";

  function isFavorite(providerId: string, model: string): boolean {
    return catalog.favorites.some((f) => f.providerId === providerId && f.model === model);
  }

  function providerById(id: string): ProviderInfo | undefined {
    return catalog.providers.find((p) => p.id === id);
  }

  function matches(providerName: string, model: string, q: string): boolean {
    if (!q) return true;
    const hay = `${providerName} ${model}`.toLowerCase();
    return q
      .split(/\s+/)
      .filter(Boolean)
      .every((part) => hay.includes(part));
  }

  async function pick(item: FlatItem) {
    try {
      noteEl.textContent = "正在切换…";
      const next = await selectProviderModel(item.providerId, item.model);
      catalog = next;
      options.onCatalogChange(next);
      close();
      options.onStatus(`已切换至 ${item.providerName} / ${item.model}`, "ok");
    } catch (error) {
      noteEl.textContent = error instanceof Error ? error.message : "切换失败";
    }
  }

  async function onStar(providerId: string, model: string) {
    try {
      catalog = await toggleFavoriteModel(providerId, model);
      options.onCatalogChange(catalog);
      render();
    } catch (error) {
      noteEl.textContent = error instanceof Error ? error.message : "无法更新收藏";
    }
  }

  async function refreshProviderModels(provider: ProviderInfo) {
    if (refreshingId) return;
    refreshingId = provider.id;
    noteEl.textContent = `正在刷新 ${provider.name} 模型列表…`;
    render();
    try {
      const res = await fetchModels({ id: provider.id, baseUrl: provider.baseUrl, model: provider.model });
      if (!res.ok) {
        noteEl.textContent = `${provider.name}：${res.message}`;
      } else {
        catalog = await fetchProviders();
        options.onCatalogChange(catalog);
        noteEl.textContent = `已刷新 ${provider.name}（${res.models.length} 个模型）`;
      }
    } catch (error) {
      noteEl.textContent = error instanceof Error ? error.message : "刷新失败";
    } finally {
      refreshingId = "";
      render();
    }
  }

  function render() {
    listEl.replaceChildren();
    flatItems = [];
    const q = query.trim().toLowerCase();

    const makeRow = (item: FlatItem, idx: number) => {
      const row = document.createElement("div");
      row.className = "mp-item";
      row.dataset.index = String(idx);
      const isCurrent = item.providerId === catalog.activeId && providerById(item.providerId)?.model === item.model && !item.isCustom;
      if (idx === cursor) row.classList.add("is-cursor");
      if (isCurrent) row.classList.add("is-active");

      const main = document.createElement("button");
      main.type = "button";
      main.className = "mp-item-main";
      main.addEventListener("click", () => {
        void pick(item);
      });
      main.addEventListener("mouseenter", () => {
        cursor = idx;
        updateCursorClass();
      });

      const dot = document.createElement("span");
      dot.className = `mp-dot ${item.ready ? "is-ready" : ""}`;
      dot.title = item.ready ? "密钥就绪" : "未配置密钥";

      const modelSpan = document.createElement("span");
      modelSpan.className = "mp-model mono";
      modelSpan.textContent = item.isCustom ? `使用自定义模型 "${item.model}"` : item.model;

      const provSpan = document.createElement("span");
      provSpan.className = "mp-provider";
      provSpan.textContent = item.providerName;

      main.append(dot, modelSpan, provSpan);
      if (isCurrent) {
        const check = document.createElement("span");
        check.className = "mp-check";
        check.textContent = "✓";
        main.append(check);
      }

      row.append(main);
      if (!item.isCustom) {
        const fav = isFavorite(item.providerId, item.model);
        const star = document.createElement("button");
        star.type = "button";
        star.className = `mp-star ${fav ? "is-fav" : ""}`;
        star.textContent = fav ? "★" : "☆";
        star.title = fav ? "取消收藏" : "收藏此模型";
        star.setAttribute("aria-label", fav ? "取消收藏" : "收藏此模型");
        star.addEventListener("click", (e) => {
          e.stopPropagation();
          void onStar(item.providerId, item.model);
        });
        row.append(star);
      }
      return row;
    };

    const addSection = (title: string, items: FlatItem[], action?: HTMLButtonElement) => {
      if (items.length === 0 && !action) return;
      const sec = document.createElement("div");
      sec.className = "mp-section";
      const head = document.createElement("div");
      head.className = "mp-section-head";
      const label = document.createElement("span");
      label.textContent = title;
      head.append(label);
      if (action) head.append(action);
      sec.append(head);
      for (const item of items) {
        const idx = flatItems.length;
        flatItems.push(item);
        sec.append(makeRow(item, idx));
      }
      listEl.append(sec);
    };

    // 1. 收藏
    const favItems: FlatItem[] = [];
    for (const ref of catalog.favorites) {
      const p = providerById(ref.providerId);
      if (!p || !matches(p.name, ref.model, q)) continue;
      favItems.push({ providerId: p.id, providerName: p.name, model: ref.model, ready: p.hasKey || p.local });
    }
    addSection("收藏", favItems);

    // 2. 最近使用
    const recentItems: FlatItem[] = [];
    for (const ref of catalog.recentModels) {
      const p = providerById(ref.providerId);
      if (!p || !matches(p.name, ref.model, q)) continue;
      recentItems.push({ providerId: p.id, providerName: p.name, model: ref.model, ready: p.hasKey || p.local });
    }
    addSection("最近使用", recentItems);

    // 3. 按厂商分组（已配置密钥/本地优先，其次其它）
    const sortedProviders = [...catalog.providers].sort((a, b) => {
      const ar = a.hasKey || a.local ? 0 : 1;
      const br = b.hasKey || b.local ? 0 : 1;
      return ar - br;
    });

    for (const p of sortedProviders) {
      const models = [...new Set([...(p.models ?? []), ...(p.model ? [p.model] : [])])];
      const matched = models
        .filter((m) => matches(p.name, m, q))
        .map<FlatItem>((m) => ({
          providerId: p.id,
          providerName: p.name,
          model: m,
          ready: p.hasKey || p.local,
        }));
      if (q && matched.length === 0) continue;
      const refreshBtn = document.createElement("button");
      refreshBtn.type = "button";
      refreshBtn.className = "mp-refresh";
      refreshBtn.textContent = refreshingId === p.id ? "刷新中…" : "刷新模型";
      refreshBtn.disabled = Boolean(refreshingId);
      refreshBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void refreshProviderModels(p);
      });
      const statusSuffix = p.hasKey || p.local ? "" : "（未配置密钥）";
      addSection(`${p.name}${statusSuffix}`, matched, refreshBtn);
    }

    // 4. 若输入了非空模型 ID 且不完全匹配已有项，提供一键使用自定义模型
    const trimmed = query.trim();
    if (trimmed && !trimmed.includes(" ") && sortedProviders.length > 0) {
      const target = providerById(catalog.activeId) ?? sortedProviders[0];
      const exact = flatItems.some((item) => item.providerId === target.id && item.model === trimmed);
      if (!exact) {
        addSection("自定义模型 ID", [
          {
            providerId: target.id,
            providerName: target.name,
            model: trimmed,
            isCustom: true,
            ready: target.hasKey || target.local,
          },
        ]);
      }
    }

    if (flatItems.length === 0) {
      const empty = document.createElement("p");
      empty.className = "skill-modal-empty";
      empty.textContent = "没有匹配的模型，点下方「管理厂商与密钥…」新增配置";
      listEl.append(empty);
      cursor = 0;
      return;
    }
    if (cursor >= flatItems.length) cursor = flatItems.length - 1;
    if (cursor < 0) cursor = 0;
    updateCursorClass();
  }

  function updateCursorClass() {
    listEl.querySelectorAll<HTMLElement>(".mp-item").forEach((el) => {
      const idx = Number(el.dataset.index);
      const isCur = idx === cursor;
      el.classList.toggle("is-cursor", isCur);
      if (isCur) el.scrollIntoView({ block: "nearest" });
    });
  }

  function open() {
    query = "";
    cursor = 0;
    searchInput.value = "";
    noteEl.textContent = "";
    layer.hidden = false;
    render();
    void fetchProviders()
      .then((next) => {
        catalog = next;
        options.onCatalogChange(next);
        render();
      })
      .catch(() => undefined);
    queueMicrotask(() => searchInput.focus());
  }

  function close() {
    if (layer.hidden) return;
    layer.hidden = true;
  }

  layer.addEventListener("click", (e) => {
    if (e.target === layer) close();
  });
  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    cursor = 0;
    render();
  });
  dialog.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flatItems.length > 0) {
        cursor = (cursor + 1) % flatItems.length;
        updateCursorClass();
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatItems.length > 0) {
        cursor = (cursor - 1 + flatItems.length) % flatItems.length;
        updateCursorClass();
      }
      return;
    }
    if (e.key === "Enter") {
      const item = flatItems[cursor];
      if (item) {
        e.preventDefault();
        void pick(item);
      }
    }
  });
  manageBtn.addEventListener("click", () => {
    close();
    options.onOpenSettings();
  });

  return {
    open,
    close,
    isOpen: () => !layer.hidden,
    setCatalog: (next) => {
      catalog = next;
      if (!layer.hidden) render();
    },
  };
}
