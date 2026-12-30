/**
 * 列表分页的小工具（前端页码切片与页码窗口）。
 * 后端分页的视图（如新闻快讯）自己返回 page / page_count，这里只处理本机已取到的数组。
 */
export type PageItem = number | "ellipsis-l" | "ellipsis-r";

/** 页码窗口：总页数少时全列；多时保留首尾、当前页左右各一页，其余用省略号 */
export function pageWindow(page: number, pageCount: number): PageItem[] {
  const total = Math.max(1, Math.trunc(pageCount));
  const current = Math.min(Math.max(1, Math.trunc(page)), total);
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
  const items: PageItem[] = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(total - 1, current + 1);
  if (left > 2) items.push("ellipsis-l");
  for (let p = left; p <= right; p++) items.push(p);
  if (right < total - 1) items.push("ellipsis-r");
  items.push(total);
  return items;
}

/** 数组分页切片：页码越界自动夹到合法范围 */
export function paginate<T>(rows: readonly T[], page: number, pageSize: number) {
  const size = Math.max(1, Math.trunc(pageSize));
  const total = rows.length;
  const pageCount = Math.max(1, Math.ceil(total / size));
  const current = Math.min(Math.max(1, Math.trunc(page)), pageCount);
  return {
    rows: rows.slice((current - 1) * size, current * size),
    page: current,
    pageCount,
    pageSize: size,
    total,
  };
}
