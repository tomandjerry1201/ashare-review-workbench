/**
 * 编辑器附件辅助：上传前校验、后端 asset → NoteAttachment 映射；
 * 清理规则继续从 `../attachments.ts` 统一导出。
 */
import type { NoteAttachment } from "../../lib/notes.ts";
import { assetKindOf, MAX_NOTE_ASSET_BYTES, type NoteAsset } from "../../lib/noteAssets.ts";

export {
  assetsToDeleteAfterSave,
  assetsToDeleteOnCancel,
  embeddedAssetIdsInContent,
  imageAttachmentsForStrip,
  validateAttachmentFile,
} from "../attachments.ts";

/** 把后端返回的 asset 元数据映射为台账里的附件元数据（只保留白名单字段） */
export function attachmentFromAsset(asset: NoteAsset, fallbackName?: string): NoteAttachment {
  const name = typeof asset.name === "string" && asset.name.trim()
    ? asset.name.trim()
    : typeof fallbackName === "string" && fallbackName.trim()
      ? fallbackName.trim()
      : "未命名文件";
  const kind = asset.kind === "image" || asset.kind === "file" ? asset.kind : assetKindOf(name, asset.mime);
  const att: NoteAttachment = { id: asset.id, name, kind };
  if (asset.mime) att.mime = asset.mime;
  if (typeof asset.size === "number" && Number.isFinite(asset.size)) att.size = asset.size;
  return att;
}

/** 单个附件文件大小上限（与提示、后端、noteAssets 同一口径） */
export const MAX_ATTACHMENT_MB = Math.round(MAX_NOTE_ASSET_BYTES / 1024 / 1024);
