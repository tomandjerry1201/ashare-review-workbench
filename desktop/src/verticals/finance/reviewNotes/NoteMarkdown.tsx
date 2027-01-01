/**
 * 复盘笔记正文的 Markdown 渲染（GFM）。
 *
 * 安全边界（与对话 / 报告同一套）：
 * - 不启用 raw HTML；
 * - 远程图片一律不加载，只显示说明文字（alt 保留）；
 * - 只有本站 `note-asset:<id>` 的图片会映射到 `noteAssetUrl(id)`；
 * - 链接只允许 http(s)://、站内 / 开头、note-asset:；javascript: 等危险协议一律拒绝。
 *
 * ⚠️ ReactMarkdown v9 默认的 urlTransform 会把自定义协议 `note-asset:` 过滤掉，
 *    必须显式提供 urlTransform 放行它，否则附件图片 / 链接全部渲染不出来。
 */
import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link } from "react-router-dom";
import { noRemoteImages } from "../../../core/ai/noRemoteImages";
import { noteAssetUrl } from "@/lib/noteAssets";
import { cn } from "@/lib/utils";

const ASSET_PREFIX = "note-asset:";

/** 从 `note-asset:<id>` 取出附件 id；不是本地附件返回空串 */
export function noteAssetId(url: unknown): string {
  const raw = typeof url === "string" ? url.trim() : "";
  if (!raw.startsWith(ASSET_PREFIX)) return "";
  const id = raw.slice(ASSET_PREFIX.length).trim();
  return id && !/[\s"'<>()]/.test(id) ? id : "";
}

/** 只放行明确安全的 URL；其余返回空串（react-markdown 会把空串 href/src 去掉） */
export function noteUrlTransform(url: string): string {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  if (noteAssetId(raw)) return raw;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
  return "";
}

interface Props {
  content: string;
  hide?: boolean;
  className?: string;
}

export function NoteMarkdown({ content, hide, className }: Props) {
  const components: Components = {
    ...noRemoteImages,
    img: ({ src, alt }) => {
      const id = noteAssetId(src);
      const altText = typeof alt === "string" ? alt : "";
      if (!id) return <span className="text-muted-foreground">[图片未加载：{altText || "图片"}]</span>;
      if (hide) return <span className="text-muted-foreground">[图片已隐藏：{altText || "图片"}]</span>;
      return (
        <img
          src={noteAssetUrl(id)}
          alt={altText}
          loading="lazy"
          className="my-2 max-h-96 max-w-full rounded-md border border-border/60"
        />
      );
    },
    a: ({ href, children }) => {
      const raw = typeof href === "string" ? href.trim() : "";
      const assetId = noteAssetId(raw);
      if (assetId) {
        return (
          <a
            href={noteAssetUrl(assetId, { download: true })}
            target="_blank"
            rel="noreferrer"
            className="text-primary underline underline-offset-2 hover:opacity-80"
          >
            {children}
          </a>
        );
      }
      if (/^https?:\/\//i.test(raw)) {
        return (
          <a
            href={raw}
            target="_blank"
            rel="noreferrer noopener"
            className="text-primary underline underline-offset-2 hover:opacity-80"
          >
            {children}
          </a>
        );
      }
      if (raw.startsWith("/") && !raw.startsWith("//")) {
        return (
          <Link to={raw} className="text-primary underline underline-offset-2 hover:opacity-80">
            {children}
          </Link>
        );
      }
      return <span>{children}</span>;
    },
  };

  return (
    <div className={cn("prose prose-sm dark:prose-invert max-w-none break-words text-foreground", className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={noteUrlTransform}>
        {content}
      </ReactMarkdown>
    </div>
  );
}
