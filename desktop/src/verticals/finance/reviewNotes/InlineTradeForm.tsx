/**
 * 复盘笔记编辑页「内联添加交易记录」表单（纯展示 + 本地校验，SSR 可测）。
 *
 * - 复用持仓页 / 「记一笔」的同一套约定：SymbolSearch、FIELDS_OF、TRADE_TYPES、
 *   TRADE_TYPE_LABELS、tradeRecord 校验；默认账户不额外填账号 / 券商；
 * - 校验通过后交给调用方 `onSubmit`（真正写台账在 lib/ledgerTrade.createTradeRecord）；
 * - 隐私模式下价格 / 股数 / 费用 / 金额输入框用密码样式（送转比例不遮，与持仓页一致）；
 * - 适配 300px 侧栏：单列表单 + 数字字段两列，不撑破侧栏。
 */
import { useMemo, useState, type CSSProperties } from "react";
import { Loader2, Save } from "lucide-react";
import { SymbolSearch } from "@/components/SymbolSearch";
import {
  DEFAULT_ACCOUNT,
  FIELDS_OF,
  TRADE_TYPES,
  TRADE_TYPE_LABELS,
  emptyTradeForm,
  isRealDay,
  tradeRecord,
  type TradeForm,
  type TradeType,
} from "@/lib/holdings";
import { classDot, normalizeMarketSymbol } from "@/lib/marketSymbol";
import { cn } from "@/lib/utils";
import { localTodayIso } from "./format";
import type { StockDirectoryItem } from "./stockTags";

const PRIVATE_FIELDS = new Set(["shares", "price", "fee", "amount"]);
const SECRET_INPUT = { WebkitTextSecurity: "disc" } as CSSProperties;

const FIELD_LABEL: Record<TradeType, Partial<Record<"shares" | "price" | "fee" | "amount" | "ratio", [string, string]>>> = {
  buy: { shares: ["数量（股）", "如 100"], price: ["成交价", "如 12.5"], fee: ["费用（选填）", "佣金、税费合计"] },
  sell: { shares: ["数量（股）", "如 100"], price: ["成交价", "如 13.2"], fee: ["费用（选填）", "佣金、税费合计"] },
  dividend: { amount: ["到账金额（税后）", "如 320"] },
  split: { ratio: ["每 1 股变成几股", "10 转 5 填 1.5"] },
  opening: { shares: ["数量（股）", "如 100"], price: ["每股成本（可负）", "如 12.5"] },
};

const INPUT =
  "mt-1 block w-full min-w-0 rounded-lg border border-border/70 bg-background/60 px-2 py-1.5 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/50 focus:border-primary/60 disabled:opacity-50";

/** 新建「记一笔」表单的初始值：默认买入 + 笔记复盘日（不合法则本地今天） */
export function initialTradeForm(defaultDate?: string): TradeForm {
  const raw = typeof defaultDate === "string" ? defaultDate.trim() : "";
  return { ...emptyTradeForm("buy"), date: isRealDay(raw) ? raw : localTodayIso() };
}

/** 按代码在本地股票目录里找名称（用于输入 / 选中代码后自动补全名称） */
export function directoryNameFor(
  symbol: string,
  directory?: readonly StockDirectoryItem[],
): string {
  const target = classDot(normalizeMarketSymbol(symbol));
  if (!target || !directory?.length) return "";
  for (const item of directory) {
    if (!item || typeof item !== "object") continue;
    if (classDot(normalizeMarketSymbol(item.symbol)) === target) return item.name || "";
  }
  return "";
}

export interface InlineTradeFormProps {
  /** 默认日期（笔记复盘日，不合法时回退今天） */
  defaultDate?: string;
  hide?: boolean;
  stockDirectory?: readonly StockDirectoryItem[];
  /** 校验通过后写入台账；可同步返回或 reject（错误会显示在表单内并保留输入） */
  onSubmit: (form: TradeForm) => Promise<void> | void;
  onCancel?: () => void;
  /** 外部指定的保存中 / 错误状态（便于容器或 SSR 测试控制） */
  creating?: boolean;
  externalError?: string;
}

export function InlineTradeForm({
  defaultDate,
  hide = false,
  stockDirectory,
  onSubmit,
  onCancel,
  creating = false,
  externalError = "",
}: InlineTradeFormProps) {
  const [form, setForm] = useState<TradeForm>(() => initialTradeForm(defaultDate));
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const directoryNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of stockDirectory ?? []) {
      if (!item || typeof item !== "object" || !item.name) continue;
      const key = classDot(normalizeMarketSymbol(item.symbol));
      if (key) map.set(key, item.name);
    }
    return map;
  }, [stockDirectory]);

  const set = (patch: Partial<TradeForm>) => {
    setErr("");
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const changeType = (type: TradeType) => {
    setErr("");
    setForm((prev) => {
      const next = { ...prev, type };
      for (const k of ["shares", "price", "fee", "amount", "ratio"] as const) {
        if (!FIELDS_OF[type].includes(k)) next[k] = "";
      }
      return next;
    });
  };

  const changeSymbol = (value: string) => {
    setErr("");
    setForm((prev) => {
      const next = { ...prev, symbol: value };
      if (!prev.name.trim()) {
        const key = classDot(normalizeMarketSymbol(value));
        const auto = key ? directoryNames.get(key) : "";
        if (auto) next.name = auto;
      }
      return next;
    });
  };

  const pickSymbol = (symbol: string, name: string) => {
    setErr("");
    setForm((prev) => ({
      ...prev,
      symbol,
      name: prev.name.trim() ? prev.name : (name || directoryNameFor(symbol, stockDirectory) || prev.name),
    }));
  };

  const effectiveBusy = busy || creating;
  const shownError = err || externalError;

  const submit = async () => {
    if (effectiveBusy) return;
    setErr("");
    const submitForm: TradeForm = { ...form, account: form.account.trim() || DEFAULT_ACCOUNT };
    const built = tradeRecord(submitForm);
    if ("error" in built) {
      setErr(built.error);
      return;
    }
    setBusy(true);
    try {
      await onSubmit(submitForm);
    } catch (e) {
      const message = e instanceof Error && e.message ? e.message : "保存交易记录失败";
      setErr(message);
    } finally {
      setBusy(false);
    }
  };

  const fields = FIELDS_OF[form.type];

  return (
    <form
      aria-label="添加交易记录表单"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="rounded-lg border border-border/65 bg-background/50 p-2.5"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <p className="text-[11px] font-medium text-foreground">添加交易记录</p>
        <span className="text-[10px] text-muted-foreground/75">写入本机台账并引用</span>
      </div>

      <div className="space-y-2">
        <div role="radiogroup" aria-label="交易类型" className="flex flex-wrap gap-1">
          {TRADE_TYPES.map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={form.type === t}
              onClick={() => changeType(t)}
              disabled={effectiveBusy}
              className={cn(
                "rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-50",
                form.type === t
                  ? "border-primary/50 bg-primary/12 text-primary"
                  : "border-border/60 text-muted-foreground hover:border-primary/35 hover:text-foreground",
              )}
            >
              {TRADE_TYPE_LABELS[t]}
            </button>
          ))}
        </div>

        <label className="block min-w-0 text-[10.5px] text-muted-foreground">
          日期
          <input
            type="date"
            aria-label="交易日期"
            value={form.date}
            onChange={(e) => set({ date: e.target.value })}
            disabled={effectiveBusy}
            className={INPUT}
          />
        </label>

        <div className="min-w-0">
          <p className="text-[10.5px] text-muted-foreground">股票代码 / 名称 / 拼音</p>
          <SymbolSearch
            value={form.symbol}
            onChange={changeSymbol}
            onPick={(m) => pickSymbol(m.symbol, m.name)}
            onEnter={() => void submit()}
            placeholder="600519 / 腾讯 / AAPL"
            ariaLabel="股票代码"
            disabled={effectiveBusy}
            className="mt-1"
            inputClassName="py-1.5 text-xs"
          />
        </div>

        <label className="block min-w-0 text-[10.5px] text-muted-foreground">
          名称（选填）
          <input
            aria-label="公司名称"
            value={form.name}
            onChange={(e) => set({ name: e.target.value })}
            maxLength={40}
            placeholder="选填，选择后自动带出"
            disabled={effectiveBusy}
            autoComplete="off"
            className={INPUT}
          />
        </label>

        <div className="grid grid-cols-2 gap-2">
          {fields.map((k) => {
            const [label, ph] = FIELD_LABEL[form.type][k]!;
            return (
              <label key={k} className="block min-w-0 text-[10.5px] text-muted-foreground">
                {label}
                <input
                  aria-label={label}
                  value={form[k]}
                  onChange={(e) => set({ [k]: e.target.value } as Partial<TradeForm>)}
                  placeholder={ph}
                  inputMode="decimal"
                  autoComplete="off"
                  disabled={effectiveBusy}
                  style={hide && PRIVATE_FIELDS.has(k) ? SECRET_INPUT : undefined}
                  className={cn(INPUT, "font-mono tabular-nums")}
                />
              </label>
            );
          })}
        </div>

        <label className="block min-w-0 text-[10.5px] text-muted-foreground">
          备注（选填）
          <input
            aria-label="流水备注"
            value={form.note}
            onChange={(e) => set({ note: e.target.value })}
            maxLength={1000}
            placeholder="当时的判断、要留意什么…"
            disabled={effectiveBusy}
            className={INPUT}
          />
        </label>
      </div>

      {shownError && (
        <p
          role="alert"
          className="mt-2 break-words rounded-md border border-destructive/30 bg-destructive/[0.06] px-2 py-1.5 text-[11px] leading-4 text-destructive"
        >
          {shownError}
        </p>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <button
          type="submit"
          disabled={effectiveBusy}
          className="inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {effectiveBusy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Save className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {effectiveBusy ? "保存中…" : "保存并引用"}
        </button>
        <button
          type="button"
          onClick={() => onCancel?.()}
          disabled={effectiveBusy}
          className="inline-flex h-8 items-center rounded-lg border border-border/60 px-2.5 text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
        >
          取消
        </button>
      </div>
    </form>
  );
}
