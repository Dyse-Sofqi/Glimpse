import {
  ButtonComponent,
  Modal,
  Notice,
  setIcon,
  Setting,
  TextComponent,
  ToggleComponent,
} from "obsidian";
import Sortable from "sortablejs";
import GlimpsePlugin from "../../main";
import { ExportModal } from "../export";
import { HighlighterModal } from "../highlighter-modal";
import { ImportModal } from "../import";
import { SettingTab } from "../ui";

/** 把 CSS 声明体（形如 "a: b; c: d"）解析成属性表，交给 setCssProps 应用。
    只处理单层声明：值里含分号（如 data: URI）不支持，末尾的 !important 会被忽略 —— 预览色块够用。 */
function parseCssDeclarations(cssText: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const declaration of cssText.split(";")) {
    const separator = declaration.indexOf(":");
    if (separator < 0) continue;
    const name = declaration.slice(0, separator).trim();
    const value = declaration.slice(separator + 1).replace(/!important\s*$/i, "").trim();
    if (name && value) props[name] = value;
  }
  return props;
}

export function render(containerEl: HTMLElement, plugin: GlimpsePlugin, tab: SettingTab) {
  const config = plugin.settings.staticHighlighter;

  // toolbar: 全部启用/禁止、一键导入、一键导出、添加方案
  const toolbarEl = containerEl.createDiv({ cls: "glimpse-toolbar" });

  const allMatchOn = config.queryOrder.every(h => config.queries[h]?.mark?.includes("match") ?? true);
  new ButtonComponent(toolbarEl).setClass("action-button").setButtonText(allMatchOn ? "全部禁止" : "全部启用").onClick(async () => {
    const newVal = !allMatchOn;
    config.queryOrder.forEach(h => {
      const q = config.queries[h];
      if (newVal) {
        q.mark = [...(q.mark || []), "match"];
      } else {
        q.mark = q.mark?.filter((m: string) => m !== "match") || [];
      }
    });
    await plugin.saveSettings();
    plugin.updateStaticHighlighter();
    plugin.updateStyles();
    tab.display();
  });

  new ButtonComponent(toolbarEl).setClass("action-button").setButtonText("一键导入").onClick(() => {
    new ImportModal(plugin.app, plugin).open();
  });

  new ButtonComponent(toolbarEl).setClass("action-button").setButtonText("一键导出").onClick(() => {
    new ExportModal(plugin.app, plugin, "全部", {
      queries: config.queries,
      groups: config.groups,
    }).open();
  });

  // 添加方案：弹出模态框新建，保存后落入当前分组（highlighter-modal.ts）
  new ButtonComponent(toolbarEl).setClass("action-button").setButtonText("添加方案").onClick(() => {
    new HighlighterModal(plugin.app, plugin, tab, { group: tab.activeGroup }).open();
  });

  // group tabs
  const groupTabEl = containerEl.createDiv({ cls: "glimpse-group-tabs" });
  const tabBarEl = groupTabEl.createDiv({ cls: "glimpse-group-tab-bar" });
  const allGroups = ["默认", ...(config.groups || [])];
  allGroups.forEach(g => {
    const tabEl = tabBarEl.createEl("span", { cls: "glimpse-group-tab", text: g });
    if (g === tab.activeGroup) tabEl.addClass("active");
    tabEl.addEventListener("click", () => {
      tab.activeGroup = g;
      tab.display();
    });
    // drop target for dragged highlighters
    tabEl.addEventListener("dragover", e => {
      if (!tab._dragItemId) return;
      e.preventDefault();
      tabEl.addClass("drag-hover");
    });
    tabEl.addEventListener("dragleave", () => {
      tabEl.removeClass("drag-hover");
    });
    tabEl.addEventListener("drop", e => {
      e.preventDefault();
      tabEl.removeClass("drag-hover");
      if (!tab._dragItemId || g === tab.activeGroup) return;
      const draggedId = tab._dragItemId;
      tab._dragItemId = undefined;
      if (!config.queries[draggedId]) return;
      config.queries[draggedId].group = g === "默认" ? undefined : g;
      tab.activeGroup = g;
      plugin.saveSettings();
      tab.display();
    });
  });

  // 分组拖动排序：默认分组固定首位不可拖；onMove 禁止相邻默认插入（默认恒在首位）
  Sortable.create(tabBarEl, {
    animation: 150,
    ghostClass: "glimpse-group-tab-ghost",
    dragoverBubble: true,
    filter: ".glimpse-group-tab:first-child", // 默认分组不可拖动
    onMove: evt =>
      evt.related && (evt.related as HTMLElement).textContent === "默认" ? false : undefined,
    onEnd: () => {
      const order = Array.from(tabBarEl.children)
        .map(el => (el as HTMLElement).textContent || "")
        .filter(g => g !== "默认");
      if (JSON.stringify(order) === JSON.stringify(config.groups)) return;
      config.groups = order;
      plugin.saveSettings();
    },
  });

  // group action buttons: add, delete, rename
  const groupActionsEl = groupTabEl.createDiv({ cls: "glimpse-group-actions" });

  const addGroupBtn = new ButtonComponent(groupActionsEl);
  addGroupBtn.setIcon("plus").setClass("clickable-icon").setTooltip("新建分组").onClick(() => {
    const modal = new Modal(plugin.app);
    modal.titleEl.setText("新建分组");
    const input = new TextComponent(modal.contentEl);
    input.inputEl.addClass("glimpse-modal-input");
    input.setPlaceholder("输入分组名称");
    input.inputEl.focus();
    new Setting(modal.contentEl)
      .addButton(b => b.setButtonText("取消").onClick(() => { modal.close(); }))
      .addButton(b => b.setButtonText("确认").setClass("mod-cta").onClick(() => {
        const name = input.getValue().trim();
        if (!name) { new Notice("分组名不能为空"); return; }
        if (["默认", ...(config.groups || [])].includes(name)) { new Notice("分组名已存在"); return; }
        if (!config.groups) config.groups = [];
        config.groups.push(name);
        tab.activeGroup = name;
        plugin.saveSettings();
        tab.display();
        modal.close();
      }));
    modal.open();
  });

  // rename group button
  const renameGroupBtn = new ButtonComponent(groupActionsEl);
  renameGroupBtn.setIcon("folder-pen").setClass("clickable-icon").setTooltip("重命名分组").onClick(() => {
    if (tab.activeGroup === "默认") return;
    const modal = new Modal(plugin.app);
    modal.titleEl.setText(`重命名分组"${tab.activeGroup}"`);
    const input = new TextComponent(modal.contentEl);
    input.inputEl.addClass("glimpse-modal-input");
    input.setValue(tab.activeGroup);
    input.inputEl.focus();
    input.inputEl.select();
    new Setting(modal.contentEl)
      .addButton(b => b.setButtonText("取消").onClick(() => { modal.close(); }))
      .addButton(b => b.setButtonText("确认").setClass("mod-cta").onClick(() => {
        const newName = input.getValue().trim();
        if (!newName || newName === tab.activeGroup) { modal.close(); return; }
        if (["默认", ...(config.groups || [])].includes(newName)) {
          new Notice("分组名已存在");
          return;
        }
        // update group name on all highlighters in this group
        config.queryOrder.forEach(h => {
          if (config.queries[h]?.group === tab.activeGroup) config.queries[h].group = newName;
        });
        const idx = config.groups?.indexOf(tab.activeGroup);
        if (idx !== undefined && idx > -1) config.groups![idx] = newName;
        tab.activeGroup = newName;
        plugin.saveSettings();
        tab.display();
        modal.close();
      }));
    modal.open();
  });

  // delete group button
  const delGroupBtn = new ButtonComponent(groupActionsEl);
  delGroupBtn.setIcon("delete").setClass("clickable-icon").setTooltip("删除分组").onClick(async () => {
    if (tab.activeGroup === "默认") return;
    const groupHighlighters = config.queryOrder.filter(h => config.queries[h]?.group === tab.activeGroup);
    if (groupHighlighters.length > 0) {
      const confirmed = await new Promise<boolean>(resolve => {
        const confirmModal = new Modal(plugin.app);
        confirmModal.contentEl.createEl("p", { text: `确定删除分组"${tab.activeGroup}"？该组包含 ${groupHighlighters.length} 个高亮器。` });
        new Setting(confirmModal.contentEl)
          .addButton(b => b.setButtonText("取消").onClick(() => { confirmModal.close(); resolve(false); }))
          .addButton(b => b.setButtonText("删除").setClass("mod-warning").onClick(() => { confirmModal.close(); resolve(true); }));
        confirmModal.open();
      });
      if (!confirmed) return;
    }
    const idx = config.groups?.indexOf(tab.activeGroup);
    if (idx !== undefined && idx > -1) config.groups?.splice(idx, 1);
    tab.activeGroup = "默认";
    await plugin.saveSettings();
    tab.display();
  });

  const highlightersContainer = containerEl.createEl("div", { cls: "highlighter-container" });

  const filteredOrder = config.queryOrder.filter(h => {
    const q = config.queries[h];
    if (tab.activeGroup === "默认") return !q.group || q.group === "默认";
    return q.group === tab.activeGroup;
  });
  filteredOrder.forEach((highlighter: string) => {
    const { query, regex, mark } = config.queries[highlighter];
    const color = config.queries[highlighter].color;
    const note = config.queries[highlighter].desc?.trim();
    const settingItem = highlightersContainer.createEl("div");
    settingItem.id = "dh-" + highlighter;
    settingItem.draggable = true;
    settingItem.addEventListener("dragstart", () => { tab._dragItemId = highlighter; });
    settingItem.addEventListener("dragend", () => { tab._dragItemId = undefined; });

    const setting = new Setting(settingItem)
      .setClass("highlighter-details")
      .setName(highlighter)
      .setDesc((regex ? "搜索表达式: " : "搜索词: ") + query);
    // 描述另起一行，排在表达式下方
    if (note) setting.descEl.createDiv({ cls: "glimpse-highlighter-note", text: note });
    // 标签约束也另起一行展示，让适用范围一眼可见
    const tagsNote = config.queries[highlighter].tags?.trim();
    if (tagsNote) {
      setting.descEl.createDiv({ cls: "glimpse-highlighter-note", text: `文档标签: ${tagsNote}` });
    }

    // drag handle
    const dragIcon = setting.settingEl.createEl("span");
    dragIcon.addClass("glimpse-setting-icon-drag");
    setIcon(dragIcon, "grip-vertical");
    dragIcon.ariaLabel = "拖动排序";
    setting.settingEl.prepend(dragIcon);

    // color preview — between drag icon and nameEl
    const colorIcon = setting.settingEl.createEl("span");
    colorIcon.addClass("highlighter-style-preview");
    colorIcon.textContent = "预览";
    // 预览样式 = 底色 + 该高亮器自定义 CSS 的声明体（不含选择器）
    const previewProps: Record<string, string> = { width: "auto" };
    if (color) previewProps["background-color"] = color;
    const customCss = config.queries[highlighter].css;
    if (customCss) {
      const blockMatch = customCss.match(/\{([^}]+)\}/);
      Object.assign(previewProps, parseCssDeclarations(blockMatch ? blockMatch[1] : customCss));
    }
    if (Object.keys(previewProps).length > 1) colorIcon.setCssProps(previewProps);
    setting.settingEl.insertBefore(colorIcon, dragIcon.nextSibling);

    setting
      .addButton(button => {
        button
          .setClass("clickable-icon")
          .setClass("action-button-edit")
          .setIcon("pencil")
          .setTooltip("编辑")
          .onClick(() => {
            // 编辑走同一个模态框（回填既有方案；保存时保留原分组，重命名会迁移位置）
            new HighlighterModal(plugin.app, plugin, tab, { editName: highlighter }).open();
          });
      })
      .addButton(button => {
        button
          .setClass("clickable-icon")
          .setIcon("clipboard-paste")
          .setTooltip("导出")
          .onClick(() => {
            const data = { queries: { [highlighter]: config.queries[highlighter] }, groups: [] };
            new ExportModal(plugin.app, plugin, highlighter, data).open();
          });
      })
      .addButton(button => {
        button
          .setClass("clickable-icon")
          .setClass("action-button-delete")
          .setIcon("trash")
          .setTooltip("删除")
          .onClick(async () => {
            new Notice(`${highlighter} 高亮已删除`);
            delete config.queries[highlighter];
            config.queryOrder.remove(highlighter);
            await plugin.saveSettings();
            plugin.updateStyles();
            plugin.updateStaticHighlighter();
            highlightersContainer.querySelector(`#dh-${highlighter}`)!.detach();
          });
      });

    // match toggle after delete button
    const matchWrapper = setting.controlEl.createDiv({ cls: "match-toggle-wrapper" });
    new ToggleComponent(matchWrapper)
      .setValue(mark?.includes("match") ?? true)
      .onChange(async val => {
        const options = config.queries[highlighter];
        if (val) {
          options.mark = [...(options.mark || []), "match"];
        } else {
          options.mark = options.mark?.filter((m: string) => m !== "match") || [];
        }
        setting.settingEl.toggleClass("match-disabled", !val);
        await plugin.saveSettings();
        plugin.updateStaticHighlighter();
        plugin.updateStyles();
      });
    if (!(mark?.includes("match") ?? true)) setting.settingEl.addClass("match-disabled");
  });
  const sortableEl = Sortable.create(highlightersContainer, {
    animation: 500,
    ghostClass: "glimpse-sortable-ghost",
    chosenClass: "glimpse-sortable-chosen",
    dragClass: "glimpse-sortable-drag",
    handle: ".glimpse-setting-icon-drag",
    dragoverBubble: true,
    fallbackClass: "glimpse-sortable-fallback",
    easing: "cubic-bezier(1, 0, 0, 1)",
    onSort: async command => {
      const items = highlightersContainer.querySelectorAll('[id^="dh-"]');
      const domOrder = Array.from(items).map(el => el.id.replace("dh-", ""));
      const nonFiltered = config.queryOrder.filter(h => !domOrder.includes(h));
      config.queryOrder = [...domOrder, ...nonFiltered];
      plugin.settings.staticHighlighter.queryOrder = config.queryOrder;
      await plugin.saveSettings();
    },
  });
}
