/**
 * 首页目录：分组和侧栏一级栏目一一对应（首页本身、固定在侧栏底部的「设置」不列），顺序也一样。
 * 每组列出它的二级栏目；只有一个页面的一级就列这一页。
 */
export const HOME_FEATURE_GROUPS = [
  { title: "盯盘", detail: "盘中看昨日涨停股和自己的票", features: [
    { to: "/watch", title: "实时动态", detail: "持仓自选、昨日梯队、大票与盘中异动，自动刷新" },
    { to: "/watch/intraday", title: "竞价与盘中", detail: "竞价强弱、全天情绪路径、昨晚条件的盘中读数" },
  ] },
  { title: "复盘", detail: "收盘后回头看今天", features: [
    { to: "/shortline", title: "情绪复盘", detail: "赚钱效应、晋级率、亏钱效应与题材延续" },
    { to: "/stock-review", title: "个股复盘", detail: "涨停 / 炸板 / 跌停池与全市场 >5% / <-5% 异动，默认分时图与日K / 分钟K" },
    { to: "/stock-linkage", title: "分时联动", detail: "涨停/炸板/跌停池分钟收益相关、领先滞后、同步异动与跷跷板 AI 解读" },
    { to: "/daily-review", title: "每日复盘", detail: "盘面表现、资金、连板与涨停分档" },
    { to: "/review-notes", title: "复盘笔记", detail: "卡片流记录复盘，按标签检索，可引用股票与交易记录，一键生成分享图" },
    { to: "/lhb/daily", title: "龙虎榜", detail: "每日榜单、席位列表、席位详情与关注提醒" },
  ] },
  { title: "交易日志", detail: "自己的股票、账号与每一笔单子", features: [
    { to: "/watchlist", title: "自选", detail: "自选总览、实时行情与 K 线" },
    { to: "/portfolio", title: "持仓", detail: "投资账号、持仓台账、交割单导入与收益" },
    { to: "/journal", title: "交易记录", detail: "按情绪环境、板位、打法分组看自己的胜率，在险资金、纪律与模式卡" },
  ] },
  { title: "新闻热榜", detail: "快讯与跨平台公开关注度", features: [
    { to: "/news-flash", title: "新闻快讯", detail: "东财 7x24 快讯，按交易时段自适应刷新，可收藏与筛选" },
    { to: "/hot-rank", title: "平台热榜", detail: "东财 / 股吧人气榜 + 同花顺热榜，综合热度聚合" },
  ] },
  { title: "产业研究", detail: "板块、资讯、工具与资料库", features: [
    { to: "/sectors", title: "板块研究", detail: "20 个板块，配好让 AI 一步步梳理的提示词" },
    { to: "/intel", title: "资讯雷达", detail: "聚合新闻、公告与事件线索" },
    { to: "/signals", title: "产业信号", detail: "跟踪上下游的变化线索" },
    { to: "/research", title: "个股深挖", detail: "K 线、财报、事件回看，六阶段研究" },
    { to: "/debate", title: "多空辩论", detail: "同一份数据正反立论，寻找盲点（A 股）" },
    { to: "/backtest", title: "回测", detail: "验证历史表现与策略假设" },
    { to: "/candidates", title: "候选池", detail: "按你设的条件逐只核对，不排名" },
    { to: "/my-reports", title: "我的研报", detail: "导入、查阅和分析研究资料" },
    { to: "/notes", title: "研究记录", detail: "沉淀观点、问题与研究笔记" },
  ] },
  { title: "事件日历", detail: "宏观、公司与自己的日程", features: [
    { to: "/calendar", title: "事件日历", detail: "月历视图，选中日期看事件时间轴（按北京时间）" },
  ] },
  { title: "提醒", detail: "定时任务与推送", features: [
    { to: "/inbox", title: "提醒", detail: "盘前提醒、收盘摘要、自选变化与推送" },
  ] },
] as const;
