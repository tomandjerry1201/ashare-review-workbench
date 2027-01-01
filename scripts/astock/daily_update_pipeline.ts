/**
 * daily_update 的日历阶段、按日调度、元数据刷新与最终校验。
 */
import { markTableComplete, normalizeIsoDate, type SchemaConn } from "./astock_schema.ts";
import type { Fetcher, FetchEnvelope } from "./daily_update_fetch.ts";
import type {
  ClockInfo,
  StageGap,
  StageName,
  StageResult,
  UpdateOptions,
  ValidationIssue,
  ValidationResult,
} from "./daily_update_types.ts";
import { STAGE_ORDER } from "./daily_update_types.ts";
import {
  addDaysIso,
  beijingClock,
  compactDate,
  deleteDataNote,
  isTableComplete,
  refreshDatasetCatalog,
  sqlDateLit,
  sqlLit,
  tableExists,
  upsertDataNote,
} from "./daily_update_util.ts";
import {
  emptyResult,
  skippedResult,
  stageAuction,
  stageDaily,
  stageDerived,
  stageFund,
  stageIndex,
  stageLhb,
  stageMinute,
  stagePools,
  stageRef,
  type StageCtx,
} from "./daily_update_stages.ts";

export class ParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParamError";
  }
}

interface CalendarDb {
  dates: string[];
  set: Set<string>;
  min: string | null;
  max: string | null;
}

async function readCalendarDb(conn: SchemaConn): Promise<CalendarDb> {
  const rows = await conn.query(
    "SELECT strftime(trade_date, '%Y-%m-%d') AS d FROM trading_calendar ORDER BY trade_date",
  );
  const dates = rows
    .map((r) => normalizeIsoDate(r.d === null || r.d === undefined ? null : String(r.d)))
    .filter((x): x is string => Boolean(x));
  return {
    dates,
    set: new Set(dates),
    min: dates[0] ?? null,
    max: dates[dates.length - 1] ?? null,
  };
}

function dbCovers(cal: CalendarDb, date: string): boolean {
  if (cal.set.has(date)) return true;
  return Boolean(cal.min && cal.max && date >= cal.min && date <= cal.max);
}

export function resolveDefaultDate(cal: CalendarDb, clock: ClockInfo): string | null {
  if (clock.hm >= "15:05" && cal.set.has(clock.day)) return clock.day;
  const earlier = cal.dates.filter((d) => d < clock.day);
  if (earlier.length) return earlier[earlier.length - 1]!;
  return null;
}

function fallbackDateBefore(conn: SchemaConn, date: string): Promise<string | null> {
  return conn
    .query(
      "SELECT strftime(trade_date, '%Y-%m-%d') AS d FROM trading_calendar WHERE trade_date < CAST(? AS DATE) ORDER BY trade_date DESC LIMIT 1",
      [date],
    )
    .then((rows) => (rows.length ? normalizeIsoDate(String(rows[0]?.d ?? "")) : null));
}

function daysBetweenInclusive(start: string, end: string): string[] {
  const out: string[] = [];
  let cur = start;
  let guard = 0;
  while (cur <= end && guard < 3660) {
    out.push(cur);
    cur = addDaysIso(cur, 1);
    guard += 1;
  }
  return out;
}

export interface CalendarOutcome {
  requested: string[];
  trading: string[];
  nonTrading: string[];
  unknown: string[];
  results: StageResult[];
  fetchError: string | null;
  rawRef: string | null;
}

interface CalendarFetchOutcome {
  fetchMap: Map<string, boolean> | null;
  fetchError: string | null;
  rawRef: string | null;
  inserted: Set<string>;
}

/** 取交易日历并把 <= 北京今天的交易日幂等写入 trading_calendar。 */
async function fetchAndApplyCalendar(
  conn: SchemaConn,
  opts: UpdateOptions,
  fetcher: Fetcher | null,
  start: string,
  end: string,
  clock: ClockInfo,
  batchId: string,
): Promise<CalendarFetchOutcome> {
  const out: CalendarFetchOutcome = { fetchMap: null, fetchError: null, rawRef: null, inserted: new Set() };
  if (!fetcher) {
    out.fetchError = "fetcher 不可用";
    return out;
  }
  const env = await fetcher.run({ task: "calendar", args: { start, end } });
  out.rawRef = env.raw_ref ? String(env.raw_ref) : null;
  if (env.ok === false || env.status === "failed") {
    out.fetchError = String(env.error ?? "交易日历取数失败");
    return out;
  }
  if (!Array.isArray(env.rows) || !env.rows.length) {
    out.fetchError = "交易日历返回空";
    return out;
  }
  const map = new Map<string, boolean>();
  for (const r of env.rows as Record<string, unknown>[]) {
    const d = normalizeIsoDate(String(r.calendar_date ?? "").slice(0, 10));
    if (!d) continue;
    map.set(d, String(r.is_trading_day ?? "") === "1");
  }
  if (!map.size) {
    out.fetchError = "交易日历行无法解析";
    return out;
  }
  out.fetchMap = map;
  const existingRows = await conn.query("SELECT strftime(trade_date, '%Y-%m-%d') AS d FROM trading_calendar");
  const existing = new Set(existingRows.map((r) => String(r.d ?? "")));
  const maxSeqRow = (await conn.query("SELECT COALESCE(MAX(seq), 0) AS m FROM trading_calendar"))[0];
  let seq = Number(maxSeqRow?.m ?? 0);
  const toInsert: { date: string; seq: number }[] = [];
  for (const d of [...map.keys()].sort()) {
    if (!map.get(d)) continue;
    if (d > clock.day) continue; // 不把未来交易日写入日历
    if (existing.has(d)) continue;
    seq += 1;
    toInsert.push({ date: d, seq });
  }
  if (toInsert.length) {
    try {
      await conn.run("BEGIN TRANSACTION");
      for (const row of toInsert) {
        await conn.run(
          `INSERT INTO trading_calendar (trade_date, seq, source_id) VALUES (${sqlDateLit(row.date)}, ${sqlLit(row.seq)}, 'baostock')`,
        );
      }
      await conn.run("COMMIT");
      for (const row of toInsert) out.inserted.add(row.date);
      for (const row of toInsert) {
        if (!(await isTableComplete(conn, "trading_calendar", row.date))) {
          await markTableComplete(conn, "trading_calendar", row.date, {
            batchId,
            source: "baostock",
            note: "daily_update 交易日历",
            updatedAt: opts.now.toISOString(),
          });
        }
      }
    } catch (e) {
      await conn.run("ROLLBACK").catch(() => undefined);
      out.fetchError = `写入 trading_calendar 失败: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  return out;
}

async function runCalendarStage(
  conn: SchemaConn,
  opts: UpdateOptions,
  fetcher: Fetcher | null,
  requested: string[],
  clock: ClockInfo,
  batchId: string,
  preFetched?: CalendarFetchOutcome,
): Promise<CalendarOutcome> {
  const calDb = await readCalendarDb(conn);
  const calendarSelected = opts.stages.includes("calendar");
  const needsFetch = requested.some((d) => !dbCovers(calDb, d));
  let fetched: CalendarFetchOutcome = preFetched ?? { fetchMap: null, fetchError: null, rawRef: null, inserted: new Set() };
  if (!preFetched && calendarSelected && (opts.force || needsFetch) && !opts.dryRun) {
    const start = addDaysIso(requested[0]!, -7);
    const end = addDaysIso(requested[requested.length - 1]!, 7);
    fetched = await fetchAndApplyCalendar(conn, opts, fetcher, start, end, clock, batchId);
  }
  const fetchMap = fetched.fetchMap;
  const fetchError = fetched.fetchError;
  const rawRef = fetched.rawRef;
  const inserted = fetched.inserted;

  // 重新读取日历（含刚写入的新交易日）
  const calAfter = await readCalendarDb(conn);
  const classify = (d: string): "trading" | "non_trading" | "unknown" | "planned_trading" => {
    if (fetchMap && fetchMap.has(d)) return fetchMap.get(d) ? "trading" : "non_trading";
    if (calAfter.set.has(d)) return "trading";
    if (calAfter.min && calAfter.max && d >= calAfter.min && d <= calAfter.max) return "non_trading";
    if (opts.dryRun && calendarSelected) return "planned_trading";
    return "unknown";
  };

  const trading: string[] = [];
  const nonTrading: string[] = [];
  const unknown: string[] = [];
  const results: StageResult[] = [];
  for (const d of requested) {
    const cls = classify(d);
    if (cls === "trading" || cls === "planned_trading") trading.push(d);
    else if (cls === "non_trading") nonTrading.push(d);
    else unknown.push(d);
    if (calendarSelected) {
      if (cls === "planned_trading") {
        results.push({
          ...emptyResult(d, "calendar", "planned"),
          details: { action: "would_fetch_calendar", note: "dry-run 只读预览：本地日历未覆盖该日，将先取日历再判断是否交易日" },
        });
      } else if (cls === "trading") {
        if (fetchError && !dbCovers(calDb, d)) {
          const r = emptyResult(d, "calendar", "failed");
          r.gaps.push({ code: "calendar_fetch_failed", message: fetchError });
          results.push(r);
        } else if (inserted.has(d)) {
          const wm = await isTableComplete(conn, "trading_calendar", d);
          if (!wm) {
            await markTableComplete(conn, "trading_calendar", d, {
              batchId,
              source: "baostock",
              note: "daily_update 交易日历",
              updatedAt: opts.now.toISOString(),
            });
          }
          const r = emptyResult(d, "calendar", "ok");
          r.rows_written = 1;
          r.written = { trading_calendar: 1 };
          r.details = { source: "baostock", raw_ref: rawRef, inserted: true };
          results.push(r);
        } else if (fetchError) {
          const r = emptyResult(d, "calendar", "failed");
          r.gaps.push({ code: "calendar_fetch_failed", message: fetchError });
          r.notes = ["目标日已在本地交易日历中，继续使用本地日历"];
          results.push(r);
        } else {
          const wm = await isTableComplete(conn, "trading_calendar", d);
          if (opts.dryRun && !wm) {
            results.push({
              ...emptyResult(d, "calendar", "planned"),
              details: {
                action: "mark_complete_only",
                is_trading_day: true,
                note: "dry-run 只读预览：目标日已有交易日行但缺表级完成水位，实际运行会补写水位",
              },
            });
          } else {
            let markerRefreshed = false;
            if (!wm && !opts.dryRun) {
              await markTableComplete(conn, "trading_calendar", d, {
                batchId,
                source: "baostock",
                note: "daily_update 交易日历(已有行补水位)",
                updatedAt: opts.now.toISOString(),
              });
              markerRefreshed = true;
            }
            const r = skippedResult(
              d,
              "calendar",
              markerRefreshed ? "already_present_marker_refreshed" : "already_present",
              [],
              {
                is_trading_day: true,
                marker_refreshed: markerRefreshed,
                ...(inserted.size ? { refreshed_inserted: inserted.size } : {}),
              },
            );
            results.push(r);
          }
        }
      } else if (cls === "non_trading") {
        results.push(skippedResult(d, "calendar", "non_trading_day", [], { is_trading_day: false }));
      } else {
        const r = emptyResult(d, "calendar", "failed");
        r.gaps.push({
          code: "calendar_uncovered",
          message: fetchError ? `日历取数失败: ${fetchError}` : "交易日历未覆盖目标日且未执行 calendar 阶段",
        });
        results.push(r);
      }
    }
  }
  return { requested, trading, nonTrading, unknown, results, fetchError, rawRef };
}

// ================================================================ 校验
interface DupSpec {
  table: string;
  dateCol: string;
  dateKind: "date" | "iso" | "compact";
  keyCols: string[];
}

const DUP_SPECS: readonly DupSpec[] = [
  { table: "daily", dateCol: "trade_date", dateKind: "date", keyCols: ["code", "market"] },
  { table: "auction", dateCol: "trade_date", dateKind: "date", keyCols: ["code", "market"] },
  { table: "zt_pool", dateCol: "date", dateKind: "compact", keyCols: ["代码"] },
  { table: "zb_pool", dateCol: "date", dateKind: "compact", keyCols: ["代码"] },
  { table: "dt_pool", dateCol: "date", dateKind: "compact", keyCols: ["代码"] },
  { table: "lhb_events", dateCol: "trade_date", dateKind: "iso", keyCols: ["event_key"] },
  { table: "lhb_seats", dateCol: "trade_date", dateKind: "iso", keyCols: ["seat_key"] },
  { table: "lhb_institution", dateCol: "trade_date", dateKind: "iso", keyCols: ["code", "reason_raw"] },
  { table: "index_daily", dateCol: "trade_date", dateKind: "date", keyCols: ["code", "market"] },
  { table: "fund_daily", dateCol: "trade_date", dateKind: "date", keyCols: ["code", "adjustment"] },
  { table: "market_breadth", dateCol: "date", dateKind: "date", keyCols: ["caliber"] },
  { table: "app_daily_readings", dateCol: "date", dateKind: "date", keyCols: ["date"] },
  { table: "app_settled_pool", dateCol: "date", dateKind: "date", keyCols: ["code"] },
  { table: "ref_eastmoney_pool", dateCol: "trade_date", dateKind: "date", keyCols: ["pool_type", "code"] },
  { table: "ref_eastmoney_daily", dateCol: "trade_date", dateKind: "date", keyCols: ["code", "adjustment"] },
];

const FUTURE_SPECS: readonly { table: string; col: string; kind: "date" | "iso" | "compact" }[] = [
  { table: "daily", col: "trade_date", kind: "date" },
  { table: "auction", col: "trade_date", kind: "date" },
  { table: "trading_calendar", col: "trade_date", kind: "date" },
  { table: "zt_pool", col: "date", kind: "compact" },
  { table: "zb_pool", col: "date", kind: "compact" },
  { table: "dt_pool", col: "date", kind: "compact" },
  { table: "lhb_events", col: "trade_date", kind: "iso" },
  { table: "lhb_seats", col: "trade_date", kind: "iso" },
  { table: "lhb_institution", col: "trade_date", kind: "iso" },
  { table: "index_daily", col: "trade_date", kind: "date" },
  { table: "fund_daily", col: "trade_date", kind: "date" },
  { table: "market_breadth", col: "date", kind: "date" },
  { table: "app_daily_readings", col: "date", kind: "date" },
  { table: "app_settled_pool", col: "date", kind: "date" },
  { table: "ref_eastmoney_pool", col: "trade_date", kind: "date" },
  { table: "ref_eastmoney_daily", col: "trade_date", kind: "date" },
];

function dateWhere(spec: { dateCol: string; dateKind: "date" | "iso" | "compact" }, date: string): string {
  if (spec.dateKind === "date") return `${spec.dateCol} = ${sqlDateLit(date)}`;
  if (spec.dateKind === "compact") return `${spec.dateCol} = ${sqlLit(compactDate(date))}`;
  return `${spec.dateCol} = ${sqlLit(date)}`;
}

async function countOnDate(conn: SchemaConn, spec: { table: string; dateCol: string; dateKind: "date" | "iso" | "compact" }, date: string): Promise<number> {
  if (!(await tableExists(conn, spec.table))) return 0;
  const rows = await conn.query(`SELECT COUNT(*) AS n FROM "${spec.table}" WHERE ${dateWhere(spec, date)}`);
  return Number(rows[0]?.n ?? 0);
}

export async function validateTargetDates(
  conn: SchemaConn,
  dates: string[],
  expected: Map<string, Set<string>>,
  now: Date,
  log?: (m: string) => void,
): Promise<ValidationResult> {
  const clock = beijingClock(now);
  const errors: ValidationIssue[] = [];
  const anomalies: ValidationIssue[] = [];
  const checks = [
    "duplicate_primary_keys",
    "future_rows",
    "completion_markers",
    "date_coverage",
    "row_count_vs_prev_trading_day",
  ];
  const cal = await readCalendarDb(conn);

  for (const date of dates) {
    // 1) 重复主键
    for (const spec of DUP_SPECS) {
      if (!(await tableExists(conn, spec.table))) continue;
      const cols = spec.keyCols.map((c) => `"${c}"`).join(",");
      try {
        const rows = await conn.query(
          `SELECT COUNT(*) AS n FROM (SELECT ${cols} FROM "${spec.table}" WHERE ${dateWhere(spec, date)} GROUP BY ${cols} HAVING COUNT(*) > 1)`,
        );
        const dups = Number(rows[0]?.n ?? 0);
        if (dups > 0) {
          errors.push({
            code: "duplicate_primary_key", date, table: spec.table,
            message: `${spec.table} 在 ${date} 有 ${dups} 组重复主键(${spec.keyCols.join(",")})`,
          });
        }
      } catch (e) {
        errors.push({
          code: "duplicate_check_failed", date, table: spec.table,
          message: `重复主键检查失败: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    // 2) 未来数据
    for (const spec of FUTURE_SPECS) {
      if (!(await tableExists(conn, spec.table))) continue;
      try {
        let where: string;
        if (spec.kind === "date") where = `"${spec.col}" > ${sqlDateLit(clock.day)}`;
        else if (spec.kind === "compact") where = `"${spec.col}" > ${sqlLit(compactDate(clock.day))}`;
        else where = `"${spec.col}" > ${sqlLit(clock.day)}`;
        const rows = await conn.query(`SELECT COUNT(*) AS n FROM "${spec.table}" WHERE ${where}`);
        const n = Number(rows[0]?.n ?? 0);
        if (n > 0) {
          errors.push({
            code: "future_rows", date, table: spec.table,
            message: `${spec.table} 存在 ${n} 行晚于北京今天(${clock.day})的数据`,
          });
        }
      } catch {
        /* ignore table-specific future check errors */
      }
    }
    // 3) 表级完成水位
    const expectedTables = expected.get(date) ?? new Set<string>();
    for (const t of expectedTables) {
      if (!(await tableExists(conn, t))) {
        errors.push({ code: "expected_table_missing", date, table: t, message: `缺少表 ${t}` });
        continue;
      }
      if (!(await isTableComplete(conn, t, date))) {
        errors.push({
          code: "missing_completion_marker", date, table: t,
          message: `${t} 缺少 ${date} 的表级完成水位`,
        });
      }
    }
    // 4) 日期覆盖 + 关键表行数 vs 上一交易日
    const dailyCount = await countOnDate(conn, { table: "daily", dateCol: "trade_date", dateKind: "date" }, date);
    if (expectedTables.has("daily") && dailyCount === 0) {
      errors.push({ code: "daily_no_rows", date, table: "daily", message: `daily 在 ${date} 无行` });
    }
    const prevDate = await fallbackDateBefore(conn, date);
    if (prevDate) {
      for (const tableSpec of [
        { table: "daily", dateCol: "trade_date", dateKind: "date" as const },
        { table: "zt_pool", dateCol: "date", dateKind: "compact" as const },
        { table: "zb_pool", dateCol: "date", dateKind: "compact" as const },
        { table: "dt_pool", dateCol: "date", dateKind: "compact" as const },
        { table: "lhb_events", dateCol: "trade_date", dateKind: "iso" as const },
      ]) {
        if (!(await tableExists(conn, tableSpec.table))) continue;
        const prevCount = await countOnDate(conn, tableSpec, prevDate);
        const curCount = await countOnDate(conn, tableSpec, date);
        if (tableSpec.table === "daily" && prevCount > 0) {
          const ratio = curCount / prevCount;
          if (curCount === 0 || ratio < 0.5 || ratio > 2.0) {
            anomalies.push({
              code: "row_count_outlier", date, table: "daily",
              message: `daily ${date} 行数 ${curCount} 与上一交易日 ${prevDate} 的 ${prevCount} 偏差过大(ratio=${ratio.toFixed(2)})`,
            });
          }
        } else if (prevCount >= 5 && curCount === 0 && tableSpec.table !== "dt_pool") {
          anomalies.push({
            code: "zero_rows_after_nonzero", date, table: tableSpec.table,
            message: `${tableSpec.table} ${date} 为 0 行，而上一交易日 ${prevDate} 有 ${prevCount} 行`,
          });
        } else if (prevCount > 0 && curCount > prevCount * 10 + 50) {
          anomalies.push({
            code: "row_count_spike", date, table: tableSpec.table,
            message: `${tableSpec.table} ${date} 行数 ${curCount} 远高于上一交易日 ${prevDate} 的 ${prevCount}`,
          });
        }
      }
    }
  }
  log?.(`校验完成: errors=${errors.length} anomalies=${anomalies.length}`);
  return {
    status: errors.length ? "failed" : anomalies.length ? "warn" : "ok",
    checks,
    errors,
    anomalies,
  };
}

// ================================================================ 主流程
export interface PipelineOutcome {
  dates: string[];
  nonTradingDates: string[];
  results: StageResult[];
  validation: ValidationResult;
  metadataRefresh?: Record<string, unknown>;
}

export async function runPipeline(
  conn: SchemaConn,
  opts: UpdateOptions,
  fetcher: Fetcher | null,
  batchId: string,
  log: (m: string) => void = () => undefined,
): Promise<PipelineOutcome> {
  const clock = beijingClock(opts.now);
  const calDb = await readCalendarDb(conn);
  const calendarSelected = opts.stages.includes("calendar");
  let requested: string[];
  let preFetched: CalendarFetchOutcome | undefined;
  if (opts.date) {
    requested = [opts.date];
  } else if (opts.start && opts.end) {
    requested = daysBetweenInclusive(opts.start, opts.end);
  } else if (calendarSelected && !opts.dryRun && (calDb.max === null || calDb.max < clock.day)) {
    // 本地日历止于前一日：先更新到北京今天，再按 15:05 规则推断默认目标日
    preFetched = await fetchAndApplyCalendar(
      conn, opts, fetcher, addDaysIso(clock.day, -14), clock.day, clock, batchId,
    );
    const calAfterRefresh = await readCalendarDb(conn);
    const def = resolveDefaultDate(calAfterRefresh, clock);
    if (!def) {
      throw new ParamError("无法从本地交易日历推断默认日期(日历为空或没有已完成交易日)；请显式传 --date 或 --start/--end");
    }
    requested = [def];
  } else {
    const def = resolveDefaultDate(calDb, clock);
    if (!def) {
      throw new ParamError("无法从本地交易日历推断默认日期(日历为空或没有已完成交易日)；请显式传 --date 或 --start/--end");
    }
    requested = [def];
  }
  log(`目标日期(自然日): ${requested.join(",")}`);

  const calOutcome = await runCalendarStage(conn, opts, fetcher, requested, clock, batchId, preFetched);
  const results: StageResult[] = [...calOutcome.results];
  const nonTradingDates = calOutcome.nonTrading;
  const processedDates: string[] = [];
  const expected = new Map<string, Set<string>>();
  const addExpected = (date: string, tables: string[]): void => {
    const set = expected.get(date) ?? new Set<string>();
    for (const t of tables) set.add(t);
    expected.set(date, set);
  };

  for (const date of requested) {
    const isNonTrading = calOutcome.nonTrading.includes(date);
    const isUnknown = calOutcome.unknown.includes(date);
    if (isNonTrading) {
      for (const st of opts.stages) {
        if (st === "calendar") continue;
        results.push(skippedResult(date, st, "non_trading_day"));
      }
      continue;
    }
    if (isUnknown) {
      for (const st of opts.stages) {
        if (st === "calendar") continue;
        const r = opts.dryRun
          ? skippedResult(date, st, "calendar_uncovered", [
              { code: "calendar_uncovered", message: `交易日历未覆盖 ${date}，跳过 ${st}` },
            ])
          : emptyResult(date, st, "failed");
        if (!opts.dryRun) {
          r.gaps.push({ code: "calendar_uncovered", message: `交易日历未覆盖 ${date}，跳过 ${st}` });
        }
        results.push(r);
      }
      continue;
    }
    if (!calOutcome.trading.includes(date)) continue;
    processedDates.push(date);
    const ctx: StageCtx = {
      conn,
      opts,
      fetcher,
      date,
      nowIso: opts.now.toISOString(),
      batchId,
      force: opts.force,
      dryRun: opts.dryRun,
      dirty: { daily: false, pools: false },
      dependencyFailures: {},
    };
    const stageFns: Record<Exclude<StageName, "calendar">, (c: StageCtx) => Promise<StageResult>> = {
      daily: stageDaily,
      auction: stageAuction,
      pools: stagePools,
      index: stageIndex,
      fund: stageFund,
      derived: stageDerived,
      minute: stageMinute,
      lhb: stageLhb,
      ref: stageRef,
    };
    for (const st of STAGE_ORDER) {
      if (st === "calendar" || !opts.stages.includes(st)) continue;
      if ((st === "auction" || st === "pools") && ctx.dependencyFailures.daily) {
        const r = emptyResult(date, st, "failed");
        r.gaps.push({ code: "dependency_daily_failed", message: "daily 阶段失败，跳过 " + st });
        results.push(r);
        if (st === "pools") ctx.dependencyFailures.pools = "dependency_daily_failed";
        continue;
      }
      if (st === "derived" && (ctx.dependencyFailures.daily || ctx.dependencyFailures.pools)) {
        const r = emptyResult(date, "derived", "failed");
        r.gaps.push({
          code: "dependency_failed",
          message: "daily 或 pools 阶段失败，derived 不写入",
        });
        results.push(r);
        continue;
      }
      let res: StageResult;
      try {
        res = await stageFns[st](ctx);
      } catch (e) {
        res = emptyResult(date, st, "failed");
        res.error = e instanceof Error ? e.message : String(e);
        res.gaps.push({ code: "stage_exception", message: res.error });
      }
      results.push(res);
      if (opts.dryRun) {
        // dry-run 无写入，用计划的写入动作推断 dirty，供 derived 等下游阶段对齐重算条件。
        const action =
          res.details && typeof res.details === "object"
            ? String((res.details as Record<string, unknown>).action ?? "")
            : "";
        if (st === "daily" && res.status === "planned" && (action === "fetch_baostock" || action === "retry_basic_and_refresh_daily")) {
          ctx.dirty.daily = true;
        } else if (st === "pools" && res.status === "planned") {
          ctx.dirty.pools = true;
        }
      }
      if (res.status === "failed") {
        if (st === "daily") ctx.dependencyFailures.daily = "failed";
        if (st === "pools") ctx.dependencyFailures.pools = "failed";
      }
      // 记录期望完成水位
      if (res.status === "ok") {
        if (st === "daily") addExpected(date, ["daily"]);
        else if (st === "auction") addExpected(date, ["auction"]);
        else if (st === "pools") addExpected(date, ["zt_pool", "zb_pool", "dt_pool"]);
        else if (st === "index") addExpected(date, ["index_daily"]);
        else if (st === "fund") addExpected(date, ["fund_daily"]);
        else if (st === "derived") addExpected(date, ["market_breadth", "app_daily_readings", "app_settled_pool"]);
        else if (st === "lhb") addExpected(date, ["lhb_events", "lhb_seats", "lhb_institution"]);
      } else if (
        res.status === "skipped" &&
        res.skip_reason &&
        ["already_present", "already_complete", "already_present_marker_refreshed", "already_complete_marker_refreshed", "no_missing_rows"].includes(
          res.skip_reason,
        )
      ) {
        if (st === "daily" && res.skip_reason !== "no_missing_rows") addExpected(date, ["daily"]);
        else if (st === "auction" && res.skip_reason === "no_missing_rows") addExpected(date, ["auction"]);
        else if (st === "pools") addExpected(date, ["zt_pool", "zb_pool", "dt_pool"]);
        else if (st === "index") addExpected(date, ["index_daily"]);
        else if (st === "fund") addExpected(date, ["fund_daily"]);
        else if (st === "derived") addExpected(date, ["market_breadth", "app_daily_readings", "app_settled_pool"]);
        else if (st === "lhb") addExpected(date, ["lhb_events", "lhb_seats", "lhb_institution"]);
      }
    }
  }
  // 日历阶段自身的完成水位期望
  if (calendarSelected) {
    for (const r of calOutcome.results) {
      if (!r.date) continue;
      if (r.status === "ok" && r.written.trading_calendar) addExpected(r.date, ["trading_calendar"]);
    }
  }
  // 缺口写入 data_notes（非 dry-run，按 日期+阶段 合并；只清理本次运行过且无缺口的阶段，避免误删其他阶段）
  if (!opts.dryRun) {
    const gapsByKey = new Map<string, { date: string; stage: string; list: StageGap[] }>();
    const ranKeys = new Set<string>();
    for (const r of results) {
      if (!r.date) continue;
      const key = `${r.date}|${r.stage}`;
      ranKeys.add(key);
      if (!r.gaps.length) continue;
      const entry = gapsByKey.get(key) ?? { date: r.date, stage: String(r.stage), list: [] };
      entry.list.push(...r.gaps);
      gapsByKey.set(key, entry);
    }
    for (const entry of gapsByKey.values()) {
      const text = entry.list.map((g) => `${g.code}: ${g.message}`).join("; ");
      await upsertDataNote(
        conn, "daily_update", `${entry.date} ${entry.stage} 更新缺口`, text, opts.now.toISOString(),
      ).catch(() => false);
    }
    for (const key of ranKeys) {
      if (gapsByKey.has(key)) continue;
      const [date, stage] = key.split("|");
      await deleteDataNote(conn, "daily_update", `${date} ${stage} 更新缺口`).catch(() => false);
    }
  }

  let metadataRefresh: Record<string, unknown> | undefined;
  const hasSuccessfulStage = results.some((r) => r.status === "ok" || r.status === "partial");
  if (!opts.dryRun && hasSuccessfulStage) {
    metadataRefresh = await refreshDatasetCatalog(conn, { log });
  }
  let validation: ValidationResult;
  if (opts.dryRun) {
    validation = { status: "skipped", checks: [], errors: [], anomalies: [], note: "dry-run 不写入、不做完整校验" };
  } else {
    validation = await validateTargetDates(conn, processedDates, expected, opts.now, log);
  }
  return {
    dates: processedDates,
    nonTradingDates,
    results,
    validation,
    metadataRefresh,
  };
}
