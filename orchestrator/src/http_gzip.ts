/**
 * 应用层 gzip 辅助:只压缩普通 JSON 响应,绝不缓冲/压缩 SSE 或其它流式响应。
 *
 * - 是否压缩只看 Content-Type(application/json / *+json)与 Accept-Encoding;
 *   text/event-stream、text/html、二进制下载一律返回 null,由调用方原样发送。
 * - 小于阈值(GZIP_MIN_BYTES)不压缩;压缩后调用方必须同时设置
 *   Content-Encoding: gzip、压缩后的 Content-Length 与 Vary: Accept-Encoding。
 * - 这里不依赖任何垂类概念,Core 与 desktop/static-server.ts 共用同一套判定。
 */
import { promisify } from "node:util";
import zlib from "node:zlib";

export const GZIP_MIN_BYTES = 1024;

const gzipAsync = promisify(zlib.gzip) as (buf: Buffer) => Promise<Buffer>;

/** Accept-Encoding 是否明确接受 gzip(支持 q 权重;gzip;q=0 视为拒绝)。 */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  for (const part of raw.split(",")) {
    const [rawToken, ...params] = part.trim().toLowerCase().split(";");
    const token = rawToken?.trim();
    if (token !== "gzip" && token !== "x-gzip") continue;
    let q = 1;
    for (const p of params) {
      const [k, v] = p.trim().split("=");
      if (k === "q" && v !== undefined) {
        const n = Number(v);
        q = Number.isFinite(n) ? n : 1;
      }
    }
    return q > 0;
  }
  return false;
}

/** 只把 JSON(含 application/*+json)视为可压缩的普通响应;SSE 的 text/event-stream 不在内。 */
export function isJsonContentType(type: string | undefined): boolean {
  if (!type) return false;
  const mime = type.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "application/json" || mime.endsWith("+json");
}

/** 合并 Vary 响应头,保留已有值且不重复。 */
export function appendVary(existing: string | string[] | number | undefined, value: string): string {
  const raw = Array.isArray(existing) ? existing.join(", ") : typeof existing === "string" ? existing : "";
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === value.toLowerCase())) parts.push(value);
  return parts.join(", ");
}

/**
 * 满足条件时返回 gzip 后的 Buffer,否则返回 null(调用方按未压缩响应发送)。
 * 条件:JSON Content-Type、客户端接受 gzip、原始字节数 >= minBytes。
 */
export async function gzipJsonIfAccepted(
  body: string | Buffer,
  contentType: string | undefined,
  acceptEncoding: string | string[] | undefined,
  minBytes = GZIP_MIN_BYTES,
): Promise<Buffer | null> {
  if (!isJsonContentType(contentType)) return null;
  if (!acceptsGzip(acceptEncoding)) return null;
  const buf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  if (buf.length < minBytes) return null;
  return await gzipAsync(buf);
}
