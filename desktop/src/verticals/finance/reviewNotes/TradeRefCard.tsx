/**
 * 复盘笔记里的一笔交易引用卡片（纯展示，SSR 可测）。
 *
 * - detail：阅读页双列小卡片，整卡链到 /trade/:id（内部无嵌套交互）；
 * - editor：编辑页 300px 侧栏里的紧凑行，右上角移除按钮，不做整卡链接；
 * - card：卡片视图里的紧凑行，不含交互；
 * - 缺失交易统一显示「交易记录已删除」，不暴露 trade_id、不渲染成可点链接；
 * - 隐私模式只遮价格 / 股数 / 金额，股票、日期、方向照常显示。
 */
import { Link } from "react-router-dom";
import { ArrowUpRight, ReceiptText, X } from "lucide-react";
import type { TradeRecord } from "../lib/ledgerTrade.ts";
import { MASK } from "../lib/privacy.ts";
import { cn } from "../lib/utils.ts";
import { tradeRefParts, type TradeRefTone } from "./tradeRefView.ts";

export type TradeRefVariant = "detail" | "editor" | "card";

const TONE_BADGE: Record<TradeRefTone, string> = {
  buy: "border-danger/25 bg-danger/10 text-danger",
  sell: "border-success/25 bg-success/10 text-success",
  neutral: "border-border/60 bg-muted/35 text-muted-foreground",
};

function TypeBadge({ tone, label }: { tone: TradeRefTone; label: string }) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium leading-none",
        TONE_BADGE[tone],
      )}
    >
      {label}
    </span>
  );
}

const TOKEN_RE = /(••••|-?[0-9][0-9,]*(?:\.[0-9]+)?)/g;
const TOKEN_ONE = /^(?:••••|-?[0-9][0-9,]*(?:\.[0-9]+)?)$/;

/** 成交句里的数字 / 遮罩用等宽数字，其余文字保持正文字体；文本内容不变 */
function TradeSentence({ text }: { text: string }) {
  const chunks = text.split(TOKEN_RE).filter((chunk) => chunk !== "");
  return (
    <>
      {chunks.map((chunk, i) => (
        chunk === MASK || TOKEN_ONE.test(chunk)
          ? <span key={i} className="font-mono tabular-nums">{chunk}</span>
          : <span key={i}>{chunk}</span>
      ))}
    </>
  );
}

export interface TradeRefCardProps {
  trade?: TradeRecord | null;
  /** 缺失交易时也用于移除按钮的 aria-label（例如 移除引用 t1） */
  tradeId?: string;
  variant?: TradeRefVariant;
  hide?: boolean;
  onRemove?: () => void;
  removeLabel?: string;
  className?: string;
}

export function TradeRefCard({
  trade,
  tradeId,
  variant = "detail",
  hide = false,
  onRemove,
  removeLabel,
  className,
}: TradeRefCardProps) {
  const effectiveId = trade?.id ?? (tradeId ?? "").trim();
  const ariaRemove = removeLabel ?? `移除引用 ${effectiveId}`;

  const removeButton = onRemove ? (
    <button
      type="button"
      onClick={onRemove}
      aria-label={ariaRemove}
      title="移除引用"
      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/70 transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/40"
    >
      <X className="h-3 w-3" aria-hidden="true" />
    </button>
  ) : null;

  if (!trade) {
    if (variant === "detail") {
      return (
        <div
          className={cn(
            "flex items-center gap-2 rounded-xl border border-dashed border-border/55 bg-muted/15 px-3.5 py-3 text-xs text-muted-foreground",
            className,
          )}
        >
          <ReceiptText className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
          <span>交易记录已删除</span>
        </div>
      );
    }
    if (variant === "editor") {
      return (
        <div
          className={cn(
            "flex items-center gap-2 rounded-lg border border-dashed border-border/55 bg-muted/15 px-3 py-2.5 text-[11px] text-muted-foreground",
            className,
          )}
        >
          <ReceiptText className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
          <span className="min-w-0 flex-1">交易记录已删除</span>
          {removeButton}
        </div>
      );
    }
    return (
      <div
        className={cn(
          "flex items-center gap-1.5 rounded-lg border border-dashed border-border/50 bg-muted/10 px-2.5 py-1.5 text-[11px] text-muted-foreground",
          className,
        )}
      >
        <ReceiptText className="h-3 w-3 shrink-0 text-muted-foreground/60" aria-hidden="true" />
        <span>交易记录已删除</span>
      </div>
    );
  }

  const parts = tradeRefParts(trade, hide);
  const showCode = Boolean(parts.symbol) && parts.symbol !== parts.stockLabel;

  if (variant === "detail") {
    return (
      <Link
        to={`/trade/${encodeURIComponent(trade.id)}`}
        title={`${parts.actionLabel} ${parts.stockLabel} · ${parts.sentence}`}
        className={cn(
          "group flex min-w-0 flex-col gap-1.5 rounded-xl border border-border/60 bg-card/45 px-3.5 py-3 transition-colors hover:border-primary/40 hover:bg-muted/25 focus-visible:border-primary/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary/40",
          className,
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <TypeBadge tone={parts.tone} label={parts.actionLabel} />
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{parts.stockLabel}</span>
          {showCode && (
            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground/75">{parts.symbol}</span>
          )}
          {parts.dateText && (
            <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-muted-foreground/70">{parts.dateText}</span>
          )}
        </div>
        <div className="flex min-w-0 items-baseline justify-between gap-2">
          <p className="min-w-0 text-[12.5px] leading-5 text-foreground/85">
            <TradeSentence text={parts.sentence} />
          </p>
          <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-muted-foreground/65 transition-colors group-hover:text-primary">
            查看详情 <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
          </span>
        </div>
      </Link>
    );
  }

  if (variant === "editor") {
    return (
      <div
        className={cn(
          "group rounded-lg border border-border/60 bg-card/35 px-3 py-2.5 transition-colors hover:border-primary/35 hover:bg-muted/20",
          className,
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <TypeBadge tone={parts.tone} label={parts.actionLabel} />
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{parts.stockLabel}</span>
          {showCode && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground/70">{parts.symbol}</span>
          )}
          {removeButton}
        </div>
        <div className="mt-1 flex min-w-0 items-baseline justify-between gap-2">
          <p className="min-w-0 flex-1 text-[11px] leading-4 text-foreground/80">
            <TradeSentence text={parts.sentence} />
          </p>
          {parts.dateText && (
            <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground/65">{parts.dateText}</span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-border/50 bg-background/35 px-2.5 py-1.5",
        className,
      )}
    >
      <TypeBadge tone={parts.tone} label={parts.actionLabel} />
      <span className="shrink-0 text-[11.5px] font-medium text-foreground">{parts.stockLabel}</span>
      {showCode && (
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground/65">{parts.symbol}</span>
      )}
      <span className="min-w-0 text-[11px] leading-4 text-foreground/80">
        <TradeSentence text={parts.sentence} />
      </span>
      {parts.dateText && (
        <span className="ml-auto shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground/65">{parts.dateText}</span>
      )}
    </div>
  );
}
