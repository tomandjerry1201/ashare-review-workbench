type UnknownRecord = Record<string, unknown>;

const SERIES_TYPE_LABEL: Record<string, string> = {
  line: "折线图",
  bar: "柱状图",
  candlestick: "K 线图",
  heatmap: "热力图",
  pie: "饼图",
  scatter: "散点图",
  effectScatter: "散点图",
  radar: "雷达图",
  boxplot: "箱线图",
};

const isRecord = (v: unknown): v is UnknownRecord => !!v && typeof v === "object" && !Array.isArray(v);
const toArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

function titleText(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (isRecord(v) && typeof v.text === "string") return v.text.trim();
  return "";
}

/** 从 option.title 里提取标题文字（不可变，不返回原始 JSON） */
export function chartTitle(option: unknown): string {
  if (!isRecord(option)) return "";
  return toArray(option.title).map(titleText).filter(Boolean).join(" ");
}

function seriesList(option: unknown): UnknownRecord[] {
  if (!isRecord(option)) return [];
  return toArray(option.series).filter(isRecord);
}

function seriesNames(series: UnknownRecord[]): string[] {
  return [...new Set(series.map((s) => (typeof s.name === "string" ? s.name.trim() : "")).filter(Boolean))];
}

function seriesTypes(series: UnknownRecord[]): string[] {
  return [...new Set(series.map((s) => (typeof s.type === "string" ? SERIES_TYPE_LABEL[s.type] ?? "" : "")).filter(Boolean))];
}

function dataPointCount(series: UnknownRecord[]): number {
  let max = 0;
  for (const s of series) if (Array.isArray(s.data)) max = Math.max(max, s.data.length);
  return max;
}

/** 给图表生成 aria-label：优先调用方传入的中文标签，其次 option 标题 / 系列名 */
export function chartAriaLabel(option: unknown, explicit?: string): string {
  const given = explicit?.trim();
  if (given) return given;
  const title = chartTitle(option);
  if (title) return title;
  const names = seriesNames(seriesList(option));
  if (names.length) return `${names.join("、")}图表`;
  return "数据图表";
}

/** 面向屏幕阅读器的文字摘要：图表类型、系列名称与点数；不输出 JSON 或坐标原始值 */
export function summarizeChartOption(option: unknown): string {
  if (!isRecord(option)) return "数据图表。";
  const series = seriesList(option);
  const title = chartTitle(option);
  const types = seriesTypes(series);
  const names = seriesNames(series);
  const points = dataPointCount(series);
  const parts: string[] = [];
  if (title) parts.push(title);
  if (types.length) parts.push(`类型：${types.join("、")}`);
  if (names.length) parts.push(`系列：${names.join("、")}`);
  if (points > 0) parts.push(`共 ${points} 个数据点`);
  return parts.length ? `${parts.join("；")}。` : "数据图表。";
}
