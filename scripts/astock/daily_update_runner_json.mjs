#!/usr/bin/env node
/**
 * daily_update_runner.sh 的 JSON 解析小工具（避免依赖 jq）。
 *
 * 只输出 key=value 行；除 lock-token 子命令（stdout 仅输出 token，调用方必须捕获且不得打印）外，
 * 不输出任何 token / 密钥。文件参数 `-` 表示从 stdin 读取。
 */
import fs from "node:fs";

function readJson(file) {
  const raw = file === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(file, "utf8");
  return JSON.parse(raw);
}

function out(key, value) {
  const v = value === undefined || value === null ? "" : String(value);
  process.stdout.write(`${key}=${v.replace(/[\r\n]+/g, " ")}\n`);
}

const [cmd, arg, ...rest] = process.argv.slice(2);

try {
  if (cmd === "plan") {
    const s = readJson(arg);
    const results = Array.isArray(s.results) ? s.results : [];
    let planned = 0;
    let skipExistingRef = 0;
    let lhbWaiting = 0;
    let calendarUncovered = 0;
    let otherBad = 0;
    for (const r of results) {
      if (!r || typeof r !== "object") continue;
      const stage = String(r.stage ?? "");
      const status = String(r.status ?? "");
      const gaps = Array.isArray(r.gaps) ? r.gaps : [];
      if (gaps.some((g) => g && g.code === "calendar_uncovered")) calendarUncovered += 1;
      const action = r.details && typeof r.details === "object" ? r.details.action : undefined;
      if (status === "planned") {
        // stageRef 的 dry-run 始终返回 planned；action=skip_existing 表示实际运行也会跳过。
        if (stage === "ref" && action === "skip_existing") skipExistingRef += 1;
        else if (stage === "lhb" && action === "would_wait_until_17:05") lhbWaiting += 1;
        else planned += 1;
      } else if (status === "failed" || status === "partial" || status === "not_ready") {
        otherBad += 1;
      }
    }
    out("work_needed", planned > 0 || otherBad > 0 || calendarUncovered > 0 ? 1 : 0);
    out("planned", planned);
    out("bad", otherBad);
    out("skip_existing_ref", skipExistingRef);
    out("lhb_waiting", lhbWaiting > 0 ? 1 : 0);
    out("calendar_uncovered", calendarUncovered > 0 ? 1 : 0);
    out("dates_count", Array.isArray(s.dates) ? s.dates.length : 0);
    out("non_trading_count", Array.isArray(s.non_trading_dates) ? s.non_trading_dates.length : 0);
    process.exit(0);
  }

  if (cmd === "update") {
    const s = readJson(arg);
    const targetEnd = rest[0] ?? "";
    const results = Array.isArray(s.results) ? s.results : [];
    const changedReasons = [];
    let nonCalendarChanged = false;
    let ok = 0;
    let skipped = 0;
    let failed = 0;
    let partial = 0;
    let notReady = 0;
    let rowsWritten = 0;
    const writeSkipReasons = new Set([
      "already_present_marker_refreshed",
      "already_complete_marker_refreshed",
      "no_missing_rows",
    ]);
    for (const r of results) {
      if (!r || typeof r !== "object") continue;
      const status = String(r.status ?? "");
      const reason = String(r.skip_reason ?? "");
      const rows = Number(r.rows_written || 0);
      const writtenObj =
        r.written && typeof r.written === "object" && !Array.isArray(r.written)
          ? Object.values(r.written).reduce((a, b) => a + Number(b || 0), 0)
          : 0;
      if (Number.isFinite(rows)) rowsWritten += rows;
      if (status === "ok") ok += 1;
      else if (status === "skipped") skipped += 1;
      else if (status === "failed") failed += 1;
      else if (status === "partial") partial += 1;
      else if (status === "not_ready") notReady += 1;
      const markerRefreshed =
        r.details && typeof r.details === "object" && r.details.marker_refreshed === true;
      if (
        status === "ok" ||
        status === "partial" ||
        rows > 0 ||
        writtenObj > 0 ||
        markerRefreshed ||
        writeSkipReasons.has(reason)
      ) {
        changedReasons.push(`${String(r.date ?? "?")}:${String(r.stage ?? "?")}:${status}${reason ? `:${reason}` : ""}`);
        if (String(r.stage ?? "") !== "calendar") nonCalendarChanged = true;
      }
    }
    const migration = s.migration && typeof s.migration === "object" ? s.migration : null;
    if (migration) {
      for (const key of ["created_metadata_tables", "created_tables", "inserted_catalog"]) {
        if (Array.isArray(migration[key]) && migration[key].length > 0) {
          changedReasons.push(`migration:${key}:${migration[key].length}`);
          nonCalendarChanged = true;
        }
      }
    }
    const nonTradingDates = Array.isArray(s.non_trading_dates) ? s.non_trading_dates.map(String) : [];
    const endNonTrading = Boolean(targetEnd) && nonTradingDates.includes(targetEnd);
    const validationStatus = s.validation && typeof s.validation === "object" ? String(s.validation.status ?? "") : "";
    // 真实非 dry-run 更新只接受 ok / warn；缺失或未知状态按失败处理，避免“没校验也算成功”。
    const validationValid = validationStatus === "ok" || validationStatus === "warn";
    const validationFailed = !validationValid;
    out("changed", changedReasons.length > 0 ? 1 : 0);
    out("changed_count", changedReasons.length);
    out("calendar_only_changed", changedReasons.length > 0 && !nonCalendarChanged ? 1 : 0);
    out("end_non_trading", endNonTrading ? 1 : 0);
    out("changed_sample", changedReasons.slice(0, 8).join(";"));
    out("summary_ok", s.ok === true ? 1 : 0);
    out("validation_status", validationStatus || "missing");
    out("validation_failed", validationFailed ? 1 : 0);
    out("ok_stages", ok);
    out("skipped_stages", skipped);
    out("failed_stages", failed);
    out("partial_stages", partial);
    out("not_ready_stages", notReady);
    out("rows_written", rowsWritten);
    out("dates_count", Array.isArray(s.dates) ? s.dates.length : 0);
    out("non_trading_count", Array.isArray(s.non_trading_dates) ? s.non_trading_dates.length : 0);
    out("duration_ms", s.duration_ms ?? "");
    if (s.error) out("error", String(s.error).slice(0, 400));
    if (s.validation && Array.isArray(s.validation.errors) && s.validation.errors.length) {
      const codes = s.validation.errors
        .slice(0, 6)
        .map((e) => `${String(e.code ?? "?")}${e.date ? `@${e.date}` : ""}${e.table ? `/${e.table}` : ""}`)
        .join(",");
      out("validation_error_codes", codes);
    }
    process.exit(0);
  }

  if (cmd === "lock-status") {
    const s = readJson(arg);
    out("exists", s && s.exists ? 1 : 0);
    out("active", s && s.active ? 1 : 0);
    const reason = s && typeof s.reason === "string" ? s.reason.slice(0, 200) : "";
    out("reason", reason);
    const expires = s && s.info && typeof s.info.expires_at === "string" ? s.info.expires_at : "";
    out("expires_at", expires);
    process.exit(0);
  }

  if (cmd === "lock-token") {
    const s = readJson(arg);
    if (!s || s.ok !== true || typeof s.token !== "string" || !s.token) process.exit(1);
    process.stdout.write(`${s.token}\n`);
    process.exit(0);
  }

  if (cmd === "readiness") {
    const s = readJson(arg);
    out("ok", s && s.ok === true ? 1 : 0);
    out("status", s && typeof s.status === "string" ? s.status : "");
    const fails = [];
    const warns = [];
    if (s && s.checks && typeof s.checks === "object" && !Array.isArray(s.checks)) {
      for (const [name, check] of Object.entries(s.checks)) {
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) continue;
        const st = check && typeof check === "object" ? String(check.status ?? "") : "";
        if (st === "fail") fails.push(name);
        else if (st === "warn") warns.push(name);
      }
    }
    out("fails", fails.slice(0, 12).join(","));
    out("warns", warns.slice(0, 12).join(","));
    process.exit(0);
  }

  if (cmd === "write-status") {
    const file = arg;
    if (!file) process.exit(1);
    const obj = {};
    for (const kv of rest) {
      const i = kv.indexOf("=");
      if (i > 0) obj[kv.slice(0, i)] = kv.slice(i + 1);
    }
    fs.writeFileSync(file, `${JSON.stringify(obj, null, 1)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* ignore */
    }
    process.exit(0);
  }

  process.stderr.write(`unknown command: ${cmd ?? ""}\n`);
  process.exit(2);
} catch (e) {
  process.stderr.write(`daily_update_runner_json: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
}
