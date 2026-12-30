import "./dashboard.css";
import { useState } from "react";
import { orderBadgeStatus } from "../lib/print-state";
import { OrderPickupCode, adminPickupOf } from "./order-pickup-code";
import { formatDisplayTime } from "../lib/display-format";
import { useGrowthResource } from "../growth/client";
import {
  demoDashboardSummary,
  assertDashboardSummary,
  type DashboardSummary,
} from "../growth/dashboard";
import { DEMO, money } from "../lib/api";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  FileCheck2,
  Files,
  Package,
  Printer,
  Receipt,
  ShoppingBag,
  Truck,
  TriangleAlert,
} from "lucide-react";
import { ADMIN, useStore } from "../lib/store";
import {
  Badge,
  ErrorState,
  PageHeading,
  Panel,
  SectionLink,
  Stat,
} from "../components/ui";
import { ResourceSkeleton, RefreshStatus } from "../components/feedback";
export function Dashboard() {
  const { data, resources, refresh, today } = useStore();
  const [expandedDate, setExpandedDate] = useState<string | null>(null);
  const expanded = expandedDate === today;
  const todayBatches = data.batches.filter((batch) => batch.date === today);
  const previewLimit = 3;
  const summary = useGrowthResource<DashboardSummary>(
    DEMO ? null : "/admin/dashboard",
    10_000,
  );
  let stats: DashboardSummary | null = null;
  let summaryError = summary.error;
  if (DEMO || summary.data) {
    try {
      stats = assertDashboardSummary(
        DEMO
          ? demoDashboardSummary(
              data.orders,
              data.exceptions.filter((e) => e.status !== "RESOLVED").length,
            )
          : summary.data!,
      );
    } catch (e) {
      summaryError = (e as Error).message;
    }
  }
  const summaryFeedback = (variant: "stats" | "cards") =>
    !summaryError && summary.loading ? (
      <ResourceSkeleton variant={variant} />
    ) : (
      <ErrorState
        message={summaryError || "统计尚未就绪"}
        retry={summary.reload}
      />
    );
  const ready = (name: "batches" | "orders") =>
    DEMO || !resources[name] || resources[name]!.hasData;
  const resourceFeedback = (
    name: "batches" | "orders",
    variant: "cards" | "table",
  ) => {
    const resource = resources[name];
    if (DEMO || !resource) return null;
    if (!resource.hasData)
      return resource.error ? (
        <ErrorState message={resource.error} retry={refresh} />
      ) : (
        <ResourceSkeleton variant={variant} />
      );
    return (
      <RefreshStatus
        loading={resource.loading}
        error={resource.error || undefined}
        retry={refresh}
      />
    );
  };
  const queue = stats
    ? ([
        [
          "待确认收款",
          stats.pendingPaymentCount,
          Receipt,
          "orders?status=PENDING_CONFIRMATION",
        ],
        ["待打印任务", stats.pendingPrintTaskCount, Printer, "print"],
        ["待装订文件", stats.pendingBindingCount, Files, "binding"],
        ["待装袋订单", stats.pendingPackingCount, Package, "packing"],
        ["已装袋待配送", stats.readyForDeliveryCount, Truck, "batches"],
        ["配送异常", stats.deliveryExceptionCount, TriangleAlert, "exceptions"],
      ] as const)
    : [];
  return (
    <div className="admin-dashboard">
      {!DEMO && stats && (
        <RefreshStatus
          loading={summary.refreshing}
          error={summaryError || undefined}
          retry={summary.reload}
        />
      )}
      <PageHeading
        title="工作台"
        action={
          <time dateTime={today}>
            <CalendarDays size={16} />
            {today}
          </time>
        }
      />
      {stats ? (
        <div className="dashboard-summary">
          <Stat
            label="当前订单"
            value={stats.activeOrderCount}
            icon={<ShoppingBag size={21} />}
            href={`${ADMIN}/orders`}
          />
          <Stat
            label="待确认付款"
            value={stats.pendingPaymentCount}
            icon={<Receipt size={21} />}
            href={`${ADMIN}/orders?status=PENDING_CONFIRMATION`}
          />
          <Stat
            label="原单已确认实收"
            value={money(stats.cashReceivedCents)}
            icon={<FileCheck2 size={21} />}
            href={`${ADMIN}/orders`}
          />
          <Stat
            label="当前已送达"
            value={stats.deliveredCount}
            icon={<CheckCircle2 size={21} />}
            href={`${ADMIN}/orders?status=DELIVERED`}
          />
        </div>
      ) : (
        summaryFeedback("stats")
      )}
      <div className="dashboard-grid">
        <Panel title="待办工作">
          {stats ? (
            <div className="queue-grid">
              {queue.map(([label, count, Icon, path]) => (
                <Link
                  key={label}
                  to={`${ADMIN}/${path}`}
                  className="queue-item"
                >
                  <span className="queue-icon">
                    <Icon size={21} />
                  </span>
                  <b>{label}</b>
                  <strong>{count}</strong>
                  <ArrowRight size={16} />
                </Link>
              ))}
            </div>
          ) : (
            summaryFeedback("cards")
          )}
        </Panel>
        <Panel
          className="today-plan"
          title="今日配送"
          action={<SectionLink to={`${ADMIN}/batches`}>全部批次</SectionLink>}
        >
          {resourceFeedback("batches", "cards")}
          {ready("batches") && (
            <>
              {!todayBatches.length && (
                <p className="dashboard-empty">今天暂无配送批次</p>
              )}
              {todayBatches
                .slice(0, expanded ? undefined : previewLimit)
                .map((b) => (
                  <Link
                    className="mini-batch"
                    to={`${ADMIN}/batches/${b.id}`}
                    key={b.id}
                  >
                    <span className="batch-mini-icon">
                      <Truck size={21} />
                    </span>
                    <div>
                      <strong>
                        {b.name.startsWith(today + " ")
                          ? b.name.slice(today.length + 1)
                          : b.name}
                      </strong>
                      <small>
                        {b.time} · {b.orderIds.length} 单
                      </small>
                    </div>
                    <Badge status={b.status} />
                  </Link>
                ))}
              {todayBatches.length > previewLimit && (
                <button
                  className="batch-toggle"
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setExpandedDate(expanded ? null : today)}
                >
                  {expanded
                    ? "收起"
                    : `展开剩余 ${todayBatches.length - previewLimit} 个批次`}
                  <ChevronDown size={16} />
                </button>
              )}
            </>
          )}
        </Panel>
      </div>
      <Panel
        className="recent-orders"
        title="最近订单"
        action={<SectionLink to={`${ADMIN}/orders`}>查看全部订单</SectionLink>}
      >
        {resourceFeedback("orders", "table")}
        {ready("orders") &&
          (data.orders.length ? (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th className="order-pickup-heading">提取码 / 订单</th>
                    <th>同学</th>
                    <th>打印资料</th>
                    <th>目标楼栋</th>
                    <th>应付金额</th>
                    <th>状态</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {data.orders.slice(0, 5).map((o) => (
                    <tr key={o.id}>
                      <td>
                        <OrderPickupCode
                          pickup={adminPickupOf(o)}
                          href={`${ADMIN}/orders/${o.id}`}
                          subline={formatDisplayTime(o.createdAt)}
                        />
                      </td>
                      <td className="recent-customer">
                        {o.nickname}
                        <small>{o.phone}</small>
                      </td>
                      <td className="recent-file">
                        <span className="table-filename">
                          {o.files[0]?.name}
                        </span>
                        <small>
                          {o.files.length} 个文件 ·{" "}
                          {o.files.reduce((s, f) => s + f.segments.length, 0)}{" "}
                          个任务
                        </small>
                      </td>
                      <td className="recent-location">
                        {
                          data.buildings.find((b) => b.id === o.locationId)
                            ?.name
                        }
                      </td>
                      <td className="numeric">{money(o.totalCents)}</td>
                      <td className="recent-status">
                        <Badge status={orderBadgeStatus(o)} />
                      </td>
                      <td className="recent-link">
                        <Link
                          className="text-link"
                          to={`${ADMIN}/orders/${o.id}`}
                        >
                          查看
                          <ArrowUpRight size={14} />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="dashboard-empty">暂无订单</p>
          ))}
      </Panel>
      <Panel title="订单金额快照">
        {stats ? (
          <>
            <div className="financial-summary">
              <div>
                <span>商品原价</span>
                <strong>{money(stats.subtotalCents)}</strong>
              </div>
              <div>
                <span>优惠券让利</span>
                <strong>{money(stats.couponDiscountCents)}</strong>
              </div>
              <div>
                <span>满量让利</span>
                <strong>{money(stats.volumeDiscountCents)}</strong>
              </div>
              <div>
                <span>原打印单应付</span>
                <strong>{money(stats.payableCents)}</strong>
              </div>
              <div>
                <span>零元确认</span>
                <strong>{stats.zeroPayableCount} 单</strong>
              </div>
              <div>
                <span>退款</span>
                <strong>{money(stats.refundCents)}</strong>
              </div>
              <div>
                <span>员工优惠让利</span>
                <strong>{money(stats.staffDiscountCents)}</strong>
              </div>
              <div>
                <span>追加服务费用</span>
                <strong>{money(stats.supplementaryFeesCents)}</strong>
              </div>
              <div>
                <span>追加费用实收</span>
                <strong>{money(stats.supplementaryCashReceivedCents)}</strong>
              </div>
              <div>
                <span>追加费用退款</span>
                <strong>{money(stats.supplementaryRefundCents)}</strong>
              </div>
              <div>
                <span>追加费用待收</span>
                <strong>{money(stats.supplementaryOutstandingCents)}</strong>
              </div>
              <div>
                <span>未匹配收款</span>
                <strong>{money(stats.unmatchedReceiptCents)}</strong>
              </div>
              <div>
                <span>未匹配款已退</span>
                <strong>{money(stats.unmatchedReceiptRefundCents)}</strong>
              </div>
              <div>
                <span>人工调整</span>
                <strong>{money(stats.manualAdjustmentCents)}</strong>
              </div>
            </div>
            <p className="form-hint">
              仅统计未删除订单。
              {DEMO
                ? "开发演示仅统计本次会话的样例账目，未模拟退款或人工调整。"
                : ""}
            </p>
          </>
        ) : (
          summaryFeedback("cards")
        )}
      </Panel>
    </div>
  );
}
