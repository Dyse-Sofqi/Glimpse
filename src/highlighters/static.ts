// originally from: https://github.com/codemirror/search/blob/main/src/selection-match.ts
import { SearchCursor } from "@codemirror/search";
import { combineConfig, Compartment, Extension, Facet, Range, Text } from "@codemirror/state";
import { syntaxTree, tokenClassNodeProp } from "@codemirror/language";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { parseYaml } from "obsidian";
import GlimpsePlugin from "../main";
import { SearchQueries, SearchQuery } from "../settings/settings";
import { StyleSpec } from "style-mod";
import { RegExpCursor } from "./regexp-cursor";

export type StaticHighlightOptions = {
  queries: SearchQueries;
  queryOrder: string[];
  groups: string[];
};

const defaultOptions: StaticHighlightOptions = {
  queries: {},
  queryOrder: [],
  groups: [],
};

export const staticHighlightConfig = Facet.define<StaticHighlightOptions, Required<StaticHighlightOptions>>({
  combine(options: readonly StaticHighlightOptions[]) {
    return combineConfig(options, defaultOptions, {
      queries: (a, b) => a || b,
      queryOrder: (a, b) => a || b,
    });
  },
});

export const staticHighlighterCompartment = new Compartment();

export function staticHighlighterExtension(plugin: GlimpsePlugin): Extension {
  const options = plugin.settings.staticHighlighter;
  return staticHighlighterCompartment.of([
    staticHighlighter,
    staticHighlightConfig.of({...options}),
  ]);
}

export function reconfigureStaticHighlighter(options: StaticHighlightOptions) {
  return staticHighlighterCompartment.reconfigure([
    staticHighlighter,
    staticHighlightConfig.of({...options}),
  ]);
}

/** 从文档开头截取 frontmatter 原文（首行 --- 与闭合 --- 之间），没有 frontmatter 返回 null */
function extractFrontmatterText(doc: Text): string | null {
  const firstLine = doc.line(1);
  if (firstLine.text.trim() !== "---") return null;
  const bodyStart = firstLine.to + 1;
  let pos = bodyStart;
  while (pos <= doc.length) {
    const line = doc.lineAt(pos);
    if (line.text.trim() === "---") return doc.sliceString(bodyStart, line.from);
    pos = line.to + 1;
  }
  return null;
}

/** 标签归一化：去首尾空白与 # 前缀，转小写比较（Obsidian 标签不区分大小写） */
function normalizeTag(tag: string): string {
  return tag.trim().replace(/^#+/, "").toLowerCase();
}

/** 解析 frontmatter 文本里的 tags 属性，归一化成标签集合；解析失败或没有 tags 返回空集合 */
function parseFrontmatterTags(frontmatter: string | null): Set<string> {
  const tags = new Set<string>();
  if (!frontmatter) return tags;
  let data: unknown;
  try {
    data = parseYaml(frontmatter);
  } catch (err) {
    console.debug("Glimpse: frontmatter 解析失败，标签约束按未命中处理", err);
    return tags;
  }
  if (!data || typeof data !== "object") return tags;
  const raw = (data as Record<string, unknown>).tags;
  // 覆盖三种常见写法：tags: [a, b]、tags:\n  - a、tags: a, b（YAML 会把后者当一个字符串）
  const items = Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw];
  for (const item of items) {
    String(item)
      .split(",")
      .map(normalizeTag)
      .forEach(tag => {
        if (!tag) return;
        tags.add(tag);
        // 嵌套标签按层级展开：文化/古籍/术数 额外视为拥有父层级（文化、文化/古籍，
        // 与 Obsidian 标签层级的包含语义一致）与各段简称（古籍、术数）——
        // 约束填完整路径、父层级或末段简称都能命中
        const segments = tag.split("/").filter(part => part !== "");
        for (let i = 1; i < segments.length; i++) {
          tags.add(segments.slice(0, i).join("/"));
          tags.add(segments[i]);
        }
      });
  }
  return tags;
}

/** 标签约束是否命中：空约束 = 不约束（恒生效）；docTags 已按层级展开，约束多标签（逗号分隔）时任一命中即生效 */
function matchesTagConstraint(constraint: string | undefined, docTags: Set<string>): boolean {
  const wanted = (constraint ?? "")
    .split(",")
    .map(normalizeTag)
    .filter(tag => tag !== "");
  if (wanted.length === 0) return true;
  return wanted.some(tag => docTags.has(tag));
}

// frontmatter 解析的单条缓存：按原文命中就复用上次结果，避免每次视口刷新都重跑 YAML 解析
let cachedFrontmatter: string | null = null;
let cachedDocTags = new Set<string>();

function getDocTags(doc: Text): Set<string> {
  const frontmatter = extractFrontmatterText(doc);
  if (frontmatter === cachedFrontmatter) return cachedDocTags;
  cachedFrontmatter = frontmatter;
  cachedDocTags = parseFrontmatterTags(frontmatter);
  return cachedDocTags;
}

export interface Styles {
  [selector: string]: StyleSpec;
}

export function buildStyles(plugin: GlimpsePlugin) {
  const queries: SearchQuery[] = Object.values(plugin.settings.staticHighlighter.queries);
  const styles: Styles = {};
  for (const query of queries) {
    const className = "." + query.class;
    if (!query.color) continue;
    styles[className] = { backgroundColor: query.color };
  }
  const theme = EditorView.theme(styles);
  return theme;
}

class IconWidget extends WidgetType {
  className: string | undefined;

  constructor(className?: string) {
    super();
    this.className = className;
  }

  toDOM() {
    const headerEl = document.createElement("span");
    this.className && headerEl.addClass(this.className);
    return headerEl;
  }

  ignoreEvent() {
    return true;
  }
}

const staticHighlighter = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    lineDecorations: DecorationSet;
    groupDecorations: DecorationSet;
    widgetDecorations: DecorationSet;

    constructor(view: EditorView) {
      const { token, line, group, widget } = this.getDeco(view);
      this.decorations = token;
      this.lineDecorations = line;
      this.groupDecorations = group;
      this.widgetDecorations = widget;
    }

    update(update: ViewUpdate) {
      const reconfigured = update.startState.facet(staticHighlightConfig) !== update.state.facet(staticHighlightConfig);
      if (update.docChanged || update.viewportChanged || reconfigured) {
        const { token, line, group, widget } = this.getDeco(update.view);
        this.decorations = token;
        this.lineDecorations = line;
        this.groupDecorations = group;
        this.widgetDecorations = widget;
      }
    }

    getDeco(view: EditorView): {
      line: DecorationSet;
      token: DecorationSet;
      group: DecorationSet;
      widget: DecorationSet;
    } {
      const { state } = view,
        tokenDecos: Range<Decoration>[] = [],
        lineDecos: Range<Decoration>[] = [],
        groupDecos: Range<Decoration>[] = [],
        widgetDecos: Range<Decoration>[] = [],
        lineClasses: { [key: number]: string[] } = {},
        queries: SearchQuery[] = Object.values(view.state.facet(staticHighlightConfig).queries);
      // 文档标签约束：有约束的配置才解析 frontmatter tags，全不约束时零开销
      const docTags = queries.some(query => query.tags?.trim()) ? getDocTags(state.doc) : null;
      const effectiveQueries = docTags
        ? queries.filter(query => matchesTagConstraint(query.tags, docTags))
        : queries;
      for (const part of view.visibleRanges) {
        for (const query of effectiveQueries) {
          let cursor: RegExpCursor | SearchCursor;
          try {
            if (query.regex) cursor = new RegExpCursor(state.doc, query.query, {}, part.from, part.to);
            else cursor = new SearchCursor(state.doc, query.query, part.from, part.to);
          } catch (err) {
            console.debug(err);
            continue;
          }
          while (!cursor.next().done) {
            const { from, to } = cursor.value;
            const string = state.sliceDoc(from, to).trim();
            const linePos = view.state.doc.lineAt(from)?.from;
            const syntaxNode = syntaxTree(view.state).resolveInner(linePos + 1),
              nodeProps = syntaxNode.type.prop(tokenClassNodeProp),
              excludedSection = ["hmd-codeblock", "hmd-frontmatter"].find(token =>
                nodeProps?.split(" ").includes(token)
              );
            if (excludedSection) continue;
            const enabled = !query.mark || query.mark.length === 0 || query.mark.includes("match");
            if (enabled && query.mark?.includes("line")) {
              if (!lineClasses[linePos]) lineClasses[linePos] = [];
              lineClasses[linePos].push(query.class);
            }
            if (enabled && !query.mark?.includes("group") && (!query.mark || query.mark.includes("match"))) {
              const markDeco = Decoration.mark({ class: query.class, attributes: { "data-contents": string } });
              tokenDecos.push(markDeco.range(from, to));
            }
            if (enabled && (query.mark?.includes("start") || query.mark?.includes("end"))) {
              const startDeco = Decoration.widget({ widget: new IconWidget(query.class + "-start") });
              const endDeco = Decoration.widget({ widget: new IconWidget(query.class + "-end") });
              if (query.mark?.includes("start")) widgetDecos.push(startDeco.range(from, from));
              if (query.mark?.includes("end")) widgetDecos.push(endDeco.range(to, to));
            }
            if (enabled && query.mark?.includes("group")) {
              const value = cursor.value;
              // cursor.value 为 RegExpMatch | PreciseMatch 联合类型，match 仅在 RegExpMatch 分支上
              const match = value && "match" in value ? value.match : undefined;
              // match.indices exists when regex has 'd' (hasIndices) flag.
              // baseFlags = "gmd" ensures this for both RegExpCursor and
              // MultilineRegExpCursor paths.
              if (match?.indices) {
                const basePos = from - match.index;
                const seen = new Set<string>();
                // Named groups: (?<name>…)  →  match.indices.groups
                if (match.indices.groups) {
                  Object.entries(match.indices.groups).forEach(([_, range]) => {
                    if (!range) return;
                    const key = `${range[0]},${range[1]}`;
                    if (seen.has(key)) return;
                    seen.add(key);
                    const groupDeco = Decoration.mark({ class: query.class });
                    groupDecos.push(groupDeco.range(basePos + range[0], basePos + range[1]));
                  });
                }
                // Unnamed groups: (…)  →  match.indices[1..N]
                for (let i = 1; i < match.indices.length; i++) {
                  const range = match.indices[i];
                  if (!range) continue;
                  const key = `${range[0]},${range[1]}`;
                  if (seen.has(key)) continue;
                  seen.add(key);
                  const groupDeco = Decoration.mark({ class: query.class });
                  groupDecos.push(groupDeco.range(basePos + range[0], basePos + range[1]));
                }
              }
            }
          }
        }
      }
      Object.entries(lineClasses).forEach(([pos, classes]) => {
        // we use the long form attributes: {class: ... } to avoid a CM6 bug with class:
        // the issue was fixed in obs 0.13.20 but we'll leave it like this until the
        // next public release
        pos = parseInt(pos); // since Object.entries returns keys as strings
        const lineDeco = Decoration.line({ attributes: { class: classes.join(" ") } });
        lineDecos.push(lineDeco.range(pos));
      });
      return {
        line: Decoration.set(lineDecos.sort((a, b) => a.from - b.from)),
        token: Decoration.set(tokenDecos.sort((a, b) => a.from - b.from)),
        group: Decoration.set(groupDecos.sort((a, b) => a.from - b.from)),
        widget: Decoration.set(widgetDecos.sort((a, b) => a.from - b.from)),
      };
    }
  },
  {
    provide: plugin => [
      // these are separated out so that we can set decoration priority
      // it's also much easier to sort the decorations when they're grouped
      EditorView.decorations.of(v => v.plugin(plugin)?.lineDecorations || Decoration.none),
      EditorView.decorations.of(v => v.plugin(plugin)?.groupDecorations || Decoration.none),
      EditorView.decorations.of(v => v.plugin(plugin)?.decorations || Decoration.none),
      EditorView.decorations.of(v => v.plugin(plugin)?.widgetDecorations || Decoration.none),
    ],
  }
);
