import { useState } from "react";
import { Link } from "react-router-dom";
import {
  Banknote,
  ChartColumn,
  PackageCheck,
  Printer,
  RefreshCw,
} from "lucide-react";
import { Button, Empty, Field, Modal, Notice, Panel } from "../components/ui";
import { useGrowthResource } from "../growth/client";
import { ADMIN } from "../lib/api";
import type { components } from "../lib/api-schema";
import { AccessState, ResourceState, useAdminAccess } from "./growth/common";
import {
  fullPeriod,
  ReportFilters,
  ReportLayout,
  reportMoney,
  reportNumber,
  ReportPagination,
  ReportStats,
  reportYuan,
  shortPeriod,
  useReportPeriod,
} from "./report-layout";
import { ReportDonut, ReportHeatmap, ReportTrend } from "./report-charts";
import { parseInkCost, printMargin } from "./report-margins";

type BusinessReport = components["schemas"]["BusinessReport"];
type BusinessRow = components["schemas"]["BusinessRow"];
const tabs = [
  { key: "overview", label: "经营总览", icon: ChartColumn },
  { key: "cash", label: "收支分析", icon: Banknote },
  { key: "print", label: "打印分析", icon: Printer },
  { key: "orders", label: "订单与履约", icon: PackageCheck },
] as const;
type Tab = (typeof tabs)[number]["key"];
type CashMetric = "cash" | "balance" | "spending";

const expenseItems = [
  { label: "纸张采购", key: "paperCents", color: "#a85732" },
  { label: "墨水采购", key: "inkCents", color: "#3f715e" },
  { label: "已发工资", key: "paidWagesCents", color: "#546f89" },
  { label: "其他支出", key: "otherCents", color: "#78617d" },
] as const;

function net(row: BusinessRow) {
  return row.receivedCents - row.refundCents;
}
function spending(row: BusinessRow) {
  return row.paperCents + row.inkCents + row.paidWagesCents + row.otherCents;
}
function balance(row: BusinessRow) {
  return net(row) - spending(row);
}
function total(rows: BusinessRow[], measure: (row: BusinessRow) => number) {
  return rows.reduce((sum, row) => sum + measure(row), 0);
}

const periodRows = (
  rows: BusinessRow[],
  values: (row: BusinessRow) => readonly (number | null)[],
) =>
  rows.map((row) => ({
    key: row.period,
    label: shortPeriod(row.period),
    title: fullPeriod(row.period),
    values: values(row),
  }));

function CashTable({
  rows,
  monthly,
  inspect,
}: {
  rows: BusinessRow[];
  monthly: boolean;
  inspect: (period: string) => void;
}) {
  const [page, setPage] = useState(1);
  const size = 7;
  return (
    <Panel title={monthly ? "逐日明细" : "逐月明细"}>
      <div className="report-table-wrap">
        <table className="report-table">
          <thead>
            <tr>
              <th scope="col">{monthly ? "日期" : "月份"}</th>
              <th scope="col">净实收</th>
              <th scope="col">支出</th>
              <th scope="col">现金结余</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice((page - 1) * size, page * size).map((row) => (
              <tr key={row.period}>
                <th scope="row">
                  <button
                    className="report-table-action"
                    type="button"
                    onClick={() => inspect(row.period)}
                  >
                    {shortPeriod(row.period)}
                  </button>
                </th>
                <td>{reportMoney(net(row))}</td>
                <td>{reportMoney(spending(row))}</td>
                <td
                  className={balance(row) < 0 ? "report-negative" : undefined}
                >
                  {reportMoney(balance(row))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ReportPagination
        page={page}
        perPage={size}
        total={rows.length}
        onChange={setPage}
      />
    </Panel>
  );
}

function CashDetail({
  row,
  onClose,
}: {
  row: BusinessRow;
  onClose: () => void;
}) {
  const amounts = [
    ["已确认收款", row.receivedCents],
    ["退款", row.refundCents],
    ["净实收", net(row)],
    ...expenseItems.map(({ key, label }) => [label, row[key]] as const),
    ["现金结余", balance(row)],
  ] as const;
  return (
    <Modal title={`${fullPeriod(row.period)}收支`} onClose={onClose}>
      <dl className="report-breakdown">
        {amounts.map(([label, cents]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{reportMoney(cents)}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}

type InkCosts = { blackInk: string; colorInk: string };

function PrintReport({
  report,
  inkCosts,
  setInkCosts,
}: {
  report: BusinessReport;
  inkCosts: InkCosts;
  setInkCosts: (costs: InkCosts) => void;
}) {
  const { blackInk, colorInk } = inkCosts;
  const { rows, paperUnitCostCents } = report;
  const blackInkCents = parseInkCost(blackInk);
  const colorInkCents = parseInkCost(colorInk);
  const black = total(rows, (row) => row.bwFaces);
  const color = total(rows, (row) => row.colorFaces);
  const margins = new Map(
    rows.map((row) => [
      row.period,
      printMargin(row, paperUnitCostCents, blackInkCents, colorInkCents),
    ]),
  );
  const canTotal =
    rows.length > 0 && [...margins.values()].every((margin) => margin !== null);
  const marginTotal = canTotal
    ? total(rows, (row) => margins.get(row.period) ?? 0)
    : null;
  const missingRevenue = rows.some((row) => row.printRevenueCents === null);

  return (
    <>
      <ReportStats
        items={[
          { label: "打印面数", value: `${reportNumber(black + color)} 面` },
          {
            label: "用纸量",
            value: `${reportNumber(total(rows, (row) => row.sheets))} 张`,
          },
          {
            label: "补打面数",
            value: `${reportNumber(total(rows, (row) => row.reprintFaces))} 面`,
          },
          {
            label: "估算打印毛利",
            value:
              marginTotal === null ? "—" : reportMoney(Math.round(marginTotal)),
            negative: marginTotal !== null && marginTotal < 0,
          },
        ]}
      />
      <Panel title="直接成本估算">
        <p className="report-caption">
          纸张按已记录的采购均价估算，墨水单价按每面填写。用纸和打印面数包含补打。
        </p>
        <div className="report-cost-inputs">
          <Field
            label="黑白墨耗（元／面）"
            error={
              blackInk && blackInkCents === null
                ? "请输入非负金额，最多四位小数"
                : undefined
            }
          >
            <input
              type="text"
              inputMode="decimal"
              value={blackInk}
              onChange={(event) =>
                setInkCosts({
                  ...inkCosts,
                  blackInk: event.currentTarget.value,
                })
              }
              placeholder="例如 0.015"
            />
          </Field>
          <Field
            label="彩色墨耗（元／面）"
            error={
              colorInk && colorInkCents === null
                ? "请输入非负金额，最多四位小数"
                : undefined
            }
          >
            <input
              type="text"
              inputMode="decimal"
              value={colorInk}
              onChange={(event) =>
                setInkCosts({
                  ...inkCosts,
                  colorInk: event.currentTarget.value,
                })
              }
              placeholder="例如 0.120"
            />
          </Field>
        </div>
        <p className="report-caption">
          纸张参考均价{" "}
          {paperUnitCostCents === null
            ? "待录入采购数据"
            : `¥${(paperUnitCostCents / 100).toFixed(4)}／张`}
        </p>
        {missingRevenue && (
          <Notice type="warning">
            部分打印收入无法从历史订单、付款及退款记录准确归属，对应期间的毛利留空。
          </Notice>
        )}
        {!missingRevenue && marginTotal === null && black + color > 0 && (
          <Notice>补全对应的墨耗单价和纸张采购数据后可查看毛利。</Notice>
        )}
      </Panel>
      <div className="report-panel-grid">
        <ReportTrend
          title="估算打印毛利"
          description="打印净收入减去纸墨直接成本"
          unit="元"
          format={reportYuan}
          series={[{ label: "估算打印毛利", color: "#3f715e" }]}
          rows={periodRows(rows, (row) => {
            const margin = margins.get(row.period);
            return [margin == null ? null : Math.round(margin) / 100];
          })}
        />
        <ReportDonut
          title="黑白与彩色打印面数"
          format={(value) => `${reportNumber(value)} 面`}
          entries={[
            { label: "黑白", value: black },
            { label: "彩色", value: color },
          ]}
        />
      </div>
    </>
  );
}

export function BusinessReportPage() {
  const access = useAdminAccess("finance.manage");
  const period = useReportPeriod();
  const [tab, setTab] = useState<Tab>("overview");
  const [inkCosts, setInkCosts] = useState<InkCosts>({
    blackInk: "",
    colorInk: "",
  });
  const [overviewMetric, setOverviewMetric] = useState<CashMetric>("cash");
  const [cashMetric, setCashMetric] = useState<CashMetric>("cash");
  const [day, setDay] = useState<string | null>(null);
  const result = useGrowthResource<BusinessReport>(
    access.allowed ? `/admin/reports/business?${period.query}` : null,
  );
  if (!access.allowed) return <AccessState access={access} />;
  const report = result.data;
  const monthly = period.range === "month";
  const headingPeriod = monthly
    ? fullPeriod(period.month)
    : `${period.year} 年`;
  const drill = (key: string) => {
    if (monthly) setDay(key);
    else {
      period.selectMonth(key);
      setTab("cash");
    }
  };
  const cashTrend = (metric: CashMetric) => {
    if (!report) return null;
    const series =
      metric === "spending"
        ? expenseItems
        : metric === "balance"
          ? [{ label: "现金结余", color: "#3f715e" }]
          : [
              { label: "净实收", color: "#a85732" },
              { label: "已记支出", color: "#546f89" },
            ];
    return (
      <ReportTrend
        title={tab === "overview" ? "经营趋势" : "收支趋势"}
        description={headingPeriod + (monthly ? " · 按日" : " · 按月")}
        unit="元"
        format={reportYuan}
        series={series}
        stacked={metric === "spending"}
        rows={periodRows(report.rows, (row) =>
          metric === "spending"
            ? expenseItems.map(({ key }) => row[key] / 100)
            : metric === "balance"
              ? [balance(row) / 100]
              : [net(row) / 100, spending(row) / 100],
        )}
        onDrill={drill}
        drillLabel={monthly ? "查看单日收支" : "查看所选月份"}
      />
    );
  };

  const selected = monthly
    ? report?.rows.find((row) => row.period === day)
    : undefined;
  const rows = report?.rows ?? [];
  const paid = total(rows, net);
  const expense = total(rows, spending);
  const cashBalance = paid - expense;
  return (
    <ReportLayout
      title="经营分析"
      description="按上海时间查看经营收支、打印和订单履约。"
      action={
        <Button
          variant="secondary"
          onClick={() => void result.reload()}
          disabled={result.loading || result.refreshing}
        >
          <RefreshCw size={16} />
          刷新
        </Button>
      }
    >
      <div className="report-tabs" role="group" aria-label="经营分析页签">
        {tabs.map(({ key, label, icon: Icon }) => (
          <button
            type="button"
            key={key}
            aria-pressed={tab === key}
            onClick={() => setTab(key)}
          >
            <Icon size={16} aria-hidden="true" />
            {label}
          </button>
        ))}
      </div>
      <ReportFilters period={period} onChange={() => setDay(null)} />
      <ResourceState {...result} variant="stats" />
      {report && !rows.length && (
        <Empty title="该期间暂无记录" text="请选择有经营记录的月份或年份。" />
      )}
      {report && rows.length > 0 && (
        <div className="report-content">
          {(tab === "overview" || tab === "cash") &&
            report.legacyArchiveCount > 0 && (
              <Notice>部分历史归档无收付日期，仅计入累计现金结余。</Notice>
            )}
          {tab === "overview" && (
            <>
              <ReportStats
                items={[
                  { label: "净实收", value: reportMoney(paid) },
                  { label: "已记支出", value: reportMoney(expense) },
                  {
                    label: "现金结余",
                    value: reportMoney(cashBalance),
                    negative: cashBalance < 0,
                  },
                  {
                    label: "累计现金结余",
                    value: reportMoney(report.cumulativeBalanceCents),
                    note: "截至当前",
                    negative: report.cumulativeBalanceCents < 0,
                  },
                ]}
              />
              <div
                className="report-tabs"
                role="group"
                aria-label="经营趋势指标"
              >
                <button
                  type="button"
                  aria-pressed={overviewMetric === "cash"}
                  onClick={() => setOverviewMetric("cash")}
                >
                  收支对比
                </button>
                <button
                  type="button"
                  aria-pressed={overviewMetric === "balance"}
                  onClick={() => setOverviewMetric("balance")}
                >
                  现金结余
                </button>
              </div>
              {cashTrend(overviewMetric)}
            </>
          )}
          {tab === "cash" && (
            <>
              <ReportStats
                items={[
                  {
                    label: "已确认收款",
                    value: reportMoney(total(rows, (row) => row.receivedCents)),
                  },
                  {
                    label: "退款",
                    value: reportMoney(total(rows, (row) => row.refundCents)),
                  },
                  { label: "已记支出", value: reportMoney(expense) },
                  {
                    label: "现金结余",
                    value: reportMoney(cashBalance),
                    negative: cashBalance < 0,
                  },
                ]}
              />
              <div
                className="report-tabs"
                role="group"
                aria-label="收支趋势指标"
              >
                <button
                  type="button"
                  aria-pressed={cashMetric === "cash"}
                  onClick={() => setCashMetric("cash")}
                >
                  收支对比
                </button>
                <button
                  type="button"
                  aria-pressed={cashMetric === "spending"}
                  onClick={() => setCashMetric("spending")}
                >
                  支出构成趋势
                </button>
              </div>
              <div className="report-panel-grid">
                {cashTrend(cashMetric)}
                <ReportDonut
                  title="支出构成"
                  format={reportMoney}
                  entries={expenseItems.map(({ key, ...item }) => ({
                    ...item,
                    value: total(rows, (row) => row[key]),
                  }))}
                />
              </div>
              <CashTable
                key={report.month ?? report.year}
                rows={rows}
                monthly={monthly}
                inspect={drill}
              />
              <Link
                className="btn secondary report-link"
                to={`${ADMIN}/finance`}
              >
                查看耗材与收支账本
              </Link>
            </>
          )}
          {tab === "print" && (
            <PrintReport
              report={report}
              inkCosts={inkCosts}
              setInkCosts={setInkCosts}
            />
          )}
          {tab === "orders" && (
            <>
              <ReportStats
                items={[
                  {
                    label: "下单量",
                    value: `${reportNumber(total(rows, (row) => row.orders))} 单`,
                  },
                  {
                    label: "已完成",
                    value: `${reportNumber(total(rows, (row) => row.completedOrders))} 单`,
                  },
                  {
                    label: "处理中",
                    value: `${reportNumber(total(rows, (row) => row.processingOrders))} 单`,
                  },
                  {
                    label: "已取消",
                    value: `${reportNumber(total(rows, (row) => row.cancelledOrders))} 单`,
                  },
                ]}
              />
              <ReportTrend
                title="下单趋势"
                description={headingPeriod}
                unit="单"
                format={(value) => `${reportNumber(value)} 单`}
                series={[{ label: "下单量" }]}
                rows={periodRows(rows, (row) => [row.orders])}
              />
              <div className="report-panel-grid">
                <ReportDonut
                  title="订单状态构成"
                  format={(value) => `${reportNumber(value)} 单`}
                  entries={[
                    {
                      label: "已完成",
                      value: total(rows, (row) => row.completedOrders),
                    },
                    {
                      label: "处理中",
                      value: total(rows, (row) => row.processingOrders),
                    },
                    {
                      label: "已取消",
                      value: total(rows, (row) => row.cancelledOrders),
                    },
                  ]}
                />
                <ReportHeatmap rows={report.heatmap} />
              </div>
            </>
          )}
        </div>
      )}
      {selected && <CashDetail row={selected} onClose={() => setDay(null)} />}
    </ReportLayout>
  );
}
