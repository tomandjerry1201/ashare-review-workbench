/**
 * 投资账号的新建 / 编辑 / 删除表单。
 *
 * 🔴 后端 account_save 是整条保存:更新时没传 / null 的可选字段会清空 ⇒ 编辑时把当前所有字段
 *    (含现金锚定与已有费率)都按原值放进请求体;只有勾了「清除余额基准」才把 anchor 成对置 null。
 * 🔴 隐私模式:初始资金、锚定余额、单笔佣金最低这些金额遮住;百分比(费率)可显示。
 */
import { useState, type CSSProperties } from "react";
import { Loader2, Save, Trash2 } from "lucide-react";

import { GlassCard } from "@/components/ui/GlassCard";
import { api, type AccountSummary, type DeleteAccountResult, type PortfolioData, type SaveAccountResult } from "@/lib/api";
import {
  accountDeleteConfirm, accountFormOf, accountFormPayload, emptyAccountForm, type AccountForm,
} from "@/lib/accountSummary";
import type { CostMethod } from "@/lib/holdings";
import { hideIf } from "@/lib/privacy";
import { cn } from "@/lib/utils";

export const SECRET_INPUT = { WebkitTextSecurity: "disc" } as CSSProperties;

export interface AccountManagerProps {
  method: CostMethod;
  /** null / undefined = 新建;传账号 = 编辑 */
  account?: AccountSummary | null;
  hide?: boolean;
  onCancel: () => void;
  onSaved: (data: PortfolioData, result: SaveAccountResult) => void;
  onDeleted?: (data: PortfolioData, result: DeleteAccountResult, name: string) => void;
}

const inputCls = "mt-1 block w-full rounded-lg border border-border bg-black/20 px-3 py-2 text-sm outline-none focus:border-primary/50";

export function AccountManager({ method, account, hide = false, onCancel, onSaved, onDeleted }: AccountManagerProps) {
  const editing = !!account;
  const [form, setForm] = useState<AccountForm>(() => (account ? accountFormOf(account) : emptyAccountForm()));
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const set = (patch: Partial<AccountForm>) => setForm((f) => ({ ...f, ...patch }));
  const p = (text: string) => hideIf(hide, text);
  const secret: CSSProperties | undefined = hide ? SECRET_INPUT : undefined;
  const fmt = (v: number) => v.toLocaleString("zh-CN", { maximumFractionDigits: 2 });

  const submit = async () => {
    if (busy) return;
    const built = accountFormPayload(form);
    if ("error" in built) { setErr(built.error); return; }
    setBusy(true); setErr("");
    try {
      const r = await api.saveAccount(built.input, method);
      onSaved(r.data, r.result);
    } catch (e) {
      setErr(e instanceof Error && e.message ? e.message : "保存账号失败");
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    if (!account || busy) return;
    setBusy(true); setErr("");
    try {
      const r = await api.deleteAccount({
        ...(account.record_id ? { record_id: account.record_id } : {}),
        name: account.name,
        ...(account.trade_count > 0 ? { delete_trades: true } : {}),
      }, method);
      onDeleted?.(r.data, r.result, account.name);
    } catch (e) {
      setErr(e instanceof Error && e.message ? e.message : "删除账号失败");
      setConfirmDel(false);
    } finally {
      setBusy(false);
    }
  };

  return (
    <GlassCard className="mb-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{editing ? `编辑账号：${account!.name}` : "新建账号"}</h3>
        <button type="button" onClick={onCancel} className="rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground">
          取消
        </button>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        <label className="block text-xs text-muted-foreground">账号名称（必填）
          <input aria-label="账号名称" value={form.name} onChange={(e) => set({ name: e.target.value })} maxLength={40} placeholder="如 华泰主账户" className={inputCls} />
        </label>
        <label className="block text-xs text-muted-foreground">券商（选填）
          <input aria-label="券商" value={form.broker} onChange={(e) => set({ broker: e.target.value })} maxLength={40} placeholder="如 华泰证券" className={inputCls} />
        </label>
        <label className="block text-xs text-muted-foreground">初始资金（元，选填）
          <input aria-label="初始资金" value={form.initial_cash} onChange={(e) => set({ initial_cash: e.target.value })} inputMode="decimal"
            placeholder="如 100000" style={secret} autoComplete="off" className={inputCls} />
        </label>
        <label className="block text-xs text-muted-foreground">佣金费率（%）
          <input aria-label="佣金费率" value={form.commission_rate} onChange={(e) => set({ commission_rate: e.target.value })} inputMode="decimal"
            placeholder="0.025" autoComplete="off" className={inputCls} />
          <span className="mt-0.5 block text-[11px] text-muted-foreground/70">万2.5 = 0.025%；留空 = 未设置</span>
        </label>
        <label className="block text-xs text-muted-foreground">单笔佣金最低（元）
          <input aria-label="单笔佣金最低" value={form.commission_min} onChange={(e) => set({ commission_min: e.target.value })} inputMode="decimal"
            placeholder="如 5" style={secret} autoComplete="off" className={inputCls} />
        </label>
        <label className="block text-xs text-muted-foreground">印花税（%）
          <input aria-label="印花税" value={form.stamp_tax_rate} onChange={(e) => set({ stamp_tax_rate: e.target.value })} inputMode="decimal"
            placeholder="0.05" autoComplete="off" className={inputCls} />
          <span className="mt-0.5 block text-[11px] text-muted-foreground/70">0.05% = 千分之0.5，仅卖出</span>
        </label>
        <label className="block text-xs text-muted-foreground">过户费（%）
          <input aria-label="过户费" value={form.transfer_fee_rate} onChange={(e) => set({ transfer_fee_rate: e.target.value })} inputMode="decimal"
            placeholder="0.001" autoComplete="off" className={inputCls} />
        </label>
        <label className="block text-xs text-muted-foreground">规费（%）
          <input aria-label="规费" value={form.regulatory_rate} onChange={(e) => set({ regulatory_rate: e.target.value })} inputMode="decimal"
            placeholder="0.002" autoComplete="off" className={inputCls} />
        </label>
        <label className="block text-xs text-muted-foreground">备注（选填）
          <input aria-label="账号备注" value={form.note} onChange={(e) => set({ note: e.target.value })} maxLength={1000} placeholder="用途、券商账号后四位…" className={inputCls} />
        </label>
      </div>
      {account?.cash_anchor && (
        <div className="mt-3 rounded-lg border border-border p-2.5 text-xs">
          <p>
            交割单推导余额基准：<b className="font-mono">¥{p(fmt(account.cash_anchor.amount))}</b>（截至 {account.cash_anchor.date}）
          </p>
          <label className="mt-1.5 flex items-center gap-2 text-muted-foreground">
            <input type="checkbox" checked={form.clear_anchor} onChange={(e) => set({ clear_anchor: e.target.checked })} aria-label="清除余额基准（改用初始资金）" />
            清除余额基准（改用初始资金）
          </label>
        </div>
      )}
      {form.clear_anchor && account?.cash_anchor && (
        <p className="mt-1.5 text-[11px] text-warning">保存后会清除这条现金基准；账号余额将改用上面填写的初始资金（没填则显示未设置）。</p>
      )}
      {err && <p role="alert" className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive">{err}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => void submit()} disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-4 py-2 text-sm font-medium text-primary shadow-glow hover:bg-primary/25 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} 保存账号
        </button>
        <button type="button" onClick={onCancel} className="rounded-lg border border-border px-3 py-2 text-sm text-muted-foreground hover:text-foreground">
          取消
        </button>
      </div>
      {editing && account && (
        <div className="mt-4 border-t border-border pt-3">
          {!confirmDel ? (
            <button type="button" onClick={() => setConfirmDel(true)} className={cn("inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:border-destructive/50 hover:text-destructive")}>
              <Trash2 className="h-3.5 w-3.5" /> 删除账号
            </button>
          ) : (
            <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
              <p className="text-destructive">{accountDeleteConfirm(account)}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" disabled={busy} onClick={() => void doDelete()}
                  className="rounded-lg border border-destructive/50 px-3 py-1.5 text-destructive hover:bg-destructive/10 disabled:opacity-50">
                  确认删除
                </button>
                <button type="button" onClick={() => setConfirmDel(false)} className="rounded-lg border border-border px-3 py-1.5 text-muted-foreground hover:text-foreground">
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </GlassCard>
  );
}
