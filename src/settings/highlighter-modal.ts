// 方案（自定义样式）的新增 / 编辑模态框。
//
// 原先是设置页里常驻的内联表单，现改为按需弹出：工具栏「添加方案」新建（落进当前
// 分组），列表行的「编辑」按钮回填既有方案。表单结构与样式整体复用设置页的
// .glimpse-settings 规则（在 contentEl 上挂同类名），模态框专属的修正只有
// styles.css 里 .modal-glimpse-define 一段（Pickr 触发按钮的零边距外观等）。
import {
  App,
  ButtonComponent,
  Modal,
  Notice,
  Setting,
  TextComponent,
  ToggleComponent,
} from "obsidian";
import GlimpsePlugin from "../main";
import { createColorPicker } from "./color-picker";
import { createCssEditor, CssEditorHandle } from "./css-editor";
import { createTagPillEditor, TagPillEditor } from "./tag-pill-editor";
import { SettingTab } from "./ui";

/** 自定义 CSS 输入框的默认示例 —— 仅作空内容时的占位提示，不会写进配置 */
const CUSTOM_CSS_EXAMPLE = [
  "示例：",
  ".input-your-highlighter-name {",
  "font-family: 'Segoe UI', 'Source Han Serif SC VF';",
  "font-weight: 550;",
  "}",
].join("\n");

export interface HighlighterModalOptions {
  /** 编辑既有方案时的名称；缺省 = 新增 */
  editName?: string;
  /** 新增方案落入的分组（「默认」记为 undefined） */
  group?: string;
}

export class HighlighterModal extends Modal {
  private readonly plugin: GlimpsePlugin;
  private readonly tab: SettingTab;
  private readonly options: HighlighterModalOptions;

  private classInput!: TextComponent;
  private colorPicker!: ReturnType<typeof createColorPicker>;
  private descInput!: TextComponent;
  private queryInput!: TextComponent;
  private queryTypeInput!: ToggleComponent;
  private tagEditor!: TagPillEditor;
  private marks: { [key: string]: { container: HTMLDivElement; toggle: ToggleComponent } } = {};
  private cssEditor!: CssEditorHandle;

  constructor(app: App, plugin: GlimpsePlugin, tab: SettingTab, options: HighlighterModalOptions = {}) {
    super(app);
    this.plugin = plugin;
    this.tab = tab;
    this.options = options;
  }

  onOpen() {
    const { contentEl, options } = this;
    const config = this.plugin.settings.staticHighlighter;
    const existing = options.editName ? config.queries[options.editName] : undefined;

    this.modalEl.addClass("modal-glimpse-define");
    // 表单样式都在 .glimpse-settings 作用域下，挂同类名直接复用
    contentEl.addClass("glimpse-settings");
    this.titleEl.setText(existing ? `编辑方案：${options.editName}` : "添加方案");

    const defineQueryUI = new Setting(contentEl);
    defineQueryUI
      .setName("自定义样式设置")
      .setClass("highlighter-definition")
      .setDesc("样式名仅支持英文字符");

    this.classInput = new TextComponent(defineQueryUI.controlEl);
    this.classInput.setPlaceholder("英文高亮器名称");
    this.classInput.inputEl.ariaLabel = "高亮器名称";
    this.classInput.inputEl.addClass("highlighter-name");
    // 编辑回填：高亮器名称（保存以这个字段为准，漏填会覆盖成空名或写成另一条）
    this.classInput.inputEl.value = existing?.class ?? options.editName ?? "";

    const colorWrapper = defineQueryUI.controlEl.createDiv("color-wrapper");
    // 背景色默认不预设：未选色时 color 落空串，静态高亮器会跳过背景色（static.ts buildStyles）
    this.colorPicker = createColorPicker({
      container: colorWrapper,
      withAlpha: true,
      label: "背景颜色",
      initial: existing?.color ?? null,
      onChange: hexa => {
        // Pickr 在未指定透明度时给出 6 位十六进制，补上 A6 作为默认不透明度
        const color = hexa.length === 6 ? `${hexa}A6` : hexa;
        this.classInput.inputEl.setCssProps({ "--picker-bg": color, color: "var(--text-normal)" });
      },
      onClear: () => {
        this.classInput.inputEl.setCssProps({ "--picker-bg": null, color: null });
      },
    });
    if (existing?.color) {
      // 编辑回填：初始色同步到名称框的底色提示（setColor 是静默的，不触发 onChange）
      this.classInput.inputEl.setCssProps({ "--picker-bg": existing.color, color: "var(--text-normal)" });
    }

    // 操作按钮紧跟「名称 + 色板」同一行：清空当前编辑 / 从剪贴板导入；保存放底部按钮行
    const actionWrapper = defineQueryUI.controlEl.createDiv("action-wrapper");

    new ButtonComponent(actionWrapper)
      .setClass("action-button")
      .setClass("action-button-reset")
      .setIcon("refresh-ccw")
      .setTooltip("清空当前编辑")
      .onClick(() => this.resetForm());

    new ButtonComponent(actionWrapper)
      .setClass("action-button")
      .setClass("mod-cta")
      .setIcon("clipboard-copy")
      .setTooltip("从剪贴板导入")
      .onClick(async () => {
        try {
          const text = await navigator.clipboard.readText();
          const data = JSON.parse(text);
          const entry = Object.entries(data?.queries || {})[0];
          if (!entry) { new Notice("剪贴板数据格式无效"); return; }
          const [name, opts] = entry as [string, { [key: string]: unknown }];
          this.classInput.inputEl.value = name;
          this.colorPicker.setColor((opts.color as string) || null); // 无颜色时清空，别让默认色残留
          this.queryInput.inputEl.value = (opts.query as string) || "";
          this.descInput.inputEl.value = (opts.desc as string) || "";
          this.tagEditor.setValue((opts.tags as string) || "");
          this.queryTypeInput.setValue(!!opts.regex);
          this.syncRegexUI(!!opts.regex); // setValue 不保证触发 onChange，显式同步一次
          Object.entries(this.marks).forEach(([key, m]) => {
            m.toggle.setValue(Array.isArray(opts.mark) && opts.mark.includes(key));
          });
          this.cssEditor.setValue((opts.css as string) ?? "");
          new Notice(`已导入: ${name}`);
        } catch (e) {
          new Notice("剪贴板读取或解析失败");
        }
      });

    // 描述：备注该表达式匹配什么内容，仅用于设置页展示。另起一行排在名称之后
    const descWrapper = defineQueryUI.controlEl.createDiv("desc-wrapper");
    this.descInput = new TextComponent(descWrapper);
    this.descInput.setPlaceholder("描述（备注该表达式匹配的内容）");
    this.descInput.inputEl.ariaLabel = "描述";
    this.descInput.inputEl.addClass("glimpse-settings-desc");

    const queryWrapper = defineQueryUI.controlEl.createDiv("query-wrapper");
    this.queryInput = new TextComponent(queryWrapper);
    this.queryInput.setPlaceholder("搜索词");
    this.queryInput.inputEl.addClass("glimpse-settings-query");

    this.queryTypeInput = new ToggleComponent(queryWrapper);
    this.queryTypeInput.toggleEl.addClass("glimpse-settings-regex");
    this.queryTypeInput.toggleEl.ariaLabel = "启用正则";

    // 文档标签约束：留空不约束；填入后仅对 frontmatter tags 含该标签的文档生效
    // 胶囊编辑器：候选按全库使用频率排序，回车/逗号成胶囊，× 删除（交互参考 style tuner 属性页 tags）
    const tagsWrapper = defineQueryUI.controlEl.createDiv("tags-wrapper");
    this.tagEditor = createTagPillEditor({
      container: tagsWrapper,
      plugin: this.plugin,
      placeholder: "文档标签约束（留空不约束，回车添加）",
    });
    this.tagEditor.setValue(existing?.tags ?? "");

    // mark toggles: match, line, start, end, group
    const marksWrapper = defineQueryUI.controlEl.createDiv({ cls: "mark-wrapper" });
    const toggleLabels: Record<string, string> = { match: "匹配", line: "父行", start: "开始", end: "结束", group: "捕获组" };
    Object.entries(toggleLabels).forEach(([key, label]) => {
      const item = marksWrapper.createDiv();
      item.createSpan({ text: label });
      const toggle = new ToggleComponent(item);
      toggle.setValue(existing?.mark?.includes(key) ?? key === "match");
      this.marks[key] = { container: item, toggle };
    });

    this.queryTypeInput.onChange(regex => this.syncRegexUI(regex));
    // 编辑回填：正则开关本体也要归位 —— 只调 syncRegexUI 的话开关仍停在默认关，
    // 直接保存会把 regex 方案静默降级成普通文本匹配
    this.queryTypeInput.setValue(!!existing?.regex);
    this.syncRegexUI(!!existing?.regex); // setValue 不保证触发 onChange，显式同步一次

    const customCSSWrapper = defineQueryUI.controlEl.createDiv("custom-css-wrapper");
    customCSSWrapper.createSpan("setting-item-name").setText("自定义 CSS");
    this.cssEditor = createCssEditor({
      container: customCSSWrapper,
      value: existing?.css ?? "",
      placeholder: CUSTOM_CSS_EXAMPLE,
    });

    this.descInput.inputEl.value = existing?.desc ?? "";
    this.queryInput.inputEl.value = existing?.query ?? "";

    // 底部按钮行：取消 / 保存（保存成功后关闭模态框并刷新列表）
    new Setting(contentEl)
      .addButton(b => b.setButtonText("取消").onClick(() => this.close()))
      .addButton(b => b.setButtonText("保存").setClass("mod-cta").onClick(() => void this.save()));
  }

  /** 正则开关联动：切换占位符文案与「捕获组」开关的显隐 */
  private syncRegexUI(regex: boolean) {
    this.queryInput.setPlaceholder(regex ? "搜索表达式" : "搜索词");
    const groupToggle = this.marks["group"]?.container;
    if (groupToggle) groupToggle.setCssProps({ visibility: regex ? "" : "hidden" });
  }

  /** 放弃当前编辑，把表单恢复为初始状态 */
  private resetForm() {
    this.classInput.inputEl.value = "";
    this.classInput.inputEl.setCssProps({ "--picker-bg": null, color: null });
    this.colorPicker.setColor(null);
    this.descInput.inputEl.value = "";
    this.tagEditor.setValue("");
    this.queryInput.inputEl.value = "";
    this.queryTypeInput.setValue(false);
    this.syncRegexUI(false);
    Object.entries(this.marks).forEach(([key, m]) => m.toggle.setValue(key === "match"));
    this.cssEditor.setValue("");
  }

  private async save() {
    const config = this.plugin.settings.staticHighlighter;
    const className = this.classInput.inputEl.value.replace(/ /g, "-");
    if (!className) {
      new Notice("缺少高亮器名称");
      return;
    }
    if (!/^-?[_a-zA-Z]+[_a-zA-Z0-9-]*$/.test(className)) {
      new Notice("样式名仅支持英文字符");
      return;
    }

    const editName = this.options.editName;
    // 编辑态重命名：新名字不能与其它方案撞车（同名覆盖会悄悄吞掉别人的配置）
    if (editName && className !== editName && config.queries[className]) {
      new Notice("方案名已存在");
      return;
    }

    const enabledMarks = Object.entries(this.marks)
      .filter(([, m]) => m.toggle.getValue())
      .map(([k]) => k);

    const entry = {
      class: className,
      color: this.colorPicker.getColor() ?? "",
      regex: this.queryTypeInput.getValue(),
      query: this.queryInput.inputEl.value,
      mark: enabledMarks,
      css: this.cssEditor.getValue(),
      group: editName ? undefined : this.options.group === "默认" ? undefined : this.options.group,
      desc: this.descInput.inputEl.value.trim() || undefined,
      tags: this.tagEditor.getValue() || undefined,
    };

    if (editName) {
      // 保留原分组（即使当前正浏览别的分组也不串组），重命名时迁移 queryOrder 里的位置
      entry.group = config.queries[editName]?.group;
      if (className !== editName) {
        delete config.queries[editName];
        const idx = config.queryOrder.indexOf(editName);
        if (idx >= 0) config.queryOrder[idx] = className;
      }
    } else if (!config.queryOrder.includes(className)) {
      config.queryOrder.push(className);
    }
    config.queries[className] = entry;

    await this.plugin.saveSettings();
    this.plugin.updateStaticHighlighter();
    this.plugin.updateCustomCSS();
    this.plugin.updateStyles();
    this.tab.display();
    this.close();
  }

  onClose() {
    // 色板与 CSS 编辑器持有挂载在 contentEl 里的实例与监听，先销毁再清 DOM
    this.colorPicker.destroy();
    this.cssEditor.destroy();
    this.contentEl.empty();
  }
}
