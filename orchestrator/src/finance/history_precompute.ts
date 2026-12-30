/**
 * 短线历史预计算表(app_daily_readings / app_settled_pool)生成核心。
 *
 * - 口径与运行时 `history_derived.computeDuckDay` 共用 `computeDuckDayCore`(同一套 ST 排除、复权环比、1进2 口径);
 * - 只写派生表,不改动 trading_calendar / daily / zt_pool / zb_pool 等原始表;
 * - 幂等:按日期范围先 DELETE 再 INSERT(同一事务),重复执行结果一致;
 * - 由 `scripts/history/build_duckdb_shortline.ts` 在维护窗口获取维护锁后调用;
 *   测试可直接传入临时 DuckDB 连接,不接触真实库。
 */
import { listValue } from "@duckdb/node-api";
import {
  compactHistoryDate,
  finiteNumber,
  normalizeHistoryDate,
  roundTo,
  textOrNull,
} from "./history_store.ts";
import {
  boardsNorm,
  computeDuckDayCore,
  limitPctOf,
  mapDuckPoolRow,
  poolRowIsSt,
  type DailySnapshot,
  type DuckPoolRow,
} from "./history_derived.ts";

export interface PrecomputeConn {
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  run(sql: string): Promise<void>;
}

export interface BuildPrecomputedOptions {
  /** 仅重建该日期范围(YYYY-MM-DD,含边界);省略时按历史库池表覆盖与交易日历全量重建 */
  start?: string;
  end?: string;
  /** 仅计算不写表(用于预览/校验) */
  dryRun?: boolean;
  log?: (message: string) => void;
  /** 表级完成水位(零行日期合法空集);由维护脚本从 dataset_catalog/build_info 读取后传入 */
  declaredMax?: { zt_pool?: string | null; zb_pool?: string | null };
  /** 若现有 app_daily_readings 目标日已是 status=ok，则新计算结果为 partial 时保留旧 ok 行（含 app_settled_pool） */
  preserveExistingOk?: boolean;
}

export interface BuildPrecomputedResult {
  dates: number;
  daily_rows: number;
  settled_rows: number;
  range_start: string | null;
  range_end: string | null;
  /** preserveExistingOk 下因新结果为 partial 而未覆盖的旧 ok 日期 */
  preserved_ok_dates?: string[];
}

const ZT_COLUMNS =
  "date, 代码, 名称, 连续涨停天数, 首次涨停时间, 最近涨停时间, 涨停打开次数, 涨停原因, " +
  "最新价, 当日涨跌幅, 封单金额, 涨停成交额_万, 几天几板";
const ZB_COLUMNS =
  "date, 代码, 名称, 首次涨停时间, 最近涨停时间, 涨停打开次数, 原因揭秘, 最新价, 涨跌幅, 涨停成交额_万";

const DDL_DAILY = `CREATE TABLE IF NOT EXISTS app_daily_readings(
  date DATE,
  prev_date DATE,
  limit_up BIGINT,
  highest_board BIGINT,
  broken_rate DOUBLE,
  money_effect_median DOUBLE,
  loss_deep5_count BIGINT,
  money_effect_sample BIGINT,
  promotion_base BIGINT,
  promotion_promoted BIGINT,
  promotion_1to2 DOUBLE,
  zt_source VARCHAR,
  zb_source VARCHAR,
  source_date DATE,
  computed_at VARCHAR,
  status VARCHAR,
  note VARCHAR
)`;

const DDL_SETTLED = `CREATE TABLE IF NOT EXISTS app_settled_pool(
  date DATE,
  prev_date DATE,
  code VARCHAR,
  name VARCHAR,
  ret DOUBLE,
  prev_boards BIGINT,
  seal_time VARCHAR,
  sector VARCHAR,
  limit_up BOOLEAN
)`;

function sqlLit(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  return `'${String(v).replaceAll("'", "''")}'`;
}

function sqlDate(v: string | null | undefined): string {
  return v ? `DATE ${sqlLit(v)}` : "NULL";
}

function rowsInRange(rows: Record<string, unknown>[], column: "date"): Map<string, Record<string, unknown>[]> {
  const out = new Map<string, Record<string, unknown>[]>();
  for (const r of rows) {
    const iso = normalizeHistoryDate(String(r[column] ?? "").trim());
    if (!iso) continue;
    const list = out.get(iso) ?? [];
    list.push(r);
    out.set(iso, list);
  }
  return out;
}

interface IndRow {
  industry: string;
  priority: number;
  validFrom: string;
  validTo: string | null;
}

function buildIndustryResolver(rows: Record<string, unknown>[]): (dateIso: string, codes: string[]) => Map<string, string> {
  const byCode = new Map<string, IndRow[]>();
  for (const r of rows) {
    const code = String(r.code ?? "").trim().padStart(6, "0");
    const industry = String(r.industry_full ?? "").trim();
    if (!/^\d{6}$/.test(code) || !industry) continue;
    const system = String(r.system ?? "");
    const priority = system === "同花顺行业" ? 0 : system === "申万一级(新浪)" ? 1 : system === "证监会(月度快照)" ? 2 : 9;
    const validFrom = normalizeHistoryDate(String(r.valid_from ?? "").slice(0, 10)) ?? String(r.valid_from ?? "");
    const validTo = r.valid_to === null || r.valid_to === undefined
      ? null
      : normalizeHistoryDate(String(r.valid_to).slice(0, 10)) ?? String(r.valid_to);
    const list = byCode.get(code) ?? [];
    list.push({ industry, priority, validFrom, validTo });
    byCode.set(code, list);
  }
  for (const list of byCode.values()) {
    list.sort((a, b) => a.priority - b.priority || (a.validFrom < b.validFrom ? 1 : a.validFrom > b.validFrom ? -1 : 0));
  }
  return (dateIso, codes) => {
    const map = new Map<string, string>();
    for (const rawCode of codes) {
      const code = String(rawCode).trim().padStart(6, "0");
      const list = byCode.get(code);
      if (!list) continue;
      const hit = list.find((r) => r.validFrom <= dateIso && (r.validTo === null || r.validTo >= dateIso));
      if (hit) map.set(rawCode, hit.industry);
    }
    return map;
  };
}

interface SnapshotLite {
  stMap: Map<string, boolean | null>;
  prices: Map<string, { close: number | null; adjFactor: number | null }>;
}

function dailySnapshotOf(snap: SnapshotLite): DailySnapshot {
  return { available: snap.stMap.size > 0, stMap: snap.stMap, prices: snap.prices };
}

function filterPoolRows(
  table: "zt_pool" | "zb_pool",
  rawRows: Record<string, unknown>[],
  snap: SnapshotLite,
): { allRows: DuckPoolRow[]; rows: DuckPoolRow[]; excludedSt: number } {
  const allRows = rawRows.map((r) => mapDuckPoolRow(table, r));
  const snapObj = dailySnapshotOf(snap);
  const rows = allRows.filter(
    (r) => !poolRowIsSt(r.code, r.name, r.reason, snapObj, r.dtFlag),
  );
  return { allRows, rows, excludedSt: allRows.length - rows.length };
}

function normalizeDuckDate(v: unknown): string | null {
  const s = textOrNull(v);
  if (!s) return null;
  return normalizeHistoryDate(s.slice(0, 10)) ?? normalizeHistoryDate(s);
}

async function fetchDailyPairs(
  conn: PrecomputeConn,
  dateCodes: Map<string, Set<string>>,
  log: (m: string) => void,
): Promise<Map<string, SnapshotLite>> {
  const out = new Map<string, SnapshotLite>();
  const dates = [...dateCodes.keys()].sort();
  if (!dates.length) return out;
  const pairs: [string, string][] = [];
  for (const d of dates) for (const c of dateCodes.get(d)!) pairs.push([d, c]);
  if (!pairs.length) return out;
  const lo = dates[0]!;
  const hi = dates[dates.length - 1]!;
  for (const d of dates) out.set(d, { stMap: new Map(), prices: new Map() });
  let rows: Record<string, unknown>[] = [];
  if (pairs.length <= 800) {
    const union = [...new Set(pairs.map(([, c]) => c))];
    const ph = union.map(() => "?").join(",");
    rows = await conn.query(
      `SELECT trade_date, code, is_st, close, adj_factor FROM daily
        WHERE trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) AND code IN (${ph})`,
      [lo, hi, ...union],
    );
  } else {
    log(`daily 精确批量: ${pairs.length} 个 (日期,代码) 组合，日期 ${lo}~${hi}`);
    await conn.run("DROP TABLE IF EXISTS tmp_build_needs");
    await conn.run("DROP TABLE IF EXISTS tmp_build_dr");
    try {
      await conn.query(
        "CREATE TEMP TABLE tmp_build_needs AS SELECT unnest(?::DATE[]) AS d, unnest(?::VARCHAR[]) AS c",
        [listValue(pairs.map(([d]) => d)), listValue(pairs.map(([, c]) => c))],
      );
      await conn.query(
        `CREATE TEMP TABLE tmp_build_dr AS
         SELECT trade_date, code, is_st, close, adj_factor
           FROM daily
          WHERE trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)`,
        [lo, hi],
      );
      rows = await conn.query(
        `SELECT d.trade_date, d.code, d.is_st, d.close, d.adj_factor
           FROM tmp_build_dr d JOIN tmp_build_needs n ON d.trade_date = n.d AND d.code = n.c`,
      );
    } finally {
      await conn.run("DROP TABLE IF EXISTS tmp_build_needs").catch(() => undefined);
      await conn.run("DROP TABLE IF EXISTS tmp_build_dr").catch(() => undefined);
    }
  }
  const wanted = new Map<string, Set<string>>(dates.map((d) => [d, new Set(dateCodes.get(d)!)]));
  for (const r of rows) {
    const iso = normalizeDuckDate(r.trade_date);
    if (!iso || !wanted.has(iso)) continue;
    const code = String(r.code ?? "").trim().padStart(6, "0");
    if (!/^\d{6}$/.test(code) || !wanted.get(iso)!.has(code)) continue;
    const snap = out.get(iso)!;
    snap.stMap.set(code, r.is_st === null || r.is_st === undefined ? null : Boolean(Number(r.is_st)));
    snap.prices.set(code, { close: finiteNumber(r.close), adjFactor: finiteNumber(r.adj_factor) });
  }
  return out;
}

/**
 * 生成 app_daily_readings / app_settled_pool。只写这两张派生表。
 * 返回生成行数与日期范围;失败时回滚事务并抛错。
 */
export async function buildShortlinePrecomputed(
  conn: PrecomputeConn,
  options: BuildPrecomputedOptions = {},
): Promise<BuildPrecomputedResult> {
  const log = options.log ?? (() => undefined);
  const startIso = options.start ? normalizeHistoryDate(options.start) : null;
  const endIso = options.end ? normalizeHistoryDate(options.end) : null;
  if (options.start && !startIso) throw new Error(`start 日期不合法: ${options.start}`);
  if (options.end && !endIso) throw new Error(`end 日期不合法: ${options.end}`);
  if (startIso && endIso && startIso > endIso) throw new Error("start 不能晚于 end");

  const tables = new Set(
    (await conn.query("SELECT table_name FROM duckdb_tables() WHERE schema_name = 'main'")).map((r) => String(r.table_name ?? "")),
  );
  for (const t of ["trading_calendar", "daily", "zt_pool", "zb_pool"]) {
    if (!tables.has(t)) throw new Error(`历史数据库缺少表 ${t}`);
  }
  const calRows = await conn.query(
    "SELECT strftime(trade_date, '%Y-%m-%d') AS d FROM trading_calendar ORDER BY trade_date",
  );
  const calDates = calRows.map((r) => normalizeHistoryDate(textOrNull(r.d))).filter((x): x is string => x !== null);
  if (!calDates.length) throw new Error("历史交易日历为空");

  let builtAt: string | null = null;
  if (tables.has("build_info")) {
    try {
      const b = await conn.query("SELECT value FROM build_info WHERE key = 'built_at' LIMIT 1");
      builtAt = textOrNull(b[0]?.value);
    } catch {
      builtAt = null;
    }
  }
  const ztRangeRow = (await conn.query("SELECT MIN(date) AS mi, MAX(date) AS ma FROM zt_pool"))[0];
  const zbRangeRow = (await conn.query("SELECT MIN(date) AS mi, MAX(date) AS ma FROM zb_pool"))[0];
  const ztMin = normalizeHistoryDate(textOrNull(ztRangeRow?.mi));
  const ztMax = normalizeHistoryDate(textOrNull(ztRangeRow?.ma));
  const zbMin = normalizeHistoryDate(textOrNull(zbRangeRow?.mi));
  const zbMax = normalizeHistoryDate(textOrNull(zbRangeRow?.ma));
  const maxIso = (a: string | null, b: string | null): string | null => {
    if (!a) return b;
    if (!b) return a;
    return a >= b ? a : b;
  };
  const ztDeclared = normalizeHistoryDate(textOrNull(options.declaredMax?.zt_pool));
  const zbDeclared = normalizeHistoryDate(textOrNull(options.declaredMax?.zb_pool));
  const ztEffMax = maxIso(ztMax, ztDeclared);
  const zbEffMax = maxIso(zbMax, zbDeclared);

  const covMin = [ztMin, zbMin].filter((x): x is string => x !== null).sort().at(-1) ?? null;
  const covMax = [ztEffMax, zbEffMax].filter((x): x is string => x !== null).sort()[0] ?? null;
  // 显式 start/end 只按区间裁剪，不再被池表实际 MAX 截断(零行日按 completion watermark 判定覆盖)
  let targetDates = calDates.filter((d) => {
    if (startIso && d < startIso) return false;
    if (endIso && d > endIso) return false;
    if (!startIso && covMin && d < covMin) return false;
    if (!endIso && covMax && d > covMax) return false;
    return true;
  });
  if (!targetDates.length) {
    return { dates: 0, daily_rows: 0, settled_rows: 0, range_start: null, range_end: null, preserved_ok_dates: [] };
  }
  const firstIdx = calDates.indexOf(targetDates[0]!);
  const loadStart = firstIdx > 0 ? calDates[firstIdx - 1]! : targetDates[0]!;
  const loadEnd = targetDates[targetDates.length - 1]!;
  log(`目标交易日 ${targetDates.length} 天 (${targetDates[0]}~${loadEnd})，池行读取起点 ${loadStart}`);

  const ztRowsRaw = await conn.query(
    `SELECT ${ZT_COLUMNS} FROM zt_pool WHERE date BETWEEN ? AND ? ORDER BY date, 代码`,
    [compactHistoryDate(loadStart), compactHistoryDate(loadEnd)],
  );
  const zbRowsRaw = await conn.query(
    `SELECT ${ZB_COLUMNS} FROM zb_pool WHERE date BETWEEN ? AND ? ORDER BY date, 代码`,
    [compactHistoryDate(loadStart), compactHistoryDate(loadEnd)],
  );
  const ztByDate = rowsInRange(ztRowsRaw, "date");
  const zbByDate = rowsInRange(zbRowsRaw, "date");

  const industryRows = tables.has("stock_industry")
    ? await conn.query("SELECT code, system, industry_full, valid_from, valid_to FROM stock_industry")
    : [];
  const industryOf = buildIndustryResolver(industryRows);

  // 每日计算所需 (日期,代码) 精确集合:当日 zt/zb + 昨日 zt(当日行情与昨日 ST)
  const pairsByDate = new Map<string, Set<string>>();
  const addPairCodes = (date: string, codes: string[]) => {
    if (!codes.length) return;
    let set = pairsByDate.get(date);
    if (!set) {
      set = new Set();
      pairsByDate.set(date, set);
    }
    for (const c of codes) set.add(c);
  };
  const poolCodes = (rows: Record<string, unknown>[]): string[] =>
    rows.map((r) => String(r["代码"] ?? "").trim().padStart(6, "0")).filter((c) => /^\d{6}$/.test(c));
  for (const d of targetDates) {
    const idx = calDates.indexOf(d);
    const prev = idx > 0 ? calDates[idx - 1]! : null;
    const ztCodes = poolCodes(ztByDate.get(d) ?? []);
    const zbCodes = poolCodes(zbByDate.get(d) ?? []);
    addPairCodes(d, ztCodes);
    addPairCodes(d, zbCodes);
    if (prev) {
      const prevZtCodes = poolCodes(ztByDate.get(prev) ?? []);
      addPairCodes(d, prevZtCodes);
      addPairCodes(prev, prevZtCodes);
    }
  }
  const snapshots = await fetchDailyPairs(conn, pairsByDate, log);
  const snapOf = (date: string): SnapshotLite => snapshots.get(date) ?? { stMap: new Map(), prices: new Map() };

  const computedAt = builtAt ?? new Date().toISOString();
  const sourceDate = calDates[calDates.length - 1]!;
  const dailyOut: Record<string, unknown>[] = [];
  const settledOut: Record<string, unknown>[] = [];

  for (const d of targetDates) {
    const idx = calDates.indexOf(d);
    const prevDate = idx > 0 ? calDates[idx - 1]! : null;
    const ztCovered = Boolean(ztMin && ztEffMax && d >= ztMin && d <= ztEffMax);
    const zbCovered = Boolean(zbMin && zbEffMax && d >= zbMin && d <= zbEffMax);
    const ztSnap = snapOf(d);
    const ztFiltered = ztCovered
      ? filterPoolRows("zt_pool", ztByDate.get(d) ?? [], ztSnap)
      : { allRows: [] as DuckPoolRow[], rows: [] as DuckPoolRow[], excludedSt: 0 };
    const zbFiltered = zbCovered
      ? filterPoolRows("zb_pool", zbByDate.get(d) ?? [], ztSnap)
      : { allRows: [] as DuckPoolRow[], rows: [] as DuckPoolRow[], excludedSt: 0 };

    let prevZt: { covered: boolean; minDate: string | null; rows: DuckPoolRow[] } | null = null;
    if (prevDate) {
      const prevCovered = Boolean(ztMin && ztEffMax && prevDate >= ztMin && prevDate <= ztEffMax);
      const prevRows = prevCovered
        ? filterPoolRows("zt_pool", ztByDate.get(prevDate) ?? [], snapOf(prevDate)).rows
        : [];
      prevZt = { covered: prevCovered, minDate: ztMin, rows: prevRows };
    }
    const prevSnap = prevDate ? snapOf(prevDate) : { stMap: new Map(), prices: new Map() };
    const prevFilteredRows = prevZt?.covered ? prevZt.rows : [];
    const industry = industryOf(prevDate ?? d, prevFilteredRows.map((r) => r.code));

    const computed = computeDuckDayCore({
      iso: d,
      prevDate,
      sourceDate,
      computedAt,
      zt: {
        exists: true,
        covered: ztCovered,
        minDate: ztMin,
        allRows: ztFiltered.allRows,
        rows: ztFiltered.rows,
        excludedSt: ztFiltered.excludedSt,
      },
      zb: {
        exists: true,
        covered: zbCovered,
        minDate: zbMin,
        allRows: zbFiltered.allRows,
        rows: zbFiltered.rows,
        excludedSt: zbFiltered.excludedSt,
      },
      prevZt,
      snapPrices: ztSnap.prices,
      prevSnapPrices: prevSnap.prices,
      industry,
    });
    dailyOut.push({
      date: d,
      prev_date: computed.prevDate,
      limit_up: computed.limitUp,
      highest_board: computed.highestBoard,
      broken_rate: computed.brokenRate,
      money_effect_median: computed.medianRet,
      loss_deep5_count: computed.deepLoss,
      money_effect_sample: computed.sample,
      promotion_base: computed.promotionBase,
      promotion_promoted: computed.promotionPromoted,
      promotion_1to2: computed.promotionRate,
      zt_source: computed.ztSource,
      zb_source: computed.zbSource,
      source_date: computed.sourceDate,
      computed_at: computed.computedAt,
      status: computed.partial ? "partial" : "ok",
      note: computed.notes.join("; "),
    });
    for (const m of computed.prevMembers) {
      const ret = m.retStored;
      settledOut.push({
        date: d,
        prev_date: computed.prevDate,
        code: m.code,
        name: m.name,
        ret,
        prev_boards: m.boards,
        seal_time: m.sealTime.replaceAll(":", ""),
        sector: m.sector,
        limit_up: ret === null ? null : ret >= limitPctOf(m.code, m.name, d) - 0.3,
      });
    }
  }

  let preservedOkDates: string[] = [];
  if (options.preserveExistingOk && tables.has("app_daily_readings")) {
    try {
      const lo0 = targetDates[0]!;
      const hi0 = targetDates[targetDates.length - 1]!;
      const okRows = await conn.query(
        `SELECT DISTINCT CAST(date AS VARCHAR) AS d FROM app_daily_readings WHERE CAST(date AS VARCHAR) BETWEEN ${sqlLit(lo0)} AND ${sqlLit(hi0)} AND status = 'ok'`,
      );
      const existingOk = new Set(
        okRows.map((r) => normalizeDuckDate(r.d)).filter((x): x is string => Boolean(x)),
      );
      const kept: string[] = [];
      for (const row of dailyOut) {
        const d = String(row.date);
        if (existingOk.has(d) && String(row.status) !== "ok") kept.push(d);
      }
      preservedOkDates = [...new Set(kept)].sort();
    } catch {
      preservedOkDates = [];
    }
  }
  const preservedSet = new Set(preservedOkDates);
  const dailyOutWrite = preservedSet.size ? dailyOut.filter((r) => !preservedSet.has(String(r.date))) : dailyOut;
  const settledOutWrite = preservedSet.size ? settledOut.filter((r) => !preservedSet.has(String(r.date))) : settledOut;

  if (options.dryRun) {
    log(`[dry-run] 将写入 app_daily_readings ${dailyOutWrite.length} 行、app_settled_pool ${settledOutWrite.length} 行(不落盘)`);
    return {
      dates: targetDates.length,
      daily_rows: dailyOutWrite.length,
      settled_rows: settledOutWrite.length,
      range_start: targetDates[0] ?? null,
      range_end: targetDates[targetDates.length - 1] ?? null,
      preserved_ok_dates: preservedOkDates,
    };
  }
  log(`写入 app_daily_readings ${dailyOutWrite.length} 行、app_settled_pool ${settledOutWrite.length} 行…`);
  await conn.run(DDL_DAILY);
  await conn.run(DDL_SETTLED);
  const lo = targetDates[0]!;
  const hi = targetDates[targetDates.length - 1]!;
  const preservedClause = preservedOkDates.length
    ? ` AND CAST(date AS VARCHAR) NOT IN (${preservedOkDates.map((d) => sqlLit(d)).join(",")})`
    : "";
  await conn.run("BEGIN TRANSACTION");
  try {
    await conn.run(`DELETE FROM app_daily_readings WHERE CAST(date AS VARCHAR) BETWEEN ${sqlLit(lo)} AND ${sqlLit(hi)}${preservedClause}`);
    await conn.run(`DELETE FROM app_settled_pool WHERE CAST(date AS VARCHAR) BETWEEN ${sqlLit(lo)} AND ${sqlLit(hi)}${preservedClause}`);
    const BATCH = 200;
    for (let i = 0; i < dailyOutWrite.length; i += BATCH) {
      const rows = dailyOutWrite.slice(i, i + BATCH).map((r) =>
        `(${sqlDate(r.date as string)}, ${sqlDate(r.prev_date as string | null)}, ${sqlLit(r.limit_up as number | null)}, ` +
        `${sqlLit(r.highest_board as number | null)}, ${sqlLit(r.broken_rate as number | null)}, ` +
        `${sqlLit(r.money_effect_median as number | null)}, ${sqlLit(r.loss_deep5_count as number | null)}, ` +
        `${sqlLit(r.money_effect_sample as number | null)}, ${sqlLit(r.promotion_base as number | null)}, ` +
        `${sqlLit(r.promotion_promoted as number | null)}, ${sqlLit(r.promotion_1to2 as number | null)}, ` +
        `${sqlLit(r.zt_source as string | null)}, ${sqlLit(r.zb_source as string | null)}, ` +
        `${sqlDate(r.source_date as string | null)}, ${sqlLit(r.computed_at as string | null)}, ` +
        `${sqlLit(r.status as string | null)}, ${sqlLit(r.note as string | null)})`,
      );
      await conn.run(
        `INSERT INTO app_daily_readings(date, prev_date, limit_up, highest_board, broken_rate, money_effect_median, ` +
        `loss_deep5_count, money_effect_sample, promotion_base, promotion_promoted, promotion_1to2, zt_source, zb_source, ` +
        `source_date, computed_at, status, note) VALUES ${rows.join(",")}`,
      );
    }
    for (let i = 0; i < settledOutWrite.length; i += BATCH) {
      const rows = settledOutWrite.slice(i, i + BATCH).map((r) =>
        `(${sqlDate(r.date as string)}, ${sqlDate(r.prev_date as string | null)}, ${sqlLit(r.code as string)}, ` +
        `${sqlLit(r.name as string)}, ${sqlLit(r.ret as number | null)}, ${sqlLit(r.prev_boards as number)}, ` +
        `${sqlLit(r.seal_time as string)}, ${sqlLit(r.sector as string)}, ${sqlLit(r.limit_up as boolean | null)})`,
      );
      await conn.run(
        `INSERT INTO app_settled_pool(date, prev_date, code, name, ret, prev_boards, seal_time, sector, limit_up) ` +
        `VALUES ${rows.join(",")}`,
      );
    }
    await conn.run("COMMIT");
  } catch (e) {
    await conn.run("ROLLBACK").catch(() => undefined);
    throw e;
  }
  return {
    dates: targetDates.length,
    daily_rows: dailyOutWrite.length,
    settled_rows: settledOutWrite.length,
    range_start: lo,
    range_end: hi,
    preserved_ok_dates: preservedOkDates,
  };
}
