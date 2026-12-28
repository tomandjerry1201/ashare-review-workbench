/**
 * 通达信官方托管 MCP 的 API Key(设置页选填)。
 *
 * 未填时通达信 MCP 端点(tdx_screener / tdx_mcp_call)不会发起请求;
 * 填了自己的 Key 后,取数子进程从环境变量 TDX_API_KEY(兼容回退 TDX_MCP_API_KEY)拿到它,
 * 放进发往通达信 MCP 的请求头 `tdx-api-key`。
 * Key 只存在数据根的 tdx-api-key.json(权限 0600),不进日志、错误信息、仓库或研究产物。
 *
 * 环境变量 TDX_API_KEY / TDX_MCP_API_KEY 设了就以它为准(部署者的配置),页面不能改。
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { restrictPrivateFile } from "../fsutil.ts";
import type { SavedCredential } from "../plugin.ts";
import { CredentialError } from "../saved_credentials.ts";

export const TDX_KEY_VAR = "TDX_API_KEY";
export const TDX_KEY_FALLBACK_VAR = "TDX_MCP_API_KEY";
export const TDX_KEY_FILE = "tdx-api-key.json";
const MIN_KEY_LEN = 8;
const MAX_KEY_LEN = 256;
const KEY_RE = /^[\x21-\x7E]+$/;

export class TdxKeyError extends CredentialError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "TdxKeyError";
  }
}

export interface TdxKeyStatus {
  /** env = 环境变量 TDX_API_KEY / TDX_MCP_API_KEY 指定(页面不能改);saved = 设置页保存的;none = 没填 */
  source: "env" | "saved" | "none";
  /** 打码后的样子;没填为 null */
  masked: string | null;
  /** 格式对不对(环境变量设了但格式不对时 valid=false) */
  valid: boolean;
}

/** 整理并校验:去掉首尾空白;只收可打印 ASCII,不含空白 / 换行;不把 key 写进错误消息 */
export function normalizeTdxKey(input: unknown): string {
  if (typeof input !== "string") throw new TdxKeyError("bad_tdx_key", "通达信 MCP API Key 必须是文字");
  const v = input.trim();
  if (!v) throw new TdxKeyError("bad_tdx_key", "通达信 MCP API Key 是空的");
  if (v.length < MIN_KEY_LEN || v.length > MAX_KEY_LEN) {
    throw new TdxKeyError("bad_tdx_key", `通达信 MCP API Key 长度应在 ${MIN_KEY_LEN}–${MAX_KEY_LEN} 个字符之间`);
  }
  if (!KEY_RE.test(v)) throw new TdxKeyError("bad_tdx_key", "通达信 MCP API Key 只能包含可见 ASCII 字符，不能有空格或换行");
  return v;
}

const validKey = (v: string): string | null => { try { return normalizeTdxKey(v); } catch { return null; } };
/** 环境变量优先 TDX_API_KEY、其次 TDX_MCP_API_KEY;空白当没设 */
const envKey = (env: NodeJS.ProcessEnv): string => {
  const primary = String(env[TDX_KEY_VAR] ?? "").trim();
  if (primary) return primary;
  return String(env[TDX_KEY_FALLBACK_VAR] ?? "").trim();
};

/** 设置页保存的 Key。文件没有、读不懂或内容不合格一律当没填。 */
export function readSavedTdxKey(dataRoot: string): string | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dataRoot, TDX_KEY_FILE), "utf8"));
    const v = parsed && typeof parsed === "object" ? (parsed as { apiKey?: unknown }).apiKey : undefined;
    return typeof v === "string" ? validKey(v) : null;
  } catch {
    return null;
  }
}

/** 实际交给取数子进程的值:环境变量优先,其次设置页保存的;环境变量设了但格式不对 = 当没填(不退回保存文件) */
export function tdxKeyValue(dataRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const e = envKey(env);
  return e ? validKey(e) : readSavedTdxKey(dataRoot);
}

/** 只露前 4 位和后 4 位,中间打码;太短的只露前 2 位 */
export function maskTdxKey(v: string): string {
  if (v.length <= 8) return `${v.slice(0, 2)}***`;
  return `${v.slice(0, 4)}***${v.slice(-4)}`;
}

export function tdxKeyStatus(dataRoot: string, env: NodeJS.ProcessEnv = process.env): TdxKeyStatus {
  const e = envKey(env);
  if (e) {
    const v = validKey(e);
    return { source: "env", masked: maskTdxKey(v ?? e), valid: v !== null };
  }
  const saved = readSavedTdxKey(dataRoot);
  return saved ? { source: "saved", masked: maskTdxKey(saved), valid: true } : { source: "none", masked: null, valid: false };
}

/** 设置页保存 / 清除(input 为 null 或空白 = 清除) */
export function saveTdxKey(dataRoot: string, input: string | null, env: NodeJS.ProcessEnv = process.env): TdxKeyStatus {
  if (envKey(env)) {
    throw new TdxKeyError("tdx_key_env_locked", "通达信 MCP API Key 已由环境变量 TDX_API_KEY / TDX_MCP_API_KEY 指定；要改请改这个变量");
  }
  const file = path.join(dataRoot, TDX_KEY_FILE);
  if (input === null || !String(input).trim()) {
    fs.rmSync(file, { force: true });
    return tdxKeyStatus(dataRoot, env);
  }
  const apiKey = normalizeTdxKey(input);
  fs.mkdirSync(dataRoot, { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ apiKey, saved_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  // Windows 上 mode 不起作用:用和 api.token 同一套办法收紧成只有自己可读
  try { restrictPrivateFile(tmp); fs.renameSync(tmp, file); }
  catch (error) { fs.rmSync(tmp, { force: true }); throw error; }
  return tdxKeyStatus(dataRoot, env);
}

/**
 * 交给 Core 的设置项(Plugin.savedCredentials):接口 /settings/tdx-key,请求体 {"apiKey": "..."}。
 * 远程访问模式:拿到分享链接的人不能替部署者决定用哪个通达信 MCP Key。
 * 不做连接测试(probe):没有探测用的网络请求。
 */
export const TDX_KEY_CREDENTIAL: SavedCredential = {
  id: "tdx-key",
  envVar: TDX_KEY_VAR,
  bodyField: "apiKey",
  remoteLockedMessage: "远程访问模式下不能在页面里修改通达信 MCP API Key：请部署者用环境变量 TDX_API_KEY 设置后重启",
  status: (dataRoot, env) => tdxKeyStatus(dataRoot, env),
  value: (dataRoot, env) => tdxKeyValue(dataRoot, env),
  save: (dataRoot, input, env) => {
    if (input !== null && typeof input !== "string") throw new TdxKeyError("bad_tdx_key", "通达信 MCP API Key 必须是文字");
    return saveTdxKey(dataRoot, input, env);
  },
};
