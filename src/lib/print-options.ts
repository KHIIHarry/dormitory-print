import type { Config, Segment } from "./types";

export function printDefaults(
  prices: Config["prices"],
  pages: number,
  image = false,
): Pick<Segment, "colorMode" | "sides" | "flip"> {
  const color =
    (image && prices.colorSingle != null) || prices.bwSingle == null;
  const duplex =
    pages > 1 && (color ? prices.colorDuplex : prices.bwDuplex) != null;
  return {
    colorMode: color ? "COLOR" : "BW",
    sides: duplex ? "DUPLEX" : "SINGLE",
    flip: duplex ? "LONG_EDGE" : "NONE",
  };
}

export function closedMessage(config: Config) {
  if (config.serviceState === "PREPARING") return "服务筹备中";
  if (config.serviceState === "NO_SLOTS")
    return (
      "当前无可预约时段" +
      (config.nextDeliveryOpenAt
        ? "，下次开放时间为 " +
          new Date(config.nextDeliveryOpenAt).toLocaleString("zh-CN")
        : "")
    );
  return "暂时休息中，历史订单仍可查询";
}
