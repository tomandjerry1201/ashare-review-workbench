import { Check, KeyRound, LoaderCircle, RefreshCw, ShieldCheck, Sparkles, Terminal, Trash2, Type, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { PageHeader } from "@/components/ui/PageHeader";
import { useAiPage } from "../../../core/ai/pageContext";
import { GlassCard } from "@/components/ui/GlassCard";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { backend, friendlyAgentError, type LocalAgentStatus, type ProductInfo } from "@/lib/backend";
import { API_MODELS, PROVIDER_BASE, SUBSCRIPTION_MODELS, apiPresetForSaved, isCliProvider, modelNameForPreset, providerOfModel, type ProviderId } from "@/lib/ai-models";
import { clearLlm, loadUserLlm, saveLlm } from "@/lib/llm";
import { LLM_KEY } from "@/lib/llmStore";
import { testAndSaveAi } from "@/lib/aiConnection";
import { useAiRuntime } from "@/hooks/useAiRuntime";
import { SecContactCard } from "@/components/SecContactCard";
import { ExaKeyCard } from "@/components/ExaKeyCard";
import { TdxKeyCard } from "@/components/TdxKeyCard";
import { VaImportCard } from "@/components/VaImportCard";
import { FontScaleOptions } from "@/components/ui/FontScaleMenu";
import { useFontScale } from "@/lib/fontScale";
import { API_PORT } from "@/lib/brand";

/**
 * 「设置」—— Agent 运行时是产品的一部分；用户在这里选择模型、填自己的 key，以及配置数据源与界面偏好。
 *
 * 🔴 口径与开源版 Vibe-Research 对齐（那一份经过真实用户验证）：
 *    配置**只存本地 localStorage**，随请求发给**本机**后端，后端拼进临时 env 交给引擎。
 *    **配置文件 / 日志 / 账本一个字节都碰不到。**
 *
 * ⚠️ 上一版这页是**只读**的，理由是"密钥只从环境变量读"。那在终端里启动没问题，
 *    但浏览器 UI 里没有可操作的接入入口。现在浏览器产品只认用户明确保存的配置，
 *    不会在未选择时回落到后端默认模型。
 *
 * 🔴 **订阅档免 key**：用这台机器上用户自己装好、登录好的 Codex / Claude Code / WorkBuddy，一个字都不用填；
 *    登录发生在各自的 CLI 里，本页不代办登录、不读取也不保存它们的凭据。
 */

function Row({ k, v, mono }: { k: string; v: React.ReactNode; mono?: boolean }) {
  return (
    <div className="flex items-baseline gap-3 border-b border-border/40 py-2 text-sm last:border-0">
      <span className="w-24 shrink-0 text-muted-foreground">{k}</span>
      <span className={mono ? "min-w-0 flex-1 break-all font-mono text-xs" : "min-w-0 flex-1 break-all"}>{v}</span>
    </div>
  );
}

const INPUT = "w-full rounded-lg border border-border bg-background/60 px-3 py-2 text-sm";

function runtimeLabel(provider?: string): string {
  if (provider === "cli-codex") return "Codex Agent";
  if (provider === "cli-claude") return "Claude Code Agent";
  if (provider === "cli-codebuddy") return "WorkBuddy / CodeBuddy Agent";
  if (provider === "opencode-go") return "OpenCode Go 订阅 API · 产品内置工具循环";
  return "模型 API · 产品内置工具循环";
}

const VERIFICATION_TEXT: Record<string, string> = {
  verified: "已用真实 key 实测可用", unsupported: "实测不可用", untested: "有模板，还没用真实 key 实测",
};

/**
 * #50:WorkBuddy 装在自动检测找不到的盘或文件夹时,在这里填安装位置。
 * 保存在本机后台(数据目录里),对话、六阶段研究与体检都按它找;只认 WorkBuddy / CodeBuddy 的程序。
 */
function WorkBuddyLocation({ status, onSave }: { status: LocalAgentStatus | undefined; onSave: (path: string | null) => Promise<void> }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const custom = status?.custom_path === true;
  // 存着位置但程序已被移走 / 卸载:custom 为 false,也要能清除,否则这条失效记录永远清不掉
  const saved = status?.saved_path === true;
  if (!status || (status.status !== "not_installed" && status.status !== "probe_failed" && !custom && !saved)) return null;
  const submit = async (path: string | null) => {
    setBusy(true); setError("");
    try {
      await onSave(path);
      setValue("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };
  return (
    <div className="space-y-2 rounded-lg border border-border/60 bg-muted/25 p-3 text-xs leading-relaxed text-muted-foreground">
      {custom || saved ? (
        <div className="flex flex-wrap items-center gap-2">
          <span>{custom ? "正在使用你指定的 WorkBuddy 位置。" : "你之前指定的 WorkBuddy 位置现在找不到程序了（可能已移动或卸载）。"}</span>
          <button onClick={() => void submit(null)} disabled={busy}
            className="rounded-md px-2 py-1 text-xs text-primary ring-1 ring-primary/30 hover:bg-primary/10 disabled:cursor-wait disabled:opacity-60">
            恢复自动检测
          </button>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <input value={value} onChange={(e) => { setValue(e.target.value); setError(""); }}
          onKeyDown={(e) => { if (e.key === "Enter" && value.trim() && !busy) void submit(value); }}
          placeholder={"例如 D:\\Program Files\\WorkBuddy"} aria-label="WorkBuddy 安装位置"
          className={`${INPUT} min-w-0 flex-1 font-mono text-xs`} />
        <button onClick={() => void submit(value)} disabled={busy || !value.trim()}
          className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-3 py-2 text-xs font-medium text-primary ring-1 ring-primary/30 hover:bg-primary/25 disabled:cursor-not-allowed disabled:opacity-60">
          {busy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          {busy ? "正在检测…" : custom || saved ? "换成这个位置" : "保存并检测"}
        </button>
      </div>
      {error && <p className="text-destructive">{error}</p>}
    </div>
  );
}

/** 保存 / 清除 / 提示 —— 两档共用，分开写迟早只改一边 */
function ActionRow(
  { onSave, configured, onForget, msg, msgErr, busy }:
  { onSave: () => void | Promise<void>; configured: boolean; onForget: () => void; msg: string; msgErr: string; busy: boolean },
) {
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1">
      <button onClick={onSave} disabled={busy}
        className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-4 py-2 text-sm font-medium text-primary ring-1 ring-primary/30 hover:bg-primary/25 disabled:cursor-wait disabled:opacity-60">
        {busy && <LoaderCircle className="h-4 w-4 animate-spin" />}
        {busy ? "正在实测连接…" : "测试并保存"}
      </button>
      {configured && (
        <button onClick={onForget}
          className="inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:text-destructive">
          <Trash2 className="h-4 w-4" /> 清除
        </button>
      )}
      {msg && <span className="text-xs text-primary">{msg}</span>}
      {msgErr && <span className="text-xs text-destructive">{msgErr}</span>}
    </div>
  );
}

/** 界面字体大小:和顶栏的字号按钮是同一份设置 */
function FontScaleCard() {
  const { id, set } = useFontScale();
  return (
    <GlassCard>
      <div className="mb-1 flex items-center gap-2">
        <Type className="h-4 w-4 text-primary" />
        <h3 className="font-semibold">界面字体大小</h3>
      </div>
      <FontScaleOptions value={id} onPick={set} horizontal />
    </GlassCard>
  );
}

export function Settings() {
  const runtime = useAiRuntime();
  const [info, setInfo] = useState<ProductInfo | null>(null);
  const [agents, setAgents] = useState<LocalAgentStatus[]>([]);
  const [err, setErr] = useState("");
  const [agentErr, setAgentErr] = useState("");
  const existing = loadUserLlm();
  const existingIsCli = existing ? isCliProvider(existing.provider) : false;

  const [mode, setMode] = useState<"subscription" | "api">(existing && !existingIsCli ? "api" : "subscription");
  const existingCliId = existing && existingIsCli && SUBSCRIPTION_MODELS.some((x) => x.id === existing.model)
    ? existing.model : (SUBSCRIPTION_MODELS[0]?.id ?? "");
  const [cliId, setCliId] = useState(existingCliId);
  const first = API_MODELS[0]!;   // 清单是编译期常量,非空
  const [apiId, setApiId] = useState(apiPresetForSaved(existing));
  const [baseURL, setBaseURL] = useState(existing && !existingIsCli ? existing.baseURL : (PROVIDER_BASE[first.provider] ?? ""));
  const [modelName, setModelName] = useState(existing && !existingIsCli ? existing.model : first.id);
  const [apiKey, setApiKey] = useState(existing && !existingIsCli ? existing.apiKey : "");
  const [configured, setConfigured] = useState(Boolean(existing));
  const [msg, setMsg] = useState("");
  const [msgErr, setMsgErr] = useState("");
  const [testing, setTesting] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const refreshTail = useRef<Promise<void>>(Promise.resolve());

  const refreshAgents = useCallback((): Promise<void> => {
    // 初次检测、「重新检测」、保存 WorkBuddy 位置全部排进同一条队列；任何旧请求都不能晚回来覆盖新状态。
    const run = refreshTail.current.catch(() => { /* 上一轮失败不阻塞下一轮 */ }).then(async () => {
      try {
        setAgents(await backend.localAgents());
        setAgentErr("");
      } catch (e) {
        setAgentErr(e instanceof Error ? e.message : String(e));
      }
    });
    refreshTail.current = run;
    return run;
  }, []);

  useEffect(() => {
    backend.product()
      .then(setInfo)
      .catch((e: unknown) => setErr(e instanceof Error ? e.message : String(e)));
    void refreshAgents();
  }, [refreshAgents]);

  const agentOf = (provider: ProviderId) => agents.find((x) => x.provider === provider);

  const saveCodeBuddyPath = (path: string | null): Promise<void> => {
    // 排进检测队列:先发出的检测不能晚回来,把刚保存的结果盖掉
    const run = refreshTail.current.catch(() => { /* 上一轮失败不阻塞这一轮 */ }).then(async () => {
      const st = await backend.setCodeBuddyPath(path);
      setAgents((xs) => xs.some((x) => x.provider === st.provider) ? xs.map((x) => x.provider === st.provider ? st : x) : [...xs, st]);
      setAgentErr("");
    });
    refreshTail.current = run;
    return run;
  };

  /**
   * 这一家模板的**实测状态**（由后端下发，前端不写死一份）。
   * 🔴 "目录里有这份模板" ≠ "实测过"：按文件存在来标会在界面上造出**假的「已实测」**。
   */
  const verificationOf = (pv: ProviderId): string => info?.provider_templates?.[pv] ?? "";
  const tag = (pv: ProviderId): string => {
    const st = verificationOf(pv);
    if (!st) return "";
    if (st === "verified") return "（已实测）";
    if (st === "unsupported") return "（实测不可用）";
    if (st === "untested") return "（有模板·未实测）";
    return "（模板读不了）";
  };
  const pickApi = (id: string) => {
    const m = API_MODELS.find((x) => x.id === id);
    if (!m) return;
    setApiId(id); setModelName(modelNameForPreset(id)); setBaseURL(PROVIDER_BASE[m.provider] ?? "");
    setMsg(""); setMsgErr("");
  };

  const say = (ok: string) => { setMsg(ok); setMsgErr(""); };
  const oops = (bad: string) => { setMsg(""); setMsgErr(bad); };

  const apiConfig = () => {
    if (!modelName.trim()) return oops("Model 不能空");
    if (!apiKey.trim()) return oops("API Key 不能空");
    const pv = providerOfModel(apiId);
    if (!baseURL.trim() && pv === "openai-compatible") return oops("自填端点必须给出 Base URL");
    if (/[{<][A-Za-z_]/.test(baseURL)) return oops("Base URL 里还有占位符没替换（把 {…} 换成你自己的值）");
    return { provider: pv, baseURL: baseURL.trim(), apiKey: apiKey.trim(), model: modelName.trim() };
  };

  const testAndSaveApi = async () => {
    const cfg = apiConfig();
    if (!cfg) return;
    setTesting(true); setMsg(""); setMsgErr("");
    try {
      await testAndSaveAi(cfg, { read: () => localStorage.getItem(LLM_KEY), probe: backend.llmProbe, save: saveLlm });
      setConfigured(true); say("连接成功。AI 会按问题需要联网搜索、取数和计算。");
    } catch (e) {
      oops(friendlyAgentError(e));
    } finally { setTesting(false); }
  };

  const testAndSaveCli = async () => {
    const m = SUBSCRIPTION_MODELS.find((x) => x.id === cliId);
    const detected = m ? agentOf(m.provider) : undefined;
    if (!m || !detected?.available) return oops(detected?.detail ?? (agentErr || "这台机器还没有检测到可用的本地 Agent"));
    const cfg = { provider: m.provider, baseURL: "", apiKey: "", model: m.id };
    setTesting(true); setMsg(""); setMsgErr("");
    try {
      await testAndSaveAi(cfg, { read: () => localStorage.getItem(LLM_KEY), probe: backend.llmProbe, save: saveLlm });
      setConfigured(true); say(`「${m.name}」连接成功。AI 会按问题需要联网搜索、取数和计算。`);
    } catch (e) { oops(friendlyAgentError(e)); }
    finally { setTesting(false); }
  };

  /** 用户在终端里装好 / 登录好 CLI 之后回到这页:重新检测,不用刷新页面 */
  const recheck = async () => {
    setRechecking(true);
    try { await refreshAgents(); } finally { setRechecking(false); }
  };

  const forget = () => {
    // 🔴 清不掉要说出来：吞掉异常的话界面写"已清除"、旧 key 还在，下一次提问照样发出去
    try {
      clearLlm();
      setApiKey(""); setConfigured(false); say("已清除。再次使用 AI 功能前需要重新连接。");
    } catch (e) { oops(e instanceof Error ? e.message : String(e)); }
  };

  useAiPage({
    key: "settings",
    title: "设置",
    // 🔴 **只放模型的名字，绝不放 key**。这段 context 会随提问发出去 ——
    //    把密钥拼进来等于用户在这一页填的东西被原样送进对话历史。
    context:
      (configured
        ? `用户自己配的模型：${mode === "subscription" ? cliId : modelName}（provider ${mode === "subscription" ? providerOfModel(cliId) : providerOfModel(apiId)}）。`
        : "用户还没连接 AI。") +
      (info
        ? (info.provider.profile
          ? `后台默认 AI 来源：${info.provider.label ?? info.provider.profile}（${info.provider.kind === "local_agent" ? "本机订阅 Agent" : "模型 API"}）` +
            (info.provider.kind === "api" ? `｜密钥变量 ${info.provider.env_key ?? "—"} ${info.provider.key_present ? "已设置" : "未设置"}` : "")
          : "后台没有配置默认 AI 来源") +
          `｜默认模型 ${String(info.defaults.model ?? "—")}｜产品版本 ${info.version}`
        : "还没读到后端配置。"),
    suggestions: ["Agent 运行时和模型有什么区别", "我现在用的是哪个模型", "我的 key 会被发到哪里"],
  });

  const runtimeState = info
    ? { label: "本地 API 已连接", cls: "border-success/25 bg-success/[0.08] text-success" }
    : err
      ? { label: "本地 API 未连接", cls: "border-destructive/25 bg-destructive/[0.08] text-destructive" }
      : { label: "正在检测", cls: "border-border bg-muted/40 text-muted-foreground" };
  const selectedRuntime = !configured
    ? "等待连接 AI"
    : runtimeLabel(runtime.config?.source.provider);

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="设置"
        subtitle="AI 接入、数据源密钥、界面与更新；浏览器里的 key 只保存在本机，其他配置保存在本机数据目录。"
      />

      {err && (
        <GlassCard className="mb-4 border-destructive/40">
          <p className="text-sm text-destructive">读不到后端配置:{err}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            先把编排器 API 起起来:<span className="font-mono">node orchestrator/src/api.ts --port {API_PORT}</span>
          </p>
        </GlassCard>
      )}

      {/* 顶部状态条：当前 AI / 本地 API / 版本一眼看清 */}
      <div data-testid="agent-runtime-card" className="mb-5">
        <GlassCard>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="min-w-0">
              <p className="text-[11px] text-muted-foreground">当前 AI</p>
              <p className="mt-0.5 truncate text-sm font-semibold" title={selectedRuntime}>{selectedRuntime}</p>
            </div>
            <div>
              <p className="text-[11px] text-muted-foreground">本地 API</p>
              <span className={`mt-1 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${runtimeState.cls}`}>
                <span className="h-1.5 w-1.5 rounded-full bg-current" />{runtimeState.label}
              </span>
            </div>
            <div>
              <p className="text-[11px] text-muted-foreground">产品版本</p>
              <p className="mt-0.5 font-mono text-sm">{info?.version ?? "—"}</p>
            </div>
          </div>
        </GlassCard>
      </div>

      <section className="mb-6">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-bold">AI 接入</h2>
          <span className="text-[11px] text-muted-foreground">选一种方式，填好后点「测试并保存」</span>
        </div>
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-success/25 bg-success/5 p-3 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" />
          <span>
            API key 只保存在这台机器的浏览器里，经本机后端转发给你选定的模型服务商，不进入配置文件、日志、台账或仓库。
            AI 联网时搜索词会发给搜索服务，请勿提交含私密令牌或签名凭据的链接。
          </span>
        </div>

        <div className="mb-3 grid gap-2 sm:grid-cols-2">
          <button type="button" onClick={() => setMode("subscription")} aria-pressed={mode === "subscription"}
            className={`glass flex items-start gap-3 p-3 text-left ${mode === "subscription" ? "ring-1 ring-primary/60" : "hover:border-primary/40"}`}>
            <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm font-semibold">
                订阅接入
                {mode === "subscription" && <Check className="h-3.5 w-3.5 text-primary" />}
              </span>
              <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">用本机已登录的 Codex / Claude Code / WorkBuddy</span>
            </span>
          </button>

          <button type="button" onClick={() => setMode("api")} aria-pressed={mode === "api"}
            className={`glass flex items-start gap-3 p-3 text-left ${mode === "api" ? "ring-1 ring-primary/60" : "hover:border-primary/40"}`}>
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
            <span className="min-w-0">
              <span className="flex items-center gap-1.5 text-sm font-semibold">
                API 接入
                {mode === "api" && <Check className="h-3.5 w-3.5 text-primary" />}
              </span>
              <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">填写模型服务商的 Base URL、模型名与 API Key</span>
            </span>
          </button>
        </div>

      <GlassCard className="mb-4">
        {mode === "subscription" ? (
          <div className="space-y-3 text-sm">
            <p className="text-xs leading-relaxed text-muted-foreground">
              登录凭据留在各自的 CLI 里，本产品不读取也不保存。
            </p>
            {agentErr && <p className="rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2 text-xs text-destructive">本机 Agent 状态检测失败：{agentErr}</p>}
            <div className="grid gap-2 sm:grid-cols-3">
              {SUBSCRIPTION_MODELS.map((m) => {
                const on = cliId === m.id;
                const detected = agentOf(m.provider);
                const disabled = !detected?.available;
                const badge = detected?.status === "ready" ? "可用"
                  : detected?.status === "not_authenticated" ? "未登录"
                    : detected?.status === "not_installed" ? "未安装"
                      : detected?.status === "probe_failed" || agentErr ? "检测失败" : "检测中";
                return (
                  <button key={m.id} disabled={disabled} onClick={() => { setCliId(m.id); setMsg(""); setMsgErr(""); }}
                    className={`flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                      disabled ? "cursor-not-allowed border-border/50 opacity-55"
                        : on ? "border-primary/50 bg-primary/10" : "border-border hover:bg-muted/40"}`}>
                    <Terminal className={`h-4 w-4 shrink-0 ${on ? "text-primary" : "text-muted-foreground"}`} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 font-medium">
                        {m.name}
                        <span className={`rounded px-1 py-0.5 text-[9px] ${detected?.available ? "bg-success/15 text-success" : "bg-muted/60 text-muted-foreground"}`}>{badge}</span>
                        {on && <Check className="h-3.5 w-3.5 text-primary" />}
                      </div>
                      <div className="mt-0.5 truncate text-[10px] text-muted-foreground" title={detected?.detail}>
                        {detected?.version ?? detected?.detail ?? "正在读取本机状态"}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
            {(() => {
              const codex = agentOf("cli-codex");
              if (codex?.status === "ready") return null;
              // 登录发生在用户自己的终端里(codex login);本页只指路,不代办
              const help = codex?.status === "not_authenticated"
                ? <>{codex.detail}。</>
                : codex?.status === "not_installed"
                  ? <>尚未检测到 Codex CLI：运行 <span className="font-mono">npm install -g @openai/codex</span> 安装 OpenAI 官方 CLI，再在终端运行 <span className="font-mono">codex login</span> 用 ChatGPT 账号登录。</>
                  : codex?.status === "probe_failed"
                    ? <>已检测到 Codex CLI，但状态检测没有通过：{codex.detail}。</>
                    : <>正在检测本机 Codex 状态…</>;
              return (
                <p className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                  {help}
                </p>
              );
            })()}
            {(() => {
              const codebuddy = agentOf("cli-codebuddy");
              if (codebuddy?.status === "ready") return null;
              // 未登录的原因分两种（独立命令行没登录 / 借不到 WorkBuddy 的登录，#56），文案由后台按实际找到的程序给
              const help = codebuddy?.status === "not_authenticated"
                ? <>{codebuddy.detail}。腾讯官方独立命令行的安装命令：<span className="font-mono">npm install -g @tencent-ai/codebuddy-code</span>。</>
                : codebuddy?.status === "not_installed"
                  ? <>尚未检测到 CodeBuddy：运行 <span className="font-mono">npm install -g @tencent-ai/codebuddy-code</span> 安装腾讯官方命令行，再在终端运行 <span className="font-mono">codebuddy</span> 登录。</>
                  : codebuddy?.status === "probe_failed"
                    ? <>已检测到 WorkBuddy / CodeBuddy，但当前版本无法建立受限连接：请先更新 WorkBuddy 或官方 CLI。</>
                    : <>正在检测本机 CodeBuddy 状态…</>;
              return (
                <p className="rounded-lg border border-border/60 bg-muted/25 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
                  {help}
                </p>
              );
            })()}
            <WorkBuddyLocation status={agentOf("cli-codebuddy")} onSave={saveCodeBuddyPath} />
            {SUBSCRIPTION_MODELS.some((m) => agentOf(m.provider)?.status !== "ready") && (
              <button type="button" onClick={() => void recheck()} disabled={rechecking}
                className="inline-flex items-center gap-1.5 text-xs text-primary hover:underline disabled:cursor-wait disabled:opacity-60">
                <RefreshCw className={`h-3.5 w-3.5 ${rechecking ? "animate-spin" : ""}`} />
                {rechecking ? "正在重新检测…" : "重新检测"}
              </button>
            )}
            <ActionRow onSave={testAndSaveCli} configured={configured} onForget={forget} msg={msg} msgErr={msgErr} busy={testing} />
          </div>
        ) : (
          <div className="space-y-4 text-sm">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">选择模型</label>
              <select value={apiId} onChange={(e) => pickApi(e.target.value)} className={INPUT}>
                {API_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}{tag(m.provider)} —— {m.description}
                  </option>
                ))}
              </select>
              {(() => {
                const st = verificationOf(providerOfModel(apiId));
                if (st === "verified") return null;
                const note = st === "unsupported" ? "实测不可用" : st === "untested" ? "有模板，未用真实 key 实测" : st ? "模板文件读不了" : "通用 OpenAI 兼容端点";
                return <p className="mt-1.5 text-[11px] text-muted-foreground">{note}</p>;
              })()}
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">Base URL</label>
              <input value={baseURL} onChange={(e) => { setBaseURL(e.target.value); setMsg(""); setMsgErr(""); }}
                placeholder="https://api.deepseek.com" className={`${INPUT} font-mono text-xs`} />
              {/* 百炼系模板留了占位让用户替换 —— 没替换后端会拒，这里先说清楚 */}
              {/[{<][A-Za-z_]/.test(baseURL) && (
                <p className="mt-1 text-[11px] text-destructive">把 {"{…}"} 换成你自己的值（百炼控制台里的 WorkspaceId）</p>
              )}
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">Model</label>
              <input value={modelName} onChange={(e) => { setModelName(e.target.value); setMsg(""); setMsgErr(""); }}
                placeholder="模型名称" className={`${INPUT} font-mono text-xs`} />
            </div>
            <div>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">API Key</label>
              <input type="password" value={apiKey} onChange={(e) => { setApiKey(e.target.value); setMsg(""); setMsgErr(""); }}
                placeholder="sk-…" className={`${INPUT} font-mono text-xs`} />
              <p className="mt-1.5 text-[11px] text-muted-foreground">
                key 只保存在当前浏览器，不进入仓库、后端配置、日志或研究产物；共享电脑用完请点「清除」。
              </p>
            </div>
            <ActionRow onSave={testAndSaveApi} configured={configured} onForget={forget} msg={msg} msgErr={msgErr} busy={testing} />
          </div>
        )}
      </GlassCard>
      </section>

      <details className="mb-6 rounded-xl border border-border/60 bg-card/20 p-3">
        <summary className="cursor-pointer text-xs font-medium text-muted-foreground">高级运行信息（后台默认来源与本机数据路径）</summary>
        <div className="mt-3 grid gap-4 lg:grid-cols-2">
          <GlassCard>
            <div className="mb-3 flex items-center gap-2">
              <Terminal className="h-4 w-4 text-primary" />
              <h3 className="font-semibold">后台默认 AI 来源</h3>
              {info?.provider.kind === "api" && (
                <span className={`ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${info.provider.key_present ? "bg-success/15 text-success" : "bg-destructive/15 text-destructive"}`}>
                  {info.provider.key_present ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
                  {info.provider.key_present ? "凭据就绪" : "缺凭据"}
                </span>
              )}
            </div>
            {info?.provider.profile ? (
              <>
                <Row k="来源" v={info.provider.label ?? info.provider.profile} />
                <Row k="模板" v={info.provider.profile} mono />
                <Row k="类型" v={info.provider.kind === "local_agent" ? "本机订阅 Agent（用它自己的登录）" : "模型 API（Chat Completions）"} />
                {info.provider.kind === "api" && (
                  <>
                    <Row k="端点" v={info.provider.base_url ?? "—"} mono />
                    <Row k="实测" v={VERIFICATION_TEXT[info.provider.verification ?? ""] ?? "—"} />
                    <Row k="密钥来自" v={<span className="inline-flex items-center gap-1.5"><span className="font-mono text-xs">${info.provider.env_key ?? "—"}</span><span className="text-muted-foreground">{info.provider.key_present ? "· 已设置" : "· 未设置"}</span></span>} />
                  </>
                )}
                <Row k="默认模型" v={String(info.defaults.model ?? "(未指定)")} />
              </>
            ) : <p className="text-sm text-muted-foreground">没有配置，或在下方选择模型 API / 订阅接入后使用。</p>}
            {info?.config_error && <p className="mt-2 text-xs text-destructive">{info.config_error}</p>}
            {info?.ignored_legacy.length ? (
              <p className="mt-2 text-xs text-muted-foreground">
                这些是 v1 的旧配置，v2 已不再使用，可以删掉：<span className="font-mono">{info.ignored_legacy.join("、")}</span>
              </p>
            ) : null}
          </GlassCard>

          <GlassCard>
            <h3 className="mb-2 font-semibold">数据与路径</h3>
            <Row k="产品版本" v={info?.version ?? "—"} />
            <Row k="数据根" v={info?.paths.data_root ?? "—"} mono />
            <Row k="Python" v={info?.paths.python ?? "—"} mono />
            <Row k="配置来源" v={info?.sources.join("  ←  ") ?? "—"} mono />
          </GlassCard>

          <GlassCard className="lg:col-span-2">
            <div className="mb-2 flex items-center gap-2">
              <KeyRound className="h-4 w-4 text-primary" />
              <h3 className="font-semibold">要改后台默认?</h3>
            </div>
            <ol className="list-decimal space-y-1.5 pl-5 text-sm leading-relaxed text-muted-foreground">
              <li>
                改数据根里 <span className="font-mono text-xs">config.json</span> 的 <span className="font-mono text-xs">provider.profile</span>，或设环境变量{" "}
                <span className="font-mono text-xs">VRA_PROVIDER</span>：模型 API 填模板名（见 <span className="font-mono text-xs">providers/</span>），本机订阅填{" "}
                <span className="font-mono text-xs">cli-claude</span> / <span className="font-mono text-xs">cli-codex</span> / <span className="font-mono text-xs">cli-codebuddy</span>
              </li>
              <li>用模型 API 时，在启动服务的终端里 <span className="font-mono text-xs">export</span> 该模板要求的密钥变量</li>
              <li>重启服务后回到这一页看「凭据就绪」</li>
            </ol>
            <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground/80">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
              密钥不要写进配置文件 —— 配置文件会被读进产品，也可能被一起拷走。
            </p>
          </GlassCard>
        </div>
      </details>

      <section className="mb-6">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-bold">数据源与工具</h2>
          <span className="text-[11px] text-muted-foreground">按需填写，留空也能正常使用</span>
        </div>
        <div className="grid gap-4 lg:grid-cols-2">
          <ExaKeyCard />
          <SecContactCard />
          <TdxKeyCard />
          <div className="lg:col-span-2"><VaImportCard /></div>
        </div>
      </section>

      <section className="mb-6">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-bold">外观</h2>
          <span className="text-[11px] text-muted-foreground">只影响当前浏览器显示</span>
        </div>
        <FontScaleCard />
      </section>

      <Disclaimer />
    </div>
  );
}
