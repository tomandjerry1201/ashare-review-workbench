/** daily_update 的 SQL / 日期 / 代码映射 / 水位与元数据辅助。 */
import { normalizeIsoDate, type SchemaConn } from "./astock_schema.ts";
import type { ClockInfo } from "./daily_update_types.ts";

// ---------------------------------------------------------------- SQL 字面量
export function sqlLit(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "bigint") return String(v);
  return `'${String(v).replaceAll("'", "''")}'`;
}

export function sqlNum(v: unknown): string {
  if (v === null || v === undefined || v === "") return "NULL";
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? String(n) : "NULL";
}

export function sqlDateLit(v: string | null | undefined): string {
  if (!v) return "NULL";
  const iso = normalizeIsoDate(v);
  return iso ? `DATE ${sqlLit(iso)}` : "NULL";
}

export function toNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "bigint") return Number(v);
  const s = String(v).trim();
  if (!s || s === "-" || s === "--" || s === "None" || s === "null" || s.toLowerCase() === "nan") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function toInt(v: unknown): number | null {
  const n = toNum(v);
  return n === null ? null : Math.trunc(n);
}

export function textOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v);
  return s.length ? s : null;
}

export function jsonCompact(obj: unknown): string {
  return JSON.stringify(obj, Object.keys(obj as Record<string, unknown>).sort());
}

export function compactDate(iso: string): string {
  return iso.replaceAll("-", "");
}

// ---------------------------------------------------------------- 北京时间
export function beijingClock(now: Date): ClockInfo {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(now)
        .map((p) => [p.type, p.value]),
    );
    return {
      day: `${parts.year}-${parts.month}-${parts.day}`,
      hm: `${parts.hour}:${parts.minute}`,
      iso: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}+08:00`,
    };
  } catch {
    const iso = now.toISOString();
    return { day: iso.slice(0, 10), hm: iso.slice(11, 16), iso };
  }
}

export function addDaysIso(iso: string, delta: number): string {
  const dt = new Date(`${iso}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

export function diffDaysIso(a: string, b: string): number {
  const ta = Date.parse(`${a}T00:00:00Z`);
  const tb = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.POSITIVE_INFINITY;
  return Math.round((tb - ta) / 86_400_000);
}

// ---------------------------------------------------------------- 表结构
export async function tableExists(conn: SchemaConn, table: string): Promise<boolean> {
  const rows = await conn.query(
    "SELECT table_name FROM duckdb_tables() WHERE schema_name = 'main' AND table_name = ?",
    [table],
  );
  return rows.length > 0;
}

export async function tableColumns(conn: SchemaConn, table: string): Promise<string[]> {
  const rows = await conn.query(
    "SELECT column_name FROM duckdb_columns() WHERE schema_name = 'main' AND table_name = ? ORDER BY column_index",
    [table],
  );
  return rows.map((r) => String(r.column_name ?? ""));
}

export const DAILY_COLUMNS = [
  "code", "market", "trade_date", "name", "board_type", "list_date", "delist_date",
  "is_st", "is_suspended", "price_carried_forward", "pre_close", "open", "high", "low",
  "close", "change", "pct_chg", "amplitude", "avg_price", "limit_up_price",
  "limit_down_price", "limit_up_flag", "limit_down_flag", "limit_rule", "volume",
  "amount", "volume_ratio_5d", "volume_ratio_source", "turnover_rate", "turnover_rate_free",
  "total_shares", "float_shares", "total_mv", "float_mv", "pe_ttm", "pe_static", "pb",
  "ps_ttm", "pcf_ttm", "open_auction_price", "open_auction_volume", "open_auction_amount",
  "close_auction_price", "close_auction_volume", "close_auction_amount",
  "auction_volume_ratio", "auction_amount_ratio", "auction_derived_from", "auction_flags",
  "adj_factor", "source_id", "field_sources", "derived_from", "batch_id", "fetched_at",
  "missing_reason", "conflict_flag", "conflict_sources",
] as const;

export const AUCTION_COLUMNS = [
  "code", "market", "trade_date", "open_auction_price", "open_auction_volume",
  "open_auction_amount", "close_auction_price", "close_auction_volume",
  "close_auction_amount", "auction_volume_ratio", "auction_amount_ratio", "source_id",
  "derived_from", "rule_version", "flags", "batch_id", "fetched_at", "missing_reason",
] as const;

export const AUCTION_FIELDS = [
  "open_auction_price", "open_auction_volume", "open_auction_amount",
  "close_auction_price", "close_auction_volume", "close_auction_amount",
  "auction_volume_ratio", "auction_amount_ratio",
] as const;

export const ZT_POOL_COLUMNS = [
  "date", "代码", "名称", "市场", "最新价", "封单金额", "首次涨停时间", "最近涨停时间",
  "涨停打开次数", "涨停原因", "连续涨停天数", "几天几板", "板型", "涨停成交额_万",
  "涨停最大封单额_万", "封成比", "封单量", "原因揭秘", "抓取时间", "当日收盘",
  "当日涨跌幅", "收盘校验",
] as const;

export const ZB_POOL_COLUMNS = [
  "date", "代码", "名称", "市场", "最新价", "首次涨停时间", "最近涨停时间", "涨停打开次数",
  "涨停成交额_万", "涨停最大封单额_万", "原因揭秘", "抓取时间", "数据源", "更新时间",
  "收盘价", "涨跌幅", "待补标记",
] as const;

export const DT_POOL_COLUMNS = [
  "date", "代码", "名称", "市场", "所属行业", "封单金额", "首次跌停时间", "最近跌停时间",
  "跌停打开次数", "短线主题名称", "连续跌停天数", "板型", "封单量", "封成比", "原因揭秘",
  "是否ST", "收盘价", "涨跌幅", "成交额", "换手率", "流通市值", "数据源", "抓取时间",
] as const;

export const LHB_EVENT_COLUMNS = [
  "trade_date", "code", "market", "name", "reason_raw", "reason_norm", "board_type",
  "close", "pct_chg", "turnover_rate", "amount", "float_market_cap", "lhb_buy_amount",
  "lhb_sell_amount", "lhb_net_amount", "lhb_total_amount", "net_ratio", "deal_ratio",
  "explain", "d1_chg", "d2_chg", "d5_chg", "d10_chg", "buy_seat_count", "sell_seat_count",
  "trade_id", "trade_market", "event_key", "source_id", "batch_id", "fetched_at",
  "raw_ref", "missing_reason", "conflict_flag", "conflict_sources",
] as const;

export const LHB_SEAT_COLUMNS = [
  "trade_date", "code", "market", "name", "reason_raw", "side", "rank", "seat_name",
  "seat_kind", "seat_kind_source", "buy_amount", "sell_amount", "net_amount", "buy_ratio",
  "sell_ratio", "trade_id", "rank_source", "seat_key", "source_id", "batch_id",
  "fetched_at", "raw_ref", "missing_reason",
] as const;

export const LHB_INST_COLUMNS = [
  "trade_date", "code", "market", "name", "inst_buy_count", "inst_sell_count",
  "inst_buy_amount", "inst_sell_amount", "inst_net_amount", "reason_raw", "source_id",
  "batch_id", "fetched_at", "raw_ref", "missing_reason",
] as const;

export const LHB_REASON_DIM_COLUMNS = [
  "reason_raw", "reason_norm", "n_events", "first_seen_date", "last_seen_date",
] as const;

export const CHANGE_LOG_COLUMNS = [
  "id", "table_name", "date", "代码", "column_name", "old_value", "new_value", "source",
  "rule", "changed_at",
] as const;

export const REQUIRED_COLUMNS: Record<string, readonly string[]> = {
  trading_calendar: ["trade_date", "seq", "source_id"],
  daily: DAILY_COLUMNS,
  auction: AUCTION_COLUMNS,
  zt_pool: ZT_POOL_COLUMNS,
  zb_pool: ZB_POOL_COLUMNS,
  dt_pool: DT_POOL_COLUMNS,
  lhb_events: LHB_EVENT_COLUMNS,
  lhb_seats: LHB_SEAT_COLUMNS,
  lhb_institution: LHB_INST_COLUMNS,
  lhb_reason_dim: LHB_REASON_DIM_COLUMNS,
  change_log: CHANGE_LOG_COLUMNS,
  data_notes: ["id", "section", "item", "note", "updated_at"],
  dataset_catalog: [
    "dataset", "table_name", "description", "source_ids", "rows", "date_min", "date_max",
    "granularity", "price_adjustment", "key_columns", "notes",
  ],
  build_info: ["key", "value"],
};

// ---------------------------------------------------------------- 代码/市场映射(对齐 backfill_20261228.py)
export function marketOfCode(code: string): string {
  if (code.startsWith("92") || code.startsWith("83") || code.startsWith("87") || code.startsWith("88") || code.startsWith("43")) {
    return "BJ";
  }
  if (code.startsWith("60") || code.startsWith("68") || code.startsWith("90")) return "SH";
  return "SZ";
}

export function boardTypeOf(code: string): string {
  if (code.startsWith("300") || code.startsWith("301") || code.startsWith("302")) return "创业板";
  if (code.startsWith("688") || code.startsWith("689")) return "科创板";
  if (code.startsWith("83") || code.startsWith("87") || code.startsWith("88") || code.startsWith("43") || code.startsWith("92")) return "北交所";
  return "主板";
}

export function limitPctOf(rule: string): number | null {
  const map: Record<string, number> = { main_10: 10, main_st_5: 5, chinext_20: 20, star_20: 20 };
  return map[rule] ?? null;
}

export function floor2(x: number): number {
  return Math.floor(x * 100 + 0.5) / 100;
}

export function isBjPoolRow(r: Record<string, unknown>): boolean {
  const code = String(r.sec_code ?? "");
  const market = String(r.market ?? "");
  return market === "2" || /^(920|92|43|83|87|88)/.test(code);
}

export function marketFromSecucode(secucode: unknown, fallback: unknown = null): string {
  const s = String(secucode ?? "");
  if (s.includes(".")) {
    const suf = s.slice(s.lastIndexOf(".") + 1).toUpperCase();
    if (suf === "SH" || suf === "SZ" || suf === "BJ") return suf;
  }
  const f = String(fallback ?? "").toUpperCase();
  if (f === "SH" || f === "SZ" || f === "BJ") return f;
  if (/^(92|83|87|88|43)/.test(s)) return "BJ";
  if (/^(60|68|90)/.test(s)) return "SH";
  return "SZ";
}

export function seatKindOf(name: string): [string, string] {
  const n = String(name || "");
  if (n.includes("机构专用")) return ["机构专用", "derived:contains_机构专用"];
  if (n.includes("深股通")) return ["深股通", "derived:contains_深股通"];
  if (n.includes("沪股通")) return ["沪股通", "derived:contains_沪股通"];
  if (["营业部", "分公司", "证券"].some((x) => n.includes(x))) return ["营业部", "derived:contains_营业部/分公司/证券"];
  return ["其他", "derived:else"];
}

export function classifyReason(raw: string, known: Map<string, string>): string {
  const hit = known.get(raw);
  if (hit) return hit;
  const t = String(raw || "").replaceAll(" ", "");
  if (t.includes("严重异常")) return "严重异常波动";
  if (t.includes("退市整理")) return "退市整理期";
  if (t.includes("无价格涨跌幅限制") || t.includes("无涨跌幅限制")) return "无涨跌幅限制";
  if (t.includes("融资买入")) return "融资买入异常";
  if (t.includes("异常期间日均换手率")) return "日换手率";
  const isSt = !t.startsWith("非ST") && (t.includes("ST证券") || t.includes("*ST证券") || t.includes("未完成股改") || t.includes("风险警示"));
  const m = /连续(\d+)个交易日/.exec(t);
  if (t.includes("连续三个交易日") || t.includes("连续3个交易日") || (m && m[1] === "3")) {
    if (t.includes("涨幅") || t.includes("上涨")) return isSt ? "ST连续三日涨幅偏离" : "连续三日涨幅偏离";
    if (t.includes("跌幅") || t.includes("下跌")) return isSt ? "ST连续三日跌幅偏离" : "连续三日跌幅偏离";
    if (t.includes("换手")) return "连续三日换手率异常";
  }
  if (m || t.includes("连续多日") || (t.includes("连续") && (t.includes("涨幅") || t.includes("跌幅") || t.includes("异常")))) {
    if (t.includes("涨幅")) return "连续多日涨幅偏离";
    if (t.includes("跌幅")) return "连续多日跌幅偏离";
    return "连续多日异常";
  }
  if (t.includes("换手率")) return "日换手率";
  if (t.includes("振幅")) return "日振幅";
  if (t.includes("涨幅") || t.includes("上涨")) return "日涨幅偏离";
  if (t.includes("跌幅") || t.includes("下跌")) return "日跌幅偏离";
  return "其他";
}

// ---------------------------------------------------------------- 表级完成水位
const WATERMARK_SUFFIXES = ["date_max", "complete_until", "last_date", "complete_date", "max_date"];

function metadataMatchesTable(key: string, table: string): boolean {
  const lower = key.toLowerCase();
  const t = table.toLowerCase();
  for (const suffix of WATERMARK_SUFFIXES) {
    if (lower === `${t}_${suffix}` || lower === `${suffix}_${t}`) return true;
  }
  return lower === `last_complete_${t}` || lower === `complete_until_${t}`;
}

/** 读取某张表的表级完成水位(与 history_coverage.ts 相同规则: dataset_catalog.date_max + build_info 显式表名键)。 */
export async function tableCompletionWatermark(conn: SchemaConn, table: string): Promise<string | null> {
  let best: string | null = null;
  const take = (v: unknown): void => {
    const iso = normalizeIsoDate(v);
    if (iso && (!best || iso > best)) best = iso;
  };
  if (await tableExists(conn, "dataset_catalog")) {
    try {
      const rows = await conn.query("SELECT date_max FROM dataset_catalog WHERE table_name = ? LIMIT 1", [table]);
      if (rows.length) take(rows[0]?.date_max);
    } catch {
      /* ignore malformed catalog */
    }
  }
  if (await tableExists(conn, "build_info")) {
    try {
      const rows = await conn.query("SELECT key, value FROM build_info");
      for (const r of rows) {
        const key = String(r.key ?? "");
        if (metadataMatchesTable(key, table)) take(r.value);
      }
    } catch {
      /* ignore malformed build_info */
    }
  }
  return best;
}

export async function isTableComplete(conn: SchemaConn, table: string, dateIso: string): Promise<boolean> {
  const wm = await tableCompletionWatermark(conn, table);
  return Boolean(wm && wm >= dateIso);
}

// ---------------------------------------------------------------- 目录元数据刷新
/** 表日期列与 dataset_catalog 的既有格式约定(紧凑 YYYYMMDD 或 ISO) */
const CATALOG_DATE_SPEC: Record<string, { col: string; compact: boolean }> = {
  trading_calendar: { col: "trade_date", compact: false },
  daily: { col: "trade_date", compact: false },
  auction: { col: "trade_date", compact: false },
  zt_pool: { col: "date", compact: true },
  zb_pool: { col: "date", compact: true },
  dt_pool: { col: "date", compact: true },
  lhb_events: { col: "trade_date", compact: false },
  lhb_seats: { col: "trade_date", compact: false },
  lhb_institution: { col: "trade_date", compact: false },
  change_log: { col: "date", compact: true },
  index_daily: { col: "trade_date", compact: false },
  fund_daily: { col: "trade_date", compact: false },
  market_breadth: { col: "date", compact: false },
  app_daily_readings: { col: "date", compact: false },
  app_settled_pool: { col: "date", compact: false },
  ref_eastmoney_pool: { col: "trade_date", compact: false },
  ref_eastmoney_daily: { col: "trade_date", compact: false },
};

/** 真正有表级完成水位(markTableComplete)的表；只有这些表在刷新目录时用 max(实际, 水位) 防零行回退 */
const WATERMARK_PROTECTED_TABLES = new Set([
  "trading_calendar", "daily", "auction", "zt_pool", "zb_pool", "dt_pool",
  "index_daily", "fund_daily", "market_breadth", "app_daily_readings",
  "app_settled_pool", "lhb_events", "lhb_seats", "lhb_institution",
]);

function formatCatalogDate(iso: string | null, compact: boolean): string | null {
  if (!iso) return null;
  return compact ? iso.replaceAll("-", "") : iso;
}

/**
 * 刷新 dataset_catalog 的 rows/date_min/date_max（按表既有日期格式）。
 * 池/LHB 批表的 date_max 不按实际行 max 回退，而是取 max(实际行, 表级完成水位)，避免零行日期降低水位。
 */
export async function refreshDatasetCatalog(
  conn: SchemaConn,
  opts: { log?: (m: string) => void } = {},
): Promise<Record<string, unknown>> {
  const updated: Record<string, { rows: number; date_min: string | null; date_max: string | null }> = {};
  if (!(await tableExists(conn, "dataset_catalog"))) return { updated, skipped: "dataset_catalog 不存在" };
  const catalogCols = new Set(await tableColumns(conn, "dataset_catalog"));
  if (!catalogCols.has("table_name") || !catalogCols.has("date_max")) return { updated, skipped: "dataset_catalog 缺少列" };
  const existingRows = await conn.query("SELECT table_name FROM dataset_catalog");
  const catalogTables = new Set(existingRows.map((r) => String(r.table_name ?? "")));

  const plainTables = ["lhb_reason_dim", "data_notes"];
  const tables = [...Object.keys(CATALOG_DATE_SPEC), ...plainTables];
  for (const table of tables) {
    if (!catalogTables.has(table)) continue;
    if (!(await tableExists(conn, table))) continue;
    const cols = new Set(await tableColumns(conn, table));
    const spec = CATALOG_DATE_SPEC[table];
    const countRow = (await conn.query(`SELECT COUNT(*) AS n FROM "${table}"`))[0];
    const rows = Number(countRow?.n ?? 0);
    let dmin: string | null = null;
    let dmax: string | null = null;
    if (spec && cols.has(spec.col)) {
      const rawMax = await conn.query(`SELECT CAST(MIN("${spec.col}") AS VARCHAR) AS mi, CAST(MAX("${spec.col}") AS VARCHAR) AS ma FROM "${table}"`);
      const row = rawMax[0];
      const mi = normalizeIsoDate(String(row?.mi ?? "").slice(0, 10)) ?? null;
      const ma = normalizeIsoDate(String(row?.ma ?? "").slice(0, 10)) ?? null;
      dmin = mi;
      dmax = ma;
      // 仅对维护表级完成水位的表用 max(实际 MAX, 水位) 防零行回退；
      // change_log / ref_* 等普通表以实际行 MAX 为准，避免删除数据后目录停留在旧日期
      if (WATERMARK_PROTECTED_TABLES.has(table)) {
        const wm = await tableCompletionWatermark(conn, table);
        if (wm && (!dmax || wm > dmax)) dmax = wm;
      }
      const fmtMin = formatCatalogDate(dmin, spec.compact);
      const fmtMax = formatCatalogDate(dmax, spec.compact);
      const setParts = [`rows = ${sqlLit(rows)}`, `date_min = ${sqlLit(fmtMin)}`, `date_max = ${sqlLit(fmtMax)}`];
      await conn.run(`UPDATE dataset_catalog SET ${setParts.join(", ")} WHERE table_name = ${sqlLit(table)}`);
      updated[table] = { rows, date_min: fmtMin, date_max: fmtMax };
    } else {
      await conn.run(`UPDATE dataset_catalog SET rows = ${sqlLit(rows)} WHERE table_name = ${sqlLit(table)}`);
      updated[table] = { rows, date_min: null, date_max: null };
    }
  }
  opts.log?.(`dataset_catalog 刷新 ${Object.keys(updated).length} 张表`);
  return { updated };
}

// ---------------------------------------------------------------- 备注/缺口
export async function deleteDataNote(conn: SchemaConn, section: string, item: string): Promise<boolean> {
  if (!(await tableExists(conn, "data_notes"))) return false;
  const cols = new Set(await tableColumns(conn, "data_notes"));
  if (!["section", "item"].every((c) => cols.has(c))) return false;
  const hit = await conn.query(
    `SELECT id FROM data_notes WHERE section = ${sqlLit(section)} AND item = ${sqlLit(item)} LIMIT 1`,
  );
  if (!hit.length) return false;
  await conn.run(`DELETE FROM data_notes WHERE id = ${sqlLit(hit[0]?.id ?? 0)}`);
  return true;
}

export async function upsertDataNote(
  conn: SchemaConn,
  section: string,
  item: string,
  note: string,
  updatedAt: string,
): Promise<boolean> {
  if (!(await tableExists(conn, "data_notes"))) return false;
  const cols = new Set(await tableColumns(conn, "data_notes"));
  if (!["id", "section", "item", "note", "updated_at"].every((c) => cols.has(c))) return false;
  const hit = await conn.query(
    `SELECT id FROM data_notes WHERE section = ${sqlLit(section)} AND item = ${sqlLit(item)} LIMIT 1`,
  );
  if (hit.length) {
    await conn.run(
      `UPDATE data_notes SET note = ${sqlLit(note)}, updated_at = ${sqlLit(updatedAt)} WHERE id = ${sqlLit(hit[0]?.id ?? 0)}`,
    );
    return true;
  }
  const maxRow = (await conn.query("SELECT COALESCE(MAX(id), 0) AS m FROM data_notes"))[0];
  const nextId = Number(maxRow?.m ?? 0) + 1;
  await conn.run(
    `INSERT INTO data_notes (id, section, item, note, updated_at) VALUES (${sqlLit(nextId)}, ${sqlLit(section)}, ${sqlLit(item)}, ${sqlLit(note)}, ${sqlLit(updatedAt)})`,
  );
  return true;
}
