/**
 * 个股复盘测试夹具:临时 DuckDB、分钟 Parquet、假取数器(ths_kline)与临时数据根。
 * 只用 os.tmpdir(),不触碰真实历史库与 .local。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DuckDBInstance } from "@duckdb/node-api";

import type { ServiceContext } from "../../src/service.ts";
import { detectPython } from "../../src/init.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = path.resolve(HERE, "..", "..", "..");
export const PY = process.env.VRA_PYTHON ?? detectPython(REPO) ?? "python3";

export const sq = (v: string | null): string => (v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`);
export const d = (v: string | null): string => (v === null ? "NULL" : `DATE ${sq(v)}`);
export const num = (v: number | null): string => (v === null ? "NULL" : String(v));

export async function createDuckDb(file: string, statements: string[]): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const inst = await DuckDBInstance.create(file);
  const conn = await inst.connect();
  try {
    for (const sql of statements) await conn.run(sql);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
}

export interface MinuteRowInput {
  code: string;
  tradeDate: string;
  timestamp: string; // "YYYY-MM-DD HH:MM:SS"
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  amount: number;
}

export async function writeMinuteParquet(
  dbDir: string,
  mode: "m1" | "m5",
  year: string,
  rows: MinuteRowInput[],
  name = "part-000.parquet",
): Promise<string> {
  const dir = path.join(dbDir, "minute", mode === "m1" ? "min1" : "min5", `year=${year}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const inst = await DuckDBInstance.create(":memory:");
  const conn = await inst.connect();
  try {
    await conn.run(
      "CREATE TABLE t(code VARCHAR, market VARCHAR, trade_date DATE, timestamp TIMESTAMP, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, volume BIGINT, amount DOUBLE)",
    );
    if (rows.length) {
      const vals = rows.map((r) =>
        `(${sq(r.code)},${sq(r.code.startsWith("6") ? "SH" : r.code.startsWith("0") || r.code.startsWith("3") ? "SZ" : "BJ")},${d(r.tradeDate)},${sq(r.timestamp)},${num(r.open)},${num(r.high)},${num(r.low)},${num(r.close)},${num(r.volume)},${num(r.amount)})`,
      );
      await conn.run(`INSERT INTO t VALUES ${vals.join(",")}`);
    }
    await conn.run(`COPY t TO ${sq(file)} (FORMAT PARQUET)`);
  } finally {
    conn.closeSync();
    inst.closeSync();
  }
  return file;
}

const FAKE = String.raw`import json, os, sys
a = sys.argv
ep = a[a.index('--endpoint') + 1] if '--endpoint' in a else ''
sym = a[a.index('--symbol') + 1] if '--symbol' in a else ''
out = a[a.index('--out-dir') + 1]
args = json.loads(a[a.index('--args') + 1]) if '--args' in a else {}
cfg = json.load(open('cfg.json', encoding='utf-8'))
with open('calls.log', 'a', encoding='utf-8') as f:
    f.write(json.dumps({'ep': ep, 'sym': sym, 'args': args}, ensure_ascii=False) + '\n')
os.makedirs(os.path.join(out, 'raw'), exist_ok=True)
entry = cfg.get(ep, {}).get(sym)
if entry is None:
    print(json.dumps({'status': 'failed', 'reason': 'fake no data', 'evidence': []}, ensure_ascii=False))
    sys.exit(3)
if entry.get('failed'):
    print(json.dumps({'status': 'failed', 'reason': entry.get('reason', 'fake failed'), 'evidence': []}, ensure_ascii=False))
    sys.exit(3)
ref = 'raw/extracted_ths_%s.json' % sym
json.dump({'rows': entry['rows']}, open(os.path.join(out, ref), 'w', encoding='utf-8'), ensure_ascii=False)
env = {
    'status': 'ok',
    'extra': {'settled': True, 'raw_files': [ref]},
    'evidence': [{'field': 'kline_points', 'value': len(entry['rows']), 'raw_ref': ref}],
}
print(json.dumps(env, ensure_ascii=False))
sys.exit(0)
`;

export interface FakeRepo {
  ctx: ServiceContext;
  setCfg(cfg: Record<string, Record<string, unknown>>): void;
  calls(): { ep: string; sym: string; args: Record<string, unknown> }[];
  cleanup(): void;
}

export function makeFakeRepo(prefix = "vra-stock-review-"): FakeRepo {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(repo, "datasources"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "datasources", "registry.json"), path.join(repo, "datasources", "registry.json"));
  const scripts = path.join(repo, ".agents", "skills", "data-access", "scripts");
  fs.mkdirSync(scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, "fetch_endpoint.py"), FAKE, { mode: 0o700 });
  fs.writeFileSync(path.join(repo, "cfg.json"), "{}");
  const dataRoot = path.join(repo, ".local");
  fs.mkdirSync(path.join(dataRoot, "ledger"), { recursive: true });
  return {
    ctx: { repoRoot: repo, dataRoot, python: PY, node: process.execPath },
    setCfg: (cfg) => fs.writeFileSync(path.join(repo, "cfg.json"), JSON.stringify(cfg)),
    calls: () => {
      try {
        return fs.readFileSync(path.join(repo, "calls.log"), "utf8").trim().split("\n").filter(Boolean)
          .map((l) => JSON.parse(l) as { ep: string; sym: string; args: Record<string, unknown> });
      } catch {
        return [];
      }
    },
    cleanup: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

/** 生成一个交易日内的 241 根 1 分钟柱(09:30..11:30、13:01..15:00) */
export function sessionTimes(): { t: string; ord: number }[] {
  const out: { t: string; ord: number }[] = [];
  const fmt = (mins: number) => `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
  out.push({ t: "09:30", ord: 0 });
  for (let m = 571; m <= 690; m++) out.push({ t: fmt(m), ord: m - 570 });
  for (let m = 781; m <= 900; m++) out.push({ t: fmt(m), ord: 120 + (m - 780) });
  return out;
}
