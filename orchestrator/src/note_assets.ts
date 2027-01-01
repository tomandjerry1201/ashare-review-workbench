/**
 * 笔记附件(本地文件存储):图片与常见文档 / 压缩包。
 *
 * 边界:
 * - 所有原文件与元数据都只写进 `<dataRoot>/note-assets/`,不进代码仓库
 * - 原文件名只留元数据,不参与磁盘路径(路径只用随机 32 位十六进制 id)
 * - 原子写入:先写文件、再写 sidecar 元数据;任何一步失败都清理已写内容
 * - 拒绝符号链接、路径越界、非普通文件,以及白名单之外的扩展名
 * - 不做文本提取、不联网;调用方只拿受控元数据和本地文件路径
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { NOFOLLOW_FLAG } from "./fsutil.ts";

export const NOTE_ASSET_MAX_BYTES = 25 * 1024 * 1024;
const ASSET_ID_RE = /^[0-9a-f]{32}$/;
const META_KEYS = ["id", "name", "kind", "mime", "size", "created_at"] as const;

export class NoteAssetError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "NoteAssetError";
    this.code = code;
  }
}

export interface NoteAssetMeta {
  id: string;
  name: string;
  kind: "image" | "file";
  mime: string;
  size: number;
  created_at: string;
}

export interface NoteAssetFile extends NoteAssetMeta {
  /** 本地文件路径(仅用于同文件描述符校验后的读取) */
  path: string;
}

interface TypeRule {
  kind: "image" | "file";
  mime: string;
  magic?: (buf: Buffer) => boolean;
}

const startsWith = (buf: Buffer, bytes: readonly number[]): boolean =>
  buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b);
const asciiAt = (buf: Buffer, offset: number, text: string): boolean =>
  buf.length >= offset + text.length && buf.subarray(offset, offset + text.length).toString("latin1") === text;

const jpegMagic = (buf: Buffer): boolean => startsWith(buf, [0xff, 0xd8, 0xff]);

/** 扩展名 -> 受控类型与 MIME。图片必须过魔数校验;其余文档 / 压缩包只按扩展名分类。 */
const TYPE_RULES: Record<string, TypeRule> = {
  ".png": { kind: "image", mime: "image/png", magic: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  ".jpg": { kind: "image", mime: "image/jpeg", magic: jpegMagic },
  ".jpeg": { kind: "image", mime: "image/jpeg", magic: jpegMagic },
  ".gif": { kind: "image", mime: "image/gif", magic: (b) => asciiAt(b, 0, "GIF87a") || asciiAt(b, 0, "GIF89a") },
  ".webp": { kind: "image", mime: "image/webp", magic: (b) => asciiAt(b, 0, "RIFF") && asciiAt(b, 8, "WEBP") },
  ".pdf": { kind: "file", mime: "application/pdf" },
  ".txt": { kind: "file", mime: "text/plain; charset=utf-8" },
  ".md": { kind: "file", mime: "text/markdown; charset=utf-8" },
  ".markdown": { kind: "file", mime: "text/markdown; charset=utf-8" },
  ".csv": { kind: "file", mime: "text/csv; charset=utf-8" },
  ".xlsx": { kind: "file", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  ".xls": { kind: "file", mime: "application/vnd.ms-excel" },
  ".docx": { kind: "file", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  ".doc": { kind: "file", mime: "application/msword" },
  ".pptx": { kind: "file", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
  ".ppt": { kind: "file", mime: "application/vnd.ms-powerpoint" },
  ".zip": { kind: "file", mime: "application/zip" },
};

/** 明确拒绝的网页 / 脚本 / 可执行类扩展名(其余不在白名单里的同样拒绝) */
const BLOCKED_EXTENSIONS = new Set([
  ".html", ".htm", ".xhtml", ".svg", ".js", ".mjs", ".cjs", ".css", ".wasm",
  ".exe", ".dll", ".bat", ".cmd", ".ps1", ".sh", ".bash", ".zsh", ".jar",
  ".msi", ".dmg", ".app", ".com", ".scr", ".vbs", ".wsf", ".hta", ".lnk",
  ".php", ".py", ".rb", ".pl", ".so", ".dylib", ".apk", ".deb", ".rpm",
]);

const dataBase = (dataRoot: string): string =>
  fs.existsSync(dataRoot) ? fs.realpathSync(dataRoot) : path.resolve(dataRoot);
const rootOf = (dataRoot: string): string => path.join(dataBase(dataRoot), "note-assets");

function lstatIfExists(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
}

/** 用户数据区也可能被塞进符号链接;读 / 写 / 删都不能因此越出 dataRoot。 */
function rejectSymlinks(dataRoot: string, target: string): void {
  const base = dataBase(dataRoot);
  const full = path.resolve(target);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new NoteAssetError("asset_path_invalid", "附件路径越出用户数据目录");
  }
  const relPath = path.relative(base, full);
  let cur = base;
  for (const part of relPath.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    const st = lstatIfExists(cur);
    if (st?.isSymbolicLink()) {
      throw new NoteAssetError("asset_path_symlink", "附件目录中存在符号链接，已拒绝访问");
    }
  }
}

function inside(dataRoot: string, relPath: string): string {
  if (!/^(files\/[0-9a-f]{32}|meta\/[0-9a-f]{32}\.json)$/.test(relPath)) {
    throw new NoteAssetError("asset_path_invalid", "附件路径无效");
  }
  const root = rootOf(dataRoot);
  const full = path.resolve(root, relPath);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new NoteAssetError("asset_path_invalid", "附件路径越界");
  }
  rejectSymlinks(dataRoot, full);
  return full;
}

function assetId(input: unknown): string {
  const id = String(input ?? "");
  if (!ASSET_ID_RE.test(id)) throw new NoteAssetError("bad_asset_id", "附件 id 无效");
  return id;
}

/**
 * 文件名安全化:去掉目录部分与控制字符,保留可读的原始显示名。
 * 原文件名从不参与磁盘路径;这里只保证展示字段干净、长度符合契约。
 */
function cleanName(input: unknown): string {
  if (typeof input !== "string") throw new NoteAssetError("bad_asset_name", "附件文件名无效");
  let name = input.replace(/\\/g, "/");
  name = name.slice(name.lastIndexOf("/") + 1);
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
  const length = [...name].length;
  if (!name || name === "." || name === ".." || length > 120) {
    throw new NoteAssetError("bad_asset_name", "附件文件名无效(需 1-120 个字符)");
  }
  return name;
}

function extRule(name: string): { ext: string; rule: TypeRule } {
  const ext = path.extname(name).toLowerCase();
  if (!ext) {
    throw new NoteAssetError("unsupported_asset_type", "附件缺少扩展名，或文件类型不在支持范围内");
  }
  if (BLOCKED_EXTENSIONS.has(ext)) {
    throw new NoteAssetError("blocked_asset_type", "出于安全考虑，不支持网页、脚本或可执行文件");
  }
  const rule = Object.prototype.hasOwnProperty.call(TYPE_RULES, ext) ? TYPE_RULES[ext] : undefined;
  if (!rule) {
    throw new NoteAssetError("unsupported_asset_type", `不支持的文件类型:${ext}`);
  }
  return { ext, rule };
}

function decodeBase64(input: unknown): Buffer {
  if (typeof input !== "string") {
    throw new NoteAssetError("bad_asset_content", "附件内容不是合法的 base64 文件");
  }
  const raw = input;
  const comma = raw.indexOf(",");
  const payload = raw.startsWith("data:") ? raw.slice(comma + 1) : raw;
  if (raw.startsWith("data:") && (comma < 0 || !raw.slice(0, comma).includes(";base64"))) {
    throw new NoteAssetError("bad_asset_content", "附件内容不是合法的 base64 文件");
  }
  if (!payload) throw new NoteAssetError("empty_asset", "附件文件是空的");
  if (payload.length > Math.ceil(NOTE_ASSET_MAX_BYTES * 4 / 3) + 16) {
    throw new NoteAssetError("asset_too_large", "单个附件不能超过 25MB");
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
    throw new NoteAssetError("bad_asset_content", "附件内容不是合法的 base64 文件");
  }
  const buf = Buffer.from(payload, "base64");
  if (!buf.length) throw new NoteAssetError("empty_asset", "附件文件是空的");
  if (buf.length > NOTE_ASSET_MAX_BYTES) throw new NoteAssetError("asset_too_large", "单个附件不能超过 25MB");
  return buf;
}

/** 原子写入:临时文件 + fsync + rename;失败时删除临时文件,不留半截。 */
function writeAtomic(p: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = path.join(path.dirname(p), `.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.part`);
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    let offset = 0;
    while (offset < buf.length) offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, p);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 保留原错误 */ } }
    try { fs.unlinkSync(tmp); } catch { /* 保留原错误 */ }
    throw e;
  }
}

function unlinkQuietly(...paths: string[]): void {
  for (const p of paths) {
    try { fs.unlinkSync(p); } catch { /* 保留原错误 */ }
  }
}

/** 确保 `<dataRoot>/note-assets/{files,meta}` 是真实目录(拒绝符号链接 / 非目录)。 */
function ensureLayout(dataRoot: string): void {
  const root = rootOf(dataRoot);
  const dirs = [root, path.join(root, "files"), path.join(root, "meta")];
  // 先看现状:已有路径是符号链接 / 普通文件就一个目录都不建
  for (const dir of dirs) {
    const st = lstatIfExists(dir);
    if (!st) continue;
    if (st.isSymbolicLink()) throw new NoteAssetError("asset_path_symlink", "附件目录中存在符号链接，已拒绝访问");
    if (!st.isDirectory()) throw new NoteAssetError("asset_path_invalid", "附件存储目录异常，已拒绝访问");
  }
  for (const dir of dirs) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  for (const dir of dirs) {
    const st = lstatIfExists(dir);
    if (!st) throw new NoteAssetError("asset_path_invalid", "附件存储目录异常，已拒绝访问");
    if (st.isSymbolicLink()) throw new NoteAssetError("asset_path_symlink", "附件目录中存在符号链接，已拒绝访问");
    if (!st.isDirectory()) throw new NoteAssetError("asset_path_invalid", "附件存储目录异常，已拒绝访问");
  }
}

function validMeta(v: unknown, id: string): v is NoteAssetMeta {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  const keys = Object.keys(r).sort();
  if (keys.length !== META_KEYS.length || keys.some((k, i) => k !== [...META_KEYS].sort()[i])) return false;
  if (r.id !== id) return false;
  if (typeof r.name !== "string" || [...r.name].length < 1 || [...r.name].length > 120 || !/\S/.test(r.name)) return false;
  if (r.kind !== "image" && r.kind !== "file") return false;
  if (typeof r.mime !== "string" || !r.mime || r.mime.length > 80) return false;
  if (!Number.isInteger(r.size) || (r.size as number) < 1 || (r.size as number) > NOTE_ASSET_MAX_BYTES) return false;
  if (typeof r.created_at !== "string" || !r.created_at) return false;
  const rule = Object.prototype.hasOwnProperty.call(TYPE_RULES, path.extname(r.name).toLowerCase())
    ? TYPE_RULES[path.extname(r.name).toLowerCase()]
    : undefined;
  if (!rule || rule.kind !== r.kind || rule.mime !== r.mime) return false;
  return true;
}

/**
 * 保存一个附件。成功返回受控元数据(不含磁盘路径 / 正文),失败抛 NoteAssetError。
 * 先完成全部校验再创建目录 / 写文件,被拒的上传不会留下空目录或半截文件。
 */
export async function addNoteAsset(
  dataRoot: string,
  input: { name?: unknown; content_base64?: unknown },
): Promise<NoteAssetMeta> {
  const name = cleanName(input?.name);
  const { rule } = extRule(name);
  const buf = decodeBase64(input?.content_base64);
  if (rule.magic && !rule.magic(buf)) {
    throw new NoteAssetError("asset_type_mismatch", "图片内容与扩展名不符，或不是受支持的图片格式");
  }
  ensureLayout(dataRoot);
  const createdAt = new Date().toISOString();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const id = crypto.randomUUID().replace(/-/g, "");
    const filePath = inside(dataRoot, `files/${id}`);
    const metaPath = inside(dataRoot, `meta/${id}.json`);
    if (lstatIfExists(filePath) || lstatIfExists(metaPath)) continue;
    const meta: NoteAssetMeta = { id, name, kind: rule.kind, mime: rule.mime, size: buf.length, created_at: createdAt };
    let wroteFile = false;
    try {
      writeAtomic(filePath, buf);
      wroteFile = true;
      writeAtomic(metaPath, JSON.stringify(meta, null, 2) + "\n");
    } catch (e) {
      if (wroteFile) unlinkQuietly(filePath);
      throw e;
    }
    return meta;
  }
  throw new NoteAssetError("asset_id_collision", "生成附件 id 连续撞车，请重试");
}

/** 读取附件元数据与本地文件路径。不存在返回 null;元数据 / 文件损坏或异常抛受控错误。 */
export function getNoteAsset(dataRoot: string, idInput: unknown): NoteAssetFile | null {
  const id = assetId(idInput);
  const metaPath = inside(dataRoot, `meta/${id}.json`);
  if (!lstatIfExists(metaPath)) return null;
  let raw: string;
  try {
    const fd = fs.openSync(metaPath, fs.constants.O_RDONLY | NOFOLLOW_FLAG);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new NoteAssetError("asset_not_regular_file", "附件元数据不是普通文件");
      if (st.size > 16 * 1024) throw new NoteAssetError("asset_corrupt", "附件元数据已损坏");
      raw = fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    if (e instanceof NoteAssetError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ELOOP") throw new NoteAssetError("asset_path_symlink", "附件目录中存在符号链接，已拒绝访问");
    if (code === "ENOENT") return null;
    throw new NoteAssetError("asset_corrupt", "附件元数据已损坏");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new NoteAssetError("asset_corrupt", "附件元数据已损坏");
  }
  if (!validMeta(parsed, id)) throw new NoteAssetError("asset_corrupt", "附件元数据已损坏");
  const filePath = inside(dataRoot, `files/${id}`);
  const fileStat = lstatIfExists(filePath);
  if (!fileStat) throw new NoteAssetError("asset_missing", "附件文件缺失");
  if (!fileStat.isFile()) throw new NoteAssetError("asset_not_regular_file", "附件不是普通文件");
  if (fileStat.size !== parsed.size) throw new NoteAssetError("asset_corrupt", "附件文件大小与元数据不一致");
  return { ...parsed, path: filePath };
}

/** 删除附件文件与元数据。幂等:本来就不存在返回 false。 */
export async function removeNoteAsset(dataRoot: string, idInput: unknown): Promise<boolean> {
  const id = assetId(idInput);
  const candidates = [inside(dataRoot, `meta/${id}.json`), inside(dataRoot, `files/${id}`)];
  const existing: string[] = [];
  for (const p of candidates) {
    const st = lstatIfExists(p);
    if (!st) continue;
    if (!st.isFile()) throw new NoteAssetError("asset_not_regular_file", "附件路径不是普通文件");
    existing.push(p);
  }
  if (!existing.length) return false;
  const moved: { from: string; to: string }[] = [];
  try {
    for (const from of existing) {
      const to = `${from}.deleting-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      fs.renameSync(from, to);
      moved.push({ from, to });
    }
  } catch (e) {
    for (const pair of moved.reverse()) {
      try { if (fs.existsSync(pair.to)) fs.renameSync(pair.to, pair.from); } catch { /* 保留原错误 */ }
    }
    throw e;
  }
  for (const pair of moved) {
    try { fs.unlinkSync(pair.to); } catch { /* 残留隐藏文件可人工清理 */ }
  }
  return true;
}
