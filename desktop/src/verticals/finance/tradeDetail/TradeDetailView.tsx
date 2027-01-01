/**
 * 交易记录详情纯展示组件:头部(来源/类型/个股链接)、字段明细、费用明细、关联复盘笔记与跳转链接。
 * 不依赖 effect / 路由请求,SSR 测试直接传 props 即可渲染。
 *
 * 🔴 个人交易数据只在本机显示:这里不登记 AI 页面上下文。
 * 🔴 隐私模式下:数量/价格/费用/金额/到账/费用明细数值遮成 ••••;账号遮罩;备注用 maskPrivateText。
 */
import { Link } from "react-router-dom";
import { ArrowLeft, NotebookPen } from "lucide-react";

import { StockLink } from "@/components/StockLink";
import { GlassCard } from "@/components/ui/GlassCard";
import { EmptyState, LoadingState, RetryButton } from "@/components/ui/Feedback";
import { MASK, hideIf, maskPrivateText } from "@/lib/privacy";
import type { Note } from "@/lib/notes";
import { tradeSourceLabel, tradeSourceShort, tradeTypeLabel, type TradeRecord } from "@/lib/ledgerTrade";
import { reviewNotePath } from "@/reviewNotes/filter";
import { cn } from "@/lib/utils";
import {
  fmtMoney, fmtPrice, fmtRatio, fmtShares, noteDateText, parseFeeDetail,
} from "./helpers";

const LINK_CLS = "inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground";

export interface TradeDetailViewProps {
  trade: TradeRecord | null;
  /** 已筛好的、引用这笔交易的复盘笔记 */
  notes?: readonly Note[];
  hide?: boolean;
  loading?: boolean;
  error?: string | null;
  /** 地址里的记录编号(不存在时用于提示) */
  id?: string | null;
  onBack?: () => void;
  onRetry?: () => void;
}

interface Field {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
}

function mainFields(trade: TradeRecord, hide: boolean): Field[] {
  const fields: Field[] = [
    { label: "日期", value: trade.date || "—", mono: true },
    { label: "类型", value: tradeTypeLabel(trade.type) },
    { label: "账号", value: trade.account ? (hide ? MASK : trade.account) : "—" },
  ];
  const add = (label: string, value: React.ReactNode, mono = true) => fields.push({ label, value, mono });
  switch (trade.type) {
    case "buy":
    case "sell":
      add("数量（股）", hideIf(hide, fmtShares(trade.shares)));
      add("成交价", hideIf(hide, fmtPrice(trade.price)));
      add("费用", hideIf(hide, fmtMoney(trade.fee)));
      break;
    case "dividend":
      add("到账金额", hideIf(hide, fmtMoney(trade.amount)));
      break;
    case "split":
      add("送转比例（每 1 股变成几股）", fmtRatio(trade.ratio));
      break;
    case "opening":
      add("数量（股）", hideIf(hide, fmtShares(trade.shares)));
      add("每股成本", hideIf(hide, fmtPrice(trade.price)));
      break;
    default:
      if (trade.shares !== null && trade.shares !== undefined) add("数量（股）", hideIf(hide, fmtShares(trade.shares)));
      if (trade.price !== null && trade.price !== undefined) add("成交价", hideIf(hide, fmtPrice(trade.price)));
      if (trade.fee !== null && trade.fee !== undefined) add("费用", hideIf(hide, fmtMoney(trade.fee)));
      if (trade.amount !== null && trade.amount !== undefined) add("到账金额", hideIf(hide, fmtMoney(trade.amount)));
      if (trade.ratio !== null && trade.ratio !== undefined) add("比例", fmtRatio(trade.ratio));
      break;
  }
  add("来源", tradeSourceLabel(trade), false);
  if (trade.broker) add("券商", trade.broker, false);
  if (trade.source_ref) add("来源编号", trade.source_ref);
  if (trade.migrated_from) add("迁移自旧持仓记录", trade.migrated_from);
  return fields;
}

function DetailBody({ trade, notes, hide, onRetry }: {
  trade: TradeRecord;
  notes: readonly Note[];
  hide: boolean;
  onRetry?: () => void;
}) {
  const fields = mainFields(trade, hide);
  const feeRaw = parseFeeDetail(trade.fee_detail);
  const fee = feeRaw.parsed ? (feeRaw.rows.length ? feeRaw : null) : (feeRaw.raw ? feeRaw : null);
  const noteText = trade.note ? (hide ? maskPrivateText(trade.note) : trade.note) : "—";

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
      <div className="space-y-4">
        <GlassCard>
          <h2 className="mb-3 text-sm font-semibold">交易信息</h2>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
            {fields.map((f) => (
              <div key={f.label} className="min-w-0">
                <dt className="text-[11px] text-muted-foreground">{f.label}</dt>
                <dd
                  title={typeof f.value === "string" ? f.value : undefined}
                  className={cn(
                    "mt-0.5 break-words text-sm",
                    f.mono && "font-mono tabular-nums",
                    f.label === "来源编号" && "break-all font-mono text-xs",
                  )}
                >
                  {f.value}
                </dd>
              </div>
            ))}
            <div className="col-span-2 min-w-0 sm:col-span-3">
              <dt className="text-[11px] text-muted-foreground">备注</dt>
              <dd className="mt-0.5 whitespace-pre-wrap break-words text-sm">{noteText}</dd>
            </div>
          </dl>

          {fee && (
            <div className="mt-4 border-t border-border/50 pt-3">
              <h3 className="mb-2 text-xs font-semibold text-muted-foreground">费用明细</h3>
              {fee.parsed ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border/50 text-left text-[11px] text-muted-foreground">
                        <th className="px-1 py-1.5 font-medium">项目</th>
                        <th className="px-1 py-1.5 text-right font-medium">金额</th>
                      </tr>
                    </thead>
                    <tbody>
                      {fee.rows.map((row) => (
                        <tr key={row.key} className="border-b border-border/30 last:border-0">
                          <td className="px-1 py-1.5">{row.label}</td>
                          <td className="px-1 py-1.5 text-right font-mono tabular-nums">{hideIf(hide, row.value)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="break-all font-mono text-xs text-muted-foreground">{hide ? MASK : fee.raw}</p>
              )}
            </div>
          )}

          <div className="mt-4 border-t border-border/50 pt-3">
            <div className="flex flex-wrap items-center gap-3">
              <Link to="/journal" className="text-xs font-medium text-primary hover:underline">查看交易记录</Link>
              <Link to="/portfolio" className="text-xs font-medium text-primary hover:underline">去持仓看全部流水</Link>
              {onRetry && (
                <RetryButton onClick={onRetry} label="重试" />
              )}
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
              交易日志只按 A 股股票规则统计；ETF、可转债、港美股等流水可能不在交易日志统计内，可去持仓页查看全部流水。
            </p>
          </div>
        </GlassCard>
      </div>

      <GlassCard>
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">关联复盘笔记</h2>
          {notes.length > 0 && <span className="text-[11px] text-muted-foreground">共 {notes.length} 条</span>}
        </div>
        {notes.length === 0 ? (
          <p className="text-xs text-muted-foreground">还没有复盘笔记引用这笔交易</p>
        ) : (
          <ul className="space-y-2">
            {notes.map((note, i) => {
              const raw = note as unknown as Record<string, unknown>;
              const noteId = typeof raw.id === "string" ? raw.id : "";
              const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : "未命名笔记";
              const date = noteDateText(note);
              const body = (
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="min-w-0 truncate text-sm">{title}</span>
                  {date && <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{date}</span>}
                </div>
              );
              return (
                <li key={noteId || i}>
                  {noteId ? (
                    <Link
                      to={reviewNotePath(noteId)}
                      className="block rounded-lg border border-border/60 px-3 py-2 transition-colors hover:border-primary/50 hover:bg-muted/20"
                    >
                      {body}
                    </Link>
                  ) : (
                    <div className="rounded-lg border border-border/60 px-3 py-2">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <div className="mt-3 border-t border-border/50 pt-3">
          <Link
            to={`/review-notes/new?trade=${encodeURIComponent(trade.id)}`}
            title="写复盘笔记（引用这笔交易）"
            className={LINK_CLS}
          >
            <NotebookPen className="h-3.5 w-3.5" /> 写笔记引用这笔交易
          </Link>
        </div>
      </GlassCard>
    </div>
  );
}

export function TradeDetailView({
  trade,
  notes = [],
  hide = false,
  loading = false,
  error = null,
  id,
  onBack,
  onRetry,
}: TradeDetailViewProps) {
  const rawId = typeof id === "string" ? id.trim() : "";
  return (
    <div className="space-y-4">
      <div>
        <button
          type="button"
          onClick={onBack}
          title="返回上一页"
          className="mb-2 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" /> 返回
        </button>

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="workspace-title">交易记录详情</h1>
            {trade && (
              <>
                <span
                  title={tradeSourceLabel(trade)}
                  className="rounded border border-border px-1.5 py-0.5 text-[11px] text-muted-foreground"
                >
                  {tradeSourceShort(trade)}
                </span>
                <span className="rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-foreground">
                  {tradeTypeLabel(trade.type)}
                </span>
                <StockLink
                  symbol={trade.symbol}
                  name={trade.name}
                  showCode
                  className="text-sm font-medium"
                />
              </>
            )}
          </div>
          {trade && <span className="font-mono text-[11px] text-muted-foreground/70">{trade.id}</span>}
        </div>
      </div>

      {loading && !trade ? (
        <LoadingState message="交易记录加载中…" minH="min-h-[9rem]" rows={3} />
      ) : error && !trade ? (
        <GlassCard>
          <EmptyState
            tone="warning"
            title="交易记录没取到"
            detail={error}
            action={<RetryButton onClick={() => onRetry?.()} label="重试" />}
          />
        </GlassCard>
      ) : !trade ? (
        <GlassCard>
          <EmptyState
            title="没有找到这笔交易记录"
            detail={rawId
              ? `编号 ${rawId} 不在本机交易流水里，可能已被删除，或编号写错了。`
              : "地址里缺少交易记录编号。"}
            action={(
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <Link to="/journal" className="font-medium text-primary hover:underline">查看交易记录</Link>
                <Link to="/portfolio" className="font-medium text-primary hover:underline">去持仓看全部流水</Link>
              </div>
            )}
          />
        </GlassCard>
      ) : (
        <>
          {error && (
            <p role="alert" className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">
              刷新交易记录失败（{error}），下面是本机缓存里读到的内容。
            </p>
          )}
          <DetailBody trade={trade} notes={notes} hide={hide} onRetry={error ? onRetry : undefined} />
        </>
      )}
    </div>
  );
}
