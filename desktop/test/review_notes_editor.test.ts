// 复盘笔记独立编辑页测试：草稿 / 字数 / 附件清理纯函数 + ReviewNoteEditorView SSR + 页面容器首屏。
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { textOf, withRenderer } from "./helpers/render.ts";
import {
  READING_UNITS_PER_MINUTE,
  countChars,
  countHanzi,
  countWords,
  formatNoteStats,
  noteStats,
  readingMinutesFor,
} from "../src/verticals/finance/reviewNotes/editor/stats.ts";
import {
  DRAFT_TTL_MS,
  DRAFT_VERSION,
  createDraft,
  draftDiffersFromSnapshot,
  draftStorageKey,
  formatDraftTime,
  isDraftExpired,
  parseDraft,
  prefillSnapshot,
  readDraft,
  removeDraft,
  sameSnapshot,
  serializeDraft,
  shouldOfferDraftRestore,
  snapshotFromNote,
  writeDraft,
} from "../src/verticals/finance/reviewNotes/editor/draft.ts";
import {
  MAX_ATTACHMENT_MB,
  assetsToDeleteAfterSave,
  assetsToDeleteOnCancel,
  attachmentFromAsset,
  validateAttachmentFile,
} from "../src/verticals/finance/reviewNotes/editor/attachments.ts";
import { refsFromQuery } from "../src/verticals/finance/reviewNotes/filter.ts";
import { applyMarkdownAction } from "../src/verticals/finance/reviewNotes/markdownEdit.ts";
import type { Note } from "../src/verticals/finance/lib/notes.ts";
import type { TradeRecord } from "../src/verticals/finance/lib/ledgerTrade.ts";

const IMG_ID = "a".repeat(32);
const FILE_ID = "b".repeat(32);

const trade: TradeRecord = {
  id: "t1",
  symbol: "600519",
  name: "贵州茅台",
  type: "buy",
  date: "2026-01-01",
  broker: "世纪证券",
  shares: 100,
  price: 1500,
  amount: 150000,
};

function makeNote(over: Partial<Note> = {}): Note {
  return {
    id: "n1",
    kind: "复盘",
    title: "2026-01-01 复盘 · 高位分歧",
    content: "今日**大盘**震荡。\n\n- 观察一\n- 观察二",
    ts: Date.parse("2026-01-01T12:00:00+08:00"),
    category: "review",
    reviewDate: "2026-01-01",
    tags: ["大盘", "情绪"],
    refs: [
      { type: "stock", symbol: "600519", name: "贵州茅台" },
      { type: "trade", trade_id: "t1" },
    ],
    attachments: [
      { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048, mime: "image/png" },
      { id: FILE_ID, name: "交割单.pdf", kind: "file", size: 4096, mime: "application/pdf" },
    ],
    pinned: false,
    layout: "full",
    updatedAt: Date.parse("2026-01-01T15:30:00+08:00"),
    ...over,
  };
}

const SAVED_AT = Date.parse("2026-01-01T15:30:00+08:00");

function baseViewProps(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    editing: true,
    note: makeNote(),
    missing: false,
    title: "2026-01-01 复盘 · 高位分歧",
    content: "今日**大盘**震荡，关注紫金矿业。\n\n- 观察一\n- 观察二",
    reviewDate: "2026-01-01",
    refs: [
      { type: "stock", symbol: "600519", name: "贵州茅台" },
      { type: "trade", trade_id: "t1" },
      { type: "trade", trade_id: "t-missing" },
    ],
    recognizedStockTags: [
      { symbol: "601899", name: "紫金矿业" },
      { symbol: "600519", name: "贵州茅台" },
    ],
    attachments: [
      { id: IMG_ID, name: "盘面截图.png", kind: "image", size: 2048, mime: "image/png" },
      { id: FILE_ID, name: "交割单.pdf", kind: "file", size: 4096, mime: "application/pdf" },
    ],
    pinned: true,
    trades: [trade],
    hide: false,
    onTitleChange: () => {},
    onContentChange: () => {},
    onReviewDateChange: () => {},
    onAddRef: () => {},
    onRemoveRef: () => {},
    onPickFiles: () => {},
    onRemoveAttachment: () => {},
    onPinnedChange: () => {},
    mode: "write",
    onModeChange: () => {},
    focusMode: false,
    onToggleFocus: () => {},
    onMarkdownAction: () => {},
    onSave: () => {},
    saveStatus: { state: "saved", at: SAVED_AT, draftAvailable: true },
    backTo: "/review-notes/n1",
    lastEditedAt: SAVED_AT,
    ...over,
  };
}

async function renderView(r: { load: (p: string) => Promise<Record<string, any>>; html: (c: any, p: any) => string }, props: Record<string, unknown>) {
  const { MemoryRouter } = await r.load("react-router-dom");
  const { ReviewNoteEditorView } = await r.load(
    "/src/verticals/finance/reviewNotes/editor/ReviewNoteEditorView.tsx",
  );
  const html = r.html(
    () => createElement(MemoryRouter, null, createElement(ReviewNoteEditorView, props)),
    {},
  );
  return { html, text: textOf(html) };
}

test("字数 / 字符 / 阅读时长纯函数", () => {
  assert.equal(countChars("今日复盘"), 4);
  assert.equal(countHanzi("今日复盘 API 600519"), 4);
  assert.equal(countWords("今日复盘 API 600519"), 6, "4 个汉字 + 2 个英文/数字词");
  assert.equal(readingMinutesFor(""), 0);
  assert.equal(readingMinutesFor("   "), 0);
  assert.equal(readingMinutesFor("短复盘"), 1);

  const stats = noteStats("今日复盘：茅台 600519 API 测试！");
  assert.equal(stats.chars, [..."今日复盘：茅台 600519 API 测试！"].length);
  assert.equal(stats.hanzi, 8);
  assert.equal(stats.words, 10);
  assert.equal(stats.readingMinutes, 1);
  assert.match(formatNoteStats(stats), /10 字 · \d+ 字符 · 约 1 分钟/);

  const long = noteStats("盘面".repeat(1000));
  assert.equal(long.hanzi, 2000);
  assert.equal(long.words, 2000);
  assert.equal(long.readingMinutes, Math.ceil(2000 / READING_UNITS_PER_MINUTE));
  assert.deepEqual(noteStats(""), { chars: 0, hanzi: 0, words: 0, readingMinutes: 0 });
});

test("工具栏纯函数：保留既有 Markdown 选区变换导出", () => {
  assert.equal(
    applyMarkdownAction({ value: "hello", selectionStart: 0, selectionEnd: 5 }, "bold").value,
    "**hello**",
  );
  assert.equal(
    applyMarkdownAction({ value: "标题", selectionStart: 0, selectionEnd: 2 }, "h2").value,
    "## 标题",
  );
  assert.equal(
    applyMarkdownAction({ value: "行", selectionStart: 0, selectionEnd: 1 }, "todo").value,
    "- [ ] 行",
  );
  const link = applyMarkdownAction({ value: "文档", selectionStart: 0, selectionEnd: 2 }, "link");
  assert.equal(link.value, "[文档](https://)");
});

test("本地草稿：key / 序列化解析 / 清洗 / 过期 / 与基线比较与恢复判断", () => {
  assert.equal(draftStorageKey(null), "vr.review-note-draft.v1:new");
  assert.equal(draftStorageKey("  "), "vr.review-note-draft.v1:new");
  assert.equal(draftStorageKey("n1"), "vr.review-note-draft.v1:n1");

  const note = makeNote();
  const base = snapshotFromNote(note);
  assert.equal(base.reviewDate, "2026-01-01");
  assert.deepEqual(base.refs, note.refs);
  assert.equal(base.pinned, false);

  const now = Date.parse("2026-01-03T10:05:00+08:00");
  const draft = createDraft({ ...base, title: " 改过的标题 ", content: "新的正文", pinned: true }, "n1", now);
  assert.equal(draft.v, DRAFT_VERSION);
  assert.equal(draft.key, "vr.review-note-draft.v1:n1");
  assert.equal(draft.noteId, "n1");
  assert.equal(draft.savedAt, now);
  assert.equal(draft.title, " 改过的标题 ", "标题不擅自 trim，保持用户输入");

  const raw = serializeDraft(draft);
  const parsed = parseDraft(raw, "vr.review-note-draft.v1:n1");
  assert.ok(parsed);
  assert.equal(parsed!.title, " 改过的标题 ");
  assert.equal(parsed!.content, "新的正文");
  assert.equal(parsed!.pinned, true);
  assert.equal(parsed!.savedAt, now);

  assert.equal(parseDraft(""), null);
  assert.equal(parseDraft("not json"), null);
  assert.equal(parseDraft('{"v":99,"savedAt":1}'), null, "版本不匹配不认");
  assert.equal(parseDraft(raw, "vr.review-note-draft.v1:other"), null, "key 不匹配不认");

  // 脏数据清洗：标签去重 trim、引用规范形、交易只留 trade_id、附件白名单
  const dirty = parseDraft(JSON.stringify({
    ...draft,
    tags: [" 大盘 ", "大盘", "", 12],
    refs: [
      { type: "stock", symbol: "sh600519", name: "贵州茅台", extra: "x" },
      { type: "stock", symbol: "600519" },
      { type: "trade", trade_id: "t1", shares: 100, price: 1500 },
      { type: "trade", trade_id: "bad id" },
    ],
    attachments: [
      { id: IMG_ID, name: "图.png", kind: "image", size: 10, path: "/etc/passwd" },
      { id: IMG_ID, name: "重复.png", kind: "image" },
    ],
  }));
  assert.ok(dirty);
  assert.deepEqual(dirty!.tags, ["大盘"]);
  assert.deepEqual(dirty!.refs, [
    { type: "stock", symbol: "600519", name: "贵州茅台" },
    { type: "trade", trade_id: "t1" },
  ]);
  assert.deepEqual(dirty!.attachments, [{ id: IMG_ID, name: "图.png", kind: "image", size: 10 }]);

  // 过期：30 天
  assert.equal(isDraftExpired(draft, now + 1000), false);
  assert.equal(isDraftExpired(draft, now + DRAFT_TTL_MS), false);
  assert.equal(isDraftExpired(draft, now + DRAFT_TTL_MS + 1), true);
  assert.equal(isDraftExpired(null, now), true);

  // 恢复判断：编辑模式
  assert.equal(sameSnapshot(base, snapshotFromNote(makeNote())), true);
  assert.equal(draftDiffersFromSnapshot(draft, base), true);
  assert.equal(shouldOfferDraftRestore(draft, base, { now }), true);
  assert.equal(shouldOfferDraftRestore(draft, base, { now: now + DRAFT_TTL_MS + 1 }), false, "过期草稿不提示");
  assert.equal(shouldOfferDraftRestore(null, base, { now }), false);
  assert.equal(
    shouldOfferDraftRestore(createDraft(base, "n1", now), base, { now }),
    false,
    "与已保存内容一致不提示",
  );

  // 引用 / 附件仅顺序不同不算差异
  const reordered = {
    ...base,
    refs: [...base.refs].reverse(),
    attachments: [...base.attachments].reverse(),
  };
  assert.equal(sameSnapshot(reordered, base), true);

  // 新建模式：预填基线（股票不再生成引用，只保留交易引用）
  const prefill = prefillSnapshot({
    reviewDate: "2026-01-03",
    refs: refsFromQuery(["sh600519", "00700"], ["t1", "t1"]),
  });
  assert.equal(prefill.reviewDate, "2026-01-03");
  assert.deepEqual(prefill.refs, [{ type: "trade", trade_id: "t1" }]);
  assert.equal(shouldOfferDraftRestore(createDraft(prefill, null, now), prefill, { now }), false);
  const newDraft = createDraft({ ...prefill, title: "临时草稿", content: "半截正文" }, null, now);
  assert.equal(newDraft.key, "vr.review-note-draft.v1:new");
  assert.equal(newDraft.noteId, null);
  assert.equal(shouldOfferDraftRestore(newDraft, prefill, { now }), true);

  // storage 读写 & 失败降级
  const mem = new Map<string, string>();
  const storage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); },
  };
  const written = writeDraft(storage, draft.key, draft);
  assert.equal(written.ok, true);
  assert.equal(readDraft(storage, draft.key)?.title, " 改过的标题 ");
  assert.equal(readDraft(null, draft.key), null);
  removeDraft(storage, draft.key);
  assert.equal(readDraft(storage, draft.key), null);

  const quotaStorage = {
    getItem: () => null,
    setItem: () => { throw new Error("QuotaExceededError"); },
    removeItem: () => {},
  };
  const failed = writeDraft(quotaStorage, draft.key, draft);
  assert.equal(failed.ok, false);
  assert.equal(writeDraft(null, draft.key, draft).ok, false);

  // 北京时间 HH:mm
  assert.equal(formatDraftTime(Date.parse("2026-01-03T02:05:00Z")), "10:05");
  assert.equal(formatDraftTime(0), "");
});

test("附件清理规则：保存成功才删被移除旧附件与未保留新上传；取消只删新上传", () => {
  assert.equal(validateAttachmentFile({ name: "盘面.png", size: 10 }), null);
  assert.match(validateAttachmentFile({ name: "空.pdf", size: 0 }) ?? "", /「空\.pdf」是空的/);
  assert.match(
    validateAttachmentFile({ name: "大.zip", size: 25 * 1024 * 1024 + 1 }) ?? "",
    /「大\.zip」超过 25 MB 上限/,
  );
  assert.equal(validateAttachmentFile(null), "「未命名文件」是空的，换一个再试");
  assert.equal(MAX_ATTACHMENT_MB, 25);

  assert.deepEqual(
    assetsToDeleteAfterSave(["old1", "old2"], ["new1", "new2"], ["old2", "new1"]),
    ["old1", "new2"],
  );
  assert.deepEqual(assetsToDeleteAfterSave(["keep"], [], ["keep"]), [], "保留的已有附件绝不删");
  assert.deepEqual(assetsToDeleteAfterSave([], ["new1"], ["new1"]), []);
  assert.deepEqual(assetsToDeleteOnCancel(["new1", "new1", "new2"]), ["new1", "new2"]);
  assert.deepEqual(assetsToDeleteOnCancel([]), []);

  const att = attachmentFromAsset(
    { id: "a1", name: "盘面.png", kind: "image", mime: "image/png", size: 123 },
    "fallback.png",
  );
  assert.deepEqual(att, { id: "a1", name: "盘面.png", kind: "image", mime: "image/png", size: 123 });
  assert.equal(attachmentFromAsset({ id: "a2", name: "", kind: "file", mime: "", size: 0 }, "备份.zip").name, "备份.zip");
});

test("独立编辑页首屏（编辑模式）：无弹框、大标题、工具栏、状态栏、侧栏与统计", async () => {
  await withRenderer(async (r) => {
    const props = baseViewProps();
    const { html, text } = await renderView(r, props);

    // 不是弹框 / overlay：独立页面
    assert.doesNotMatch(html, /role="dialog"/, "编辑页本身不能是 dialog");
    assert.doesNotMatch(html, /aria-modal/, "编辑页本身不能是 modal");
    assert.doesNotMatch(html, /note-editor-overlay/, "旧弹框遮罩不能残留");
    assert.match(html, /data-testid="review-note-editor"/);
    assert.doesNotMatch(html, /<main[\s>]|role="main"/, "Layout 已提供 main landmark，编辑页内部不能再嵌套 main");

    // 顶部状态栏：返回、面包屑、状态、专注、保存
    assert.match(html, /<a[^>]*href="\/review-notes\/n1"[^>]*>/);
    assert.match(html, /<a[^>]*aria-label="返回笔记"[^>]*>/);
    assert.match(text, /复盘笔记/);
    assert.match(text, /编辑笔记/);
    assert.match(text, /已保存 15:30/);
    assert.match(html, /aria-label="专注模式"/);
    assert.match(html, /aria-label="保存笔记"[^>]*title="保存笔记（⌘\/Ctrl\+S）"|title="保存笔记（⌘\/Ctrl\+S）"[^>]*aria-label="保存笔记"/);
    assert.match(text, /保存笔记/);

    // 无边框大标题
    const titleInput = html.match(/<input[^>]*id="review-note-title"[^>]*>/)?.[0] ?? "";
    assert.match(titleInput, /aria-label="标题"/);
    assert.match(titleInput, /placeholder="给这篇复盘起个标题…"/);
    assert.match(titleInput, /value="2026-01-01 复盘 · 高位分歧"/);

    // 工具栏：分组按钮、快捷键 title、模式切换
    for (const label of ["二级标题", "三级标题", "粗体", "斜体", "删除线", "引用", "无序列表", "有序列表", "待办列表", "行内代码", "代码块", "链接", "插入图片", "插入文件", "插入交易引用"]) {
      assert.ok(html.includes(`aria-label="${label}"`), `缺少工具栏按钮 ${label}`);
    }
    assert.match(html, /title="粗体（⌘\/Ctrl\+B）"/);
    assert.match(html, /title="斜体（⌘\/Ctrl\+I）"/);
    assert.match(html, /title="链接（⌘\/Ctrl\+K）"/);
    assert.match(html, /title="二级标题"/);
    assert.match(html, /aria-label="Markdown 工具栏"/);
    assert.match(html, /title="插入交易引用（引用交易记录）"/);
    assert.doesNotMatch(html, /aria-label="插入引用"/);
    assert.match(html, /aria-label="编辑模式"/);
    assert.match(text, /写作/);
    assert.match(text, /分屏/);
    assert.match(text, /预览/);
    assert.match(html, /<button[^>]*aria-pressed="true"[^>]*>写作<\/button>/);

    // 写作区：无边框 textarea 与占位提示
    const textarea = html.match(/<textarea[^>]*>/)?.[0] ?? "";
    assert.match(textarea, /aria-label="正文 Markdown"/);
    assert.match(textarea, /placeholder="用 Markdown 写下今天的盘面、判断和明日验证…"/);
    assert.match(text, /今日\*\*大盘\*\*震荡，关注紫金矿业/);

    // 元信息与字数统计、底部 utility strip
    const stats = noteStats(String(props.content));
    assert.ok(text.includes(formatNoteStats(stats)), "底部应有字数统计");
    assert.match(text, /约 1 分钟/);
    assert.match(text, /最近编辑 2026-01-01 15:30/);
    assert.match(text, /Markdown 提示/);
    assert.match(text, /⌘\/Ctrl\+S 保存/);

    // 右侧笔记信息：复盘日 / 自动识别的股票 / 引用交易记录 / 附件 / 置顶 / 笔记信息
    assert.match(html, /aria-label="笔记信息"/);
    for (const section of ["复盘日", "自动识别的股票", "引用交易记录", "附件", "置顶", "笔记信息"]) {
      assert.ok(text.includes(section), `侧栏缺少「${section}」`);
    }
    assert.doesNotMatch(text, /已有标签|添加标签/, "不再有手动标签输入 / 推荐");
    assert.doesNotMatch(html, /aria-label="添加标签"/);
    assert.doesNotMatch(text, /完整（标题\+正文\+标签）|仅标题\+标签/, "不再有布局选择");
    assert.match(html, /aria-label="复盘日"/);

    // 自动识别的股票：只读 chips 链接到个股页；旧 stock ref 只在这里识别，不进入引用区
    assert.match(html, /href="\/stock\/601899"/);
    assert.match(html, /href="\/stock\/600519"/);
    assert.match(text, /紫金矿业/);
    assert.match(text, /贵州茅台/);
    assert.match(html, /title="紫金矿业 601899 个股详情"/);
    assert.match(html, /title="贵州茅台 600519 个股详情"/);
    assert.doesNotMatch(text, /#大盘|#情绪/);
    assert.doesNotMatch(html, /aria-label="移除标签/);

    // 引用交易记录：只列交易 chips，缺失提示、移除按钮；旧 stock ref 不出现在这里
    const refsStart = html.indexOf('id="editor-sidebar-refs"');
    const attStart = html.indexOf('id="editor-attachments"');
    assert.ok(refsStart >= 0 && attStart > refsStart);
    const refsSection = html.slice(refsStart, attStart);
    const refsText = textOf(refsSection);
    assert.ok(!refsSection.includes("/stock/"), "侧栏引用区不展示股票引用");
    assert.match(refsText, /买入/);
    assert.match(refsText, /贵州茅台/);
    assert.match(refsText, /600519/);
    assert.match(refsText, /2026-01-01/);
    assert.match(refsText, /以 1,500 元买入 100 股/);
    assert.match(refsText, /交易记录已删除/);
    assert.match(refsSection, /aria-label="移除引用 t1"/);
    assert.match(refsSection, /aria-label="移除引用 t-missing"/);
    assert.doesNotMatch(refsSection, /移除引用 600519/);
    assert.match(refsSection, /aria-expanded="false"[^>]*aria-label="引用交易记录"|aria-label="引用交易记录"[^>]*aria-expanded="false"/);
    assert.match(refsSection, /引用交易记录\s*<\/button>/);

    // 附件：dropzone、上传按钮、文件列表、大小与移除
    assert.match(text, /拖拽、粘贴或点击上传图片 \/ 文件/);
    assert.match(text, /单个文件不超过 25 MB/);
    assert.match(html, /aria-label="上传图片"/);
    assert.match(html, /aria-label="上传文件"/);
    assert.match(html, /aria-label="选择图片文件"/);
    assert.match(html, /aria-label="选择附件文件"/);
    assert.match(text, /盘面截图\.png/);
    assert.match(text, /交割单\.pdf/);
    assert.match(text, /2\.0 KB/);
    assert.match(text, /4\.0 KB/);
    assert.match(html, /aria-label="移除附件 盘面截图\.png"/);

    // 置顶 / 笔记信息
    assert.doesNotMatch(text, /完整（标题\+正文\+标签）|仅标题\+标签/, "不再有布局选择");
    const pinInput = html.match(/<input[^>]*aria-label="置顶"[^>]*>/)?.[0] ?? "";
    assert.ok(pinInput, "应有置顶复选框");
    assert.match(pinInput, /checked=""/);
    assert.match(text, /记录于 2026-01-01 12:00/);
    assert.match(text, /更新于 2026-01-01 15:30/);

    // 未开启隐私模式时不显示隐私提示
    assert.doesNotMatch(text, /隐私模式/);
  });
});

test("新建模式：状态机文案、恢复草稿条、错误条与上传状态（SSR）", async () => {
  await withRenderer(async (r) => {
    const baseNew = baseViewProps({
      editing: false,
      note: null,
      title: "",
      content: "",
      reviewDate: "2026-01-03",
      refs: [],
      recognizedStockTags: [],
      attachments: [],
      pinned: false,
      saveStatus: { state: "new", draftAvailable: true },
      backTo: "/review-notes",
      lastEditedAt: null,
      mode: "preview",
    });

    const fresh = await renderView(r, baseNew);
    assert.match(fresh.html, /<a[^>]*href="\/review-notes"[^>]*>/);
    assert.match(fresh.html, /<a[^>]*aria-label="返回列表"[^>]*>/);
    assert.match(fresh.text, /写笔记/);
    assert.match(fresh.text, /未保存/);
    assert.match(fresh.text, /还没有正文/);
    assert.match(fresh.text, /插入图片与交易引用/);
    assert.match(fresh.text, /开始写作/);
    assert.doesNotMatch(fresh.text, /最近编辑/, "新建没有最近编辑时间");
    assert.match(fresh.html, /<input[^>]*aria-label="标题"[^>]*value=""/);

    // 保存状态文案：已保存 / 有未保存修改 / 草稿已保存 / 保存中 / 保存失败
    const saved = await renderView(r, baseViewProps({ saveStatus: { state: "saved", at: SAVED_AT } }));
    assert.match(saved.text, /已保存 15:30/);
    const dirty = await renderView(r, baseViewProps({ saveStatus: { state: "dirty" } }));
    assert.match(dirty.text, /有未保存修改/);
    const draftSaved = await renderView(r, baseViewProps({ saveStatus: { state: "draft-saved", at: SAVED_AT } }));
    assert.match(draftSaved.text, /草稿已保存 15:30/);
    const saving = await renderView(r, baseViewProps({ saveStatus: { state: "saving" }, saving: true }));
    assert.match(saving.text, /保存中…/);
    const saveBtn = saving.html.match(/<button[^>]*aria-label="保存笔记"[^>]*>/)?.[0] ?? "";
    assert.match(saveBtn, /disabled=""/, "保存中禁用重复提交");
    const failed = await renderView(r, baseViewProps({
      saveStatus: { state: "error", at: SAVED_AT, draftAvailable: true },
      error: "台账写入失败",
    }));
    assert.match(failed.text, /保存失败/);
    assert.match(failed.text, /台账写入失败/);
    assert.match(failed.html, /role="alert"/);

    // 本地草稿不可用时诚实显示
    const noDraft = await renderView(r, baseViewProps({ saveStatus: { state: "dirty", draftAvailable: false } }));
    assert.match(noDraft.text, /有未保存修改/);
    assert.match(noDraft.text, /草稿不可用/);
    assert.doesNotMatch(noDraft.text, /草稿已保存/);

    // 草稿恢复条
    const banner = await renderView(r, baseViewProps({
      draftBanner: { savedAt: Date.parse("2026-01-03T02:05:00Z") },
      onRestoreDraft: () => {},
      onDiscardDraft: () => {},
    }));
    assert.match(banner.text, /发现未保存的草稿（10:05）/);
    assert.match(banner.text, /恢复草稿/);
    assert.match(banner.text, /丢弃/);

    // 校验错误 / 上传中 / 上传失败
    const invalid = await renderView(r, baseViewProps({
      title: "",
      titleError: "标题不能为空",
      error: "标题不能为空",
      saveStatus: { state: "dirty" },
    }));
    assert.match(invalid.text, /标题不能为空/);
    assert.match(invalid.html, /aria-invalid="true"/);
    assert.match(invalid.html, /role="alert"/);
    assert.match(invalid.text, /还不能保存/);

    const uploading = await renderView(r, baseViewProps({
      uploading: true,
      uploadError: "「大.zip」超过 25 MB 上限，换一个小一点的",
    }));
    assert.match(uploading.text, /正在上传附件…/);
    assert.match(uploading.text, /超过 25 MB 上限/);
  });
});

test("写作 / 分屏 / 预览、隐私遮罩与专注模式（SSR）", async () => {
  await withRenderer(async (r) => {
    const content = "今日**大盘**震荡，成本 1500 元，持有 100 股。";
    const preview = await renderView(r, baseViewProps({ content, mode: "preview" }));
    assert.match(preview.html, /<strong>大盘<\/strong>/);
    assert.ok(!preview.html.includes('aria-label="正文 Markdown"'), "预览模式不渲染 textarea");

    const split = await renderView(r, baseViewProps({ content, mode: "split" }));
    assert.match(split.html, /aria-label="正文 Markdown"/);
    assert.match(split.html, /<strong>大盘<\/strong>/);
    assert.match(split.html, /lg:grid-cols-2/);

    const hidden = await renderView(r, baseViewProps({ content, mode: "preview", hide: true }));
    assert.match(hidden.text, /••••/);
    assert.doesNotMatch(hidden.text, /成本 1500/);
    assert.doesNotMatch(hidden.text, /100 股/);
    assert.match(hidden.text, /隐私模式 · 预览已遮罩/);

    const focus = await renderView(r, baseViewProps({ focusMode: true }));
    assert.doesNotMatch(focus.html, /aria-label="笔记信息"/, "专注模式隐藏右侧信息栏");
    assert.match(focus.html, /aria-label="退出专注模式"/);
    assert.match(focus.html, /title="退出专注模式（Esc）"/);
    assert.match(focus.html, /aria-label="保存笔记"/);
    assert.match(focus.html, /aria-label="Markdown 工具栏"/);
    assert.doesNotMatch(focus.html, /href="\/review-notes\/n1"/, "专注模式隐藏次要顶栏（返回/面包屑）");
    assert.match(focus.text, /专注模式/);
  });
});

test("编辑页自动识别区：目录加载中 / 加载失败重试 / 有标签时正常显示（SSR）", async () => {
  await withRenderer(async (r) => {
    const loading = await renderView(r, baseViewProps({ recognizedStockTags: [], stockDirectoryLoading: true }));
    assert.match(loading.text, /正在加载本地股票名称目录，稍后自动识别…/);
    assert.match(loading.html, /animate-spin/);

    const failed = await renderView(r, baseViewProps({
      recognizedStockTags: [],
      stockDirectoryError: "目录读取失败",
      onRefreshStockDirectory: () => {},
    }));
    assert.match(failed.text, /股票名称目录未加载出来；正文里的 6 位代码仍会自动识别/);
    assert.match(failed.text, /重试/);
    assert.match(failed.html, /<button[^>]*>重试<\/button>/);
    assert.doesNotMatch(failed.html, /role="alert"/, "目录失败用低噪音提示，不显示吓人的错误弹窗");

    const withTags = await renderView(r, baseViewProps({ stockDirectoryError: "目录读取失败" }));
    assert.match(withTags.text, /紫金矿业/);
    assert.match(withTags.text, /贵州茅台/);
    assert.doesNotMatch(withTags.text, /股票名称目录未加载出来/);

    // 有旧目录缓存（目录非空）时即使刷新失败也降级为正常提示，不误报「没加载出来」
    const withOldCache = await renderView(r, baseViewProps({
      recognizedStockTags: [],
      stockDirectoryError: "目录读取失败",
      stockDirectoryEmpty: false,
    }));
    assert.match(withOldCache.text, /正文提到股票名称或代码后会自动显示在这里，无需手动添加标签。/);
    assert.doesNotMatch(withOldCache.text, /股票名称目录未加载出来/);
  });
});

test("侧栏展开引用选择器、找不到笔记的空状态（SSR）", async () => {
  await withRenderer(async (r) => {
    const open = await renderView(r, baseViewProps({ refPickerOpen: true }));
    assert.match(open.html, /aria-expanded="true"[^>]*aria-label="引用交易记录"|aria-label="引用交易记录"[^>]*aria-expanded="true"/);
    assert.match(open.html, /aria-label="搜索交易记录"/);
    assert.match(open.html, /aria-label="交易来源"/);
    assert.match(open.html, /aria-label="添加交易记录"/);
    assert.match(open.html, /aria-expanded="false"[^>]*aria-label="添加交易记录"|aria-label="添加交易记录"[^>]*aria-expanded="false"/);
    assert.match(open.text, /添加交易记录/);
    assert.match(open.text, /全部/);
    assert.match(open.text, /交割单/);
    assert.match(open.text, /自行上传/);
    assert.doesNotMatch(open.html, /aria-label="搜索股票并引用"|SymbolSearch/, "引用选择器不再有股票搜索");
    assert.doesNotMatch(open.text, /也可以直接输入合法代码/);
    assert.doesNotMatch(open.html, />股票<\/button>/, "不再有股票 tab");
    assert.doesNotMatch(open.html, /role="dialog"/, "侧栏内联引用选择器不是弹框");

    const missing = await renderView(r, baseViewProps({
      missing: true,
      note: null,
      backTo: "/review-notes",
    }));
    assert.match(missing.text, /找不到这篇复盘笔记/);
    assert.match(missing.html, /href="\/review-notes"/);
    assert.doesNotMatch(missing.html, /aria-modal|role="dialog"/);
  });
});

test("页面容器首屏：新建预填 query（date / stock / trade）与编辑找不到笔记（SSR）", async () => {
  await withRenderer(async (r) => {
    const { MemoryRouter, Routes, Route } = await r.load("react-router-dom");
    const { ReviewNoteEditor } = await r.load("/src/verticals/finance/pages/ReviewNoteEditor.tsx");

    const newHtml = r.html(
      () => createElement(
        MemoryRouter,
        { initialEntries: ["/review-notes/new?date=2026-01-02&stock=601899&name=%E7%B4%AB%E9%87%91%E7%9F%BF%E4%B8%9A&trade=t1"] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: "/review-notes/new", element: createElement(ReviewNoteEditor) }),
        ),
      ),
      {},
    );
    const newText = textOf(newHtml);
    assert.doesNotMatch(newHtml, /role="dialog"|aria-modal/);
    assert.match(newText, /2026-01-02/);
    assert.match(newText, /关联标的：紫金矿业（601899）/, "?stock=&name= 预填正文而不是生成股票引用");
    assert.match(newHtml, /href="\/stock\/601899"/, "预填正文自动识别股票标签");
    assert.match(newText, /紫金矿业/);
    assert.match(newHtml, /aria-label="移除引用 t1"/);
    assert.doesNotMatch(newHtml, /aria-label="移除引用 601899"/, "不生成股票引用");
    assert.match(newHtml, /href="\/review-notes"/);
    assert.match(newText, /未保存/);

    // 只有 ?stock= 没有 name 时也预填代码，自动识别
    const codeOnlyHtml = r.html(
      () => createElement(
        MemoryRouter,
        { initialEntries: ["/review-notes/new?stock=600519"] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: "/review-notes/new", element: createElement(ReviewNoteEditor) }),
        ),
      ),
      {},
    );
    assert.match(textOf(codeOnlyHtml), /关联标的：600519/);
    assert.match(codeOnlyHtml, /href="\/stock\/600519"/);

    const missingHtml = r.html(
      () => createElement(
        MemoryRouter,
        { initialEntries: ["/review-notes/nope/edit"] },
        createElement(
          Routes,
          null,
          createElement(Route, { path: "/review-notes/:id/edit", element: createElement(ReviewNoteEditor) }),
        ),
      ),
      {},
    );
    const missingText = textOf(missingHtml);
    assert.match(missingText, /找不到这篇复盘笔记/);
    assert.match(missingHtml, /href="\/review-notes"/);
    assert.doesNotMatch(missingHtml, /role="dialog"|aria-modal/);
  });
});
