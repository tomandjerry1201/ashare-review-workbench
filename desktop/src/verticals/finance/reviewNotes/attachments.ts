/**
 * 复盘笔记附件的清理与展示规则（纯函数，方便单测）。
 */
import type { Note, NoteAttachment } from "../lib/notes.ts";

/** 正文里以 `note-asset:<id>` 形式引用到的附件 id（内嵌图片 / 附件链接都算） */
export function embeddedAssetIdsInContent(content: string): Set<string> {
  const out = new Set<string>();
  const re = /note-asset:([^\s"'<>()\]]+)/g;
  for (const m of String(content ?? "").matchAll(re)) {
    const id = m[1];
    if (id) out.add(id);
  }
  return out;
}

/**
 * 附件区还需要展示的图片附件：正文里已经内嵌（`note-asset:<id>`）的不再重复渲染缩略图。
 * 文件附件不受影响，仍由调用方单独列出。
 */
export function imageAttachmentsForStrip(note: Pick<Note, "content" | "attachments">): NoteAttachment[] {
  const embedded = embeddedAssetIdsInContent(note.content);
  return (note.attachments ?? []).filter((a) => a.kind === "image" && !embedded.has(a.id));
}

/** 保存成功后要删除的附件 id：原有但本次被移除的 + 本次新上传但最终未保留的 */
export function assetsToDeleteAfterSave(initialIds: string[], uploadedIds: string[], keptIds: string[]): string[] {
  const keep = new Set(keptIds);
  const out = new Set<string>();
  for (const id of initialIds) if (!keep.has(id)) out.add(id);
  for (const id of uploadedIds) if (!keep.has(id)) out.add(id);
  return [...out];
}

/** 取消 / 未保存关闭时只删除本次新上传、从未落盘的附件；已有笔记的原附件绝不能删 */
export function assetsToDeleteOnCancel(uploadedIds: string[]): string[] {
  return [...new Set(uploadedIds)];
}
