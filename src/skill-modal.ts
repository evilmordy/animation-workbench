// 独立 Skill 管理子窗口：搜索、筛选、启用挂载、新建、导入 .md、编辑、复制内置为自定义、删除。
import { deleteSkill, fetchSkills, readSkillDetail, saveSkill } from "./api";
import { byId } from "./dom";
import {
  isSkillSlug,
  MAX_SKILLS,
  parseImportedMarkdown,
  suggestSkillSlug,
  type SkillCatalog,
  type SkillDetail,
  type SkillInfo,
} from "./skills";

export type SkillModalOptions = {
  getSelected: () => string[];
  setSelected: (next: string[]) => void;
  onStatus: (message: string, tone: "info" | "ok" | "error" | "") => void;
  onCatalogChange?: (catalog: SkillCatalog) => void;
};

export type SkillModal = {
  open: () => void;
  close: () => void;
  isOpen: () => boolean;
  refresh: () => Promise<void>;
  paintSummary: () => void;
};

type FilterMode = "all" | "enabled" | "user" | "builtin";

export function createSkillModal(options: SkillModalOptions): SkillModal {
  const entryBar = byId<HTMLDivElement>("skills-entry");
  const entryChips = byId<HTMLDivElement>("skills-entry-chips");
  const openBtn = byId<HTMLButtonElement>("open-skills");

  const layer = byId<HTMLDivElement>("skills-layer");
  const dialog = byId<HTMLDivElement>("skills-modal");
  const closeBtn = byId<HTMLButtonElement>("skills-close");
  const searchInput = byId<HTMLInputElement>("skill-search");
  const filterRow = byId<HTMLDivElement>("skill-filters");
  const newBtn = byId<HTMLButtonElement>("skill-new");
  const importBtn = byId<HTMLButtonElement>("skill-import");
  const importFile = byId<HTMLInputElement>("skill-import-file");
  const listEl = byId<HTMLDivElement>("skill-modal-list");
  const detailEl = byId<HTMLDivElement>("skill-modal-detail");
  const noteEl = byId<HTMLParagraphElement>("skill-modal-note");

  let catalog: SkillCatalog = { skills: [], errors: [] };
  let filter: FilterMode = "all";
  let query = "";
  let activeSlug = "";
  let mode: "view" | "create" = "view";
  let currentDetail: SkillDetail | null = null;
  let confirmDelete = false;
  let draft = { slug: "", description: "", body: "", enableNow: true, autoSlug: true };

  function setNote(message: string, tone: "" | "ok" | "error" = "") {
    noteEl.textContent = message;
    noteEl.dataset.tone = tone;
  }

  function paintSummary() {
    const selected = options.getSelected();
    entryChips.replaceChildren();
    if (selected.length === 0) {
      const empty = document.createElement("span");
      empty.className = "skills-entry-empty";
      empty.textContent = "未启用";
      entryChips.append(empty);
      return;
    }
    const maxShow = 2;
    for (const slug of selected.slice(0, maxShow)) {
      const pill = document.createElement("span");
      pill.className = "skills-pill";
      pill.textContent = slug;
      entryChips.append(pill);
    }
    if (selected.length > maxShow) {
      const more = document.createElement("span");
      more.className = "skills-pill skills-pill-more";
      more.textContent = `+${selected.length - maxShow}`;
      entryChips.append(more);
    }
  }

  function toggleEnable(slug: string, checked: boolean) {
    const current = options.getSelected();
    const set = new Set(current);
    if (checked) {
      if (set.size >= MAX_SKILLS) {
        setNote(`最多同时启用 ${MAX_SKILLS} 个 Skill`, "error");
        renderList();
        return;
      }
      set.add(slug);
    } else {
      set.delete(slug);
    }
    options.setSelected([...set]);
    paintSummary();
    renderList();
  }

  function filteredSkills(): SkillInfo[] {
    const selected = new Set(options.getSelected());
    const q = query.trim().toLowerCase();
    return catalog.skills.filter((skill) => {
      if (filter === "enabled" && !selected.has(skill.slug)) return false;
      if (filter === "user" && skill.source !== "user") return false;
      if (filter === "builtin" && skill.source !== "builtin") return false;
      if (!q) return true;
      return (
        skill.slug.toLowerCase().includes(q) ||
        skill.name.toLowerCase().includes(q) ||
        skill.description.toLowerCase().includes(q)
      );
    });
  }

  function renderFilters() {
    filterRow.querySelectorAll<HTMLButtonElement>("button[data-filter]").forEach((btn) => {
      const active = btn.dataset.filter === filter;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function renderList() {
    listEl.replaceChildren();
    const selected = new Set(options.getSelected());
    const items = filteredSkills();
    if (items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "skill-modal-empty";
      empty.textContent = query.trim() ? "没有匹配的 Skill" : "当前筛选下暂无 Skill";
      listEl.append(empty);
      return;
    }
    for (const skill of items) {
      const row = document.createElement("div");
      row.className = "skill-row";
      if (mode === "view" && skill.slug === activeSlug) row.classList.add("is-selected");

      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "skill-row-check";
      check.checked = selected.has(skill.slug);
      check.title = check.checked ? "取消启用该 Skill" : "为当前项目启用该 Skill";
      check.setAttribute("aria-label", `启用 ${skill.slug}`);
      check.addEventListener("click", (e) => e.stopPropagation());
      check.addEventListener("change", () => toggleEnable(skill.slug, check.checked));

      const body = document.createElement("button");
      body.type = "button";
      body.className = "skill-row-main";
      const top = document.createElement("div");
      top.className = "skill-row-top";
      const name = document.createElement("span");
      name.className = "skill-row-name";
      name.textContent = skill.name;
      const badge = document.createElement("span");
      badge.className = `skill-badge ${skill.source === "user" ? "is-user" : "is-builtin"}`;
      badge.textContent = skill.source === "user" ? "自定义" : "内置";
      top.append(name, badge);

      const desc = document.createElement("span");
      desc.className = "skill-row-desc";
      desc.textContent = skill.description;

      body.append(top, desc);
      body.addEventListener("click", () => {
        void selectSkill(skill.slug);
      });

      row.append(check, body);
      listEl.append(row);
    }
  }

  function renderCreateForm() {
    detailEl.replaceChildren();
    confirmDelete = false;

    const head = document.createElement("div");
    head.className = "skill-detail-head";
    const h = document.createElement("h3");
    h.textContent = "新建自定义 Skill";
    head.append(h);

    const form = document.createElement("div");
    form.className = "skill-form";

    const slugLabel = document.createElement("label");
    slugLabel.className = "field";
    slugLabel.innerHTML = `<span>Slug（小写字母、数字、连字符）</span>`;
    const slugInput = document.createElement("input");
    slugInput.type = "text";
    slugInput.id = "skill-create-slug";
    slugInput.className = "mono";
    slugInput.placeholder = "例如：cyberpunk-hud";
    slugInput.value = draft.slug;
    slugInput.addEventListener("input", () => {
      draft.slug = slugInput.value;
      draft.autoSlug = false;
    });
    slugLabel.append(slugInput);

    const descLabel = document.createElement("label");
    descLabel.className = "field";
    descLabel.innerHTML = `<span>一句话简介</span>`;
    const descInput = document.createElement("input");
    descInput.type = "text";
    descInput.id = "skill-create-desc";
    descInput.placeholder = "描述这个 Skill 的风格定位与适用场景";
    descInput.value = draft.description;
    descInput.addEventListener("input", () => {
      draft.description = descInput.value;
      if (draft.autoSlug && !draft.slug) {
        // 仅作辅助提示，不强行覆盖手动输入
      }
    });
    descLabel.append(descInput);

    const bodyLabel = document.createElement("label");
    bodyLabel.className = "field skill-body-field";
    bodyLabel.innerHTML = `<span>Markdown 正文</span>`;
    const bodyArea = document.createElement("textarea");
    bodyArea.id = "skill-create-body";
    bodyArea.className = "skill-editor mono";
    bodyArea.spellcheck = false;
    bodyArea.placeholder = "# 视觉规范\n- 配色与字体...\n- 构图与动效节奏...";
    bodyArea.value = draft.body;
    bodyArea.addEventListener("input", () => {
      draft.body = bodyArea.value;
    });
    bodyLabel.append(bodyArea);

    const enableWrap = document.createElement("label");
    enableWrap.className = "skill-enable-now";
    const enableCheck = document.createElement("input");
    enableCheck.type = "checkbox";
    enableCheck.checked = draft.enableNow;
    enableCheck.addEventListener("change", () => {
      draft.enableNow = enableCheck.checked;
    });
    enableWrap.append(enableCheck, document.createTextNode("保存后立即为当前项目启用"));

    const actions = document.createElement("div");
    actions.className = "skill-detail-actions";
    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.id = "skill-save-new";
    saveBtn.className = "btn btn-primary";
    saveBtn.textContent = "保存 Skill";
    saveBtn.addEventListener("click", () => {
      void submitCreate();
    });
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn btn-ghost";
    cancelBtn.textContent = "取消";
    cancelBtn.addEventListener("click", () => {
      mode = "view";
      renderDetail();
      renderList();
    });
    actions.append(saveBtn, cancelBtn);

    form.append(slugLabel, descLabel, bodyLabel, enableWrap, actions);
    detailEl.append(head, form);
    queueMicrotask(() => slugInput.focus());
  }

  async function submitCreate() {
    const slug = draft.slug.trim().toLowerCase();
    if (!isSkillSlug(slug)) {
      setNote("Slug 只允许小写字母、数字和连字符（如 my-style）", "error");
      return;
    }
    if (!draft.description.trim()) {
      setNote("请填写一句话简介", "error");
      return;
    }
    if (!draft.body.trim()) {
      setNote("请填写 Skill 正文", "error");
      return;
    }
    try {
      setNote("正在保存…");
      const saved = await saveSkill({
        slug,
        description: draft.description.trim(),
        body: draft.body.trim(),
        allowUpdate: false,
      });
      if (draft.enableNow) {
        const cur = new Set(options.getSelected());
        if (cur.size < MAX_SKILLS) {
          cur.add(saved.slug);
          options.setSelected([...cur]);
        }
      }
      mode = "view";
      activeSlug = saved.slug;
      currentDetail = saved;
      await refresh();
      setNote(`已创建自定义 Skill：${saved.slug}`, "ok");
      options.onStatus(`已创建 Skill：${saved.slug}`, "ok");
    } catch (error) {
      setNote(error instanceof Error ? error.message : "保存失败", "error");
    }
  }

  function renderDetail() {
    if (mode === "create") {
      renderCreateForm();
      return;
    }
    detailEl.replaceChildren();
    if (!currentDetail) {
      const empty = document.createElement("p");
      empty.className = "skill-modal-empty";
      empty.textContent = "在左侧选择一个 Skill 查看详情，或点击「新建 Skill」创建自定义模板。";
      detailEl.append(empty);
      return;
    }

    const detail = currentDetail;
    const isEditable = detail.editable === true || detail.source === "user";

    const head = document.createElement("div");
    head.className = "skill-detail-head";
    const titleWrap = document.createElement("div");
    titleWrap.className = "skill-detail-title";
    const h = document.createElement("h3");
    h.textContent = detail.name;
    const badge = document.createElement("span");
    badge.className = `skill-badge ${isEditable ? "is-user" : "is-builtin"}`;
    badge.textContent = isEditable ? "自定义" : "内置预设（只读）";
    titleWrap.append(h, badge);
    head.append(titleWrap);

    if (!isEditable) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.id = "skill-copy-custom";
      copyBtn.className = "btn btn-primary";
      copyBtn.textContent = "复制为自定义";
      copyBtn.addEventListener("click", () => {
        const existing = new Set(catalog.skills.map((s) => s.slug));
        let candidate = suggestSkillSlug(`${detail.slug}-custom`);
        let n = 2;
        while (existing.has(candidate)) {
          candidate = suggestSkillSlug(`${detail.slug}-custom-${n++}`);
        }
        draft = {
          slug: candidate,
          description: detail.description,
          body: detail.body,
          enableNow: true,
          autoSlug: false,
        };
        mode = "create";
        setNote("已载入内置预设内容，可修改后保存为自定义副本");
        renderDetail();
        renderList();
      });
      head.append(copyBtn);

      const desc = document.createElement("p");
      desc.className = "skill-readonly-desc";
      desc.textContent = detail.description;

      const pre = document.createElement("pre");
      pre.className = "skill-readonly-body mono";
      pre.textContent = detail.body;

      detailEl.append(head, desc, pre);
      return;
    }

    // 自定义 Skill：在线编辑 + 保存 + 二次确认删除
    const form = document.createElement("div");
    form.className = "skill-form";

    const descLabel = document.createElement("label");
    descLabel.className = "field";
    descLabel.innerHTML = `<span>一句话简介</span>`;
    const descInput = document.createElement("input");
    descInput.type = "text";
    descInput.id = "skill-edit-desc";
    descInput.value = detail.description;
    descLabel.append(descInput);

    const bodyLabel = document.createElement("label");
    bodyLabel.className = "field skill-body-field";
    bodyLabel.innerHTML = `<span>Markdown 正文</span>`;
    const bodyArea = document.createElement("textarea");
    bodyArea.id = "skill-edit-body";
    bodyArea.className = "skill-editor mono";
    bodyArea.spellcheck = false;
    bodyArea.value = detail.body;
    bodyLabel.append(bodyArea);

    const actions = document.createElement("div");
    actions.className = "skill-detail-actions";

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.id = "skill-save-edit";
    saveBtn.className = "btn btn-primary";
    saveBtn.textContent = "保存修改";
    saveBtn.addEventListener("click", async () => {
      try {
        setNote("正在保存…");
        const updated = await saveSkill({
          slug: detail.slug,
          description: descInput.value.trim(),
          body: bodyArea.value.trim(),
          allowUpdate: true,
        });
        currentDetail = updated;
        await refresh();
        setNote(`已保存修改：${updated.slug}`, "ok");
        options.onStatus(`已更新 Skill：${updated.slug}`, "ok");
      } catch (error) {
        setNote(error instanceof Error ? error.message : "保存失败", "error");
      }
    });

    const spacer = document.createElement("span");
    spacer.className = "spacer";

    if (!confirmDelete) {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.id = "skill-delete-btn";
      delBtn.className = "btn btn-ghost skill-danger-btn";
      delBtn.textContent = "删除";
      delBtn.addEventListener("click", () => {
        confirmDelete = true;
        renderDetail();
      });
      actions.append(saveBtn, spacer, delBtn);
    } else {
      const confirmBtn = document.createElement("button");
      confirmBtn.type = "button";
      confirmBtn.id = "skill-delete-confirm";
      confirmBtn.className = "btn btn-danger";
      confirmBtn.textContent = "确认删除";
      confirmBtn.addEventListener("click", async () => {
        try {
          await deleteSkill(detail.slug);
          const nextSelected = options.getSelected().filter((s) => s !== detail.slug);
          options.setSelected(nextSelected);
          activeSlug = "";
          currentDetail = null;
          confirmDelete = false;
          await refresh();
          setNote(`已删除 Skill：${detail.slug}`, "ok");
          options.onStatus(`已删除 Skill：${detail.slug}`, "ok");
        } catch (error) {
          setNote(error instanceof Error ? error.message : "删除失败", "error");
        }
      });
      const cancelDel = document.createElement("button");
      cancelDel.type = "button";
      cancelDel.className = "btn btn-ghost";
      cancelDel.textContent = "取消";
      cancelDel.addEventListener("click", () => {
        confirmDelete = false;
        renderDetail();
      });
      actions.append(saveBtn, spacer, cancelDel, confirmBtn);
    }

    form.append(descLabel, bodyLabel, actions);
    detailEl.append(head, form);
  }

  async function selectSkill(slug: string) {
    mode = "view";
    activeSlug = slug;
    confirmDelete = false;
    setNote("");
    renderList();
    try {
      currentDetail = await readSkillDetail(slug);
      renderDetail();
    } catch (error) {
      currentDetail = null;
      setNote(error instanceof Error ? error.message : "无法读取 Skill", "error");
      renderDetail();
    }
  }

  async function refresh() {
    try {
      catalog = await fetchSkills();
      const valid = new Set(catalog.skills.map((s) => s.slug));
      const kept = options.getSelected().filter((s) => valid.has(s));
      if (kept.length !== options.getSelected().length) options.setSelected(kept);
      paintSummary();
      options.onCatalogChange?.(catalog);
      if (mode === "view") {
        if (!activeSlug || !valid.has(activeSlug)) {
          activeSlug = catalog.skills[0]?.slug ?? "";
        }
        if (activeSlug) {
          currentDetail = await readSkillDetail(activeSlug).catch(() => null);
        } else {
          currentDetail = null;
        }
      }
      renderFilters();
      renderList();
      renderDetail();
    } catch (error) {
      setNote(error instanceof Error ? error.message : "无法读取风格列表", "error");
    }
  }

  function open() {
    setNote("");
    layer.hidden = false;
    void refresh();
    queueMicrotask(() => searchInput.focus());
  }

  function close() {
    if (layer.hidden) return;
    layer.hidden = true;
    confirmDelete = false;
  }

  // 事件绑定
  entryBar.addEventListener("click", () => open());
  openBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    open();
  });
  closeBtn.addEventListener("click", () => close());
  layer.addEventListener("click", (e) => {
    if (e.target === layer) close();
  });
  dialog.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  });
  searchInput.addEventListener("input", () => {
    query = searchInput.value;
    renderList();
  });
  filterRow.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("button[data-filter]");
    if (!btn) return;
    filter = (btn.dataset.filter as FilterMode) || "all";
    renderFilters();
    renderList();
  });
  newBtn.addEventListener("click", () => {
    draft = { slug: "", description: "", body: "", enableNow: true, autoSlug: true };
    mode = "create";
    setNote("");
    renderList();
    renderDetail();
  });
  importBtn.addEventListener("click", () => {
    importFile.value = "";
    importFile.click();
  });
  importFile.addEventListener("change", async () => {
    const file = importFile.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = parseImportedMarkdown(text, file.name);
      const existing = new Set(catalog.skills.map((s) => s.slug));
      let slug = parsed.slug;
      let note = `已从 ${file.name} 导入，请确认信息后点击「保存 Skill」`;
      if (existing.has(slug)) {
        let n = 2;
        while (existing.has(`${slug}-${n}`)) n += 1;
        slug = `${slug}-${n}`;
        note = `原 slug「${parsed.slug}」已存在，已自动建议为「${slug}」，可自行修改后保存`;
      }
      draft = { slug, description: parsed.description, body: parsed.body, enableNow: true, autoSlug: false };
      mode = "create";
      setNote(note, "ok");
      renderList();
      renderDetail();
    } catch {
      setNote("读取 .md 文件失败", "error");
    }
  });

  paintSummary();
  return { open, close, isOpen: () => !layer.hidden, refresh, paintSummary };
}
