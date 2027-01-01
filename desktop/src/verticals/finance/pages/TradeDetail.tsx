/**
 * 交易记录详情页(/trade/:id):按 id 从本机 trade 流水里找一笔并显示详情 + 关联复盘笔记。
 *
 * 🔴 个人交易数据只在本机显示:不登记 AI 页面上下文,不把交易数据发给模型。
 * 🔴 加载中 / 不存在 / 加载失败分别显示明确状态,可重试、可返回;失败不伪装成空记录。
 */
import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { usePrivacyMode } from "@/hooks/usePrivacyMode";
import { findCachedTrade, loadTrades, type TradeRecord } from "@/lib/ledgerTrade";
import { loadNotes } from "@/lib/notes";
import { TradeDetailView } from "@/tradeDetail/TradeDetailView";
import { notesForTrade } from "@/tradeDetail/helpers";

function safeDecode(raw: string | undefined): string {
  const s = typeof raw === "string" ? raw : "";
  if (!s) return "";
  try { return decodeURIComponent(s); } catch { return s; }
}

export function TradeDetail() {
  const params = useParams();
  const navigate = useNavigate();
  const id = safeDecode(params.id).trim();
  const { on: hide } = usePrivacyMode();

  const [trade, setTrade] = useState<TradeRecord | null>(() => (id ? findCachedTrade(id) : null));
  const [resolvedId, setResolvedId] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => !!id);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  const notes = useMemo(() => (id ? notesForTrade(loadNotes(), id) : []), [id]);

  useEffect(() => {
    if (!id) {
      setTrade(null);
      setResolvedId("");
      setLoading(false);
      setError(null);
      return;
    }
    const ctl = new AbortController();
    setTrade(findCachedTrade(id));
    setLoading(true);
    setError(null);
    loadTrades({ signal: ctl.signal })
      .then((list) => {
        if (ctl.signal.aborted) return;
        setTrade(list.find((t) => t.id === id) ?? findCachedTrade(id));
        setResolvedId(id);
        setLoading(false);
      })
      .catch((e) => {
        if (ctl.signal.aborted) return;
        setError(e instanceof Error ? e.message : String(e));
        setResolvedId(id);
        setLoading(false);
      });
    return () => ctl.abort();
  }, [id, tick]);

  const goBack = () => {
    if (typeof window !== "undefined" && window.history.length > 1) navigate(-1);
    else navigate("/");
  };

  const currentTrade = trade && trade.id === id ? trade : null;
  return (
    <TradeDetailView
      trade={currentTrade}
      notes={notes}
      hide={hide}
      loading={loading || (!!id && resolvedId !== id)}
      error={resolvedId === id || !id ? error : null}
      id={id}
      onBack={goBack}
      onRetry={() => setTick((n) => n + 1)}
    />
  );
}
