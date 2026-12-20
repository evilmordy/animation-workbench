import {
  activateProvider,
  clearProviderKey,
  deleteProvider,
  fetchModels,
  fetchProviders,
  saveProvider,
  testProvider,
  type ProviderInfo,
  type ProviderList,
} from "./api";
import { byId } from "./dom";
import { activeGate, normalizeBaseUrl } from "./providers";

export type ModelGate = {
  ready: boolean;
  label: string;
};

export type ModelPanel = {
  refresh(): Promise<void>;
  open(): void;
  close(): void;
  toggle(): void;
  apply(next: ProviderList, focusId?: string): void;
};


function looksLocal(baseUrl: string): boolean {
  try {
    return normalizeBaseUrl(baseUrl).local;
  } catch {
    return false;
  }
}

export function mountModelPanel(
  onChange: (gate: ModelGate) => void,
  onUnreachable: () => void,
  options?: {
    onCatalog?: (catalog: ProviderList) => void;
    onChipClick?: () => void;
  },
): ModelPanel {
  const chip = byId<HTMLButtonElement>("api-chip");
  const layer = byId<HTMLDivElement>("settings-layer");
  const panel = byId<HTMLDivElement>("settings-panel");
  const closeButton = byId<HTMLButtonElement>("settings-close");
  const listEl = byId<HTMLDivElement>("provider-list");
  const form = byId<HTMLFormElement>("provider-form");
  const nameInput = byId<HTMLInputElement>("provider-name");
  const baseInput = byId<HTMLInputElement>("provider-base");
  const keyInput = byId<HTMLInputElement>("provider-key");
  const modelInput = byId<HTMLInputElement>("provider-model");
  const modelList = byId<HTMLDataListElement>("provider-models");
  const clearButton = byId<HTMLButtonElement>("provider-clear-key");
  const fetchButton = byId<HTMLButtonElement>("provider-fetch");
  const testButton = byId<HTMLButtonElement>("provider-test");
  const newButton = byId<HTMLButtonElement>("provider-new");
  const noteEl = byId<HTMLParagraphElement>("provider-note");

  let catalog: ProviderList = { activeId: "", providers: [], favorites: [], recentModels: [] };
  let editingId = "";
  let busy = false;

  function note(message: string, tone: "info" | "ok" | "error" | "") {
    noteEl.textContent = message;
    if (tone) noteEl.dataset.tone = tone;
    else delete noteEl.dataset.tone;
  }

  function providerById(id: string): ProviderInfo | undefined {
    return catalog.providers.find((provider) => provider.id === id);
  }

  function keyPlaceholder() {
    const current = providerById(editingId);
    if (current?.hasKey) keyInput.placeholder = "留空则保留";
    else if (looksLocal(baseInput.value)) keyInput.placeholder = "本地可留空";
    else keyInput.placeholder = "";
    clearButton.hidden = !current?.hasKey;
  }

  function fill(provider: ProviderInfo | undefined) {
    editingId = provider?.id ?? "";
    nameInput.value = provider?.name ?? "";
    baseInput.value = provider?.baseUrl ?? "";
    keyInput.value = "";
    modelInput.value = provider?.model ?? "";
    keyPlaceholder();
  }

  function renderList() {
    listEl.replaceChildren();
    for (const provider of catalog.providers) {
      const row = document.createElement("div");
      row.className = "provider-row";
      const pick = document.createElement("button");
      pick.type = "button";
      pick.className = "provider-pick";
      if (provider.id === catalog.activeId) pick.classList.add("is-active");
      if (provider.id === editingId) pick.classList.add("is-editing");
      const name = document.createElement("span");
      name.className = "provider-name";
      name.textContent = provider.name;
      const model = document.createElement("span");
      model.className = "provider-model";
      model.textContent = provider.model || "—";
      pick.append(name, model);
      pick.addEventListener("click", () => {
        void select(provider.id);
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn btn-ghost provider-delete";
      remove.textContent = "删除";
      remove.addEventListener("click", () => {
        void removeProvider(provider);
      });
      row.append(pick, remove);
      listEl.append(row);
    }
  }

  function apply(next: ProviderList, focusId = next.activeId) {
    catalog = next;
    const gate = activeGate(next);
    onChange({ ready: gate.ready, label: gate.label });
    options?.onCatalog?.(next);
    fill(providerById(focusId) ?? providerById(next.activeId));
    renderList();
  }

  async function refresh() {
    try {
      apply(await fetchProviders(), editingId || undefined);
    } catch {
      onUnreachable();
    }
  }

  function open() {
    note("", "");
    layer.hidden = false;
    chip.setAttribute("aria-expanded", "true");
    void refresh();
    queueMicrotask(() => {
      if (layer.hidden) return;
      if (typeof panel.focus === "function") panel.focus({ preventScroll: true });
      nameInput.focus({ preventScroll: true });
    });
  }

  function close() {
    if (layer.hidden) return;
    layer.hidden = true;
    chip.setAttribute("aria-expanded", "false");
    // Esc / 关闭后焦点回顶栏设置按钮，避免落在隐藏面板上。
    if (!chip.hidden) chip.focus();
  }

  function toggle() {
    if (layer.hidden) open();
    else close();
  }

  async function select(id: string) {
    note("", "");
    if (id !== catalog.activeId) {
      try {
        apply(await activateProvider(id), id);
      } catch (error) {
        note(error instanceof Error ? error.message : "无法保存", "error");
        return;
      }
    } else {
      fill(providerById(id));
      renderList();
    }
  }

  async function removeProvider(provider: ProviderInfo) {
    if (busy) return;
    if (!window.confirm(`删除「${provider.name}」？`)) return;
    busy = true;
    try {
      const next = await deleteProvider(provider.id);
      note("已删除", "ok");
      apply(next);
    } catch (error) {
      note(error instanceof Error ? error.message : "无法删除", "error");
    } finally {
      busy = false;
    }
  }

  function formInput() {
    return {
      id: editingId || undefined,
      name: nameInput.value,
      baseUrl: baseInput.value,
      model: modelInput.value,
      apiKey: keyInput.value,
    };
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    note("", "");
    void saveProvider(formInput())
      .then((next) => {
        keyInput.value = "";
        note("已保存", "ok");
        apply(next);
      })
      .catch((error: unknown) => {
        note(error instanceof Error ? error.message : "无法保存", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  clearButton.addEventListener("click", () => {
    if (busy || !editingId) return;
    if (!window.confirm("清除已保存的密钥？")) return;
    busy = true;
    void clearProviderKey(editingId)
      .then((next) => {
        const still = next.providers.find((provider) => provider.id === editingId)?.hasKey;
        keyInput.value = "";
        note(still ? "环境变量仍可用" : "已清除", still ? "info" : "ok");
        apply(next, editingId);
      })
      .catch((error: unknown) => {
        note(error instanceof Error ? error.message : "钥匙串不可用", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  fetchButton.addEventListener("click", () => {
    if (busy) return;
    busy = true;
    note("获取中", "info");
    void fetchModels(formInput())
      .then((result) => {
        modelList.replaceChildren();
        if (!result.ok) {
          note(result.message, "error");
          return;
        }
        for (const id of result.models) {
          const option = document.createElement("option");
          option.value = id;
          modelList.append(option);
        }
        if (!modelInput.value && result.models[0]) modelInput.value = result.models[0];
        note(result.models.length ? "" : "没有模型", result.models.length ? "" : "info");
      })
      .catch((error: unknown) => {
        note(error instanceof Error ? error.message : "无法获取模型", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  testButton.addEventListener("click", () => {
    if (busy) return;
    busy = true;
    note("测试中", "info");
    void testProvider(formInput())
      .then((result) => {
        note(result.message, result.ok ? "ok" : "error");
      })
      .catch((error: unknown) => {
        note(error instanceof Error ? error.message : "无法连接", "error");
      })
      .finally(() => {
        busy = false;
      });
  });

  newButton.addEventListener("click", () => {
    editingId = "";
    nameInput.value = "";
    baseInput.value = "";
    keyInput.value = "";
    modelInput.value = "";
    modelList.replaceChildren();
    keyPlaceholder();
    note("", "");
    renderList();
    nameInput.focus();
  });

  baseInput.addEventListener("input", keyPlaceholder);
  chip.addEventListener("click", (event) => {
    event.stopPropagation();
    if (options?.onChipClick) options.onChipClick();
    else toggle();
  });
  closeButton.addEventListener("click", () => close());
  layer.addEventListener("click", (event) => {
    if (event.target === layer) close();
  });
  panel.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  return { refresh, open, close, toggle, apply };
}
