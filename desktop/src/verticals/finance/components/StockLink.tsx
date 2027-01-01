/**
 * 股票链接:规范代码 → 个股详情 `/stock/:symbol`。
 * 无有效代码时退化成普通文本(不生成死链);调用方保证不把它嵌在另一个 `<a>` 里。
 */
import { type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router";

import { normalizeMarketSymbol } from "@/lib/marketSymbol";
import { cn } from "@/lib/utils";

export function stockHref(symbol: string): string {
  const canonical = normalizeMarketSymbol(symbol);
  return canonical ? `/stock/${encodeURIComponent(canonical)}` : "";
}

interface StockLinkProps {
  symbol?: string | null;
  name?: string | null;
  children?: ReactNode;
  className?: string;
  title?: string;
  showCode?: boolean;
}

export function StockLink({ symbol, name, children, className, title, showCode }: StockLinkProps) {
  // 纯展示组件的 SSR 测试可能不包 Router:没有 Router 时退化成普通 <a>,不因 useContext 为空而崩
  const inRouter = useInRouterContext();
  const canonical = normalizeMarketSymbol(symbol);
  const nameText = typeof name === "string" ? name.trim() : "";
  const symbolText = typeof symbol === "string" ? symbol.trim() : "";
  const fallbackText = nameText || symbolText || canonical || "";

  let text: ReactNode;
  if (children !== undefined && children !== null) {
    text = children;
  } else if (showCode && canonical && nameText && nameText !== canonical) {
    text = (
      <>
        {nameText}{" "}
        <span className="font-mono text-xs text-muted-foreground">{canonical}</span>
      </>
    );
  } else {
    text = fallbackText;
  }

  if (!canonical) {
    return <span className={className} title={title}>{text}</span>;
  }

  const linkClass = cn("hover:text-primary hover:underline underline-offset-2", className);
  const linkTitle = title ?? `查看 ${nameText || symbolText || canonical} 个股详情`;
  const href = stockHref(canonical);
  if (!inRouter) {
    return (
      <a href={href} onClick={(e) => e.stopPropagation()} title={linkTitle} className={linkClass}>
        {text}
      </a>
    );
  }
  return (
    <Link
      to={href}
      onClick={(e) => e.stopPropagation()}
      title={linkTitle}
      className={linkClass}
    >
      {text}
    </Link>
  );
}
