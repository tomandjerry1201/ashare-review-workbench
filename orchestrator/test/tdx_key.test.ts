import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import "../src/finance/register.ts";   // 测试文件也是入口:凭据设置项由金融插件声明
import {
  TDX_KEY_CREDENTIAL, TDX_KEY_FALLBACK_VAR, TDX_KEY_FILE, TDX_KEY_VAR,
  TdxKeyError, maskTdxKey, normalizeTdxKey, readSavedTdxKey, saveTdxKey, tdxKeyStatus, tdxKeyValue,
} from "../src/finance/tdx_key.ts";
import { authEnvValue } from "../src/saved_credentials.ts";
import { ServiceError, setCredential } from "../src/service.ts";

const setTdxKey = (ctx: { dataRoot: string }, input: unknown, env: NodeJS.ProcessEnv) => setCredential(ctx, "tdx-key", { apiKey: input }, env) as { source: string; masked: string | null; valid: boolean };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "vra-tdx-"));
const noEnv: NodeJS.ProcessEnv = {};
const KEY = "TDX:fake-fixture-000001";

test("通达信 Key:整理空白、长度 8–256、只收可见 ASCII", () => {
  assert.equal(normalizeTdxKey(`  ${KEY} \n`), KEY);
  assert.equal(normalizeTdxKey("TDX-fake-legacy-0001"), "TDX-fake-legacy-0001", "不强制 TDX: 前缀");
  for (const [bad, why] of [
    ["", "空"], ["   ", "空"], ["1234567", "长度"], ["a".repeat(257), "长度"],
    ["has space 12345678", "ASCII"], ["bad\nkey12345", "ASCII"], ["bad\tkey12345", "ASCII"],
  ] as const) {
    assert.throws(() => normalizeTdxKey(bad), (e: unknown) => e instanceof TdxKeyError && e.code === "bad_tdx_key" && e.message.includes(why) && (!bad.trim() || !e.message.includes(bad.trim())), bad);
  }
  for (const bad of [undefined, 42, ["k"], { key: KEY }]) {
    assert.throws(() => normalizeTdxKey(bad), (e: unknown) => e instanceof TdxKeyError && e.code === "bad_tdx_key" && e.message.includes("文字"), String(bad));
  }
});

test("通达信 Key:打码后不露原文", () => {
  assert.equal(maskTdxKey(KEY), "TDX:***0001");
  assert.equal(maskTdxKey("shortkey"), "sh***");
  assert.equal(maskTdxKey("12345678"), "12***");
  assert.equal(maskTdxKey(""), "***");
  for (const v of [KEY, "shortkey", "TDX:0123456789abcdef"]) {
    assert.ok(!maskTdxKey(v).includes(v), "打码不返回原文");
  }
});

test("通达信 Key:保存 0600、原子无临时文件、清除、环境变量优先且锁定页面", () => {
  const root = tmp();
  try {
    assert.deepEqual(tdxKeyStatus(root, noEnv), { source: "none", masked: null, valid: false });
    assert.equal(tdxKeyValue(root, noEnv), null);
    assert.deepEqual(saveTdxKey(root, ` ${KEY} `, noEnv), { source: "saved", masked: "TDX:***0001", valid: true });
    const file = path.join(root, TDX_KEY_FILE);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const savedBody = JSON.parse(fs.readFileSync(file, "utf8")) as { apiKey: string; saved_at: string };
    assert.equal(savedBody.apiKey, KEY);
    assert.equal(typeof savedBody.saved_at, "string");
    assert.deepEqual(fs.readdirSync(root), [TDX_KEY_FILE], "不留临时文件");
    assert.equal(tdxKeyValue(root, noEnv), KEY);

    const envPrimary = { [TDX_KEY_VAR]: " TDX:fake-env-primary-1111 " };
    assert.equal(tdxKeyValue(root, envPrimary), "TDX:fake-env-primary-1111", "TDX_API_KEY 优先于保存文件");
    assert.deepEqual(tdxKeyStatus(root, envPrimary), { source: "env", masked: "TDX:***1111", valid: true });
    assert.throws(() => saveTdxKey(root, "TDX:fake-new-key-2222", envPrimary),
      (e: unknown) => e instanceof TdxKeyError && e.code === "tdx_key_env_locked" && !e.message.includes("1111"));
    assert.throws(() => saveTdxKey(root, null, envPrimary), (e: unknown) => e instanceof TdxKeyError && e.code === "tdx_key_env_locked");

    const envFallback = { [TDX_KEY_FALLBACK_VAR]: "TDX:fake-env-fallback-3333" };
    assert.equal(tdxKeyValue(root, envFallback), "TDX:fake-env-fallback-3333", "TDX_MCP_API_KEY 回退");
    assert.deepEqual(tdxKeyStatus(root, envFallback), { source: "env", masked: "TDX:***3333", valid: true });
    assert.throws(() => saveTdxKey(root, null, envFallback), (e: unknown) => e instanceof TdxKeyError && e.code === "tdx_key_env_locked");

    const both = { [TDX_KEY_VAR]: "TDX:fake-env-primary-1111", [TDX_KEY_FALLBACK_VAR]: "TDX:fake-env-fallback-3333" };
    assert.equal(tdxKeyValue(root, both), "TDX:fake-env-primary-1111", "TDX_API_KEY 优先于 TDX_MCP_API_KEY");

    assert.equal(tdxKeyValue(root, { [TDX_KEY_VAR]: "  " }), KEY, "空白的环境变量当没设");
    assert.equal(tdxKeyValue(root, { [TDX_KEY_VAR]: "  ", [TDX_KEY_FALLBACK_VAR]: "  " }), KEY, "两个都是空白 = 没设");
    assert.equal(tdxKeyValue(root, { [TDX_KEY_VAR]: "  ", [TDX_KEY_FALLBACK_VAR]: "TDX:fake-env-fallback-3333" }), "TDX:fake-env-fallback-3333");

    assert.throws(() => saveTdxKey(root, "bad key", noEnv), (e: unknown) => e instanceof TdxKeyError && e.code === "bad_tdx_key");
    assert.equal(readSavedTdxKey(root), KEY, "填错不覆盖原来的");
    assert.deepEqual(saveTdxKey(root, "  ", noEnv), { source: "none", masked: null, valid: false });
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(saveTdxKey(root, null, noEnv), { source: "none", masked: null, valid: false }, "没有文件时清除也不报错");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("通达信 Key:环境变量设了但格式不对 = 当没填且不退回保存文件", () => {
  const root = tmp();
  try {
    saveTdxKey(root, KEY, noEnv);
    for (const env of [
      { [TDX_KEY_VAR]: "bad key" },
      { [TDX_KEY_FALLBACK_VAR]: "bad key" },
      { [TDX_KEY_VAR]: "short" },
    ]) {
      assert.equal(tdxKeyValue(root, env), null, JSON.stringify(env));
      assert.equal(authEnvValue(TDX_KEY_VAR, root, env), undefined);
      const st = tdxKeyStatus(root, env);
      assert.equal(st.source, "env");
      assert.equal(st.valid, false);
      assert.ok(st.masked);
      assert.throws(() => saveTdxKey(root, null, env), (e: unknown) => e instanceof TdxKeyError && e.code === "tdx_key_env_locked");
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("通达信 Key:坏文件当没填", () => {
  const root = tmp();
  const file = path.join(root, TDX_KEY_FILE);
  try {
    for (const body of ["{oops", "null", "[]", JSON.stringify({ apiKey: 42 }), JSON.stringify({ apiKey: "bad key" }), JSON.stringify({ apiKey: "short" }), JSON.stringify({ other: KEY })]) {
      fs.writeFileSync(file, body);
      assert.equal(readSavedTdxKey(root), null, body);
      assert.deepEqual(tdxKeyStatus(root, noEnv), { source: "none", masked: null, valid: false });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("通达信 Key:authEnvValue 取到环境变量或保存值,供取数子进程注入", () => {
  const root = tmp();
  try {
    saveTdxKey(root, KEY, noEnv);
    assert.equal(authEnvValue(TDX_KEY_VAR, root, noEnv), KEY);
    assert.equal(authEnvValue(TDX_KEY_VAR, root, { [TDX_KEY_VAR]: "TDX:fake-env-primary-1111" }), "TDX:fake-env-primary-1111");
    assert.equal(authEnvValue(TDX_KEY_VAR, root, { [TDX_KEY_FALLBACK_VAR]: "TDX:fake-env-fallback-3333" }), "TDX:fake-env-fallback-3333");
    fs.rmSync(path.join(root, TDX_KEY_FILE));
    assert.equal(authEnvValue(TDX_KEY_VAR, root, noEnv), undefined);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("通达信 Key 设置页入口:远程模式不许改、类型不对按原因拒、错误码原样带出", () => {
  const root = tmp();
  const ctx = { dataRoot: root };
  try {
    assert.equal(TDX_KEY_CREDENTIAL.id, "tdx-key");
    assert.equal(TDX_KEY_CREDENTIAL.envVar, TDX_KEY_VAR);
    assert.equal(TDX_KEY_CREDENTIAL.bodyField, "apiKey");
    assert.equal(TDX_KEY_CREDENTIAL.probe, undefined, "不做连接测试");
    assert.throws(() => setTdxKey(ctx, KEY, { VRA_REMOTE: "1" }),
      (e: unknown) => e instanceof ServiceError && e.code === "remote_forbidden");
    assert.equal(fs.existsSync(path.join(root, TDX_KEY_FILE)), false);
    for (const bad of [undefined, 42, ["k"], { apiKey: KEY }] as unknown[]) {
      assert.throws(() => setTdxKey(ctx, bad, noEnv), (e: unknown) => e instanceof ServiceError && e.code === "bad_tdx_key", String(bad));
    }
    assert.throws(() => setTdxKey(ctx, "bad key", noEnv), (e: unknown) => e instanceof ServiceError && e.code === "bad_tdx_key");
    assert.throws(() => setTdxKey(ctx, KEY, { [TDX_KEY_VAR]: "TDX:fake-env-primary-1111" }),
      (e: unknown) => e instanceof ServiceError && e.code === "tdx_key_env_locked");
    assert.equal(setTdxKey(ctx, KEY, noEnv).source, "saved");
    assert.equal(setTdxKey(ctx, null, noEnv).source, "none");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
