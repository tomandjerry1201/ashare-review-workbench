/**
 * 龙虎榜(LHB)视图登记:由 `../register_tasks.ts` 导入一次(提供 API 的入口才需要视图)。
 */
import { registerView } from "../../views.ts";
import {
  lhbDaily,
  lhbPair,
  lhbSeat,
  lhbSeatRelations,
  lhbSeatTrades,
  lhbSeats,
  lhbStock,
  lhbWatchAct,
  lhbWatchView,
} from "./views.ts";

registerView({ id: "lhb_daily", label: "龙虎榜每日榜单", run: lhbDaily });
registerView({ id: "lhb_stock", label: "龙虎榜个股明细", run: lhbStock });
registerView({ id: "lhb_seats", label: "龙虎榜席位列表", run: lhbSeats });
registerView({ id: "lhb_seat", label: "龙虎榜席位详情", run: lhbSeat });
registerView({ id: "lhb_seat_trades", label: "龙虎榜席位交易", run: lhbSeatTrades });
registerView({ id: "lhb_seat_relations", label: "龙虎榜席位联动", run: lhbSeatRelations });
registerView({ id: "lhb_pair", label: "龙虎榜席位对比", run: lhbPair });
registerView({ id: "lhb_watch", label: "龙虎榜关注席位", run: lhbWatchView, act: lhbWatchAct });
