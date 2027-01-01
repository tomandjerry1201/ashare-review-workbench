/**
 * 个股详情页(/stock/:symbol):行情指标 + K 线 + 关联复盘笔记 + 我的相关交易。
 *
 * 🔴 个人交易数据只在本机页面显示,不登记 AI 页面上下文、不发给模型。
 * 🔴 行情/交易读取失败都不掀掉整页:各块自己显示错误,空值显示「—」而不是 0。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";

import { SymbolSearch } from "@/components/SymbolSearch";
import { KlineCard } from "@/components/KlineCard";
import { usePrivacyMode } from "@/hooks/usePrivacyMode";
import { api, type Quote } from "@/lib/api";
import { cachedTrades, loadTrades, type TradeRecord } from "@/lib/ledgerTrade";
import { normalizeMarketSymbol } from "@/lib/marketSymbol";
import { loadNotes } from "@/lib/notes";
import { loadWatch, saveWatch } from "@/lib/watchlist";
import { useStockDirectory } from "@/lib/stockDirectory";
import { StockDetailView, StockInvalidView } from "@/stockDetail/StockDetailView";
import { findQuote, notesForStock, tradesForStock } from "@/stockDetail/helpers";

function safeDecode(raw: string | undefined): string {
  const s = typeof raw === "string" ? raw : "";
  if (!s) return "";
  try { return decodeURIComponent(s); } catch { return s; }
}

export function StockDetail() {
  const params = useParams();
  const navigate = useNavigate();
  const decoded = safeDecode(params.symbol);
  const canonical = normalizeMarketSymbol(decoded) ?? "";
  const { on: hide } = usePrivacyMode();
  const { items: stockDirectory } = useStockDirectory();

  const [query, setQuery] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteFor, setQuoteFor] = useState("");
  const [quoteLoading, setQuoteLoading] = useState(() => !!canonical);
  const [quoteRefreshing, setQuoteRefreshing] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quoteTick, setQuoteTick] = useState(0);
  const refreshRef = useRef(false);

  const [inWatch, setInWatch] = useState(() => (canonical ? loadWatch().includes(canonical) : false));
  const [watchBusy, setWatchBusy] = useState(false);
  const [watchError, setWatchError] = useState<string | null>(null);

  const [trades, setTrades] = useState<TradeRecord[]>(() => (canonical ? tradesForStock(cachedTrades(), canonical) : []));
  const [tradesLoading, setTradesLoading] = useState(() => !!canonical);
  const [tradesError, setTradesError] = useState<string | null>(null);
  const [tradesTick, setTradesTick] = useState(0);

  const notes = useMemo(
    () => (canonical
      ? notesForStock(loadNotes(), canonical, {
          directory: stockDirectory,
          name: quoteFor === canonical ? quote?.name ?? undefined : undefined,
        })
      : []),
    [canonical, stockDirectory, quote, quoteFor],
  );

  // 代码变化时同步更新自选状态
  useEffect(() => {
    setInWatch(canonical ? loadWatch().includes(canonical) : false);
    setWatchError(null);
  }, [canonical]);

  // 行情:首次读快照(不走强制刷新),点「刷新行情」才重取
  useEffect(() => {
    if (!canonical) return;
    const ctl = new AbortController();
    const refresh = refreshRef.current;
    refreshRef.current = false;
    if (refresh) {
      setQuoteRefreshing(true);
      setQuoteError(null);
    } else {
      setQuote(null);
      setQuoteError(null);
      setQuoteLoading(true);
      setQuoteRefreshing(false);
    }
    api.quote(canonical, refresh, ctl.signal)
      .then((map) => {
        if (ctl.signal.aborted) return;
        setQuote(findQuote(map, canonical));
        setQuoteFor(canonical);
      })
      .catch((e) => {
        if (ctl.signal.aborted) return;
        setQuote(null);
        setQuoteFor(canonical);
        setQuoteError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (ctl.signal.aborted) return;
        setQuoteLoading(false);
        setQuoteRefreshing(false);
      });
    return () => ctl.abort();
  }, [canonical, quoteTick]);

  // 我的相关交易:失败只影响这一块,不缓存成空数组
  useEffect(() => {
    if (!canonical) return;
    const ctl = new AbortController();
    setTrades(tradesForStock(cachedTrades(), canonical));
    setTradesLoading(true);
    setTradesError(null);
    loadTrades({ signal: ctl.signal })
      .then((list) => {
        if (ctl.signal.aborted) return;
        setTrades(tradesForStock(list, canonical));
      })
      .catch((e) => {
        if (ctl.signal.aborted) return;
        setTradesError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!ctl.signal.aborted) setTradesLoading(false);
      });
    return () => ctl.abort();
  }, [canonical, tradesTick]);

  const goBack = () => {
    if (typeof window !== "undefined" && window.history.length > 1) navigate(-1);
    else navigate("/");
  };

  const toggleWatch = async () => {
    if (!canonical || watchBusy) return;
    setWatchBusy(true);
    setWatchError(null);
    try {
      const cur = loadWatch();
      const has = cur.includes(canonical);
      const next = has ? cur.filter((c) => c !== canonical) : [...cur, canonical];
      await saveWatch(next);
      setInWatch(loadWatch().includes(canonical));
    } catch (e) {
      setInWatch(loadWatch().includes(canonical));
      setWatchError(e instanceof Error ? e.message : String(e));
    } finally {
      setWatchBusy(false);
    }
  };

  if (!canonical) {
    return (
      <StockInvalidView
        value={decoded || params.symbol}
        onBack={goBack}
        search={(
          <SymbolSearch
            value={query}
            onChange={setQuery}
            onPick={(m) => {
              const c = normalizeMarketSymbol(m.symbol);
              if (c) navigate(`/stock/${encodeURIComponent(c)}`);
            }}
            onEnter={() => {
              const c = normalizeMarketSymbol(query);
              if (c) navigate(`/stock/${encodeURIComponent(c)}`);
            }}
            placeholder="输入代码或名称，如 600519 / 茅台 / AAPL"
            ariaLabel="搜索要查看的股票"
            className="max-w-md"
          />
        )}
      />
    );
  }

  const quoteReady = quoteFor === canonical;
  return (
    <StockDetailView
      symbol={canonical}
      quote={quoteReady ? quote : null}
      quoteLoading={quoteLoading || !quoteReady}
      quoteRefreshing={quoteRefreshing && quoteReady}
      quoteError={quoteReady ? quoteError : null}
      onRefreshQuote={() => {
        refreshRef.current = true;
        setQuoteTick((n) => n + 1);
      }}
      inWatch={inWatch}
      watchBusy={watchBusy}
      watchError={watchError}
      onToggleWatch={() => { void toggleWatch(); }}
      notes={notes}
      trades={trades}
      tradesLoading={tradesLoading}
      tradesError={tradesError}
      onRetryTrades={() => setTradesTick((n) => n + 1)}
      hide={hide}
      onBack={goBack}
      kline={<KlineCard symbol={canonical} />}
    />
  );
}
