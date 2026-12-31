import { Navigate, useLocation } from "react-router-dom";

/**
 * 旧的「自选与持仓」地址：现在自选、持仓分别是「交易日志」下的独立页面。
 * `?tab=hold`（以及旧的 `&import=1` / `#import`）跳到持仓，其余跳到自选；原查询参数和锚点照带。
 */
export function MyStocks() {
  const { search, hash } = useLocation();
  const q = new URLSearchParams(search);
  const tab = q.get("tab");
  q.delete("tab");
  const to = tab === "hold" ? "/portfolio" : "/watchlist";
  const rest = q.toString();
  return <Navigate replace to={`${to}${rest ? `?${rest}` : ""}${hash}`} />;
}
