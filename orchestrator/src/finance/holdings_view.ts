/**
 * 持仓视图(`GET /view/holdings`)、旧持有记录迁移(`POST /view/holdings`)与收益率(`GET /view/holdings_perf`)。
 *
 * 读:台账里的交易流水按所选成本法重放(`holdings.ts`),附上还没迁移的旧持有记录各自的状态。行情由界面自己取。
 * 写(act):
 *   - `migrate`:旧持有记录(一只一条:数量 + 均价)逐条转成一笔「期初持仓」流水,`migrated_from` 记原记录 id;
 *   - `adopt`:冲突的那条(同一代码已经有流水)由用户确认后照样转成期初持仓;
 *   - `discard`:用户确认不要的旧记录删掉;
 *   - `import_preview`:从表格导入前预览(不写):逐行说数据对不对、和已记的流水是否一样、写进去以后重放会不会算不了,
 *     以及已记的流水里有哪几笔会因为这批新流水变成算不了(如表格里补了一笔更早的卖出,之后那笔已记的卖出就超了);
 *   - `import`:把勾选的行一次写进台账,**要么全写、要么全不写**,写之前先在 `ledger_backups` 备份(position / trade 快照)。
 *
 * 🔴 每次真要写之前,先把 position / trade 现有记录快照存进 `ledger_backups`(id 沿用 `ledger/持仓迁移备份-日期` 格式)。
 * 🔴 先写流水、回读确认在了,再删旧记录;删之前旧记录被别处改过(Agent / MCP 同时在写)就撤回刚写的流水、留到下次。
 *    中途断掉留下「流水已写、旧记录还在」的,下次迁移只删旧记录(数量、成本对得上才删,对不上算冲突)。
 * 🔴 同一代码已经有用户自己录的流水:不自动转(可能是同一笔持仓记了两遍,也可能是另一个账户),留给用户选。
 * ⚠️ 旧记录没写建立日期的,按迁移当天记,并在备注里写明 —— 收益率从这天算起,用户可以改日期。
 */
import { localClock } from "../notify.ts";
import { nowIso } from "../fsutil.ts";
import { LedgerError, ledgerBackupExists, listRecords, saveLedgerBackup, type LedgerIssue, type LedgerRecord } from "../ledger.ts";
import { ServiceError, ledgerCheck, ledgerInsertMany, ledgerList, ledgerRemove, ledgerSnapshot, ledgerUpsert, runTool, type ServiceContext } from "../service.ts";
import { SCHEDULE_TZ } from "./schedule.ts";
import {
  COST_METHODS, accountCash, accountOf, realDay, replayAccounts, replayOrder, replayTrades, tradeOf, tradeProblem,
  type CostMethod, type ReplayResult, type Trade,
} from "./holdings.ts";

export const BACKUP_PREFIX = "持仓迁移备份";
export const IMPORT_BACKUP_PREFIX = "持仓导入备份";
/** 投资账号 / 交易流水编辑与删除前的备份前缀(与迁移 / 导入备份分开,便于区分) */
export const EDIT_BACKUP_PREFIX = "持仓数据备份";
/** 一次最多导入多少行:再多请分几份(也防请求体过大) */
export const IMPORT_MAX = 1000;
/** 一次最多删除多少笔交易流水 */
export const DELETE_MAX = 500;
/** 导入只收这些字段(含交割单的来源字段 account/broker/source_ref/fee_detail);其余(id、时间戳、migrated_from 等)一律丢掉 */
const IMPORT_FIELDS = ["symbol", "name", "account", "type", "date", "shares", "price", "fee", "amount", "ratio", "note", "broker", "source_ref", "fee_detail"] as const;
const MIGRATED_NOTE = "从旧持有记录迁移";
const UNDATED_NOTE = "旧记录没写建立日期,按迁移当天记";
const NOTE_MAX = 1000;

function bad(msg: string): never { throw new ServiceError("bad_request", msg); }
const ACCOUNT_NAME_MAX = 40;
const RATE_KEYS = ["commission_rate", "stamp_tax_rate", "transfer_fee_rate", "regulatory_rate"] as const;
const ACCOUNT_LABELS: Record<string, string> = {
  name: "账号名称", broker: "券商", initial_cash: "初始金额", cash_anchor_date: "现金锚定日", cash_anchor_amount: "锚定日现金余额",
  commission_rate: "佣金费率", commission_min: "单笔佣金最低", stamp_tax_rate: "印花税", transfer_fee_rate: "过户费", regulatory_rate: "规费费率", note: "备注",
};
const DERIVE_FIELDS = ["broker", "cash_anchor_date", "cash_anchor_amount", ...RATE_KEYS, "commission_min"] as const;
const DERIVE_SET = new Set<string>(DERIVE_FIELDS);

export type LegacyState = "pending" | "stale" | "conflict" | "skipped";
export interface LegacyPosition {
  id: string; symbol: string; name: string; shares: number | null; cost: number | null; opened_at: string;
  /** pending = 下次自动迁移;stale = 流水已写、旧记录待删;conflict = 要用户选;skipped = 数据不对没法迁 */
  state: LegacyState; why: string;
  /** 已经按它转过的那笔期初持仓(之后旧记录又改了)。确认转换时会**替换**这笔,不是再补一笔 */
  migrated_trade: string | null;
}
export interface AccountFeeRates {
  commission_rate: number | null;
  commission_min: number | null;
  stamp_tax_rate: number | null;
  transfer_fee_rate: number | null;
  regulatory_rate: number | null;
}
export interface AccountCashAnchor { date: string; amount: number }
/** 单个投资账号的持仓视图(汇总视图里的一个账号) */
export interface AccountView extends ReplayResult {
  name: string;
  broker: string;
  /** 没有对应的 investment_account 记录(只从流水 / 旧持有记录里出现) */
  virtual: boolean;
  record_id: string | null;
  note: string;
  fee_rates: AccountFeeRates;
  initial_cash: number | null;
  cash_anchor: AccountCashAnchor | null;
  /** 现金余额;null = 初始金额 / 现金锚定都没设,不是 0 */
  cash: number | null;
  trade_count: number;
  first_date: string | null;
  last_date: string | null;
}
export interface HoldingsView extends ReplayResult {
  method_label: string;
  methods: { id: CostMethod; label: string }[];
  /** 全部流水,按重放顺序(界面列表用) */
  trades: Trade[];
  legacy: LegacyPosition[];
  /** 自动迁移能处理的条数(pending + stale);> 0 时界面调一次 migrate */
  migration_pending: number;
  today: string;
  /** 各投资账号(已设记录按名字在前,虚拟账号按名字在后);顶层持仓等字段是全部账号的汇总 */
  accounts: AccountView[];
}
export interface MigrationResult {
  backup: string | null;
  migrated: { position_id: string; trade_id: string; symbol: string }[];
  removed_stale: string[];
  failed: { position_id: string; symbol: string; why: string }[];
}
/** 导入预览的一行(与传进来的行一一对应) */
export interface ImportPreviewRow {
  /** 这一行自身的数据不对(写不进去);null = 没问题 */
  problem: string | null;
  /**
   * existing = 和台账里已有的一笔一样;table = 和表格里前面某一行一样(duplicate_of 是那一行的下标)。
   * 有 source_ref 按 source_ref 判(旧记录无 source_ref 才用旧去重键兜底);没有 source_ref 沿用旧去重键。
   */
  duplicate: "existing" | "table" | null;
  duplicate_of: number | null;
  /** 按勾选的行写进去以后,重放时这一笔会被跳过的原因(如卖出超过当时持有);null = 能算 */
  skip_reason: string | null;
}
/** 导入预览:逐行结果 + 已记的流水里会因为这批新流水变成算不了的(写进去之前能算、写进去以后不能算) */
export interface ImportPreview { rows: ImportPreviewRow[]; existing_issues: { id: string; symbol: string; date: string; type: string; why: string }[] }
export interface ImportResult { backup: string; imported: number; ids: string[]; skipped_duplicates: number; account?: string }

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const today = (now: Date) => localClock(now, SCHEDULE_TZ).day;

function methodOf(raw: unknown): CostMethod {
  if (raw === undefined || raw === "") return "average";
  if (raw === "fifo" || raw === "average") return raw;
  throw new ServiceError("bad_request", `成本法只能是 fifo(先进先出)或 average(移动加权平均),收到 ${JSON.stringify(raw)}`);
}

/** 旧持有记录 → 期初持仓流水(不含信封字段) */
export function openingFrom(pos: LedgerRecord, day: string): Record<string, unknown> {
  const opened = str(pos.opened_at);
  const tag = opened ? MIGRATED_NOTE : `${MIGRATED_NOTE};${UNDATED_NOTE}`;
  const base = str(pos.note);
  const note = base ? `${base.slice(0, NOTE_MAX - tag.length - 1)}\n${tag}` : tag;
  const out: Record<string, unknown> = {
    symbol: str(pos.symbol), type: "opening", date: opened || day, shares: num(pos.shares), price: num(pos.cost), note, migrated_from: pos.id,
  };
  if (str(pos.name)) out.name = str(pos.name);
  if (str(pos.account)) out.account = str(pos.account);
  return out;
}

/** 每条旧持有记录归哪一类(纯函数) */
export function classifyLegacy(positions: readonly LedgerRecord[], positionIssues: readonly LedgerIssue[], trades: readonly LedgerRecord[]): LegacyPosition[] {
  const issueOf = new Map(positionIssues.map((i) => [i.id, i.why]));
  const byOrigin = new Map<string, LedgerRecord>();
  for (const t of trades) if (str(t.migrated_from)) byOrigin.set(str(t.migrated_from), t);
  const usable = (p: LedgerRecord) => !byOrigin.has(p.id) && !issueOf.has(p.id) && !!str(p.symbol) && (num(p.shares) ?? 0) > 0 && num(p.cost) !== null;
  const sameSymbol = new Map<string, number>();
  for (const p of positions) if (usable(p)) sameSymbol.set(str(p.symbol), (sameSymbol.get(str(p.symbol)) ?? 0) + 1);
  return positions.map((p) => {
    const base = { id: p.id, symbol: str(p.symbol), name: str(p.name), shares: num(p.shares), cost: num(p.cost), opened_at: str(p.opened_at), migrated_trade: null };
    const done = byOrigin.get(p.id);
    if (done) {
      const same = str(done.symbol) === base.symbol && num(done.shares) === base.shares && num(done.price) === base.cost;
      return same
        ? { ...base, state: "stale" as const, why: "已经转成期初持仓流水,旧记录待删" }
        : { ...base, migrated_trade: done.id, state: "conflict" as const,
          why: "已经按它转过一笔期初持仓,但旧记录之后的数量或成本和那笔对不上:可以按旧记录现在的数替换那笔,或者删掉这条旧记录、保留那笔" };
    }
    if (issueOf.has(p.id)) return { ...base, state: "skipped" as const, why: `字段不合台账规则(${issueOf.get(p.id)}),请先在台账里改好` };
    if (!base.symbol) return { ...base, state: "skipped" as const, why: "没有代码" };
    if (!(base.shares !== null && base.shares > 0)) return { ...base, state: "skipped" as const, why: "数量是 0,不算持有;不需要可以直接删掉" };
    if (base.cost === null) return { ...base, state: "skipped" as const, why: "没有成本" };
    // 🔴 旧版一只只有一条(加仓是合并进去的);同一代码再冒出来的持有记录多半来自截图导入 / 对话写入,
    //    记的常是**总持仓** —— 自动加进去就成了双倍。已有流水(含别的旧记录迁来的期初)或同代码多条,都留给用户定
    if (trades.some((t) => str(t.symbol) === base.symbol && str(t.migrated_from) !== p.id)) return { ...base, state: "conflict" as const, why: "这个代码已经有交易流水:这条可能是截图里的总持仓,或同一笔记了两遍,请确认要不要按它补一笔期初持仓" };
    if ((sameSymbol.get(base.symbol) ?? 0) > 1) return { ...base, state: "conflict" as const, why: `这个代码有 ${sameSymbol.get(base.symbol)} 条旧持有记录:可能是重复录入,请选一条补期初持仓、删掉其余` };
    return { ...base, state: "pending" as const, why: "" };
  });
}

export async function holdingsView(ctx: ServiceContext, query: Record<string, string>, _signal?: AbortSignal, now = new Date()): Promise<HoldingsView> {
  return buildView(ctx, methodOf(query.method), now);
}

function newestRecord(a: LedgerRecord, b: LedgerRecord): boolean {
  return a.updated_at !== b.updated_at ? a.updated_at > b.updated_at : a.id > b.id;
}

/** 有效(合台账规则)投资账号记录按名字索引;同名多条(手改)取最后修改的 */
function accountRecordsByName(snap: ReturnType<typeof ledgerSnapshot>): Map<string, LedgerRecord> {
  const badIds = new Set((snap.issues.investment_account ?? []).map((i) => i.id));
  const out = new Map<string, LedgerRecord>();
  for (const r of snap.records.investment_account ?? []) {
    if (badIds.has(r.id)) continue;
    const name = str(r.name);
    if (!name) continue;
    const prev = out.get(name);
    if (!prev || newestRecord(r, prev)) out.set(name, r);
  }
  return out;
}

function buildAccounts(
  snap: ReturnType<typeof ledgerSnapshot>, all: readonly Trade[], bad: ReadonlyMap<string, string>, usable: readonly Trade[], method: CostMethod,
): AccountView[] {
  const recByName = accountRecordsByName(snap);
  const names = new Set<string>();
  for (const name of recByName.keys()) names.add(name);
  for (const t of all) names.add(accountOf(t));
  for (const p of snap.records.position ?? []) names.add(accountOf({ account: p.account }));
  const ordered = [
    ...[...names].filter((n) => recByName.has(n)).sort(),
    ...[...names].filter((n) => !recByName.has(n)).sort(),
  ];
  const ledgerIssues = (name: string) => {
    const out: ReplayResult["issues"] = [];
    for (const t of all) {
      if (!bad.has(t.id) || accountOf(t) !== name) continue;
      out.push({ id: t.id, symbol: t.symbol, date: t.date, type: t.type, why: `字段不合台账规则:${bad.get(t.id)}` });
    }
    return out;
  };
  return ordered.map((name) => {
    const rec = recByName.get(name) ?? null;
    const trades = usable.filter((t) => accountOf(t) === name);
    const replay = replayTrades(trades, method);
    const initialCash = rec ? num(rec.initial_cash) : null;
    const anchorDate = rec ? str(rec.cash_anchor_date) : "";
    const anchorAmount = rec ? num(rec.cash_anchor_amount) : null;
    const cashAnchor = realDay(anchorDate) && anchorAmount !== null ? { date: anchorDate, amount: anchorAmount } : null;
    const cash = accountCash({ name, initial_cash: initialCash, cash_anchor_date: anchorDate, cash_anchor_amount: anchorAmount }, trades);
    const dates = trades.map((t) => t.date).filter((d) => realDay(d)).sort();
    return {
      name,
      broker: rec ? str(rec.broker) : "",
      virtual: rec === null,
      record_id: rec?.id ?? null,
      note: rec ? str(rec.note) : "",
      fee_rates: {
        commission_rate: rec ? num(rec.commission_rate) : null,
        commission_min: rec ? num(rec.commission_min) : null,
        stamp_tax_rate: rec ? num(rec.stamp_tax_rate) : null,
        transfer_fee_rate: rec ? num(rec.transfer_fee_rate) : null,
        regulatory_rate: rec ? num(rec.regulatory_rate) : null,
      },
      initial_cash: initialCash,
      cash_anchor: cashAnchor,
      cash,
      ...replay,
      issues: [...replay.issues, ...ledgerIssues(name)],
      trade_count: trades.length,
      first_date: dates[0] ?? null,
      last_date: dates[dates.length - 1] ?? null,
    };
  });
}

function buildView(ctx: ServiceContext, method: CostMethod, now: Date): HoldingsView {
  const snap = ledgerSnapshot(ctx);
  const tradeRecs = snap.records.trade ?? [];
  const bad = new Map((snap.issues.trade ?? []).map((i) => [i.id, i.why]));
  const all = tradeRecs.map(tradeOf);
  const usable = all.filter((t) => !bad.has(t.id));
  // 按账号分别重放再合并:不同账号同代码的成本 / 持仓互不影响
  const { merged } = replayAccounts(usable, method);
  const issues = [...merged.issues];
  // 字段不合台账规则的流水(手改了文件)同样逐条说原因、不参与计算
  for (const t of all) if (bad.has(t.id)) issues.push({ id: t.id, symbol: t.symbol, date: t.date, type: t.type, why: `字段不合台账规则:${bad.get(t.id)}` });
  const legacy = classifyLegacy(snap.records.position ?? [], snap.issues.position ?? [], tradeRecs);
  return {
    ...merged,
    issues,
    accounts: buildAccounts(snap, all, bad, usable, method),
    method_label: COST_METHODS[method],
    methods: (Object.keys(COST_METHODS) as CostMethod[]).map((id) => ({ id, label: COST_METHODS[id] })),
    trades: [...all].sort(replayOrder),
    legacy,
    migration_pending: legacy.filter((l) => l.state === "pending" || l.state === "stale").length,
    today: today(now),
  };
}

/**
 * 收益率(时间加权 / 资金加权):读台账里的交易流水,交给 `backtest.portfolio_perf` 按日估值。
 *
 * 🔴 流水在服务端读,不经界面转发:与持仓明细是同一份数据;流水多了也不会撞上请求体上限。
 * 🔴 字段不合台账规则的流水不送去算(持仓明细里已经逐条列了原因);还没迁移的旧持有记录没有交易日期,也不算。
 */
export async function holdingsPerf(ctx: ServiceContext, query: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
  const snap = ledgerSnapshot(ctx);
  const bad = new Set((snap.issues.trade ?? []).map((i) => i.id));
  const account = str(query.account);
  const trades = (snap.records.trade ?? []).filter((r) => !bad.has(r.id)).map(tradeOf)
    .filter((t) => !account || accountOf(t) === account)
    .map(({ id, symbol, name, type, date, shares, price, fee, amount, ratio, created_at }) => ({ id, symbol, name, type, date, shares, price, fee, amount, ratio, created_at }));
  return runTool(ctx, "perf", { trades, charts: true }, signal);
}

/**
 * 备份标识:`ledger/持仓迁移备份-YYYY-MM-DD`(导入是 `ledger/持仓导入备份-…`),同一天已有就加时分秒,再撞加序号。
 * 重名检查查 `ledger_backups` 表(不再创建目录)。
 */
export function backupDir(ctx: ServiceContext, now: Date, prefix: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: SCHEDULE_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((x) => [x.type, x.value]));
  const day = `${p.year}-${p.month}-${p.day}`;
  const names = [`${prefix}-${day}`, `${prefix}-${day}-${p.hour}${p.minute}${p.second}`];
  for (let i = 2; i < 100; i++) names.push(`${prefix}-${day}-${p.hour}${p.minute}${p.second}-${i}`);
  for (const n of names) {
    const id = `ledger/${n}`;
    let exists: boolean;
    try {
      exists = ledgerBackupExists(ctx.dataRoot, id);
    } catch (e) {
      if (e instanceof LedgerError) throw new ServiceError(e.code, e.message);
      throw e;
    }
    if (!exists) return id;
  }
  throw new ServiceError("backup_failed", "备份名称用尽,请清理旧的数据库台账备份后再试");
}

function backup(ctx: ServiceContext, now: Date, why: string, prefix = BACKUP_PREFIX): string {
  const id = backupDir(ctx, now, prefix);
  try {
    const payload: Record<string, LedgerRecord[]> = {
      position: listRecords(ctx.dataRoot, "position"),
      trade: listRecords(ctx.dataRoot, "trade"),
      investment_account: listRecords(ctx.dataRoot, "investment_account"),
    };
    saveLedgerBackup(ctx.dataRoot, { id, reason: why, createdAt: nowIso(now), payload });
  } catch (e) {
    if (e instanceof LedgerError) throw new ServiceError(e.code, e.message);
    throw e;
  }
  return id;
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 一条旧记录转成期初流水;成功返回流水 id,失败返回原因(已撤回)。
 * `replace` = 以前按它转过的那笔期初:**原地改写**这一笔(一次写盘),不新增再删旧的 ——
 * 新增 + 删旧是两次写,中间出错或进程退出就留下两笔期初,持仓被加成两份(审计第二轮 B3)。
 * 改写之后、删旧记录之前退出也不怕:流水已经和旧记录一致,下次打开归为「已转过」,自动删旧记录。
 */
export function convertOne(ctx: ServiceContext, pos: LedgerRecord, day: string, replace?: LedgerRecord): { trade_id: string } | { why: string } {
  let created: LedgerRecord;
  try {
    created = ledgerUpsert(ctx, { kind: "trade", record: replace ? { ...openingFrom(pos, day), id: replace.id } : openingFrom(pos, day) });
  } catch (e) {
    return { why: `写入流水失败:${e instanceof Error ? e.message : String(e)}` };
  }
  const back = (ledgerList(ctx, "trade").trade ?? []).find((t) => t.id === created.id);
  if (!back || str(back.migrated_from) !== pos.id) return { why: "流水写入后回读不到,旧记录没删" };
  const now = (ledgerList(ctx, "position").position ?? []).find((p) => p.id === pos.id);
  if (!now || !sameJson(now, pos)) {
    // 撤回:新增的删掉;原地改写的写回原样
    if (replace) ledgerUpsert(ctx, { kind: "trade", record: { ...replace } });
    else ledgerRemove(ctx, { kind: "trade", id: created.id });
    return { why: now ? "迁移时这条旧记录被别处改了,已撤回,下次再迁" : "迁移时这条旧记录被别处删了,已撤回" };
  }
  ledgerRemove(ctx, { kind: "position", id: pos.id });
  return { trade_id: created.id };
}

/**
 * 自动迁移:pending 转成期初流水,stale 删旧记录。没有要做的就什么都不写(也不备份)。
 *
 * ⚠️ 整个迁移同步执行(中间没有 await):同一个进程里两个请求(两个标签页同时打开、开发模式下页面加载两次)
 *    会一个接一个跑,后一个看到的已经迁完。只有两个进程同时迁移同一份数据才可能各写一笔期初 ——
 *    台账新增时不能指定 id,没法靠固定 id 去重;真碰上了在流水列表里删掉多的那笔。
 */
export function migrateLegacy(ctx: ServiceContext, now = new Date()): MigrationResult {
  const snap = ledgerSnapshot(ctx);
  const positions = snap.records.position ?? [];
  const legacy = classifyLegacy(positions, snap.issues.position ?? [], snap.records.trade ?? []);
  const todo = legacy.filter((l) => l.state === "pending" || l.state === "stale");
  const out: MigrationResult = { backup: null, migrated: [], removed_stale: [], failed: [] };
  if (!todo.length) return out;
  out.backup = backup(ctx, now, "持仓改成按交易流水计算,旧持有记录转成「期初持仓」流水");
  const day = today(now);
  for (const l of todo) {
    const pos = positions.find((p) => p.id === l.id)!;
    if (l.state === "stale") {
      const cur = (ledgerList(ctx, "position").position ?? []).find((p) => p.id === pos.id);
      if (cur && sameJson(cur, pos)) { ledgerRemove(ctx, { kind: "position", id: pos.id }); out.removed_stale.push(pos.id); }
      continue;
    }
    const r = convertOne(ctx, pos, day);
    if ("trade_id" in r) out.migrated.push({ position_id: pos.id, trade_id: r.trade_id, symbol: l.symbol });
    else out.failed.push({ position_id: pos.id, symbol: l.symbol, why: r.why });
  }
  return out;
}

function findLegacy(ctx: ServiceContext, id: unknown): { pos: LedgerRecord; info: LegacyPosition; issue: string | null } {
  if (typeof id !== "string" || !id) throw new ServiceError("bad_request", "要给出旧持有记录的 id");
  const snap = ledgerSnapshot(ctx);
  const pos = (snap.records.position ?? []).find((p) => p.id === id);
  if (!pos) throw new ServiceError("not_found", "没有这条旧持有记录(可能已经迁移或删除)");
  const info = classifyLegacy([pos], snap.issues.position ?? [], snap.records.trade ?? [])[0]!;
  return { pos, info, issue: (snap.issues.position ?? []).find((i) => i.id === pos.id)?.why ?? null };
}

/** 用户确认:冲突的这条照样转成期初持仓 */
export function adoptLegacy(ctx: ServiceContext, id: unknown, now = new Date()): MigrationResult {
  const { pos, info, issue } = findLegacy(ctx, id);
  if (info.state === "skipped") throw new ServiceError("bad_request", `这条旧记录没法转:${info.why}`);
  if (info.state === "stale") throw new ServiceError("bad_request", "这条已经转过了,旧记录会在下次打开持仓页时删掉");
  // 🔴 「已转过一笔、旧记录后来被改了」这种冲突在分类时**先于**数量 / 成本检查返回,
  //    这里必须补查一遍:旧记录被改成 0 股时照样往下走,会先删掉原来那笔期初、新的又写不进去(审计 B3)
  if (issue) throw new ServiceError("bad_request", `这条旧记录没法转:字段不合台账规则(${issue}),请先在台账里改好`);
  if (!info.symbol) throw new ServiceError("bad_request", "这条旧记录没法转:没有代码");
  if (!(info.shares !== null && info.shares > 0)) throw new ServiceError("bad_request", "这条旧记录没法转:数量是 0,不算持有;不需要可以直接删掉");
  if (info.cost === null) throw new ServiceError("bad_request", "这条旧记录没法转:没有成本");
  const out: MigrationResult = { backup: backup(ctx, now, `用户确认把旧持有记录 ${info.symbol} 转成期初持仓流水`), migrated: [], removed_stale: [], failed: [] };
  // 已按它转过、之后旧记录又被改了(conflict 的另一种):原地改写原来那笔期初(见 convertOne)。
  // 写不进去时原来那笔原样还在;不止一笔(以前两个进程同时迁移留下的)时改写第一笔、删掉多的
  const previous = (ledgerList(ctx, "trade").trade ?? []).filter((t) => str(t.migrated_from) === pos.id);
  const r = convertOne(ctx, pos, today(now), previous[0]);
  if ("trade_id" in r) {
    for (const t of previous.slice(1)) ledgerRemove(ctx, { kind: "trade", id: t.id });
    out.migrated.push({ position_id: pos.id, trade_id: r.trade_id, symbol: info.symbol });
  } else out.failed.push({ position_id: pos.id, symbol: info.symbol, why: r.why });
  return out;
}

/** 用户确认:不要这条旧记录(先备份再删) */
export function discardLegacy(ctx: ServiceContext, id: unknown, now = new Date()): MigrationResult {
  const { pos, info } = findLegacy(ctx, id);
  const out: MigrationResult = { backup: backup(ctx, now, `用户确认删除旧持有记录 ${info.symbol}`), migrated: [], removed_stale: [], failed: [] };
  ledgerRemove(ctx, { kind: "position", id: pos.id });
  out.removed_stale.push(pos.id);
  return out;
}

/* ---------------- 投资账号与交易流水编辑 ---------------- */

function textField(raw: unknown, label: string, max: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") bad(`${label}要是文字`);
  const t = raw.trim();
  if (t.length > max) bad(`${label}最多 ${max} 字(现在 ${t.length} 字)`);
  return t || undefined;
}

function numField(raw: unknown, label: string, opts: { min?: number; max?: number } = {}): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw)) bad(`${label}要是数字`);
  const v = raw as number;
  if (opts.min !== undefined && v < opts.min) bad(`${label}不能小于 ${opts.min}`);
  if (opts.max !== undefined && v > opts.max) bad(`${label}不能大于 ${opts.max}`);
  return v;
}

function accountNameOf(raw: unknown): string {
  if (typeof raw !== "string") bad("账号名称要是文字");
  const name = raw.trim();
  if (!name) bad("账号名称不能为空");
  if (name.length > ACCOUNT_NAME_MAX) bad(`账号名称最多 ${ACCOUNT_NAME_MAX} 字(现在 ${name.length} 字)`);
  return name;
}

/** `account` 参数:非空、trim 后 1..40 */
function accountParam(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") bad("account 要是文字");
  const t = raw.trim();
  if (!t) bad("account 不能为空");
  if (t.length > ACCOUNT_NAME_MAX) bad(`account 最多 ${ACCOUNT_NAME_MAX} 字(现在 ${t.length} 字)`);
  return t;
}

/** 保存投资账号的请求体 → 台账记录(字段省略 / null 表示清空;name 必填) */
function accountRecordOf(body: Record<string, unknown>, name: string): Record<string, unknown> {
  const rec: Record<string, unknown> = { name };
  const broker = textField(body.broker, ACCOUNT_LABELS.broker!, 40);
  if (broker) rec.broker = broker;
  const note = textField(body.note, ACCOUNT_LABELS.note!, 1000);
  if (note) rec.note = note;
  const initial = numField(body.initial_cash, ACCOUNT_LABELS.initial_cash!, { min: 0 });
  if (initial !== undefined) rec.initial_cash = initial;
  const dateRaw = body.cash_anchor_date;
  const amountRaw = body.cash_anchor_amount;
  const hasDate = dateRaw !== undefined && dateRaw !== null && dateRaw !== "";
  const hasAmount = amountRaw !== undefined && amountRaw !== null && amountRaw !== "";
  if (hasDate !== hasAmount) bad("现金锚定日和锚定日现金余额要成对填写(或都清空)");
  if (hasDate) {
    if (typeof dateRaw !== "string" || !realDay(dateRaw.trim())) bad("现金锚定日要是有效日期(YYYY-MM-DD)");
    if (typeof amountRaw !== "number" || !Number.isFinite(amountRaw)) bad(`${ACCOUNT_LABELS.cash_anchor_amount}要是数字`);
    rec.cash_anchor_date = dateRaw.trim();
    rec.cash_anchor_amount = amountRaw;
  }
  for (const k of RATE_KEYS) {
    const v = numField(body[k], ACCOUNT_LABELS[k]!, { min: 0, max: 1 });
    if (v !== undefined) rec[k] = v;
  }
  const min = numField(body.commission_min, ACCOUNT_LABELS.commission_min!, { min: 0 });
  if (min !== undefined) rec.commission_min = min;
  return rec;
}

function checkAccountRecord(ctx: ServiceContext, rec: Record<string, unknown>): void {
  const why = ledgerCheck(ctx, "investment_account", rec);
  if (why) bad(`投资账号写不进去:${why}`);
}

/**
 * 新建或修改投资账号。
 * 请求体是扁平字段 + `record_id?`:name、broker、initial_cash、cash_anchor_date、cash_anchor_amount、
 * commission_rate、commission_min、stamp_tax_rate、transfer_fee_rate、regulatory_rate、note。
 * 整条保存:没传 / null 的可选字段会清空;更新时 name 不传沿用原名。
 * 改名会连带把该账号名下所有交易流水的 `account` 改成新名(默认账号连带空账户名);
 * 新名已经是另一个有交易的虚拟账号、旧账号也有交易时拒绝合并。
 */
function actAccountSave(ctx: ServiceContext, body: Record<string, unknown>, now: Date): { account: LedgerRecord; backup: string; renamed_trades: number } {
  const snap = ledgerSnapshot(ctx);
  const recs = snap.records.investment_account ?? [];
  const rawId = body.record_id;
  let recordId: string | null = null;
  if (rawId !== undefined && rawId !== null && rawId !== "") {
    if (typeof rawId !== "string") bad("record_id 要是文字");
    recordId = rawId.trim();
    if (!recordId) bad("record_id 要是文字");
  }
  const prev = recordId ? recs.find((r) => r.id === recordId) ?? null : null;
  if (recordId && !prev) throw new ServiceError("not_found", `没找到这个投资账号(record_id=${recordId}),可能已经删了`);
  const name = body.name !== undefined && body.name !== null && body.name !== ""
    ? accountNameOf(body.name)
    : prev ? accountNameOf(prev.name) : bad("账号名称不能为空");
  if (recs.some((r) => r.id !== recordId && str(r.name) === name)) bad(`已经有同名的投资账号「${name}」`);
  const record = accountRecordOf(body, name);
  checkAccountRecord(ctx, record);

  const oldKey = prev && str(prev.name) ? accountOf(str(prev.name)) : null;
  const trades = snap.records.trade ?? [];
  let renameTargets: LedgerRecord[] = [];
  if (oldKey && oldKey !== name) {
    const oldTrades = trades.filter((r) => accountOf(r) === oldKey);
    const newTrades = trades.filter((r) => accountOf(r) === name);
    if (oldTrades.length > 0 && newTrades.length > 0) {
      bad(`「${name}」名下已经有 ${newTrades.length} 笔交易,「${oldKey}」名下也有 ${oldTrades.length} 笔:改名会把两个账号合成一个,请先处理其中一边的交易`);
    }
    for (const r of oldTrades) {
      const why = ledgerCheck(ctx, "trade", { ...r, account: name });
      if (why) bad(`交易流水 ${r.id} 字段不合台账规则(${why}),不能随账号改名;请先在台账里修好`);
    }
    renameTargets = oldTrades;
  }
  const backupId = backup(ctx, now, prev
    ? (oldKey && oldKey !== name ? `投资账号改名 ${oldKey} → ${name}` : `修改投资账号 ${name}`)
    : `新建投资账号 ${name}`, EDIT_BACKUP_PREFIX);
  let renamed = 0;
  for (const r of renameTargets) {
    ledgerUpsert(ctx, { kind: "trade", record: { ...r, account: name } });
    renamed += 1;
  }
  const saved = ledgerUpsert(ctx, { kind: "investment_account", record: prev ? { ...record, id: prev.id } : record });
  return { account: saved, backup: backupId, renamed_trades: renamed };
}

/**
 * 删除投资账号(可连带删交易)。请求体:`record_id` 或 `name`,可选 `delete_trades: true`。
 * 没有 delete_trades 时,账号下还有交易就拒绝并说明还有几笔(不删任何东西)。
 * 虚拟账号(没有 investment_account 记录,只有流水)也支持。
 */
function actAccountDelete(ctx: ServiceContext, body: Record<string, unknown>, now: Date): { removed_accounts: number; removed_trades: number; backup: string } {
  const snap = ledgerSnapshot(ctx);
  const recs = snap.records.investment_account ?? [];
  const rawId = body.record_id;
  let rec: LedgerRecord | null = null;
  let name = "";
  if (rawId !== undefined && rawId !== null && rawId !== "") {
    if (typeof rawId !== "string") bad("record_id 要是文字");
    const id = rawId.trim();
    if (!id) bad("record_id 要是文字");
    rec = recs.find((r) => r.id === id) ?? null;
    if (!rec) throw new ServiceError("not_found", `没找到这个投资账号(record_id=${id}),可能已经删了`);
    name = str(rec.name);
    if (!name) bad("这个投资账号记录没有账号名(台账里可能被改坏了),请先在台账里修好");
  } else {
    if (typeof body.name !== "string") bad("要给出投资账号的名称或 record_id");
    name = accountNameOf(body.name);
    const matches = recs.filter((r) => str(r.name) === name);
    rec = matches.sort((a, b) => (newestRecord(a, b) ? -1 : 1))[0] ?? null;
  }
  if (body.delete_trades !== undefined && typeof body.delete_trades !== "boolean") bad("delete_trades 要是 true / false");
  const trades = (snap.records.trade ?? []).filter((r) => accountOf(r) === name);
  if (trades.length > 0 && body.delete_trades !== true) {
    bad(`投资账号「${name}」下还有 ${trades.length} 笔交易,不删交易不能删账号;要一起删请传 delete_trades: true`);
  }
  if (!rec && trades.length === 0) throw new ServiceError("not_found", `没有这个投资账号:${name}`);
  const backupId = backup(ctx, now, `删除投资账号 ${name}(${trades.length ? `连带 ${trades.length} 笔交易流水` : "无交易"})`, EDIT_BACKUP_PREFIX);
  let removedTrades = 0;
  for (const t of trades) if (ledgerRemove(ctx, { kind: "trade", id: t.id }).removed) removedTrades += 1;
  let removedAccounts = 0;
  if (rec && ledgerRemove(ctx, { kind: "investment_account", id: rec.id }).removed) removedAccounts += 1;
  return { removed_accounts: removedAccounts, removed_trades: removedTrades, backup: backupId };
}

/** trade_add / trade_update 可写的字段白名单(与导入一致,含 account);其余键一律拒收而不是静默丢掉 */
const TRADE_FIELDS = IMPORT_FIELDS;
const TRADE_FIELD_SET = new Set<string>(TRADE_FIELDS);

function tradeRecordOf(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) bad("record 必须是一笔交易流水对象");
  const src = raw as Record<string, unknown>;
  const unknown = Object.keys(src).filter((k) => !TRADE_FIELD_SET.has(k));
  if (unknown.length) bad(`不认识的字段:${unknown.map((k) => JSON.stringify(k)).join("、")}(可写的只有 ${TRADE_FIELDS.join(" / ")})`);
  const out: Record<string, unknown> = {};
  for (const k of TRADE_FIELDS) if (src[k] !== undefined) out[k] = src[k];
  return out;
}

function checkTradeForWrite(ctx: ServiceContext, rec: Record<string, unknown>, id: string, createdAt: string, updatedAt: string): void {
  const why = ledgerCheck(ctx, "trade", rec);
  if (why) bad(`交易流水写不进去:${why}`);
  const t = tradeOf({ ...rec, id, kind: "trade", created_at: createdAt, updated_at: updatedAt } as LedgerRecord);
  const problem = tradeProblem(t);
  if (problem) bad(`交易流水算不了:${problem}`);
}

/** 新增一笔交易流水(不要求投资账号记录已存在;没有记录时页面上显示为虚拟账号) */
function actTradeAdd(ctx: ServiceContext, body: Record<string, unknown>): { trade: LedgerRecord } {
  const rec = tradeRecordOf(body.record);
  checkTradeForWrite(ctx, rec, "new:trade", "", "");
  const saved = ledgerUpsert(ctx, { kind: "trade", record: rec });
  return { trade: saved };
}

/** 修改一笔交易流水:整条替换白名单字段,保留原 created_at / migrated_from 与来源指纹(broker / source_ref / fee_detail) */
function actTradeUpdate(ctx: ServiceContext, body: Record<string, unknown>, now: Date): { trade: LedgerRecord; backup: string } {
  const id = typeof body.id === "string" ? body.id.trim() : "";
  if (!id) bad("要给出交易流水的 id");
  const snap = ledgerSnapshot(ctx);
  const prev = (snap.records.trade ?? []).find((r) => r.id === id);
  if (!prev) throw new ServiceError("not_found", `没有这笔交易流水:${id}(可能已经删了)`);
  const rec = tradeRecordOf(body.record);
  for (const k of ["broker", "source_ref", "fee_detail"] as const) {
    const v = rec[k];
    if (v === undefined || v === null || v === "") {
      if (str(prev[k])) rec[k] = str(prev[k]);
      else delete rec[k];
    }
  }
  if (str(prev.migrated_from)) rec.migrated_from = str(prev.migrated_from);
  checkTradeForWrite(ctx, rec, prev.id, prev.created_at, prev.updated_at);
  const backupId = backup(ctx, now, `修改交易流水 ${prev.id}`, EDIT_BACKUP_PREFIX);
  const saved = ledgerUpsert(ctx, { kind: "trade", record: { ...rec, id: prev.id } });
  return { trade: saved, backup: backupId };
}

/** 删除一笔或多笔交易流水(按 id 逐个删;不存在的 id 不报错,计入 not_found) */
function actTradeDelete(
  ctx: ServiceContext, body: Record<string, unknown>, now: Date,
): { removed: number; removed_ids: string[]; not_found: number; not_found_ids: string[]; backup: string | null } {
  const rawIds = body.ids !== undefined ? body.ids : body.id !== undefined ? [body.id] : undefined;
  if (!Array.isArray(rawIds) || rawIds.length === 0) bad("要给出要删除的交易流水 id(ids 数组,1..500 条)");
  if (rawIds.length > DELETE_MAX) bad(`一次最多删除 ${DELETE_MAX} 笔交易流水,这次有 ${rawIds.length} 条`);
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const [i, v] of rawIds.entries()) {
    if (typeof v !== "string" || !v.trim()) bad(`第 ${i + 1} 个 id 要是非空字符串`);
    const id = v.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  const snap = ledgerSnapshot(ctx);
  const existing = new Set((snap.records.trade ?? []).map((r) => r.id));
  const found = ids.filter((id) => existing.has(id));
  if (!found.length) return { removed: 0, removed_ids: [], not_found: ids.length, not_found_ids: ids, backup: null };
  const backupId = backup(ctx, now, `删除 ${found.length} 笔交易流水`, EDIT_BACKUP_PREFIX);
  const removedIds: string[] = [];
  for (const id of found) if (ledgerRemove(ctx, { kind: "trade", id }).removed) removedIds.push(id);
  const removedSet = new Set(removedIds);
  const notFoundIds = ids.filter((id) => !removedSet.has(id));
  return { removed: removedIds.length, removed_ids: removedIds, not_found: notFoundIds.length, not_found_ids: notFoundIds, backup: backupId };
}

/* ---------------- 从表格导入 ---------------- */

/** 传进来的行 → 只留导入字段的记录。不是对象、行数不对直接拒 */
function importRows(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ServiceError("bad_request", "没有要导入的流水");
  if (raw.length > IMPORT_MAX) throw new ServiceError("bad_request", `一次最多导入 ${IMPORT_MAX} 行,这次有 ${raw.length} 行:请分成几份`);
  return raw.map((r, i) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new ServiceError("bad_request", `第 ${i + 1} 条不是一笔流水`);
    const out: Record<string, unknown> = {};
    for (const k of IMPORT_FIELDS) if ((r as Record<string, unknown>)[k] !== undefined) out[k] = (r as Record<string, unknown>)[k];
    return out;
  });
}

/** 这一行能不能存:台账字段规则 + 重放要的字段(和手动记一笔同一套检查) */
function rowProblem(ctx: ServiceContext, rec: Record<string, unknown>, t: Trade): string | null {
  return tradeProblem(t) ?? (ledgerCheck(ctx, "trade", rec) === null ? null : `字段不合台账规则:${ledgerCheck(ctx, "trade", rec)}`);
}

/** 判断「同一笔」:代码、类型、日期,加这一类要的数(没写费用和费用 0 算一样) */
function sameTradeKey(t: Trade): string {
  const n = (v: number | null) => (v === null ? "" : String(v));
  const nums = t.type === "buy" || t.type === "sell" ? [n(t.shares), n(t.price), n(t.fee ?? 0)]
    : t.type === "opening" ? [n(t.shares), n(t.price)]
    : t.type === "dividend" ? [n(t.amount)]
    : t.type === "split" ? [n(t.ratio)] : [];
  return [t.symbol.toUpperCase(), t.type, t.date, ...nums].join("|");
}

/** 导入行 → 重放用的流水。id、录入时间是占位:排在已有流水之后、按表格顺序(与真正写入时的先后一致) */
const importTrade = (rec: Record<string, unknown>, i: number): Trade =>
  tradeOf({ ...rec, id: `import:${i}`, kind: "trade", created_at: `~${String(i).padStart(5, "0")}`, updated_at: "" } as LedgerRecord);

/**
 * 跨分片预览的已选前缀:界面把前面分片已勾选的记录压成 `代码|日期|b/s|股数` 一起发来,
 * 这里还原成只影响股数重放的占位流水(价格/费用给占位值,只用来判断「卖出超过持有」)。
 * 也兼容直接传完整记录对象(测试/调试用)。
 */
function priorTradesOf(raw: unknown): Trade[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ServiceError("bad_request", "跨分片前缀 prior 要是数组");
  const out: Trade[] = [];
  raw.forEach((item, i) => {
    const id = `0prior:${String(i).padStart(5, "0")}`;
    const created_at = `~${String(i).padStart(5, "0")}`;
    if (typeof item === "string") {
      const parts = item.split("|");
      if (parts.length < 4) throw new ServiceError("bad_request", `跨分片前缀第 ${i + 1} 项格式不对`);
      const [symbol = "", date = "", kind = "", qtyRaw = ""] = parts;
      const type = kind === "b" ? "buy" : kind === "s" ? "sell" : kind === "o" ? "opening" : kind === "p" ? "split" : "";
      const qty = Number(qtyRaw);
      if (!type || !Number.isFinite(qty) || qty <= 0) throw new ServiceError("bad_request", `跨分片前缀第 ${i + 1} 项格式不对`);
      out.push({
        id, symbol, name: "", account: "", type, date,
        shares: type === "split" ? null : qty,
        price: type === "split" ? null : 1,
        fee: 0, amount: null, ratio: type === "split" ? qty : null,
        note: "", migrated_from: "", created_at,
      });
      return;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new ServiceError("bad_request", `跨分片前缀第 ${i + 1} 项不是流水`);
    const t = tradeOf({ ...(item as Record<string, unknown>), id, kind: "trade", created_at, updated_at: "" } as LedgerRecord);
    // 占位流水只差股数/比例的校验:价格缺了会触发 tradeProblem,补 1 不漏掉它的股数变化
    if ((t.type === "buy" || t.type === "sell" || t.type === "opening") && (t.price === null || t.price <= 0)) t.price = 1;
    if (t.type === "buy" || t.type === "sell") t.shares = t.shares === null ? 0 : Math.abs(t.shares);
    out.push(t);
  });
  return out;
}

function previewArgs(rawSelected: unknown, rawMethod: unknown, rawPrior: unknown): { selected: unknown; method: unknown; prior: unknown } {
  if (rawSelected && typeof rawSelected === "object" && !Array.isArray(rawSelected)) {
    const o = rawSelected as Record<string, unknown>;
    if ("selected" in o || "method" in o || "prior" in o) {
      return {
        selected: "selected" in o ? o.selected : undefined,
        method: rawMethod ?? o.method,
        prior: rawPrior ?? o.prior,
      };
    }
  }
  return { selected: rawSelected, method: rawMethod, prior: rawPrior };
}

export function previewImport(
  ctx: ServiceContext, rawRows: unknown, rawSelected?: unknown, rawMethod?: unknown, rawPrior?: unknown, rawAccount?: unknown,
): ImportPreview {
  const account = accountParam(rawAccount);
  const rows = importRows(rawRows);
  if (account !== undefined) for (const rec of rows) rec.account = account;
  const { selected: selRaw, method: methodRaw, prior } = previewArgs(rawSelected, rawMethod, rawPrior);
  const method = methodOf(methodRaw);
  const priorTrades = priorTradesOf(prior);
  // 导入到指定账号 / 所有行同一个账号时,跨分片前缀也属于同一个账号
  // (否则按账号重放会把前缀和导入行拆成两个账号,误报卖出超过持有)
  const target = targetAccountOf(account, rows);
  if (account !== undefined) for (const t of priorTrades) t.account = account;
  else if (target) for (const t of priorTrades) if (!t.account) t.account = target;
  const snap = ledgerSnapshot(ctx);
  const bad = new Set((snap.issues.trade ?? []).map((i) => i.id));
  const existing = (snap.records.trade ?? []).map(tradeOf);
  // 旧 CSV / 手动导入的行没有 source_ref:沿用原 sameTradeKey,与任何已有记录比较(旧行为不变)。
  const existingKeys = new Set(existing.map(sameTradeKey));
  // 带 source_ref 的交割单行:主键比 source_ref;只有已有记录没有 source_ref 时才用旧键兜底,
  // 不会把两条 source_ref 不同、但同日同价同量的合法分笔成交误判为重复。
  const existingRefs = new Set(existing.map((t) => t.source_ref).filter((r): r is string => !!r));
  const legacyExistingKeys = new Set(existing.filter((t) => !t.source_ref).map(sameTradeKey));
  const trades = rows.map(importTrade);
  const seenRefs = new Map<string, number>();
  const seenKeys = new Map<string, number>();
  const out: ImportPreviewRow[] = rows.map((rec, i) => {
    const t = trades[i]!;
    const key = sameTradeKey(t);
    const ref = t.source_ref ?? "";
    const firstKey = seenKeys.get(key);
    if (firstKey === undefined) seenKeys.set(key, i);
    if (!ref) {
      return {
        problem: rowProblem(ctx, rec, t),
        duplicate: existingKeys.has(key) ? "existing" : firstKey !== undefined ? "table" : null,
        duplicate_of: existingKeys.has(key) || firstKey === undefined ? null : firstKey,
        skip_reason: null,
      };
    }
    const firstRef = seenRefs.get(ref);
    if (firstRef === undefined) seenRefs.set(ref, i);
    const isExisting = existingRefs.has(ref) || legacyExistingKeys.has(key);
    return {
      problem: rowProblem(ctx, rec, t),
      duplicate: isExisting ? "existing" : firstRef !== undefined ? "table" : null,
      duplicate_of: isExisting || firstRef === undefined ? null : firstRef,
      skip_reason: null,
    };
  });
  // 勾选哪些由界面决定;没给就按默认:数据对、且不和已记的重复
  const sel = Array.isArray(selRaw) && selRaw.length === rows.length
    ? selRaw.map((v) => v === true)
    : out.map((r) => r.problem === null && r.duplicate !== "existing");
  const chosen = trades.filter((_, i) => sel[i] && out[i]!.problem === null);
  const usable = existing.filter((t) => !bad.has(t.id));
  const replay = replayAccounts([...usable, ...priorTrades, ...chosen], method).merged;
  const why = new Map(replay.issues.map((x) => [x.id, x.why]));
  trades.forEach((t, i) => { if (sel[i] && out[i]!.problem === null) out[i]!.skip_reason = why.get(t.id) ?? null; });
  // 已记的流水:写进去之前能算、写进去以后不能算的,单独列出来(本来就算不了的不重复说)
  const baseline = replayAccounts([...usable, ...priorTrades], method).merged;
  const already = new Set(baseline.issues.map((x) => x.id));
  const existingIds = new Set(usable.map((t) => t.id));
  const existing_issues = replay.issues.filter((x) => existingIds.has(x.id) && !already.has(x.id));
  return { rows: out, existing_issues };
}

export interface ImportOptions {
  /** 覆盖所有导入行的账号名(1..40 字) */
  account?: unknown;
  /** 交割单推导:券商、现金锚定、费率;只补账号记录里未设置的字段 */
  derive?: unknown;
}

interface ImportDerive {
  broker?: string;
  cash_anchor_date?: string;
  cash_anchor_amount?: number;
  commission_rate?: number;
  commission_min?: number;
  stamp_tax_rate?: number;
  transfer_fee_rate?: number;
  regulatory_rate?: number;
}

function deriveOf(raw: unknown): ImportDerive | null {
  if (raw === undefined || raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) bad("derive 格式不对:要是对象");
  const src = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(src).filter((k) => !DERIVE_SET.has(k));
  if (unknownKeys.length) bad(`derive 里有不认识的字段:${unknownKeys.map((k) => JSON.stringify(k)).join("、")}`);
  const out: ImportDerive = {};
  const broker = textField(src.broker, "券商", 40);
  if (broker) out.broker = broker;
  if (src.cash_anchor_date !== undefined && src.cash_anchor_date !== null && src.cash_anchor_date !== "") {
    if (typeof src.cash_anchor_date !== "string" || !realDay(src.cash_anchor_date.trim())) bad("现金锚定日要是有效日期(YYYY-MM-DD)");
    out.cash_anchor_date = src.cash_anchor_date.trim();
  }
  if (src.cash_anchor_amount !== undefined && src.cash_anchor_amount !== null && src.cash_anchor_amount !== "") {
    if (typeof src.cash_anchor_amount !== "number" || !Number.isFinite(src.cash_anchor_amount)) bad("锚定日现金余额要是数字");
    out.cash_anchor_amount = src.cash_anchor_amount;
  }
  for (const k of RATE_KEYS) {
    const v = numField(src[k], ACCOUNT_LABELS[k]!, { min: 0, max: 1 });
    if (v !== undefined) out[k] = v;
  }
  const min = numField(src.commission_min, ACCOUNT_LABELS.commission_min!, { min: 0 });
  if (min !== undefined) out.commission_min = min;
  return out;
}

/** 导入的目标账号:优先 body.account;否则所有行同一个非空 account 时取它;混合则不定 */
function targetAccountOf(account: string | undefined, rows: readonly Record<string, unknown>[]): string | null {
  if (account !== undefined) return account;
  const names = new Set(rows.map((r) => str(r.account)));
  if (names.size !== 1) return null;
  const only = [...names][0] ?? "";
  return only || null;
}

interface AccountImportPlan { recordId: string | null; record: Record<string, unknown>; changed: boolean }

/**
 * 导入后对投资账号记录的处理(纯计划,调用方校验完再写):
 * 没有记录就新建一条(认领虚拟账号),有记录则只补当前未设置的字段(不覆盖已设的初始金额 / 费率 / 现金锚定)。
 */
function planImportAccount(ctx: ServiceContext, target: string, derive: ImportDerive | null, rows: readonly Record<string, unknown>[]): AccountImportPlan {
  const recs = ledgerList(ctx, "investment_account").investment_account ?? [];
  const prev = recs.filter((r) => str(r.name) === target).sort((a, b) => (newestRecord(a, b) ? -1 : 1))[0] ?? null;
  const broker = derive?.broker ?? rows.map((r) => str(r.broker)).find(Boolean) ?? "";
  const anchor = derive?.cash_anchor_date !== undefined && derive?.cash_anchor_amount !== undefined
    ? { date: derive.cash_anchor_date, amount: derive.cash_anchor_amount } : null;
  if (!prev) {
    const rec: Record<string, unknown> = { name: target };
    if (broker) rec.broker = broker;
    if (derive) {
      for (const k of RATE_KEYS) if (derive[k] !== undefined) rec[k] = derive[k];
      if (derive.commission_min !== undefined) rec.commission_min = derive.commission_min;
    }
    if (anchor) { rec.cash_anchor_date = anchor.date; rec.cash_anchor_amount = anchor.amount; }
    checkAccountRecord(ctx, rec);
    return { recordId: null, record: rec, changed: true };
  }
  const next: Record<string, unknown> = { ...prev };
  const missing = (v: unknown) => v === undefined || v === null || v === "";
  let changed = false;
  if (broker && missing(prev.broker)) { next.broker = broker; changed = true; }
  if (derive) {
    for (const k of RATE_KEYS) if (derive[k] !== undefined && missing(prev[k])) { next[k] = derive[k]; changed = true; }
    if (derive.commission_min !== undefined && missing(prev.commission_min)) { next.commission_min = derive.commission_min; changed = true; }
  }
  if (anchor && missing(prev.cash_anchor_date) && missing(prev.cash_anchor_amount)) {
    next.cash_anchor_date = anchor.date;
    next.cash_anchor_amount = anchor.amount;
    changed = true;
  }
  if (changed) checkAccountRecord(ctx, next);
  return { recordId: prev.id, record: next, changed };
}

/** 把这些行一次写进台账(先备份)。有一行不对就整批不写,报出第几条 */
export function importTrades(ctx: ServiceContext, rawRows: unknown, now = new Date(), opts: ImportOptions = {}): ImportResult {
  const account = accountParam(opts.account);
  const rows = importRows(rawRows);
  if (account !== undefined) for (const rec of rows) rec.account = account;
  const derive = deriveOf(opts.derive);
  const problems = rows.map((rec, i) => rowProblem(ctx, rec, importTrade(rec, i))).map((p, i) => (p ? `第 ${i + 1} 条:${p}` : "")).filter(Boolean);
  if (problems.length) {
    throw new ServiceError("bad_request", `有 ${problems.length} 条数据不对,这次一条都没写:${problems.slice(0, 5).join(";")}${problems.length > 5 ? " …" : ""}`);
  }
  const target = targetAccountOf(account, rows);
  // 服务端 source_ref 幂等保护:同一条来源指纹已在台账里(或同批重复出现)时跳过,不重复写。
  // 没有 source_ref 的旧 CSV / 手动导入行为完全不变。
  const existingRefs = new Set<string>();
  for (const rec of ledgerList(ctx, "trade").trade ?? []) {
    const ref = str(rec.source_ref);
    if (ref) existingRefs.add(ref);
  }
  const seenNew = new Set<string>();
  const toWrite: Record<string, unknown>[] = [];
  let skippedDuplicates = 0;
  for (const rec of rows) {
    const ref = str(rec.source_ref);
    if (ref && (existingRefs.has(ref) || seenNew.has(ref))) { skippedDuplicates++; continue; }
    if (ref) seenNew.add(ref);
    toWrite.push(rec);
  }
  if (!toWrite.length) {
    return { backup: "", imported: 0, ids: [], skipped_duplicates: skippedDuplicates, ...(target ? { account: target } : {}) };
  }
  const plan = target ? planImportAccount(ctx, target, derive, rows) : null;
  const dir = backup(ctx, now, `从表格导入 ${toWrite.length} 笔交易流水`, IMPORT_BACKUP_PREFIX);
  const added = ledgerInsertMany(ctx, { kind: "trade", records: toWrite });
  if (plan && (plan.recordId === null || plan.changed)) {
    ledgerUpsert(ctx, { kind: "investment_account", record: plan.recordId ? { ...plan.record, id: plan.recordId } : plan.record });
  }
  return {
    backup: dir, imported: added.length, ids: added.map((r) => r.id), skipped_duplicates: skippedDuplicates,
    ...(target ? { account: target } : {}),
  };
}

/** 旧持有记录的三个动作:migrate / adopt / discard */
export async function legacyAct(ctx: ServiceContext, body: Record<string, unknown>, _signal?: AbortSignal, now = new Date()): Promise<{ result: MigrationResult; view: HoldingsView }> {
  const method = methodOf(body.method);
  const action = body.action;
  const result = action === "migrate" ? migrateLegacy(ctx, now)
    : action === "adopt" ? adoptLegacy(ctx, body.id, now)
    : action === "discard" ? discardLegacy(ctx, body.id, now)
    : (() => { throw new ServiceError("bad_request", `不认识的动作 ${JSON.stringify(action)}(只有 migrate / adopt / discard / import_preview / import / account_save / account_delete / trade_add / trade_update / trade_delete / trade_delete_many)`); })();
  return { result, view: buildView(ctx, method, now) };
}

/** `POST /view/holdings` 的入口:导入、投资账号与交易流水动作在这里,旧持有记录动作交给 legacyAct */
export async function holdingsAct(ctx: ServiceContext, body: Record<string, unknown>, signal?: AbortSignal, now = new Date()): Promise<unknown> {
  const action = body.action;
  if (action === "import_preview") {
    const p = previewImport(ctx, body.rows, body.selected, body.method, body.prior, body.account);
    return { preview: p.rows, existing_issues: p.existing_issues };
  }
  const method = methodOf(body.method);
  if (action === "import") {
    const imported = importTrades(ctx, body.rows, now, { account: body.account, derive: body.derive });
    return { imported, view: buildView(ctx, method, now) };
  }
  if (action === "account_save") return { result: actAccountSave(ctx, body, now), view: buildView(ctx, method, now) };
  if (action === "account_delete") return { result: actAccountDelete(ctx, body, now), view: buildView(ctx, method, now) };
  if (action === "trade_add") return { result: actTradeAdd(ctx, body), view: buildView(ctx, method, now) };
  if (action === "trade_update") return { result: actTradeUpdate(ctx, body, now), view: buildView(ctx, method, now) };
  if (action === "trade_delete" || action === "trade_delete_many") {
    return { result: actTradeDelete(ctx, body, now), view: buildView(ctx, method, now) };
  }
  return legacyAct(ctx, body, signal, now);
}
