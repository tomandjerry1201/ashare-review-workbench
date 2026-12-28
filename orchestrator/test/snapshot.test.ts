import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  DEFAULT_SNAPSHOT_MAX_AGE_MS,
  PARTIAL_CACHE_TTL_MS,
  PARTIAL_MAX_STALE_MS,
  SNAPSHOT_SCHEMA,
  SNAPSHOT_STALE_MAX_AGE_MS,
  isPartialSnapshot,
  listSnapshots,
  readSnapshot,
  resetSnapshotMemory,
  snapshotDefaultMaxAgeMs,
  snapshotKey,
  snapshotKeyDate,
  snapshotStaleUsable,
  snapshotUsable,
  writeSnapshot,
} from "../src/snapshot.ts";
import {
  cleanupDataRoot,
  corruptDbFile,
  replaceDbWithSymlink,
  resetStorage,
  updateSnapshotRow,
} from "./helpers/storage.ts";

after(() => resetStorage());

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "vra-snap-"));
const ok = () => true;
const META = { endpoint: "fetch_quote", symbol: "300308" };

test("快照内存按数据根隔离，等价根路径仍使用同一份缓存", () => {
  resetSnapshotMemory();
  const a = tmp(), b = tmp(), k = snapshotKey("ep", "s");
  try {
    writeSnapshot(a, k, META, { owner: "a" }, ok);
    assert.equal(readSnapshot(b, k), null, "空 B 根不能读到 A 的内存快照");
    writeSnapshot(b, k, META, { owner: "b" }, ok);
    assert.equal(readSnapshot<{ owner: string }>(a, k)?.payload.owner, "a");
    assert.equal(readSnapshot<{ owner: string }>(path.join(a, "unused", ".."), k)?.payload.owner, "a");
    assert.equal(readSnapshot<{ owner: string }>(b, k)?.payload.owner, "b");
    resetSnapshotMemory();
    assert.equal(readSnapshot<{ owner: string }>(b, k)?.payload.owner, "b");
    assert.equal(readSnapshot<{ owner: string }>(a, k)?.payload.owner, "a", "数据库回填内存也必须隔离");
  } finally {
    cleanupDataRoot(a, b);
  }
});

test("🔴 默认读上次的快照 —— 页面打开不该把依赖的端点全跑一遍(慢且费钱)", () => {
  resetSnapshotMemory();
  const root = tmp();
  const k = snapshotKey("fetch_quote", "300308", { limit: 1 });
  assert.equal(readSnapshot(root, k), null, "还没存过 → null,调用方去真取");
  writeSnapshot(root, k, META, { v: 1 }, ok);
  resetSnapshotMemory(); // 清掉内存层,证明**跨重启**也在
  const hit = readSnapshot<{ v: number }>(root, k);
  assert.equal(hit?.payload.v, 1);
  assert.ok(hit?.fetched_at, "必须带取数时刻 —— 拿旧数据不说是旧的等于骗人");
});

test("🔴 失败与空结果不写快照 —— 一次网络抖动被记住就再也不会自愈", () => {
  resetSnapshotMemory();
  const root = tmp();
  const k = snapshotKey("fetch_quote", "300308");
  const valid = (p: { evidence: unknown[] }) => p.evidence.length > 0;
  assert.equal(writeSnapshot(root, k, META, { evidence: [] }, valid), null, "空结果不该被写下来");
  assert.equal(readSnapshot(root, k), null);
  assert.equal(fs.existsSync(path.join(root, "data.sqlite3")), false, "空结果连库都不创建");
  assert.ok(writeSnapshot(root, k, META, { evidence: [1] }, valid), "真取到了才写");
  assert.ok(readSnapshot(root, k));
});

test("🔴 参数进键:同一端点取不同参数是不同的数据,不能共用一把键", () => {
  const a = snapshotKey("ep", "300308", { limit: 10 });
  const b = snapshotKey("ep", "300308", { limit: 20 });
  const c = snapshotKey("ep", "000001", { limit: 10 });
  assert.notEqual(a, b, "参数不同 → 不同键");
  assert.notEqual(a, c, "主体不同 → 不同键");
  // 键名顺序不该影响结果,否则 {a,b} 与 {b,a} 各存一份、互相看不见
  assert.equal(snapshotKey("ep", "s", { a: 1, b: 2 }), snapshotKey("ep", "s", { b: 2, a: 1 }));
  assert.match(a, /^ep-[0-9a-f]{12}$/, "前缀留可读端点名,便于人工翻目录");
});

test("结构版本变了旧快照自动作废(不会拿新代码读旧形状)", () => {
  resetSnapshotMemory();
  const root = tmp();
  const k = snapshotKey("ep", "s");
  const saved = writeSnapshot(root, k, META, { v: 1 }, ok)!;
  updateSnapshotRow(root, k, {
    schema_version: SNAPSHOT_SCHEMA + 1,
    payload: JSON.stringify({ ...saved, schema: SNAPSHOT_SCHEMA + 1 }),
  });
  resetSnapshotMemory();
  assert.equal(readSnapshot(root, k), null, "版本对不上就当没有,重新取");
  // 新代码重新取到后 upsert 覆盖旧版本行
  writeSnapshot(root, k, META, { v: 2 }, ok);
  resetSnapshotMemory();
  assert.equal(readSnapshot<{ v: number }>(root, k)?.payload.v, 2);
});

test("手改坏的快照行不许当成数据用", () => {
  resetSnapshotMemory();
  const root = tmp();
  const k = snapshotKey("ep", "s");
  writeSnapshot(root, k, META, { v: 1 }, ok);
  for (const bad of ["{ 不是 JSON", "[]", '{"schema":1}']) {
    updateSnapshotRow(root, k, { payload: bad }, { ignoreCheck: true });
    resetSnapshotMemory();
    assert.equal(readSnapshot(root, k), null, `坏内容不该被当数据:${bad}`);
  }
  // 坏的 payload 行不进入列表;手动恢复成合法后才列出来
  updateSnapshotRow(root, k, { payload: JSON.stringify({ schema: SNAPSHOT_SCHEMA, key: k, endpoint: "ep", symbol: "s", fetched_at: new Date().toISOString(), payload: { v: 3 } }) });
  resetSnapshotMemory();
  assert.equal(listSnapshots(root).length, 1);
});

test("非法快照键拼不出目录穿越", () => {
  const root = tmp();
  for (const k of ["../evil", "a/b", "/abs", "../../etc/passwd"]) {
    assert.throws(() => readSnapshot(root, k), /非法快照键/, `应拒 ${k}`);
  }
  // ⚠️ `".."` **不在**拒绝之列,而且这是对的:拼上 `.json` 后是目录里一个叫 `...json` 的普通文件,
  //    不构成穿越。(我第一版把它列进去了 —— 是**预期写错**不是代码错,实测后改的测试。)
  assert.equal(readSnapshot(root, ".."), null);
});

test("主库是符号链接时不读也不写,链接指向的文件保持不变(第四轮审计 A3)", () => {
  resetSnapshotMemory();
  const root = tmp(), outside = tmp();
  const k = snapshotKey("a", "s");
  const victim = path.join(outside, "victim.sqlite3");
  fs.writeFileSync(victim, "keep");
  replaceDbWithSymlink(root, victim);
  assert.equal(writeSnapshot(root, k, { endpoint: "a", symbol: "s" }, { v: 1 }, ok), null);
  assert.equal(readSnapshot(root, k), null);
  assert.deepEqual(listSnapshots(root), []);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep");
  // 内存层也不能绕过主库符号链接检查读旧数据
  replaceDbWithSymlink(root, victim);
  assert.equal(readSnapshot(root, k), null);
  cleanupDataRoot(root, outside);
});

test("数据库损坏时快照按无缓存降级、不覆盖坏库", () => {
  resetSnapshotMemory();
  const root = tmp();
  const k = snapshotKey("a", "s");
  writeSnapshot(root, k, { endpoint: "a", symbol: "s" }, { v: 1 }, ok);
  const dbPath = corruptDbFile(root, "坏库内容\n");
  resetSnapshotMemory();
  assert.equal(readSnapshot(root, k), null);
  assert.equal(writeSnapshot(root, k, { endpoint: "a", symbol: "s" }, { v: 2 }, ok), null);
  assert.deepEqual(listSnapshots(root), []);
  assert.equal(fs.readFileSync(dbPath, "utf8"), "坏库内容\n", "坏库不能被覆盖/重建");
  cleanupDataRoot(root);
});

test("列出快照:按时间倒序,带端点与取数时刻(界面要显示'这页的数据是什么时候的')", () => {
  resetSnapshotMemory();
  const root = tmp();
  writeSnapshot(root, snapshotKey("a", "s"), { endpoint: "a", symbol: "s" }, { v: 1 }, ok);
  writeSnapshot(root, snapshotKey("b", "s"), { endpoint: "b", symbol: "s" }, { v: 2 }, ok);
  const list = listSnapshots(root);
  assert.equal(list.length, 2);
  assert.ok(list.every((x) => x.fetched_at && x.endpoint));
  assert.ok(list[0]!.fetched_at >= list[1]!.fetched_at, "倒序");
  assert.deepEqual(listSnapshots(tmp()), [], "没有快照目录时返回空表,不抛错");
});

test("🔴 一致性策略:光有 refresh 布尔不够 —— MCP / 体检会被永久旧快照坑", () => {
  const fresh = { schema: 1, key: "k", endpoint: "e", symbol: "s", fetched_at: new Date().toISOString(), payload: 1 };
  const old = { ...fresh, fetched_at: new Date(Date.now() - 3600_000).toISOString() };
  const recent = { ...fresh, fetched_at: new Date(Date.now() - 5 * 60_000).toISOString() };

  // 两端都没声明上限(无端点 TTL、无调用方 max_age):用默认上限,不再「任意年代都收」
  assert.equal(DEFAULT_SNAPSHOT_MAX_AGE_MS, 10 * 60_000);
  assert.equal(snapshotUsable(old, { mode: "prefer_cache" }), false, "1 小时前的快照超过默认 10 分钟");
  assert.equal(snapshotUsable(recent, { mode: "prefer_cache" }), true, "默认上限内的仍可命中");
  assert.equal(snapshotUsable(old, { mode: "cache_only" }), false, "cache_only 也受默认上限约束");
  assert.equal(snapshotUsable(recent, { mode: "cache_only" }), true);
  // 给了上限就按上限
  assert.equal(snapshotUsable(old, { mode: "prefer_cache", max_age_ms: 60_000 }), false);
  assert.equal(snapshotUsable(fresh, { mode: "prefer_cache", max_age_ms: 60_000 }), true);
  assert.equal(snapshotUsable(old, { mode: "cache_only", max_age_ms: 24 * 3600_000 }), true, "cache_only 显式给上限时按调用方");
  assert.equal(snapshotUsable(recent, { mode: "cache_only", max_age_ms: 60_000 }), false);
  // 调用方显式上限优先于默认上限(可以比默认更宽)
  assert.equal(snapshotUsable(old, { mode: "prefer_cache", max_age_ms: 2 * 3600_000 }), true);
  // fresh 一律不收 —— 体检的网络探针必须走这条,否则会把历史上的一次成功报成"当前网络健康"
  assert.equal(snapshotUsable(fresh, { mode: "fresh" }), false);
  assert.equal(snapshotUsable(null, { mode: "cache_only" }), false);
});

test("默认最大年龄可用环境变量覆盖;非法值回退默认", () => {
  assert.equal(snapshotDefaultMaxAgeMs({ VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS: "120000" }), 120_000);
  assert.equal(snapshotDefaultMaxAgeMs({ VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS: "0" }), 0);
  assert.equal(snapshotDefaultMaxAgeMs({ VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS: "oops" }), DEFAULT_SNAPSHOT_MAX_AGE_MS);
  assert.equal(snapshotDefaultMaxAgeMs({ VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS: "-1" }), DEFAULT_SNAPSHOT_MAX_AGE_MS);
  assert.equal(snapshotDefaultMaxAgeMs({ VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS: String(365 * 86400_000) }), 7 * 24 * 3600_000);
  const snap = { schema: 1, key: "k", endpoint: "e", symbol: "s", fetched_at: new Date(Date.now() - 60_000).toISOString(), payload: 1 };
  const old = process.env.VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS;
  try {
    process.env.VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS = "30000";
    assert.equal(snapshotUsable(snap, { mode: "prefer_cache" }), false, "环境变量缩短默认上限后 1 分钟前的快照过期");
    process.env.VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS = "120000";
    assert.equal(snapshotUsable(snap, { mode: "prefer_cache" }), true);
  } finally {
    if (old === undefined) delete process.env.VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS;
    else process.env.VRA_SNAPSHOT_DEFAULT_MAX_AGE_MS = old;
  }
});

test("🔴 端点声明的上限调用方放宽不了 —— 那是数据本身的性质,不是调用方的偏好", () => {
  const old = { schema: 1, key: "k", endpoint: "e", symbol: "s", fetched_at: new Date(Date.now() - 3600_000).toISOString(), payload: 1 };
  // 端点说"从不缓存"(0):调用方就算不给上限也不能用
  assert.equal(snapshotUsable(old, { mode: "prefer_cache" }, 0), false);
  // 端点说 5 分钟:调用方想放宽到 1 天也没用 —— 取两者更严的
  assert.equal(snapshotUsable(old, { mode: "prefer_cache", max_age_ms: 86_400_000 }, 300_000), false);
  // 反过来,调用方要求更严时按调用方的
  const recent = { ...old, fetched_at: new Date(Date.now() - 120_000).toISOString() };
  assert.equal(snapshotUsable(recent, { mode: "prefer_cache" }, 300_000), true);
  assert.equal(snapshotUsable(recent, { mode: "prefer_cache", max_age_ms: 60_000 }, 300_000), false);
});

test("🔴 快照键要**递归**规范化:嵌套对象键序不同是同一个查询,不能各存一份", () => {
  assert.equal(
    snapshotKey("ep", "s", { a: { x: 1, y: 2 }, b: [1, 2] }),
    snapshotKey("ep", "s", { b: [1, 2], a: { y: 2, x: 1 } }),
    "嵌套键序不该影响结果(第一版只排了第一层)",
  );
  // 数组顺序是语义的一部分,不能一起排掉
  assert.notEqual(snapshotKey("ep", "s", { a: [1, 2] }), snapshotKey("ep", "s", { a: [2, 1] }));
});

test("日期参数归一化:YYYYMMDD 与 YYYY-MM-DD 共用一把键,其它字符串不受影响", () => {
  for (const k of ["date", "trade_date", "date_compact", "report_date", "start", "end"]) {
    const compact = snapshotKey("ep", "s", { [k]: "20261228" });
    const iso = snapshotKey("ep", "s", { [k]: "2026-12-28" });
    assert.equal(compact, iso, `${k}:两种写法必须同键`);
    if (k === "start") continue; // 单独 start 可能是开放区间,不标记历史日期
    assert.equal(snapshotKeyDate(compact), "2026-12-28", "带日期参数的键尾留下可读日期");
  }
  assert.equal(snapshotKeyDate(snapshotKey("ep", "s", { start: "2026-12-01", end: "2026-12-28" })), "2026-12-28", "区间用终点标记");
  assert.equal(snapshotKey("ep", "s", { date: "20261228" }), snapshotKey("ep", "s", { date: "2026-12-28" }));
  // 非日期字段、非法日期、其它格式一律原样保留
  assert.notEqual(snapshotKey("ep", "s", { q: "20261228" }), snapshotKey("ep", "s", { q: "2026-12-28" }), "不是日期字段不归一化");
  assert.notEqual(snapshotKey("ep", "s", { date: "20261340" }), snapshotKey("ep", "s", { date: "2026-13-40" }), "非法日期不归一化");
  assert.equal(snapshotKeyDate(snapshotKey("ep", "s", { q: "20261228" })), null);
  assert.notEqual(snapshotKey("ep", "s", { date: "2026/12/28" }), snapshotKey("ep", "s", { date: "2026-12-28" }), "未声明的格式保守不动");
});

test("过去日期键的快照按不可变历史数据处理,不受端点/默认上限约束;今天/未来仍受限", () => {
  const now = Date.parse("2026-12-29T04:00:00Z");
  const pastKey = snapshotKey("ep", "s", { date: "2026-09-01" });
  const past = { schema: 1, key: pastKey, endpoint: "ep", symbol: "s", fetched_at: "2026-09-02T08:00:00.000Z", payload: 1 };
  assert.equal(snapshotUsable(past, { mode: "prefer_cache" }, 300_000, now), true, "历史日期快照不因端点 TTL 过期");
  assert.equal(snapshotUsable(past, { mode: "cache_only" }, 300_000, now), true, "旧日期 cache_only 仍可读");
  assert.equal(snapshotUsable(past, { mode: "fresh" }, 300_000, now), false);
  assert.equal(snapshotUsable(past, { mode: "prefer_cache" }, 0, now), false, "端点 0=从不缓存仍拒绝");
  assert.equal(snapshotUsable(past, { mode: "prefer_cache", max_age_ms: 1000 }, 300_000, now), false, "调用方显式上限仍生效");
  const todayKey = snapshotKey("ep", "s", { date: "2026-12-29" });
  const today = { ...past, key: todayKey, fetched_at: "2026-12-29T03:00:00.000Z" };
  assert.equal(snapshotUsable(today, { mode: "prefer_cache" }, 300_000, now), false, "今天的数据按端点 TTL 过期");
  const noDate = { ...past, key: snapshotKey("ep", "s", { limit: 1 }) };
  assert.equal(snapshotUsable(noDate, { mode: "prefer_cache" }, 300_000, now), false, "无日期参数按普通 TTL");
});

test("快照键 / 元数据支持可选 namespace / source / version,旧调用键不变", () => {
  assert.equal(snapshotKey("ep", "s", { limit: 1 }), snapshotKey("ep", "s", { limit: 1 }, {}), "不传作用域保持旧键");
  assert.match(snapshotKey("ep", "s", { limit: 1 }), /^ep-[0-9a-f]{12}$/);
  const base = snapshotKey("ep", "s", { limit: 1 });
  assert.notEqual(snapshotKey("ep", "s", { limit: 1 }, { namespace: "duckdb-v2" }), base);
  assert.notEqual(snapshotKey("ep", "s", { limit: 1 }, { source: "legacy" }), snapshotKey("ep", "s", { limit: 1 }, { source: "duckdb" }));
  assert.notEqual(snapshotKey("ep", "s", { limit: 1 }, { version: 1 }), snapshotKey("ep", "s", { limit: 1 }, { version: 2 }));
  resetSnapshotMemory();
  const root = tmp();
  try {
    const key = snapshotKey("ep", "s", { date: "2026-12-28" }, { namespace: "duckdb-v2", source: "local", version: 3 });
    const saved = writeSnapshot(root, key, { endpoint: "ep", symbol: "s", namespace: "duckdb-v2", source: "local", version: 3 }, { v: 1 }, ok);
    assert.equal(saved?.namespace, "duckdb-v2");
    assert.equal(saved?.source, "local");
    assert.equal(saved?.version, 3);
    resetSnapshotMemory();
    const got = readSnapshot<{ v: number }>(root, key);
    assert.equal(got?.namespace, "duckdb-v2");
    assert.equal(got?.source, "local");
    assert.equal(got?.version, 3);
  } finally {
    cleanupDataRoot(root);
  }
});

test("🔴 partial 快照:带 partial 标记写入,缓存窗口很短,stale 兜底也有上限(盘前/盘中 partial 不当完整数据长期缓存)", () => {
  resetSnapshotMemory();
  const root = tmp();
  const k = snapshotKey("em_market_trend", "", { days: 300 });
  const payload = { envelope: { status: "partial", evidence: [{ field: "x", value: 1 }] }, exit_code: 2, cached: false, fetched_at: "x" };
  const saved = writeSnapshot(root, k, { endpoint: "em_market_trend", symbol: "" }, payload, () => true, { partial: true });
  assert.ok(saved?.partial, "写进去的快照带 partial 标记");
  resetSnapshotMemory();
  const snap = readSnapshot<typeof payload>(root, k)!;
  assert.equal(isPartialSnapshot(snap), true, "跨重启/清内存后仍认得是 partial");
  const at = Date.parse(snap.fetched_at);
  // 即使端点声明 300s,partial 也只能按短 TTL 命中
  assert.equal(snapshotUsable(snap, { mode: "prefer_cache" }, 300_000, at + 30_000), true);
  assert.equal(snapshotUsable(snap, { mode: "prefer_cache" }, 300_000, at + PARTIAL_CACHE_TTL_MS + 1), false);
  // stale 兜底有受控上限(10 分钟),过了就绝不拿旧 partial 冒充
  assert.equal(snapshotStaleUsable(snap, { endpointMaxAgeMs: 300_000, nowMs: at + 5 * 60_000 }), true);
  assert.equal(snapshotStaleUsable(snap, { endpointMaxAgeMs: 300_000, nowMs: at + PARTIAL_MAX_STALE_MS + 1 }), false);
  // 端点声明从不缓存(0) ⇒ partial 也不允许 stale 兜底
  assert.equal(snapshotStaleUsable(snap, { endpointMaxAgeMs: 0, nowMs: at + 1000 }), false);
  cleanupDataRoot(root);
});

test("普通快照的 stale 兜底有 6 小时上限;失败快照本来就不会写进来", () => {
  resetSnapshotMemory();
  const root = tmp();
  const k = snapshotKey("ep", "s");
  const saved = writeSnapshot(root, k, META, { v: 1 }, () => true)!;
  const at = Date.parse(saved.fetched_at);
  assert.equal(isPartialSnapshot(readSnapshot(root, k)), false);
  assert.equal(snapshotStaleUsable(saved, { nowMs: at + SNAPSHOT_STALE_MAX_AGE_MS - 1000 }), true);
  assert.equal(snapshotStaleUsable(saved, { nowMs: at + SNAPSHOT_STALE_MAX_AGE_MS + 1000 }), false);
  assert.equal(snapshotStaleUsable(saved, { endpointMaxAgeMs: 0, nowMs: at + 1000 }), false);
  assert.equal(snapshotStaleUsable(null, { nowMs: at }), false);
  cleanupDataRoot(root);
});

test("调用方显式 max_age 收紧 stale 兜底上限;未传时仍按 6 小时", () => {
  const at = Date.parse("2026-12-29T04:00:00Z");
  const snap = { schema: 1, key: "k", endpoint: "e", symbol: "s", fetched_at: new Date(at - 3 * 3600_000).toISOString(), payload: 1 };
  // 3 小时前的快照:调用方说最多接受 2 小时 ⇒ 失败兜底也不能拿它顶替
  assert.equal(snapshotStaleUsable(snap, { callerMaxAgeMs: 2 * 3600_000, nowMs: at }), false);
  // 未给调用方上限时仍可用 6 小时内的 stale
  assert.equal(snapshotStaleUsable(snap, { nowMs: at }), true);
  // caller 上限比 6 小时宽时不能放宽 6 小时兜底
  assert.equal(snapshotStaleUsable(snap, { callerMaxAgeMs: 24 * 3600_000, nowMs: at + 4 * 3600_000 }), false);
  // partial 依旧取 10 分钟短上限
  const partial = { ...snap, partial: true, fetched_at: new Date(at - 11 * 60_000).toISOString() };
  assert.equal(snapshotStaleUsable(partial, { nowMs: at }), false);
});
