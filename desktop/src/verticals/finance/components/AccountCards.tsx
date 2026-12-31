/**
 * 投资账号总览卡片(纯展示,SSR 可渲染):
 * - 「全部账户」汇总卡 + 每个账号一张卡;点卡片切换该账号视图(aria-pressed);
 * - 总资产只在各账号都已知时相加,现金合计只在所有账号现金已知时相加,不把未知当 0、不跨币种相加;
 * - 隐私模式:金额、现金、市值、盈亏都遮;百分比可显示。
 */
import type { ReactNode } from "react";
import { Plus, Wallet } from "lucide-react";

import { GlassCard } from "@/components/ui/GlassCard";
import type { AccountSummary } from "@/lib/api";
import { combineAccounts, dayPnlMissingReason, type CombinedAccounts } from "@/lib/accountSummary";
import type { HomeTotal } from "@/lib/homeDashboard";
import type { CurrencyCode } from "@/lib/marketSymbol";
import { hideIf } from "@/lib/privacy";
import { cn } from "@/lib/utils";

const fmt = (v: number | null | undefined) => (v === null || v === undefined ? "—" : v.toLocaleString("zh-CN", { maximumFractionDigits: 2 }));
const signed = (v: number) => `${v > 0 ? "+" : ""}${fmt(v)}`;
const pct = (v: number | null | undefined) => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v}%`);
const pnlColor = (v: number | null | undefined) =>
  v === null || v === undefined ? "text-muted-foreground/40" : v > 0 ? "text-danger" : v < 0 ? "text-success" : "text-muted-foreground";

export interface AccountCardsProps {
  accounts: readonly AccountSummary[];
  /** null = 全部账户 */
  selected: string | null;
  hide?: boolean;
  /** 全部账户的已实现 / 分红(页面顶层口径) */
  realizedTotals?: readonly { currency: CurrencyCode; pnl: number; dividends: number }[];
  onSelect: (name: string | null) => void;
  onEdit?: (name: string) => void;
  onCreate?: () => void;
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <span className="block min-w-0">
      <span className="block text-[11px] text-muted-foreground">{label}</span>
      <span className="mt-0.5 block break-words font-mono text-sm font-semibold">{children}</span>
    </span>
  );
}

function MarketLines({ totals, hide }: { totals: readonly HomeTotal[]; hide: boolean }) {
  const p = (t: string) => hideIf(hide, t);
  if (!totals.length) return <>—</>;
  return (
    <>
      {totals.map((t, i) => (
        <span key={t.currency}>
          {i > 0 && " · "}
          {t.currency} <span className="font-mono">{p(fmt(t.market_value))}</span>
        </span>
      ))}
    </>
  );
}

function PnlLines({ totals, hide }: { totals: readonly HomeTotal[]; hide: boolean }) {
  const p = (t: string) => hideIf(hide, t);
  if (!totals.length) return <>—</>;
  return (
    <>
      {totals.map((t, i) => (
        <span key={t.currency} className={pnlColor(t.pnl)}>
          {i > 0 && <span className="text-muted-foreground"> · </span>}
          {t.currency} <span className="font-mono">{p(t.pnl === null ? "—" : signed(t.pnl))}</span>
        </span>
      ))}
    </>
  );
}

function DayPnlLines({ totals, hide }: { totals: readonly HomeTotal[]; hide: boolean }) {
  const p = (t: string) => hideIf(hide, t);
  const reason = dayPnlMissingReason(totals);
  const shown = totals.filter((t) => t.day_pnl !== null);
  if (!shown.length) {
    return <span className="font-normal text-muted-foreground">—{reason ? <span className="block text-[10px] text-muted-foreground">{reason}</span> : null}</span>;
  }
  return (
    <>
      {shown.map((t, i) => (
        <span key={t.currency} className={pnlColor(t.day_pnl)}>
          {i > 0 && <span className="text-muted-foreground"> · </span>}
          {t.currency} <span className="font-mono">{p(t.day_pnl === null ? "—" : signed(t.day_pnl))}</span>
          {t.day_pnl_pct !== null && <span className="ml-1 font-normal text-muted-foreground">({pct(t.day_pnl_pct)})</span>}
        </span>
      ))}
      {totals.some((t) => t.day_pnl === null && t.day_missing > 0) && (
        <span className="block text-[10px] font-normal text-muted-foreground">
          另有 {totals.reduce((s, t) => s + (t.day_pnl === null ? t.day_missing : 0), 0)} 只当日盈亏算不了
        </span>
      )}
    </>
  );
}

function CurrencyRows({ rows, pick, hide }: {
  rows: readonly { currency: CurrencyCode; pnl: number; dividends: number }[];
  pick: "pnl" | "dividends";
  hide: boolean;
}) {
  const p = (t: string) => hideIf(hide, t);
  if (!rows.length) return <>—</>;
  return (
    <>
      {rows.map((r, i) => (
        <span key={r.currency}>
          {i > 0 && " · "}
          {r.currency}{" "}
          <span className={pick === "pnl" ? pnlColor(r.pnl) : undefined}>{p(pick === "pnl" ? signed(r.pnl) : fmt(r.dividends))}</span>
        </span>
      ))}
    </>
  );
}

function CombinedCard({ c, selected, hide, realizedTotals, onSelect }: {
  c: CombinedAccounts; selected: boolean; hide: boolean;
  realizedTotals: readonly { currency: CurrencyCode; pnl: number; dividends: number }[];
  onSelect: () => void;
}) {
  const p = (t: string) => hideIf(hide, t);
  return (
    <GlassCard className="p-0">
      <div className="p-3">
        <button type="button" aria-pressed={selected} onClick={onSelect}
          className={cn("w-full rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/50", selected && "ring-1 ring-primary/40")}>
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold">全部账户</span>
            <span className="rounded border border-border px-1 py-0.5 text-[10px] text-muted-foreground">{c.account_count} 个账号</span>
          </span>
          <span className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2">
            <Metric label="总资产">
              {c.total_assets !== null ? `¥${p(fmt(c.total_assets))}` : (
                <span>—{c.total_assets_note && <span className="block text-[10px] font-normal text-muted-foreground">{c.total_assets_note}</span>}</span>
              )}
            </Metric>
            <Metric label="现金合计">
              {c.cash !== null ? `¥${p(fmt(c.cash))}` : (
                <span>—{c.cash_note && <span className="block text-[10px] font-normal text-muted-foreground">{c.cash_note}</span>}</span>
              )}
            </Metric>
            <Metric label="持仓市值"><MarketLines totals={c.totals} hide={hide} /></Metric>
            <Metric label="当日盈亏"><DayPnlLines totals={c.totals} hide={hide} /></Metric>
            <Metric label="浮动盈亏"><PnlLines totals={c.totals} hide={hide} /></Metric>
            <Metric label="已实现盈亏"><CurrencyRows rows={realizedTotals} pick="pnl" hide={hide} /></Metric>
            <Metric label="分红"><CurrencyRows rows={realizedTotals} pick="dividends" hide={hide} /></Metric>
            <Metric label="交易 / 持仓">{c.trade_count} 笔 · {c.holding_count} 只</Metric>
          </span>
        </button>
      </div>
    </GlassCard>
  );
}

function AccountCard({ a, selected, hide, onSelect, onEdit }: {
  a: AccountSummary; selected: boolean; hide: boolean; onSelect: () => void; onEdit?: () => void;
}) {
  const p = (t: string) => hideIf(hide, t);
  return (
    <GlassCard className="p-0">
      <div className="flex items-start gap-2 p-3">
        <button type="button" aria-pressed={selected} onClick={onSelect}
          className={cn("min-w-0 flex-1 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-primary/50", selected && "ring-1 ring-primary/40")}>
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold">{a.name}</span>
            {a.broker && <span className="rounded border border-border px-1 py-0.5 text-[10px] text-muted-foreground">{a.broker}</span>}
            {a.virtual && <span className="rounded border border-warning/40 px-1 py-0.5 text-[10px] text-warning">未认领</span>}
          </span>
          <span className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2">
            <Metric label="总资产">
              {a.total_assets !== null ? `¥${p(fmt(a.total_assets))}` : (
                <span>—{a.total_assets_note && <span className="block text-[10px] font-normal text-muted-foreground">{a.total_assets_note}</span>}</span>
              )}
            </Metric>
            <Metric label="账户余额">
              {a.cash !== null ? `¥${p(fmt(a.cash))}` : (
                <span className="font-normal text-muted-foreground">未设置<span className="block text-[10px]">点编辑设置初始资金或余额基准</span></span>
              )}
            </Metric>
            <Metric label="持仓市值"><MarketLines totals={a.totals} hide={hide} /></Metric>
            <Metric label="当日盈亏"><DayPnlLines totals={a.totals} hide={hide} /></Metric>
            <Metric label="浮动盈亏"><PnlLines totals={a.totals} hide={hide} /></Metric>
            <Metric label="持仓 / 交易">{a.holdings.length} 只 · {a.trade_count} 笔</Metric>
          </span>
        </button>
        {onEdit && (
          <button type="button" onClick={onEdit} aria-label={`编辑账号 ${a.name}`}
            className="shrink-0 rounded-lg border border-border px-2 py-1 text-xs text-muted-foreground hover:text-foreground">
            编辑
          </button>
        )}
      </div>
    </GlassCard>
  );
}

export function AccountCards({
  accounts, selected, hide = false, realizedTotals = [], onSelect, onEdit, onCreate,
}: AccountCardsProps) {
  const combined = combineAccounts(accounts);
  return (
    <section aria-label="投资账号" className="mb-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold"><Wallet className="h-4 w-4 text-primary" /> 投资账号</h3>
        {onCreate && (
          <button type="button" onClick={onCreate}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground">
            <Plus className="h-3.5 w-3.5" /> 新建账号
          </button>
        )}
      </div>
      {accounts.length === 0 ? (
        <GlassCard className="p-3 text-xs text-muted-foreground">
          还没有投资账号。可以新建账号，或导入交割单后自动按账号汇总；同一只股票在不同账号的成本和持仓分开计算。
        </GlassCard>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          <CombinedCard c={combined} selected={selected === null} hide={hide} realizedTotals={realizedTotals} onSelect={() => onSelect(null)} />
          {accounts.map((a) => (
            <AccountCard key={a.name} a={a} selected={selected === a.name} hide={hide}
              onSelect={() => onSelect(a.name)} onEdit={onEdit ? () => onEdit(a.name) : undefined} />
          ))}
        </div>
      )}
    </section>
  );
}
