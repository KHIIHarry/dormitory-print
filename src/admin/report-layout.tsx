import { useState, type ReactNode } from "react";
import { Navigate } from "react-router-dom";
import { Button, Field, PageHeading } from "../components/ui";
import { useIdentity } from "../growth/identity";
import { ADMIN } from "../lib/api";
import { useShanghaiToday } from "../lib/use-shanghai-today";
import { adminNavAllowed } from "./resources";
import "./reports.css";

const reportRoot = `${ADMIN}/reports`;
const sections = [`${reportRoot}/business`, `${reportRoot}/payroll`];

export function ReportIndex() {
  const { staff } = useIdentity();
  const target = sections.find((path) =>
    adminNavAllowed(path, staff?.capabilities ?? []),
  );
  return <Navigate to={target ?? `${ADMIN}/account`} replace />;
}

export function ReportLayout({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="admin-reports">
      <PageHeading title={title} description={description} action={action} />
      {children}
    </div>
  );
}

type ReportRange = "month" | "year" | "all";
export function useReportPeriod() {
  const today = useShanghaiToday();
  const currentYear = today.slice(0, 4);
  const currentMonth = Number(today.slice(5, 7));
  const [range, setRange] = useState<ReportRange>("month");
  const [year, setYear] = useState(currentYear);
  const [monthNumber, setMonthNumber] = useState(currentMonth);

  const maxMonth = year === currentYear ? currentMonth : 12;
  const month = `${year}-${String(Math.min(monthNumber, maxMonth)).padStart(2, "0")}`;
  const selectMonth = (period: string) => {
    setYear(period.slice(0, 4));
    setMonthNumber(Number(period.slice(5, 7)));
    setRange("month");
  };
  const query = new URLSearchParams({ year });
  if (range === "month") query.set("month", month);
  if (range === "all") query.set("range", "all");
  return {
    range,
    setRange,
    year,
    setYear,
    month,
    today,
    currentYear,
    maxMonth,
    selectMonth,
    query,
  };
}

export function ReportFilters({
  period,
  onChange,
  cumulative = false,
  children,
}: {
  period: ReturnType<typeof useReportPeriod>;
  onChange?: () => void;
  cumulative?: boolean;
  children?: ReactNode;
}) {
  const {
    range,
    setRange,
    year,
    setYear,
    currentYear,
    month,
    maxMonth,
    selectMonth,
  } = period;
  return (
    <div className="report-filters">
      <Field label="统计周期">
        <select
          value={range}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (
              value === "month" ||
              value === "year" ||
              (cumulative && value === "all")
            ) {
              setRange(value);
              onChange?.();
            }
          }}
        >
          <option value="month">月度</option>
          <option value="year">年度</option>
          {cumulative && <option value="all">累计</option>}
        </select>
      </Field>
      {range !== "all" && (
        <Field label="年份">
          <select
            value={year}
            onChange={(event) => {
              setYear(event.currentTarget.value);
              onChange?.();
            }}
          >
            {Array.from(
              { length: Math.max(1, Number(currentYear) - 1899) },
              (_, index) => {
                const option = Number(currentYear) - index;
                return (
                  <option key={option} value={option}>
                    {option} 年
                  </option>
                );
              },
            )}
          </select>
        </Field>
      )}
      {range === "month" && (
        <div className="report-filter-month">
          <Field label="月份">
            <select
              value={month}
              onChange={(event) => {
                selectMonth(event.currentTarget.value);
                onChange?.();
              }}
            >
              {Array.from({ length: maxMonth }, (_, index) => {
                const option = index + 1;
                const value = `${year}-${String(option).padStart(2, "0")}`;
                return (
                  <option key={value} value={value}>
                    {option} 月
                  </option>
                );
              })}
            </select>
          </Field>
        </div>
      )}
      {children}
    </div>
  );
}

const currency = new Intl.NumberFormat("zh-CN", {
  style: "currency",
  currency: "CNY",
});
const numeral = new Intl.NumberFormat("zh-CN");
export const reportYuan = (value: number) => currency.format(value);
export const reportMoney = (cents: number) => reportYuan(cents / 100);
export const reportNumber = (count: number) => numeral.format(count);
export function shortPeriod(period: string) {
  const [year, month, day] = period.split("-");
  return day
    ? `${Number(day)} 日`
    : month
      ? `${Number(month)} 月`
      : `${year} 年`;
}
export function fullPeriod(period: string): string {
  if (period.length === 4) return shortPeriod(period);
  if (period.length === 7)
    return `${period.slice(0, 4)} 年 ${shortPeriod(period)}`;
  return `${fullPeriod(period.slice(0, 7))} ${shortPeriod(period)}`;
}

export function ReportStats({
  items,
}: {
  items: readonly {
    label: string;
    value: string;
    note?: string;
    negative?: boolean;
  }[];
}) {
  return (
    <dl className="report-stats">
      {items.map(({ label, value, note, negative }) => (
        <div className="panel report-stat" key={label}>
          <dt>{label}</dt>
          <dd className={negative ? "report-negative" : undefined}>{value}</dd>
          {note && <small>{note}</small>}
        </div>
      ))}
    </dl>
  );
}

export function ReportPagination({
  page,
  perPage,
  total,
  onChange,
}: {
  page: number;
  perPage: number;
  total: number;
  onChange: (next: number) => void;
}) {
  if (total <= perPage) return null;
  return (
    <div className="report-pages">
      <span aria-live="polite">
        第 {(page - 1) * perPage + 1}–{Math.min(page * perPage, total)} 条，共{" "}
        {total} 条
      </span>
      <div>
        <Button
          type="button"
          variant="secondary"
          disabled={page <= 1}
          onClick={() => onChange(page - 1)}
        >
          上一页
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={page * perPage >= total}
          onClick={() => onChange(page + 1)}
        >
          下一页
        </Button>
      </div>
    </div>
  );
}
