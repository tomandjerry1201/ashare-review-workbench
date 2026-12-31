/**
 * 交易流水行内编辑表单(只改这一笔;保留原 id,后端保留 created_at / migrated_from / 来源指纹)。
 * 表单校验与「记一笔」同一套 tradeRecord;隐私模式下数量、价格、费用、到账金额用密码样式。
 */
import { useState, type CSSProperties } from "react";
import { Loader2, Save } from "lucide-react";

import { api, ApiError, SAVED_REFRESH_FAILED, type PortfolioData } from "@/lib/api";
import {
  DEFAULT_ACCOUNT, FIELDS_OF, TRADE_TYPES, TRADE_TYPE_LABELS, tradeFormOf, tradeRecord,
  type CostMethod, type Trade, type TradeForm, type TradeType,
} from "@/lib/holdings";
import { cn } from "@/lib/utils";

const PRIVATE_FIELDS = new Set(["shares", "price", "fee", "amount"]);
const SECRET_INPUT = { WebkitTextSecurity: "disc" } as CSSProperties;

const FIELD_LABEL: Record<TradeType, Partial<Record<"shares" | "price" | "fee" | "amount" | "ratio", [string, string]>>> = {
  buy: { shares: ["数量（股）", "如 100"], price: ["成交价", "如 12.5"], fee: ["费用（选填）", "佣金、税费合计"] },
  sell: { shares: ["数量（股）", "如 100"], price: ["成交价", "如 13.2"], fee: ["费用（选填）", "佣金、税费合计"] },
  dividend: { amount: ["到账金额（税后）", "如 320"] },
  split: { ratio: ["每 1 股变成几股", "10 转 5 填 1.5"] },
  opening: { shares: ["数量（股）", "如 100"], price: ["每股成本（可负）", "如 12.5"] },
};

export interface TradeEditorProps {
  trade: Trade;
  accounts: readonly string[];
  hide?: boolean;
  method: CostMethod;
  /** data = null 且带 message 表示已经改好但刷新失败(关闭编辑、提示刷新,不要重做) */
  onSaved: (data: PortfolioData | null, message?: string) => void;
  onCancel: () => void;
}

const input = "rounded-lg border border-border bg-black/20 px-2.5 py-1.5 text-sm outline-none focus:border-primary/50";

export function TradeEditor({ trade, accounts, hide = false, method, onSaved, onCancel }: TradeEditorProps) {
  const [form, setForm] = useState<TradeForm>(() => tradeFormOf(trade));
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<TradeForm>) => setForm((f) => ({ ...f, ...patch }));
  const effectiveAccount = form.account.trim() || DEFAULT_ACCOUNT;
  const options = [...new Set([...accounts, effectiveAccount, DEFAULT_ACCOUNT].filter(Boolean))];
  const fields = FIELDS_OF[form.type];

  const changeType = (type: TradeType) => {
    setForm((f) => {
      const next = { ...f, type };
      for (const k of ["shares", "price", "fee", "amount", "ratio"] as const) {
        if (!FIELDS_OF[type].includes(k)) next[k] = "";
      }
      return next;
    });
  };

  const save = async () => {
    if (busy) return;
    const submitForm: TradeForm = { ...form, account: effectiveAccount };
    const built = tradeRecord(submitForm);
    if ("error" in built) { setErr(built.error); return; }
    setBusy(true); setErr("");
    try {
      const data = await api.updateTrade(trade.id, submitForm, method);
      onSaved(data);
    } catch (e) {
      if (e instanceof ApiError && e.code === SAVED_REFRESH_FAILED) {
        onSaved(null, e.message);
        return;
      }
      setErr(e instanceof Error && e.message ? e.message : "保存修改失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg border border-border bg-black/10 p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-medium">修改这笔流水</p>
        <p className="font-mono text-[11px] text-muted-foreground/70">{trade.id}</p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">账号</label>
          <select aria-label="账号" value={effectiveAccount} onChange={(e) => set({ account: e.target.value })} className={cn(input, "w-36")}>
            {options.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">类型</label>
          <select aria-label="流水类型" value={form.type} onChange={(e) => changeType(e.target.value as TradeType)} className={cn(input, "w-32")}>
            {TRADE_TYPES.map((t) => <option key={t} value={t}>{TRADE_TYPE_LABELS[t]}</option>)}
          </select>
        </div>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">日期</label>
          <input aria-label="流水日期" value={form.date} onChange={(e) => set({ date: e.target.value })} placeholder="YYYY-MM-DD" maxLength={10} className={cn(input, "w-32")} />
        </div>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">代码</label>
          <input aria-label="股票代码" value={form.symbol} onChange={(e) => set({ symbol: e.target.value })} placeholder="600519 / 00700.HK / AAPL" className={cn(input, "w-40")} />
        </div>
        <div>
          <label className="mb-1 block text-xs text-muted-foreground">名称（选填）</label>
          <input aria-label="公司名称" value={form.name} onChange={(e) => set({ name: e.target.value })} maxLength={40} className={cn(input, "w-32")} />
        </div>
        {fields.map((k) => {
          const [label, ph] = FIELD_LABEL[form.type][k]!;
          return (
            <div key={k}>
              <label className="mb-1 block text-xs text-muted-foreground">{label}</label>
              <input aria-label={label} value={form[k]} onChange={(e) => set({ [k]: e.target.value } as Partial<TradeForm>)}
                placeholder={ph} className={cn(input, "w-32")}
                style={hide && PRIVATE_FIELDS.has(k) ? SECRET_INPUT : undefined} autoComplete="off" />
            </div>
          );
        })}
      </div>
      <label className="mt-2 block text-xs text-muted-foreground">备注（选填）
        <input aria-label="流水备注" value={form.note} onChange={(e) => set({ note: e.target.value })} maxLength={1000}
          className={cn(input, "mt-1 block w-full")} />
      </label>
      {err && <p role="alert" className="mt-2 text-xs text-destructive">{err}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void save()} disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-3 py-1.5 text-sm font-medium text-primary hover:bg-primary/25 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} 保存修改
        </button>
        <button type="button" onClick={onCancel} className="rounded-lg border border-border px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground">
          取消
        </button>
      </div>
    </div>
  );
}
