import { useEffect, useId, useRef, useState } from "react";
import * as echarts from "echarts/core";
import { LineChart, BarChart, HeatmapChart, CandlestickChart } from "echarts/charts";
import {
  GridComponent, TooltipComponent, LegendComponent, MarkLineComponent,
  VisualMapContinuousComponent, DataZoomInsideComponent, DataZoomSliderComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";

import { chartAriaLabel, summarizeChartOption } from "./chartA11y";

// 按需注册：全量 echarts 约 1MB，这里只打包用到的折线 / 柱状 / 热力图 / K 线与基础组件。
// 热力图要配连续型 visualMap；长序列（回测净值、K 线）要配缩放条。
echarts.use([
  LineChart, BarChart, HeatmapChart, CandlestickChart, GridComponent, TooltipComponent, LegendComponent, MarkLineComponent,
  VisualMapContinuousComponent, DataZoomInsideComponent, DataZoomSliderComponent, CanvasRenderer,
]);

export interface ChartDataTable {
  /** 表格标题（caption）与展开按钮的文字说明 */
  caption: string;
  headers: string[];
  rows: Array<Array<string | number | null | undefined>>;
}

export type EChartInstance = ReturnType<typeof echarts.init>;

interface Props {
  option: echarts.EChartsCoreOption;
  height?: number;
  /** 屏幕阅读器用中文图名；不给就从 option 标题 / 系列名提取 */
  ariaLabel?: string;
  /** 屏幕阅读器用补充摘要；不给就按 option 生成「类型 + 系列 + 点数」摘要 */
  description?: string;
  /** 可选：可展开的数据表，给读屏用户一条不依赖 canvas 的等价数据路径 */
  dataTable?: ChartDataTable;
  /** 图表实例就绪 / 销毁时回调（用于缩放按钮、监听 dataZoom 等受控交互） */
  onReady?: (chart: EChartInstance | null) => void;
}

const cellText = (v: string | number | null | undefined) => (v === null || v === undefined || v === "" ? "—" : String(v));

// 轻量 ECharts 容器：初始化 / 跟随窗口 resize / 卸载时 dispose。
// 主题策略：容器本身不感知亮暗色。调用方要么在 option 里用两种模式都可读的颜色，
// 要么像回测图表那样读 CSS 颜色令牌、主题切换时重算 option。
// 可访问性：canvas 对读屏不可见，容器提供 role=img + 中文 aria-label + 描述，
// 需要精确数值的图表由调用方传 dataTable 展开成语义化 <table>。
export function EChart({ option, height = 300, ariaLabel, description, dataTable, onReady }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const [failed, setFailed] = useState(false);
  const descId = useId();
  const label = chartAriaLabel(option, ariaLabel);
  const summary = description?.trim() || summarizeChartOption(option);

  useEffect(() => {
    if (!ref.current) return;
    const chart = echarts.init(ref.current);
    inst.current = chart;
    onReadyRef.current?.(chart);
    // ResizeObserver 而非 window.resize：侧栏收起/展开改变容器宽度时
    // 并不触发窗口 resize 事件，只监听 window 会让图表保持旧尺寸被裁切
    const ro = new ResizeObserver(() => inst.current?.resize());
    ro.observe(ref.current);
    return () => {
      ro.disconnect();
      onReadyRef.current?.(null);
      inst.current?.dispose();
      inst.current = null;
    };
  }, []);

  useEffect(() => {
    // notMerge=true：整份替换，避免旧 series 残留（刷新后型号增减时）
    // 配置有误时 ECharts 会同步抛错；在 effect 里不接住会让 React 卸掉整页，只剩一片空白
    try {
      inst.current?.setOption(option, true);
      setFailed(false);
    } catch (e) {
      console.error("图表渲染失败", e);
      setFailed(true);
    }
  }, [option]);

  return (
    <div>
      <div className="relative" style={{ height }}>
        <div ref={ref} role="img" aria-label={label} aria-describedby={descId} style={{ height }} />
        <p id={descId} className="sr-only">{summary}</p>
        {failed && <p className="absolute inset-0 grid place-items-center text-xs text-muted-foreground">这张图没有画出来，数据见报告正文</p>}
      </div>
      {dataTable && (
        <details className="mt-1 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">查看数据表：{dataTable.caption}</summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <caption className="sr-only">{dataTable.caption}</caption>
              <thead>
                <tr className="border-b border-border/60">
                  {dataTable.headers.map((h, i) => <th key={i} scope="col" className="px-2 py-1 font-medium">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {dataTable.rows.map((row, i) => (
                  <tr key={i} className="border-b border-border/30">
                    {row.map((cell, j) => <td key={j} className="px-2 py-1 font-mono">{cellText(cell)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  );
}
