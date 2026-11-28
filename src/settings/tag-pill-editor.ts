import GlimpsePlugin from "../main";
import { setIcon } from "obsidian";

/**
 * 文档标签约束的胶囊标签编辑器。
 *
 * 交互与样式参考 style tuner「属性」标签页里的 tags 行（它复刻的是 Obsidian 原生
 * 多值属性面板）：胶囊带 lucide-x 删除符号，回车 / 逗号把输入收成胶囊，输入框为空
 * 时按退格先选中最后一枚、再按一次才删除；候选弹层列出全库 frontmatter tags 的
 * 使用频率并随输入过滤。
 *
 * 回车只确认输入框里的原文，不会自动替用户收下某条候选 —— 候选只是下拉适配，
 * 应用候选必须由用户鼠标点击选择（比如输入「术数」回车得到「术数」，想要
 * 「文化/古籍/术数」就去弹层里点它）。
 *
 * 候选弹层没有用 `AbstractInputSuggest`：它的 Enter 处理会和我们自己的「回车收胶囊」
 * 在同一个输入框上各触发一次（双重监听不可靠），而且 0.14.8 的 typings 里没有它。
 * 自己画弹层可以用原生 suggestion 配色变量拿到一样的外观，交互全在本组件内闭环。
 */

export interface TagPillEditorOptions {
  container: HTMLElement;
  plugin: GlimpsePlugin;
  /** 输入框占位文案（仅在还没有胶囊时显示） */
  placeholder: string;
}

export interface TagPillEditor {
  /** 当前约束串（逗号连接），提交 pending 输入后返回 */
  getValue(): string;
  /** 用约束串整体替换胶囊（逗号分隔）；传空串清空 */
  setValue(value: string): void;
}

/** 单个标签的使用次数（按出现的文件数计，同一文件内同名只算一次） */
interface TagFrequency {
  name: string;
  count: number;
}

/** 候选下拉最多列多少条；再多靠输入过滤 */
const MAX_SUGGESTIONS = 50;

/** 全库 frontmatter tags 的使用频率表。约束匹配只认 tags 属性（static.ts 同款规则），
    所以候选也只从 frontmatter 收集 —— 只在正文 #tag 里出现的标签给出来反而会误导。 */
function collectVaultTagFrequencies(plugin: GlimpsePlugin): TagFrequency[] {
  const counts = new Map<string, TagFrequency>();
  for (const file of plugin.app.vault.getMarkdownFiles()) {
    const cache = plugin.app.metadataCache.getFileCache(file);
    const raw = cache?.frontmatter?.tags;
    if (raw === undefined || raw === null) continue;
    // 与匹配器一致：数组原样、标量按逗号拆（tags: a, b 在 YAML 里是单个字符串）
    const items = Array.isArray(raw) ? raw : [raw];
    const seen = new Set<string>();
    for (const item of items) {
      for (const piece of String(item).split(",")) {
        const name = piece.trim().replace(/^#+/, "");
        if (!name) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = counts.get(key);
        if (entry) entry.count++;
        else counts.set(key, { name, count: 1 });
      }
    }
  }
  // 频率降序，同频按名称升序保持稳定
  return [...counts.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/** 展示名归一：去空白与 # 前缀；匹配/去重按小写 */
function normalizeTagName(raw: string): string {
  return raw.trim().replace(/^#+/, "");
}

export function createTagPillEditor(options: TagPillEditorOptions): TagPillEditor {
  const { plugin } = options;

  const wrapper = options.container.createDiv("glimpse-tags-editor");
  const pillsEl = wrapper.createDiv("glimpse-tags-pills");
  const input = wrapper.createEl("input", { cls: "glimpse-tags-input", attr: { type: "text" } });
  input.spellcheck = false;
  input.ariaLabel = "文档标签约束";
  const suggestEl = wrapper.createDiv("glimpse-tags-suggest");

  // 全库频率表懒加载：第一次展开候选才扫描 metadataCache（纯内存遍历），之后复用
  let vaultTags: TagFrequency[] | null = null;
  const frequencyOf = new Map<string, number>();
  const ensureVaultTags = () => {
    if (vaultTags) return;
    vaultTags = collectVaultTagFrequencies(plugin);
    for (const tag of vaultTags) frequencyOf.set(tag.name.toLowerCase(), tag.count);
  };

  let pills: string[] = [];
  let selectedIndex = -1; // 退格选中的胶囊（-1 = 无），复刻原生多值属性「先选中再删」
  let suggestions: string[] = [];
  let wantOpen = false; // 弹层的「意图开关」：focus/输入置真，Esc/失焦置假

  /** 把约束串整体替换成胶囊（编辑回填 / 导入 / 复位共用） */
  const setPills = (value: string) => {
    const seen = new Set<string>();
    pills = (value ?? "")
      .split(",")
      .map(normalizeTagName)
      .filter(name => {
        if (!name) return false;
        const key = name.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    selectedIndex = -1;
    input.value = "";
    wantOpen = false;
    paintPills();
    paintSuggest();
  };

  const addPill = (raw: string) => {
    const name = normalizeTagName(raw);
    if (!name) return;
    // 大小写不敏感去重：同名标签加第二次等于没加
    if (pills.some(p => p.toLowerCase() === name.toLowerCase())) {
      input.value = "";
      return;
    }
    pills = [...pills, name];
    input.value = "";
    selectedIndex = -1;
    paintPills();
    refreshSuggest();
  };

  const removePill = (index: number) => {
    pills = pills.filter((_, i) => i !== index);
    selectedIndex = -1;
    paintPills();
    if (wantOpen) refreshSuggest();
  };

  /** 输入框里的未确认内容收成胶囊；逗号串一次收多枚（粘贴 / 中文逗号都走这里） */
  const commitPending = () => {
    const value = input.value.trim();
    if (!value) return;
    value
      .split(/[,\uFF0C]/)
      .forEach(addPill);
  };

  const pickSuggestion = (name: string) => {
    addPill(name); // 不清 wantOpen：连续从弹层加多枚时弹层保持展开
  };

  const computeSuggestions = (): string[] => {
    ensureVaultTags();
    const query = normalizeTagName(input.value).toLowerCase();
    const existing = new Set(pills.map(p => p.toLowerCase()));
    return vaultTags!
      .filter(tag => !existing.has(tag.name.toLowerCase()))
      .filter(tag => !query || tag.name.toLowerCase().includes(query))
      .slice(0, MAX_SUGGESTIONS)
      .map(tag => tag.name);
  };

  const refreshSuggest = () => {
    suggestions = computeSuggestions();
    // 没输入时全库一个标签都没有就不弹；有输入时哪怕零匹配也弹「无匹配标签」
    wantOpen = wantOpen && (suggestions.length > 0 || normalizeTagName(input.value) !== "");
    paintSuggest();
  };

  const openSuggest = () => {
    wantOpen = true;
    refreshSuggest();
  };

  const closeSuggest = () => {
    wantOpen = false;
    paintSuggest();
  };

  function paintPills() {
    pillsEl.empty();
    pills.forEach((name, index) => {
      const pillEl = pillsEl.createSpan("glimpse-tag-pill");
      if (index === selectedIndex) pillEl.addClass("is-selected");
      pillEl.createSpan({ cls: "glimpse-tag-pill-label", text: name });
      const removeBtn = pillEl.createEl("button", { cls: "glimpse-tag-pill-remove", attr: { type: "button" } });
      removeBtn.setAttribute("aria-label", "删除标签");
      setIcon(removeBtn, "lucide-x");
      // mousedown 阻止默认：点击删除时不让输入框先失焦（保持焦点，顺手继续输入）
      removeBtn.addEventListener("mousedown", e => e.preventDefault());
      removeBtn.addEventListener("click", e => {
        e.preventDefault();
        e.stopPropagation();
        removePill(index);
      });
    });
    pillsEl.toggleClass("is-empty", pills.length === 0);
    input.placeholder = pills.length === 0 ? options.placeholder : "";
  }

  function paintSuggest() {
    suggestEl.empty();
    suggestEl.toggleClass("is-open", wantOpen);
    if (!wantOpen) return;

    for (const name of suggestions) {
      const item = suggestEl.createDiv("glimpse-tags-suggest-item");
      item.createSpan({ cls: "glimpse-tags-suggest-name", text: name });
      const count = frequencyOf.get(name.toLowerCase()) ?? 0;
      item.createSpan({
        cls: "glimpse-tags-suggest-count",
        text: String(count),
        attr: { title: `${count} 篇笔记使用` },
      });
      // mousedown 阻止默认：点击候选项时不让输入框失焦（保持焦点，顺手继续输入）
      item.addEventListener("mousedown", e => e.preventDefault());
      // 候选只有鼠标点击才会应用；悬停高亮交给 CSS :hover
      item.addEventListener("click", () => pickSuggestion(name));
    }
    if (suggestions.length === 0) {
      suggestEl.createDiv({ cls: "glimpse-tags-suggest-empty", text: "无匹配标签" });
    }
  }

  input.addEventListener("focus", openSuggest);
  input.addEventListener("click", openSuggest); // 已聚焦时再点一下也能唤起弹层

  input.addEventListener("blur", () => {
    commitPending(); // 失焦把没回车的输入也收下（点保存按钮时 blur 先于 click，保存能拿到）
    selectedIndex = -1;
    paintPills();
    closeSuggest();
  });

  input.addEventListener("input", () => {
    if (selectedIndex !== -1) {
      selectedIndex = -1;
      paintPills();
    }
    // 逗号兜底：中文输入法的「，」keydown 拿不到、粘贴多值也不走 keydown
    if (/[,\uFF0C]/.test(input.value)) commitPending();
    else refreshSuggest();
  });

  input.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.isComposing) return;

    if (event.key === "Enter") {
      event.preventDefault();
      // 回车只确认输入框原文，绝不自动替用户收候选 —— 候选由鼠标点击选择
      commitPending();
      return;
    }

    if (event.key === "," || event.key === "\uFF0C") {
      event.preventDefault();
      commitPending();
      return;
    }

    if (event.key === "Escape") {
      if (wantOpen) {
        event.preventDefault();
        closeSuggest();
      }
      return;
    }

    // 复刻原生多值属性：输入框为空时按退格先选中最后一枚，再按一次才删掉
    if (event.key === "Backspace" && input.value === "") {
      if (selectedIndex >= 0 && selectedIndex < pills.length) {
        event.preventDefault();
        // 记住删除的位置：删完后选中顶上来的那一枚，按住退格可以逐枚往前删
        const removed = selectedIndex;
        removePill(removed);
        if (pills.length > 0) {
          selectedIndex = Math.min(removed, pills.length - 1);
          paintPills();
        }
        return;
      }
      if (pills.length > 0) {
        event.preventDefault();
        selectedIndex = pills.length - 1;
        paintPills();
      }
      return;
    }

    // 其余按键视为继续编辑：清掉退格选中态
    if (selectedIndex !== -1) {
      selectedIndex = -1;
      paintPills();
    }
  });

  paintPills();

  return {
    getValue() {
      commitPending();
      return pills.join(",");
    },
    setValue(value: string) {
      setPills(value);
    },
  };
}
