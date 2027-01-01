// 复盘笔记数据层测试：合并 review_note_extra、note 记录不带 refs/attachments、保存失败回滚、删除清理。
import assert from "node:assert/strict";
import test from "node:test";

import { backend, type LedgerData, type LedgerRecord } from "../src/verticals/finance/lib/backend.ts";
import {
  applyNotesHydrate,
  beginNotesHydrate,
  clearNotes,
  deleteNote,
  loadNotes,
  noteRefsSymbol,
  noteRefsTrade,
  saveReviewNote,
  type Note,
} from "../src/verticals/finance/lib/notes.ts";
import {
  assetsToDeleteAfterSave,
  assetsToDeleteOnCancel,
  embeddedAssetIdsInContent,
  imageAttachmentsForStrip,
} from "../src/verticals/finance/reviewNotes/attachments.ts";

const A1 = "1".repeat(32);
const A2 = "2".repeat(32);

const rec = (kind: string, id: string, fields: Record<string, unknown>, created = "2026-01-01T00:00:00+08:00", updated = "2026-01-01T00:00:00+08:00"): LedgerRecord => ({
  id, kind, created_at: created, updated_at: updated, ...fields,
});

function ledgerOf(notes: LedgerRecord[], extras: LedgerRecord[] = []): LedgerData {
  return {
    kinds: {},
    labels: { fields: {}, enums: { review: "复盘", highlight: "今日要点" } },
    records: { note: notes, review_note_extra: extras },
    issues: {},
  };
}

function hydrate(notes: LedgerRecord[], extras: LedgerRecord[] = []): void {
  applyNotesHydrate(beginNotesHydrate(), ledgerOf(notes, extras));
}

type SaveCall = { kind: string; record: Record<string, unknown> };
type DeleteCall = { kind: string; id: string };

function mockBackend(opts: {
  failExtra?: boolean;
  failNoteDelete?: boolean;
  assetDeleteFailIds?: string[];
} = {}) {
  const orig = {
    ledgerSave: backend.ledgerSave,
    ledgerDelete: backend.ledgerDelete,
    noteAssetDelete: backend.noteAssetDelete,
    ledger: backend.ledger,
  };
  const saves: SaveCall[] = [];
  const deletes: DeleteCall[] = [];
  const assetDeletes: string[] = [];
  let noteSeq = 0;
  let extraSeq = 0;
  backend.ledgerSave = async (kind: string, record: Record<string, unknown>) => {
    saves.push({ kind, record: { ...record } });
    if (kind === "review_note_extra" && opts.failExtra) throw new Error("extra 写入失败");
    const now = "2026-01-02T10:00:00+08:00";
    const id = typeof record.id === "string" && record.id
      ? record.id
      : kind === "note" ? `note_${++noteSeq}` : `extra_${++extraSeq}`;
    return { id, kind, created_at: now, updated_at: now, ...record } as LedgerRecord;
  };
  backend.ledgerDelete = async (kind: string, id: string) => {
    deletes.push({ kind, id });
    if (opts.failNoteDelete && kind === "note") throw new Error("删除失败");
    return { removed: true };
  };
  backend.noteAssetDelete = async (id: string) => {
    assetDeletes.push(id);
    if (opts.assetDeleteFailIds?.includes(id)) throw new Error("附件删除失败");
    return { removed: true };
  };
  backend.ledger = async () => ledgerOf([]);
  return {
    saves, deletes, assetDeletes,
    restore: () => {
      backend.ledgerSave = orig.ledgerSave;
      backend.ledgerDelete = orig.ledgerDelete;
      backend.noteAssetDelete = orig.noteAssetDelete;
      backend.ledger = orig.ledger;
    },
  };
}

test("applyNotesHydrate：合并 review_note_extra 的 refs / attachments，清洗字段，旧记录补默认值", () => {
  hydrate([], []);
  hydrate(
    [
      rec("note", "n1", {
        category: "review", title: "复盘一", body: "正文", review_date: "2026-01-01",
        tags: [" 大盘 ", "大盘", "情绪"], pinned: true, layout: "compact", symbol: "sh600519",
      }, "2026-01-01T00:00:00+08:00", "2026-01-01T05:00:00+08:00"),
      rec("note", "n2", { category: "review", title: "旧复盘", body: "旧正文" }),
      rec("note", "x1", { category: "highlight", title: "要点", body: "..." }),
    ],
    [
      rec("review_note_extra", "ex1", {
        note_id: "n1",
        refs: [
          { type: "stock", symbol: "sh600519", name: "贵州茅台" },
          { type: "stock", symbol: "600519", name: "重复" },
          { type: "trade", trade_id: "t1", amount: 99999, shares: 100 },
          { type: "trade", trade_id: " t1 " },
        ],
        attachments: [
          { id: A1, name: "盘面.png", kind: "image", mime: "image/png", size: 1234, path: "/secret/path" },
          { id: "bad", name: "", kind: "file" },
        ],
      }),
    ],
  );
  const notes = loadNotes();
  const n1 = notes.find((n) => n.id === "n1")!;
  assert.equal(n1.kind, "复盘");
  assert.equal(n1.category, "review");
  assert.equal(n1.reviewDate, "2026-01-01");
  assert.deepEqual(n1.tags, ["大盘", "情绪"]);
  assert.equal(n1.pinned, true);
  assert.equal(n1.layout, "compact");
  assert.equal(n1.symbol, "600519");
  assert.equal(n1.updatedAt, Date.parse("2026-01-01T05:00:00+08:00"));
  assert.deepEqual(n1.refs, [
    { type: "stock", symbol: "600519", name: "贵州茅台" },
    { type: "trade", trade_id: "t1" },
  ]);
  assert.deepEqual(n1.attachments, [{ id: A1, name: "盘面.png", kind: "image", mime: "image/png", size: 1234 }]);
  assert.ok(!JSON.stringify(n1).includes("99999"), "交易金额不会被带进笔记");
  assert.ok(!JSON.stringify(n1).includes("/secret/path"), "附件白名单外的字段被丢弃");
  assert.ok(noteRefsSymbol(n1, "sh600519"));
  assert.ok(noteRefsSymbol(n1, "600519"));
  assert.ok(!noteRefsSymbol(n1, "300308"));
  assert.ok(noteRefsTrade(n1, "t1"));
  assert.ok(!noteRefsTrade(n1, "t2"));

  const n2 = notes.find((n) => n.id === "n2")!;
  assert.deepEqual(n2.tags, []);
  assert.deepEqual(n2.refs, []);
  assert.deepEqual(n2.attachments, []);
  assert.equal(n2.pinned, false);
  assert.equal(n2.layout, "full");
  assert.equal(n2.reviewDate, "");
  assert.equal(notes.find((n) => n.id === "x1")!.kind, "今日要点");
});

test("applyNotesHydrate：过期 ticket 丢弃，不覆盖新缓存", () => {
  const stale = beginNotesHydrate();
  const fresh = beginNotesHydrate();
  applyNotesHydrate(fresh, ledgerOf([rec("note", "new", { category: "review", title: "新的", body: "" })]));
  applyNotesHydrate(stale, ledgerOf([rec("note", "old", { category: "review", title: "旧的", body: "" })]));
  assert.deepEqual(loadNotes().map((n) => n.id), ["new"]);
});

test("saveReviewNote：note 记录只存安全字段，refs / attachments 写隐藏的 review_note_extra；更新带 extra.id", async () => {
  hydrate([], []);
  const m = mockBackend();
  try {
    const saved = await saveReviewNote({
      title: "  新复盘  ",
      content: "# 今日复盘",
      reviewDate: "2026-01-02",
      tags: [" a ", "a", "b"],
      refs: [
        { type: "stock", symbol: "sh600519", name: "贵州茅台" },
        { type: "trade", trade_id: "t1", amount: 12345, shares: 100 } as unknown as never,
      ],
      attachments: [{ id: A1, name: "盘面.png", kind: "image", mime: "image/png", size: 10 }],
      pinned: true,
      layout: "compact",
    });
    assert.equal(m.saves.length, 2);
    const [noteSave, extraSave] = m.saves;
    assert.equal(noteSave!.kind, "note");
    assert.equal("refs" in noteSave!.record, false, "note 记录绝不能带 refs");
    assert.equal("attachments" in noteSave!.record, false, "note 记录绝不能带 attachments");
    assert.equal(noteSave!.record.category, "review");
    assert.equal(noteSave!.record.title, "新复盘");
    assert.equal(noteSave!.record.body, "# 今日复盘");
    assert.equal(noteSave!.record.review_date, "2026-01-02");
    assert.deepEqual(noteSave!.record.tags, ["a", "b"]);
    assert.equal(noteSave!.record.pinned, true);
    assert.equal(noteSave!.record.layout, "compact");
    assert.equal(noteSave!.record.symbol, "600519");
    assert.equal("id" in noteSave!.record, false);

    assert.equal(extraSave!.kind, "review_note_extra");
    assert.equal(extraSave!.record.note_id, "note_1");
    assert.equal("id" in extraSave!.record, false);
    assert.deepEqual(extraSave!.record.refs, [
      { type: "stock", symbol: "600519", name: "贵州茅台" },
      { type: "trade", trade_id: "t1" },
    ]);
    assert.ok(!JSON.stringify(extraSave!.record).includes("12345"), "交易金额不进 extra");
    assert.deepEqual(extraSave!.record.attachments, [
      { id: A1, name: "盘面.png", kind: "image", mime: "image/png", size: 10 },
    ]);
    assert.equal(saved.id, "note_1");
    assert.deepEqual(saved.refs, extraSave!.record.refs);
    assert.equal(saved.attachments?.[0]?.id, A1);
    assert.equal(loadNotes()[0]?.id, "note_1");

    // 更新：带 id 写 note，extra 也带已有 id 更新
    await saveReviewNote({
      id: "note_1",
      title: "改标题",
      content: "改正文",
      reviewDate: "",
      refs: [{ type: "stock", symbol: "300308", name: "中际旭创" }],
      attachments: [],
    });
    assert.equal(m.saves.length, 4);
    const [noteUpd, extraUpd] = m.saves.slice(2);
    assert.equal(noteUpd!.kind, "note");
    assert.equal(noteUpd!.record.id, "note_1");
    assert.equal(noteUpd!.record.symbol, "300308");
    assert.equal(noteUpd!.record.title, "改标题");
    assert.equal(extraUpd!.kind, "review_note_extra");
    assert.equal(extraUpd!.record.id, "extra_1");
    assert.equal(extraUpd!.record.note_id, "note_1");
    assert.deepEqual(extraUpd!.record.refs, [{ type: "stock", symbol: "300308", name: "中际旭创" }]);
    assert.equal(loadNotes()[0]?.title, "改标题");
  } finally {
    m.restore();
  }
});

test("saveReviewNote：校验失败不写台账；extra 失败时新笔记回滚并删新附件，编辑保留真实状态并抛错", async () => {
  hydrate([], []);
  const m0 = mockBackend();
  try {
    await assert.rejects(saveReviewNote({ title: "   ", content: "x" }), /标题不能为空/);
    await assert.rejects(saveReviewNote({ title: "x".repeat(161), content: "x" }), /160/);
    await assert.rejects(saveReviewNote({ title: "标题", content: "x", reviewDate: "2026-02-31" }), /复盘日/);
    assert.equal(m0.saves.length, 0);
  } finally {
    m0.restore();
  }

  // 新笔记：extra 写失败 → 回滚 note 并删本次新上传附件
  hydrate([], []);
  const m1 = mockBackend({ failExtra: true });
  try {
    await assert.rejects(
      saveReviewNote({
        title: "新复盘", content: "正文",
        refs: [{ type: "stock", symbol: "600519" }],
        attachments: [{ id: A1, name: "图.png", kind: "image", size: 10 }],
      }),
      /extra 写入失败/,
    );
    assert.deepEqual(m1.deletes, [{ kind: "note", id: "note_1" }]);
    assert.deepEqual(m1.assetDeletes, [A1]);
    assert.equal(loadNotes().length, 0, "回滚后缓存不出现未保存笔记");
  } finally {
    m1.restore();
  }

  // 编辑已有笔记：note 更新成功、extra 失败 → 抛错，缓存反映后端真实状态（新正文 + 旧关联）
  hydrate(
    [rec("note", "n1", { category: "review", title: "旧标题", body: "旧正文" })],
    [rec("review_note_extra", "ex1", {
      note_id: "n1",
      refs: [{ type: "stock", symbol: "600519", name: "贵州茅台" }],
      attachments: [{ id: A2, name: "旧文件.pdf", kind: "file", size: 20 }],
    })],
  );
  const m2 = mockBackend({ failExtra: true });
  try {
    await assert.rejects(
      saveReviewNote({
        id: "n1", title: "新标题", content: "新正文",
        refs: [{ type: "stock", symbol: "300308", name: "中际旭创" }],
        attachments: [],
      }),
      /extra 写入失败/,
    );
    const n1 = loadNotes().find((n) => n.id === "n1")!;
    assert.equal(n1.title, "新标题", "note 已经写入，缓存反映真实状态");
    assert.equal(n1.content, "新正文");
    assert.deepEqual(n1.refs, [{ type: "stock", symbol: "600519", name: "贵州茅台" }], "extra 未写成功，关联仍是旧的");
    assert.equal(n1.attachments?.[0]?.id, A2);
    assert.equal(m2.assetDeletes.length, 0, "编辑失败不删任何附件文件");
    assert.equal(m2.deletes.length, 0, "编辑失败不回滚已写入的 note");
  } finally {
    m2.restore();
  }
});

test("deleteNote / clearNotes：同步清理 extra 与附件，附件删除失败不阻塞", async () => {
  hydrate(
    [
      rec("note", "n1", { category: "review", title: "一", body: "" }),
      rec("note", "n2", { category: "review", title: "二", body: "" }),
      rec("note", "x1", { category: "highlight", title: "要点", body: "" }),
    ],
    [
      rec("review_note_extra", "ex1", {
        note_id: "n1",
        refs: [{ type: "trade", trade_id: "t1" }],
        attachments: [{ id: A1, name: "a.png", kind: "image", size: 1 }, { id: A2, name: "b.pdf", kind: "file", size: 2 }],
      }),
    ],
  );
  const m = mockBackend({ assetDeleteFailIds: [A1] });
  try {
    await deleteNote("n1");
    assert.deepEqual(m.deletes, [
      { kind: "note", id: "n1" },
      { kind: "review_note_extra", id: "ex1" },
    ]);
    assert.deepEqual(m.assetDeletes.sort(), [A1, A2].sort());
    assert.deepEqual(loadNotes().map((n) => n.id).sort(), ["n2", "x1"]);

    // 没有 extra 的笔记删除不调 review_note_extra / 附件
    m.deletes.length = 0;
    m.assetDeletes.length = 0;
    await deleteNote("x1");
    assert.deepEqual(m.deletes, [{ kind: "note", id: "x1" }]);
    assert.equal(m.assetDeletes.length, 0);

    // clearNotes：清理剩余笔记，只处理有 extra 的
    hydrate(
      [
        rec("note", "n3", { category: "review", title: "三", body: "" }),
        rec("note", "n4", { category: "review", title: "四", body: "" }),
      ],
      [rec("review_note_extra", "ex3", { note_id: "n3", refs: [], attachments: [{ id: A2, name: "c.pdf", kind: "file", size: 3 }] })],
    );
    m.deletes.length = 0;
    m.assetDeletes.length = 0;
    await clearNotes();
    assert.deepEqual(loadNotes(), []);
    assert.deepEqual(m.deletes, [
      { kind: "note", id: "n3" },
      { kind: "review_note_extra", id: "ex3" },
      { kind: "note", id: "n4" },
    ]);
    assert.deepEqual(m.assetDeletes, [A2]);
  } finally {
    m.restore();
  }
});

test("附件清理规则：保存成功才删被移除的旧附件；取消只删本次新上传", () => {
  assert.deepEqual(
    assetsToDeleteAfterSave(["old1", "old2"], ["new1", "new2"], ["old2", "new2"]).sort(),
    ["new1", "old1"],
  );
  assert.deepEqual(assetsToDeleteAfterSave(["old1"], [], ["old1"]), []);
  assert.deepEqual(assetsToDeleteOnCancel(["new1", "new1", "new2"]).sort(), ["new1", "new2"]);
  assert.deepEqual(assetsToDeleteOnCancel([]), []);
});

test("附件展示规则：正文已内嵌的图片不在附件区重复展示，未引用图片保留", () => {
  const attachments = [
    { id: "img1", name: "a.png", kind: "image" as const },
    { id: "img2", name: "b.png", kind: "image" as const },
    { id: "file1", name: "c.pdf", kind: "file" as const },
  ];
  const content = "正文 ![盘面](note-asset:img1)，文件 [交割单](note-asset:file1)";
  assert.deepEqual([...embeddedAssetIdsInContent(content)].sort(), ["file1", "img1"]);
  assert.deepEqual(imageAttachmentsForStrip({ content, attachments }).map((a) => a.id), ["img2"]);
  // 图片全部内嵌时不剩图片缩略图；文件附件不是图片，不进入图片列表
  assert.deepEqual(
    imageAttachmentsForStrip({ content: "![a](note-asset:img1)\n![b](note-asset:img2)", attachments }),
    [],
  );
  // 没有内嵌引用时全部图片都保留
  assert.deepEqual(
    imageAttachmentsForStrip({ content: "纯文字", attachments }).map((a) => a.id),
    ["img1", "img2"],
  );
});

test("旧 addNote 记录仍可读回并安全补默认值", async () => {
  const m = mockBackend();
  try {
    hydrate([rec("note", "old", { category: "review", title: "旧复盘", body: "旧正文" })], []);
    const old: Note = loadNotes()[0]!;
    assert.equal(old.title, "旧复盘");
    assert.equal(old.reviewDate, "");
    assert.deepEqual(old.tags, []);
    assert.deepEqual(old.refs, []);
    assert.equal(old.layout, "full");
    assert.equal(old.pinned, false);
  } finally {
    m.restore();
  }
});
