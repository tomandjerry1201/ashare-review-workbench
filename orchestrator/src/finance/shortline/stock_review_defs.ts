/**
 * 个股复盘 · 分时联动的分段名单。
 * 单独成文件:台账种类(ledger_kinds.ts)要拿分段 id 做枚举,不该为此导入取数和调 AI 的代码(同 review_defs.ts)。
 */
export const LINKAGE_SECTIONS = [
  { id: "sync", label: "同步与跟随", desc: "正相关对、领先滞后、全池与行业/题材分组的同步异动" },
  { id: "seesaw", label: "跷跷板与背离", desc: "负相关对与同分钟 / ±1 分钟反向异动次数、示例时间点" },
  { id: "summary", label: "汇总与反证", desc: "最可靠的联动线索、反证与替代解释、数据缺口与下一交易日观察点" },
] as const;

export type LinkageSectionId = (typeof LINKAGE_SECTIONS)[number]["id"];
export const LINKAGE_SECTION_IDS: LinkageSectionId[] = LINKAGE_SECTIONS.map((s) => s.id);

export const STOCK_REVIEW_POOLS = ["zt", "zb", "dt"] as const;
export const STOCK_REVIEW_ALL_POOLS = ["zt", "zb", "dt", "all"] as const;
export const STOCK_REVIEW_FILTERS = ["all", "up", "down"] as const;
export type StockReviewPoolKind = (typeof STOCK_REVIEW_POOLS)[number];
export type StockReviewPool = (typeof STOCK_REVIEW_ALL_POOLS)[number];
export type StockReviewFilter = (typeof STOCK_REVIEW_FILTERS)[number];

/** 三池历史在本地历史库的起点:更早的日期三池是空集,不是「当天 0 家涨停」 */
export const POOL_HISTORY_START = "2024-01-02";
/** 全市场筛选阈值(严格大于 / 小于,正好 ±5.0 不纳入) */
export const ALL_MARKET_THRESHOLD = 5;
/** 默认每页条数与上限 */
export const STOCK_REVIEW_PAGE_SIZE = 50;
export const STOCK_REVIEW_PAGE_SIZE_MAX = 200;
