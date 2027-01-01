/**
 * 复盘笔记 Markdown 编辑器的纯函数：对 textarea 的 value + 选区做变换，不碰 DOM。
 */

export interface TextSelection {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

export type MarkdownAction =
  | "h2" | "h3" | "bold" | "italic" | "strike" | "quote"
  | "ul" | "ol" | "todo" | "code" | "codeBlock" | "link";

export const MARKDOWN_ACTION_LABELS: Record<MarkdownAction, string> = {
  h2: "二级标题",
  h3: "三级标题",
  bold: "粗体",
  italic: "斜体",
  strike: "删除线",
  quote: "引用",
  ul: "无序列表",
  ol: "有序列表",
  todo: "待办列表",
  code: "行内代码",
  codeBlock: "代码块",
  link: "链接",
};

const clampSel = (value: string, start: number, end: number): [number, number] => {
  const a = Math.max(0, Math.min(value.length, Math.min(start, end)));
  const b = Math.max(0, Math.min(value.length, Math.max(start, end)));
  return [a, b];
};

/** 在选区外包裹标记；选区为空时插入占位文字并选中它 */
export function wrapSelection(state: TextSelection, before: string, after: string, placeholder: string): TextSelection {
  const [start, end] = clampSel(state.value, state.selectionStart, state.selectionEnd);
  const picked = state.value.slice(start, end);
  const inner = picked || placeholder;
  const inserted = `${before}${inner}${after}`;
  const value = state.value.slice(0, start) + inserted + state.value.slice(end);
  const innerStart = start + before.length;
  return { value, selectionStart: innerStart, selectionEnd: innerStart + inner.length };
}

/** 在光标处插入一段文字（替换当前选区），光标落在插入内容之后 */
export function insertAtCursor(state: TextSelection, text: string, selectInserted = false): TextSelection {
  const [start, end] = clampSel(state.value, state.selectionStart, state.selectionEnd);
  const value = state.value.slice(0, start) + text + state.value.slice(end);
  const cursor = start + text.length;
  return {
    value,
    selectionStart: selectInserted ? start : cursor,
    selectionEnd: cursor,
  };
}

const LINE_PREFIXES: Record<string, string> = {
  h2: "## ",
  h3: "### ",
  quote: "> ",
  ul: "- ",
  todo: "- [ ] ",
};

function blockRange(value: string, start: number, end: number): { from: number; to: number; block: string } {
  const from = value.lastIndexOf("\n", Math.max(0, start - 1)) + 1;
  let to = value.indexOf("\n", end);
  if (to < 0) to = value.length;
  // 选区结束正好在行首时，不要多带下一行
  if (end > start && value[end - 1] === "\n") to = end - 1;
  return { from, to, block: value.slice(from, to) };
}

/** 给选中的每一行加 / 去行级前缀（同一类前缀再点一次 = 取消） */
export function toggleLinePrefix(state: TextSelection, kind: "h2" | "h3" | "quote" | "ul" | "ol" | "todo"): TextSelection {
  const [start, end] = clampSel(state.value, state.selectionStart, state.selectionEnd);
  const { from, to, block } = blockRange(state.value, start, end);
  const lines = block.split("\n");
  const prefix = LINE_PREFIXES[kind] ?? "";
  const headingRe = /^#{1,6}\s+/;
  const lineRe = kind === "h2" || kind === "h3"
    ? headingRe
    : kind === "ol"
      ? /^\d+[.)]\s+/
      : new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);

  const allHave = lines.length > 0 && lines.every((line) => lineRe.test(line));
  const nextLines = lines.map((line, i) => {
    if (allHave) {
      if (kind === "h2" || kind === "h3") return line.replace(headingRe, "");
      if (kind === "ol") return line.replace(/^\d+[.)]\s+/, "");
      return line.replace(lineRe, "");
    }
    if (kind === "h2" || kind === "h3") return `${prefix}${line.replace(headingRe, "")}`;
    if (kind === "ol") return `${i + 1}. ${line.replace(/^\d+[.)]\s+/, "")}`;
    return `${prefix}${line}`;
  });
  const nextBlock = nextLines.join("\n");
  const value = state.value.slice(0, from) + nextBlock + state.value.slice(to);
  return { value, selectionStart: from, selectionEnd: from + nextBlock.length };
}

export function applyMarkdownAction(state: TextSelection, action: MarkdownAction): TextSelection {
  switch (action) {
    case "h2":
    case "h3":
    case "quote":
    case "ul":
    case "todo":
      return toggleLinePrefix(state, action);
    case "ol":
      return toggleLinePrefix(state, "ol");
    case "bold":
      return wrapSelection(state, "**", "**", "粗体文字");
    case "italic":
      return wrapSelection(state, "*", "*", "斜体文字");
    case "strike":
      return wrapSelection(state, "~~", "~~", "删除线文字");
    case "code":
      return wrapSelection(state, "`", "`", "代码");
    case "codeBlock": {
      const [start, end] = clampSel(state.value, state.selectionStart, state.selectionEnd);
      const picked = state.value.slice(start, end);
      const body = picked || "代码";
      const lead = start > 0 && state.value[start - 1] !== "\n" ? "\n" : "";
      const tail = end < state.value.length && state.value[end] !== "\n" ? "\n" : "";
      const inserted = `${lead}\`\`\`\n${body}\n\`\`\`${tail}`;
      const value = state.value.slice(0, start) + inserted + state.value.slice(end);
      const innerStart = start + lead.length + 4;
      return { value, selectionStart: innerStart, selectionEnd: innerStart + body.length };
    }
    case "link": {
      const [start, end] = clampSel(state.value, state.selectionStart, state.selectionEnd);
      const picked = state.value.slice(start, end);
      const text = picked || "链接文字";
      const inserted = `[${text}](https://)`;
      const value = state.value.slice(0, start) + inserted + state.value.slice(end);
      const textStart = start + 1;
      return { value, selectionStart: textStart, selectionEnd: textStart + text.length };
    }
    default:
      return state;
  }
}

/** Markdown 链接 / 图片标签里的文字：转义方括号（至少 `]` 不能破坏语法） */
export function escapeMarkdownLabel(name: string): string {
  return String(name ?? "").replace(/\]/g, "\\]");
}

/** 附件在正文里的 markdown：图片 `![name](note-asset:id)`，文件 `[name](note-asset:id)` */
export function assetMarkdown(name: string, id: string, kind: "image" | "file"): string {
  const label = escapeMarkdownLabel(name);
  return kind === "image" ? `![${label}](note-asset:${id})` : `[${label}](note-asset:${id})`;
}

/** 在光标处插入 markdown，光标落在之后 */
export function insertMarkdownAtCursor(state: TextSelection, markdown: string): TextSelection {
  return insertAtCursor(state, markdown);
}

/** 附件移除时把正文里指向它的链接 / 图片引用一并去掉 */
export function removeNoteAssetRefs(content: string, assetId: string): string {
  const id = String(assetId ?? "").trim();
  if (!id) return content;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const linkRe = new RegExp(`!?\\[[^\\]\\n]*\\]\\(\\s*note-asset:${escaped}\\s*\\)`, "g");
  return String(content ?? "").replace(linkRe, "");
}

/** 简单 Markdown 校验：围栏代码块必须成对闭合；通过返回 null，否则返回中文原因 */
export function validateMarkdown(content: string): string | null {
  const lines = String(content ?? "").split("\n");
  let open: { char: string; len: number } | null = null;
  for (const line of lines) {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!fence) continue;
    const marker = fence[1]!;
    if (!open) {
      open = { char: marker[0]!, len: marker.length };
      continue;
    }
    if (marker[0] === open.char && marker.length >= open.len && line.trim().replace(/[`~]/g, "") === "") {
      open = null;
    }
  }
  if (open) return "代码块没有闭合（围栏符号要成对出现）";
  return null;
}
