import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import {
  ReportDonut,
  ReportHeatmap,
  ReportTrend,
} from "../src/admin/report-charts";

function trend(values: readonly (number | null)[]) {
  return renderToStaticMarkup(
    createElement(ReportTrend, {
      title: "现金结余",
      format: (value) => `¥${value.toFixed(2)}`,
      series: [{ label: "结余" }],
      rows: values.map((value, index) => ({
        key: `2026-12-0${index + 1}`,
        label: `${index + 1}日`,
        title: `2026年12月${index + 1}日`,
        values: [value],
      })),
    }),
  );
}

it("breaks a line at an unknown observation while plotting known zero", () => {
  const html = trend([-2, 0, null, 3]);
  const line = html.match(/<path d="([^"]+)"/);

  expect(line?.[1].match(/M/g)).toHaveLength(2);
  expect(line?.[1].match(/L/g)).toHaveLength(1);
  expect(html).toContain('opacity="0.5"');
  expect(html).toContain("2026年12月4日");
  expect(html).toContain("¥3.00");
});

it("distinguishes an unavailable selected value from zero", () => {
  expect(trend([null])).toContain("暂无数据");
  expect(trend([null])).not.toContain("¥0.00");
  expect(trend([0])).toContain("¥0.00");
});

it("shows a zero total and a zero share when the composition is all zero", () => {
  const html = renderToStaticMarkup(
    createElement(ReportDonut, {
      title: "订单状态构成",
      entries: [{ label: "已完成", value: 0 }],
      format: (value) => `${value} 单`,
    }),
  );

  expect(html).toContain("合计 0 单");
  expect(html).toContain("0.0%");
  expect(html).not.toMatch(/NaN|Infinity/);
});

it("renders each nonempty partial share as its own selectable ring segment", () => {
  const html = renderToStaticMarkup(
    createElement(ReportDonut, {
      title: "订单状态构成",
      entries: [
        { label: "已完成", value: 1 },
        { label: "处理中", value: 2 },
      ],
      format: (value) => `${value} 单`,
    }),
  );

  expect(html.match(/<path\b/g)).toHaveLength(2);
  expect(html).toContain("33.3%");
  expect(html).toContain("66.7%");
});

it("labels every heatmap cell by weekday, time range and count", () => {
  const rows = Array.from({ length: 7 }, () => [0, 0, 0, 1]);
  const html = renderToStaticMarkup(createElement(ReportHeatmap, { rows }));

  expect(html.match(/<button/g)).toHaveLength(28);
  expect(html).toContain('aria-label="周一 00–08 时 · 0 单"');
  expect(html).toContain('aria-label="周日 18–24 时 · 1 单"');
});
