import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { RefreshCw } from "lucide-react";
import { Button, Empty, Field, Notice, Panel } from "../components/ui";
import { useGrowthResource } from "../growth/client";
import { ADMIN } from "../lib/api";
import type { components } from "../lib/api-schema";
import { wageKindLabel } from "../v1/payroll-api";
import { AccessState, ResourceState, useAdminAccess } from "./growth/common";
import {
  fullPeriod,
  ReportFilters,
  ReportLayout,
  reportMoney,
  ReportPagination,
  ReportStats,
  reportYuan,
  shortPeriod,
  useReportPeriod,
} from "./report-layout";
import { ReportTrend } from "./report-charts";

type PayrollReport = components["schemas"]["PayrollReport"];
type ReportEmployee = components["schemas"]["ReportEmployee"];
type DetailMode = "entries" | "payments";
const localDate = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function payrollTrendRows(report: PayrollReport, today: string) {
  let periods = report.rows.map((row) => row.period);
  if (report.month && periods.length) {
    const [year, month] = report.month.split("-").map(Number);
    const days = today.startsWith(report.month)
      ? Math.max(
          Number(today.slice(-2)),
          ...periods.map((date) => Number(date.slice(-2))),
        )
      : new Date(Date.UTC(year + 400, month, 0)).getUTCDate();
    periods = Array.from(
      { length: days },
      (_, index) => `${report.month}-${String(index + 1).padStart(2, "0")}`,
    );
  } else if (report.range === "period" && periods.length) {
    const monthCount =
      report.year === Number(today.slice(0, 4))
        ? Math.max(
            Number(today.slice(5, 7)),
            ...periods.map((date) => Number(date.slice(-2))),
          )
        : 12;
    periods = Array.from(
      { length: monthCount },
      (_, index) =>
        `${String(report.year).padStart(4, "0")}-${String(index + 1).padStart(2, "0")}`,
    );
  }
  const lookup = new Map(report.rows.map((row) => [row.period, row]));
  return periods.map((period) => {
    const row = lookup.get(period);
    return {
      key: period,
      label: shortPeriod(period),
      title: fullPeriod(period),
      values: [(row?.dueCents ?? 0) / 100, (row?.paidCents ?? 0) / 100],
    };
  });
}

function StaffWageTable({
  staff,
  onSelect,
}: {
  staff: PayrollReport["staff"];
  onSelect: (id: string) => void;
}) {
  if (!staff.length) return null;
  return (
    <Panel title="员工工资汇总">
      <p className="report-caption">
        点姓名查看工资明细。累计已发覆盖全部工资归属期。
      </p>
      <div className="report-table-wrap">
        <table className="report-table" aria-label="员工工资汇总">
          <thead>
            <tr>
              <th scope="col">员工</th>
              <th scope="col">应发</th>
              <th scope="col">已发</th>
              <th scope="col">未发</th>
              <th scope="col">累计已发</th>
            </tr>
          </thead>
          <tbody>
            {staff.map((row) => (
              <tr key={row.id}>
                <th scope="row">
                  <button
                    type="button"
                    className="report-table-action"
                    onClick={() => onSelect(row.id)}
                  >
                    {row.name}
                  </button>
                </th>
                <td>{reportMoney(row.dueCents)}</td>
                <td>{reportMoney(row.paidCents)}</td>
                <td
                  className={
                    row.unpaidCents < 0 ? "report-negative" : undefined
                  }
                >
                  {reportMoney(row.unpaidCents)}
                </td>
                <td>{reportMoney(row.lifetimePaidCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function WageDetailTable({
  detail,
  mode,
}: {
  detail: PayrollReport["detail"];
  mode: DetailMode;
}) {
  const isPayments = mode === "payments";
  if (!detail.items.length)
    return (
      <Empty
        title={isPayments ? "暂无发放记录" : "暂无计薪明细"}
        text="该员工在所选工资归属期没有相关记录。"
      />
    );
  return (
    <div className="report-table-wrap">
      <table
        className="report-table"
        aria-label={isPayments ? "发放记录" : "计薪明细"}
      >
        <thead>
          <tr>
            <th scope="col">{isPayments ? "发放日期" : "入账日期"}</th>
            <th scope="col">{isPayments ? "工资归属月" : "来源"}</th>
            <th scope="col">金额</th>
            {!isPayments && <th scope="col">状态</th>}
          </tr>
        </thead>
        <tbody>
          {detail.items.map((row) => (
            <tr key={row.id}>
              <th scope="row">{localDate.format(new Date(row.occurredAt))}</th>
              <td className="report-wage-description">
                {isPayments ? row.period : wageKindLabel(row.kind)}
              </td>
              <td
                className={row.amountCents < 0 ? "report-negative" : undefined}
              >
                {row.kind === "NEEDS_CONFIGURATION"
                  ? "—"
                  : reportMoney(row.amountCents)}
              </td>
              {!isPayments && (
                <td>
                  {row.kind === "NEEDS_CONFIGURATION"
                    ? "待配置"
                    : row.settledAt
                      ? "已发"
                      : "未发"}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PayrollReportPage() {
  const access = useAdminAccess("payroll.manage");
  const period = useReportPeriod();
  const [employee, setEmployee] = useState("");
  const [mode, setMode] = useState<DetailMode>("entries");
  const [page, setPage] = useState(1);
  const afterSelect = useRef(false);
  const detailHeading = useRef<HTMLDivElement>(null);
  const catalog = useGrowthResource<ReportEmployee[]>(
    access.allowed ? "/admin/payroll/staff" : null,
  );
  const query = period.query;
  if (employee) {
    query.set("staffId", employee);
    query.set("detail", mode);
    query.set("page", String(page));
  }
  const result = useGrowthResource<PayrollReport>(
    access.allowed ? `/admin/reports/payroll?${query}` : null,
  );
  const report = result.data;
  useEffect(() => {
    if (!report || !afterSelect.current) return;
    afterSelect.current = false;
    detailHeading.current?.focus();
  }, [report]);

  if (!access.allowed) return <AccessState access={access} />;
  const selectedEmployee = (catalog.data ?? report?.employees)?.find(
    ({ id }) => id === employee,
  );
  const select = (id: string, focusDetails = false) => {
    if (id === employee && focusDetails) {
      detailHeading.current?.focus();
      return;
    }
    afterSelect.current = focusDetails;
    setEmployee(id);
    setPage(1);
  };
  const label =
    period.range === "month"
      ? fullPeriod(period.month)
      : period.range === "year"
        ? `${period.year} 年`
        : "累计";
  return (
    <ReportLayout
      title="员工工资分析"
      description="按工资归属期查看应发、已发和未发明细。"
      action={
        <Button
          variant="secondary"
          disabled={result.loading || result.refreshing}
          onClick={() => {
            void Promise.all([catalog.reload(), result.reload()]);
          }}
        >
          <RefreshCw size={16} />
          刷新
        </Button>
      }
    >
      <ReportFilters period={period} cumulative onChange={() => setPage(1)}>
        <div className="report-filter-employee">
          <Field label="员工">
            <select
              value={employee}
              onChange={(event) => select(event.currentTarget.value)}
            >
              <option value="">全部员工</option>
              {(catalog.data ?? report?.employees ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </ReportFilters>
      <ResourceState {...result} variant="stats" />
      {report && (
        <div className="report-content">
          <ReportStats
            items={[
              {
                label: "应发工资",
                value: reportMoney(report.totals.dueCents),
                note: "计入补贴和调整",
                negative: report.totals.dueCents < 0,
              },
              {
                label: "已发工资",
                value: reportMoney(report.totals.paidCents),
                negative: report.totals.paidCents < 0,
              },
              {
                label: "未发工资",
                value: reportMoney(report.totals.unpaidCents),
                negative: report.totals.unpaidCents < 0,
              },
              {
                label: "累计已发",
                value: reportMoney(report.totals.lifetimePaidCents),
                note: "全部工资归属期",
              },
            ]}
          />
          {report.needsConfigurationCount > 0 && (
            <Notice type="warning">
              有 {report.needsConfigurationCount}{" "}
              条交付工资待配置，配置后才会计入金额。
            </Notice>
          )}
          <StaffWageTable
            staff={report.staff}
            onSelect={(id) => select(id, true)}
          />
          {report.rows.length ? (
            <ReportTrend
              title="工资趋势"
              description={
                label +
                (period.range === "month"
                  ? " · 按计薪入账日归集至工资所属月"
                  : period.range === "year"
                    ? " · 按工资归属月"
                    : " · 按工资归属年")
              }
              unit="元"
              format={reportYuan}
              series={[{ label: "应发工资" }, { label: "已发工资" }]}
              rows={payrollTrendRows(report, period.today)}
            />
          ) : (
            <Empty
              title="暂无可统计的工资"
              text="可调整筛选条件，或在工资账本查看待处理条目。"
            />
          )}
          {employee && (
            <div tabIndex={-1} ref={detailHeading} aria-label="个人工资明细">
              <Panel
                title={
                  selectedEmployee
                    ? `${selectedEmployee.name}的工资明细`
                    : "个人工资明细"
                }
              >
                <div
                  className="report-tabs"
                  aria-label="工资明细类型"
                  role="group"
                >
                  <button
                    type="button"
                    aria-pressed={mode === "entries"}
                    onClick={() => {
                      setMode("entries");
                      setPage(1);
                    }}
                  >
                    计薪明细
                  </button>
                  <button
                    type="button"
                    aria-pressed={mode === "payments"}
                    onClick={() => {
                      setMode("payments");
                      setPage(1);
                    }}
                  >
                    发放记录
                  </button>
                </div>
                {mode === "payments" && (
                  <p className="report-caption">
                    按工资归属期筛选，日期为实际发放日。跨期发放只显示所选期间的金额。
                  </p>
                )}
                <WageDetailTable detail={report.detail} mode={mode} />
                <ReportPagination
                  page={page}
                  perPage={report.detail.pageSize}
                  total={report.detail.total}
                  onChange={setPage}
                />
              </Panel>
            </div>
          )}
          <Link to={`${ADMIN}/payroll`} className="btn secondary report-link">
            查看工资账本
          </Link>
        </div>
      )}
    </ReportLayout>
  );
}
