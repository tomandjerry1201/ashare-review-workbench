import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { GlassCard } from "@/components/ui/GlassCard";
import { backend, type TdxKeyStatus } from "@/lib/backend";

const INPUT = "w-full rounded-lg border border-border bg-background/60 px-3 py-2 text-sm";
const BUTTON = "inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 hover:bg-muted disabled:opacity-50";

export interface TdxKeyCardViewProps {
  st: TdxKeyStatus | null;
  editing: boolean;
  draft: string;
  err: string;
  busy: boolean;
  onDraft: (value: string) => void;
  onSave: (apiKey: string | null) => void;
  onEdit: (editing: boolean) => void;
}

/** 卡片展示部分:把状态直接作为 props 传入,首屏渲染和测试都看同一份内容 */
export function TdxKeyCardView({
  st, editing, draft, err, busy, onDraft, onSave, onEdit,
}: TdxKeyCardViewProps) {
  const showInput = Boolean(st && st.source !== "env" && (st.source === "none" || editing));
  return (
    <GlassCard>
      <h3 className="mb-1 font-semibold">通达信 MCP（盘后三池，选填）</h3>
      <p className="mb-3 text-xs text-muted-foreground">
        用于通达信官方 MCP 的三池（涨停 / 炸板 / 跌停）数据；Key 在通达信官网或控制台获取，格式通常形如
        <span className="font-mono"> TDX:…</span>。Key 只保存在这台电脑的数据目录（<span className="font-mono">.local</span>，权限 0600），
        只交给通达信 MCP 取数进程，不进仓库、日志或研究产物；未填时不会发起请求。
      </p>
      {err && <p role="alert" className="mb-2 text-xs text-destructive">{err}</p>}
      {st?.source === "env" && (
        <p className="text-xs">
          已由环境变量 TDX_API_KEY / TDX_MCP_API_KEY 指定：<span className="font-mono">{st.masked}</span>
          {!st.valid && <span className="text-destructive">（格式不对，请检查环境变量）</span>}
        </p>
      )}
      {st?.source === "saved" && !editing && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>已填：<span className="font-mono">{st.masked}</span></span>
          <button type="button" disabled={busy} onClick={() => onEdit(true)} className={BUTTON}>修改</button>
          <button type="button" disabled={busy} onClick={() => onSave(null)} className={BUTTON}>
            {busy && <LoaderCircle className="h-3 w-3 animate-spin" />}清除
          </button>
        </div>
      )}
      {showInput && (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (draft.trim()) onSave(draft); }}>
          <input className={`${INPUT} min-w-[16rem] flex-1 font-mono`} type="password" value={draft} onChange={(e) => onDraft(e.target.value)} disabled={busy}
            placeholder="TDX:…" aria-label="通达信 MCP API Key" autoComplete="off" spellCheck={false} maxLength={256} />
          <button type="submit" disabled={busy || !draft.trim()} className={BUTTON}>
            {busy && <LoaderCircle className="h-3 w-3 animate-spin" />}保存
          </button>
          {editing && <button type="button" disabled={busy} onClick={() => onEdit(false)} className={BUTTON}>取消</button>}
        </form>
      )}
    </GlassCard>
  );
}

/**
 * 设置页「通达信 MCP（盘后三池，选填）」:用户有通达信 MCP API Key 时填在这里,
 * 取数端点 tdx_screener / tdx_mcp_call 的取数子进程才会拿到它。
 * 页面只看得到打码后的样子;环境变量 TDX_API_KEY / TDX_MCP_API_KEY 指定的只读。
 */
export function TdxKeyCard() {
  const [st, setSt] = useState<TdxKeyStatus | null>(null);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    backend.tdxKey().then(setSt).catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
  }, []);
  const save = async (key: string | null) => {
    setBusy(true);
    setErr("");
    try {
      setSt(await backend.setTdxKey(key));
      setDraft("");
      setEditing(false);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <TdxKeyCardView
      st={st} editing={editing} draft={draft} err={err} busy={busy}
      onDraft={setDraft}
      onSave={(key) => void save(key)}
      onEdit={(next) => { setEditing(next); setDraft(""); setErr(""); }}
    />
  );
}
