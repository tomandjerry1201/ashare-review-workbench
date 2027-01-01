/**
 * 研究记录附件(图片 / 文件)的界面侧小工具。
 *
 * 原文件只由本机服务层保存与解析;页面只保存附件的元数据(或引用 id),
 * 显示图片时直接走同源 `/api` 代理(`noteAssetUrl`),不额外创建 object URL,也就没有泄漏。
 */
import { apiUrl } from "./base.ts";
import { backend } from "./backend.ts";

export type NoteAssetKind = "image" | "file";

export interface NoteAsset {
  id: string;
  name: string;
  kind: NoteAssetKind;
  mime: string;
  size: number;
}

/** 单个附件上限 25 MB(与界面提示、后端限制同一口径) */
export const MAX_NOTE_ASSET_BYTES = 25 * 1024 * 1024;

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp)$/i;

/** 图片后缀(png/jpg/jpeg/gif/webp)或 `image/*` MIME → image,其余一律 file */
export function assetKindOf(name: string, mime?: string): NoteAssetKind {
  const type = typeof mime === "string" ? mime.trim().toLowerCase() : "";
  if (type.startsWith("image/")) return "image";
  const base = typeof name === "string" ? name.trim() : "";
  return IMAGE_EXT.test(base) ? "image" : "file";
}

/** 取回/下载附件的同源地址(走 `/api` 代理,不绕过鉴权与基路径) */
export function noteAssetUrl(id: string, opts?: { download?: boolean }): string {
  const safeId = String(id ?? "").trim();
  return apiUrl(`/note-assets/${encodeURIComponent(safeId)}${opts?.download ? "?download=1" : ""}`);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * `File` → base64 字符串(**不含** `data:...;base64,` 前缀)。
 * 浏览器用 FileReader;没有 FileReader 的运行环境(如 Node 测试)按 ArrayBuffer 分块转换。
 */
export function fileToBase64(file: File): Promise<string> {
  if (typeof FileReader !== "undefined") {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
      reader.onabort = () => reject(new Error("读取文件被取消"));
      reader.readAsDataURL(file);
    });
  }
  if (typeof file?.arrayBuffer !== "function") return Promise.reject(new Error("当前环境读不了这个文件"));
  return file.arrayBuffer().then((buf) => bytesToBase64(new Uint8Array(buf)));
}

/** 校验并上传一个附件,返回后端给的元数据(不把原文件写进任何前端存储) */
export async function uploadNoteAsset(file: File): Promise<NoteAsset> {
  if (!file) throw new Error("没有选择文件");
  const name = typeof file.name === "string" && file.name.trim() ? file.name.trim() : "未命名文件";
  const size = typeof file.size === "number" ? file.size : 0;
  if (!(size > 0)) throw new Error("文件是空的，换一个再试");
  if (size > MAX_NOTE_ASSET_BYTES) {
    throw new Error(`文件超过 ${Math.round(MAX_NOTE_ASSET_BYTES / 1024 / 1024)} MB 上限，换一个小一点的`);
  }
  const contentBase64 = await fileToBase64(file);
  if (!contentBase64) throw new Error("文件内容为空，换一个再试");
  const meta = await backend.noteAssetUpload(name, contentBase64);
  if (!meta || typeof meta.id !== "string" || !meta.id) throw new Error("上传后没有返回附件编号");
  const mime = typeof meta.mime === "string" ? meta.mime : (typeof file.type === "string" ? file.type : "");
  const metaName = typeof meta.name === "string" && meta.name ? meta.name : name;
  const kind: NoteAssetKind = meta.kind === "image" || meta.kind === "file" ? meta.kind : assetKindOf(metaName, mime);
  const metaSize = typeof meta.size === "number" && Number.isFinite(meta.size) ? meta.size : size;
  return { id: meta.id, name: metaName, kind, mime, size: metaSize };
}

/** 删除附件;后端失败原样抛出,成功返回是否真的删掉了 */
export async function removeNoteAsset(id: string): Promise<boolean> {
  const key = String(id ?? "").trim();
  if (!key) return false;
  const res = await backend.noteAssetDelete(key);
  return !!res?.removed;
}
