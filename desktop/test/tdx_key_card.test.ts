import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { backend } from "../src/verticals/finance/lib/backend.ts";
import { textOf, withRenderer } from "./helpers/render.ts";

const src = (rel: string) => fs.readFileSync(new URL(`../src/verticals/finance/${rel}`, import.meta.url), "utf8");

test("通达信 Key:读状态走 GET,保存 / 清除走 POST", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ source: "none", masked: null, valid: false }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await backend.tdxKey();
    await backend.setTdxKey("TDX:fake-fixture-000001");
    await backend.setTdxKey(null);
  } finally {
    globalThis.fetch = orig;
  }
  assert.equal(calls[0].url, "/api/settings/tdx-key");
  assert.equal(calls[0].init?.method, undefined);
  assert.equal(calls[1].url, "/api/settings/tdx-key");
  assert.equal(calls[1].init?.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { apiKey: "TDX:fake-fixture-000001" });
  assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { apiKey: null });
});

const noop = () => {};
const testButtons = (html: string) => (html.match(/>测试连接<\/button>|>测试付费接口<\/button>/g) ?? []).length;

test("通达信 Key 卡片:未填 / 已填 / 环境变量 / 编辑各状态显示正确内容;不显示测试按钮", async () => {
  await withRenderer(async (r) => {
    const { TdxKeyCardView } = await r.load("/src/verticals/finance/components/TdxKeyCard.tsx");
    const props = (over: Record<string, unknown> = {}) => ({
      st: null, editing: false, draft: "", err: "", busy: false,
      onDraft: noop, onSave: noop, onEdit: noop, ...over,
    });

    const savedHtml = r.html(TdxKeyCardView, props({ st: { source: "saved", masked: "TDX:***0001", valid: true } }));
    const saved = textOf(savedHtml);
    assert.match(saved, /通达信 MCP（盘后三池，选填）/);
    assert.match(saved, /涨停 \/ 炸板 \/ 跌停/);
    assert.match(saved, /通达信官网或控制台/);
    assert.match(saved, /TDX:…/);
    assert.match(saved, /0600/);
    assert.match(saved, /只交给通达信 MCP 取数进程/);
    assert.match(saved, /不进仓库、日志或研究产物/);
    assert.match(saved, /未填时不会发起请求/);
    assert.match(saved, /已填： TDX:\*\*\*0001/);
    assert.match(saved, /修改/);
    assert.match(saved, /清除/);
    assert.equal(testButtons(savedHtml), 0, "不显示测试连接按钮");
    assert.doesNotMatch(savedHtml, /aria-label="通达信 MCP API Key"/, "已保存后首屏不显示输入框");
    assert.ok(!saved.includes("TDX:fake-fixture-000001"), "只显示打码后的样子");

    const envHtml = r.html(TdxKeyCardView, props({ st: { source: "env", masked: "TDX:***0001", valid: true } }));
    const env = textOf(envHtml);
    assert.match(env, /已由环境变量 TDX_API_KEY \/ TDX_MCP_API_KEY 指定： TDX:\*\*\*0001/);
    assert.doesNotMatch(envHtml, /aria-label="通达信 MCP API Key"/);
    assert.doesNotMatch(envHtml, />修改<\/button>/);
    assert.doesNotMatch(envHtml, />清除<\/button>/);
    assert.doesNotMatch(env, /已填： /);

    const badEnvHtml = r.html(TdxKeyCardView, props({ st: { source: "env", masked: "bad***1", valid: false } }));
    const badEnv = textOf(badEnvHtml);
    assert.match(badEnv, /已由环境变量 TDX_API_KEY \/ TDX_MCP_API_KEY 指定/);
    assert.match(badEnv, /格式不对，请检查环境变量/);
    assert.doesNotMatch(badEnvHtml, /aria-label="通达信 MCP API Key"/);

    const noneHtml = r.html(TdxKeyCardView, props({ st: { source: "none", masked: null, valid: false } }));
    const none = textOf(noneHtml);
    assert.match(noneHtml, /aria-label="通达信 MCP API Key"/);
    assert.match(noneHtml, /type="password"/);
    assert.match(noneHtml, /autocomplete="off"/i);
    assert.match(noneHtml, /spellcheck="false"/i);
    assert.match(noneHtml, /maxlength="256"/i);
    assert.match(none, /保存/);
    assert.doesNotMatch(none, /取消/);

    assert.match(textOf(r.html(TdxKeyCardView, props({
      st: { source: "none", masked: null, valid: false }, draft: "",
    }))), /保存/);
    const disabledSaveHtml = r.html(TdxKeyCardView, props({ st: { source: "none", masked: null, valid: false }, draft: "" }));
    assert.match(disabledSaveHtml, /<button[^>]*disabled[^>]*>保存<\/button>/, "空值不能保存");

    const editingHtml = r.html(TdxKeyCardView, props({ st: { source: "saved", masked: "TDX:***0001", valid: true }, editing: true }));
    const editing = textOf(editingHtml);
    assert.match(editingHtml, /aria-label="通达信 MCP API Key"/);
    assert.match(editing, /取消/);
    assert.doesNotMatch(editing, /已填： /);

    const errHtml = r.html(TdxKeyCardView, props({ st: { source: "none", masked: null, valid: false }, err: "通达信 MCP API Key 长度应在 8–256 个字符之间" }));
    assert.match(errHtml, /role="alert"/);
    assert.match(textOf(errHtml), /长度应在 8–256 个字符之间/);
  });
});

test("通达信 Key 卡片:在「接入 AI」页、不藏进高级信息;页面拿不到原文", () => {
  const settings = src("pages/Settings.tsx");
  assert.match(settings, /<TdxKeyCard \/>/);
  assert.ok(settings.indexOf("<TdxKeyCard />") > settings.indexOf("</details>"), "不藏进「高级运行信息」");
  const card = src("components/TdxKeyCard.tsx");
  assert.ok(!/st\.apiKey|\.apiKey\b/.test(card), "页面拿不到也不显示原文,只用 masked");
  assert.ok(!/testTdxKey|测试连接/.test(card), "不渲染测试按钮");
});
