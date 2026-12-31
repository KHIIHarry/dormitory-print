import { orderBadgeStatus } from "../lib/print-state";
import { orderPage, ordersPerPage, pageNumbers } from "../lib/order-pagination";
import { shanghaiToday } from "../lib/slot-date-range";
import { adminOrderRank } from "../lib/work-queue";
import { OrderFilesPanel } from "../components/order-files-panel";
import { PaperclipAmount } from "../components/paperclip";
import { AmountInput } from "../components/amount-input";
import { SearchSuggestions } from "../components/search-suggestions";
import { growthRequest } from "../growth/client";
import { formatDisplayTime } from "../lib/display-format";
import { deliveryWindowOf, slotBlockLabel } from "../v1/customer";
import { AdminSupplementaryPanel } from "../v1/supplementary";
import {
  assertQuote,
  settlementInput,
  settlementWithReceipt,
} from "../growth/pricing";
import { AdminOrderAccess } from "./order-access";
import { OrderFeeSnapshot } from "./order-fees";
import { OrderEmailPanel } from "./order-emails";
import { OrderCustomerIdentity, OrderPickupCode, adminPickupOf } from "./order-pickup-code";
import { useIdentity } from "../growth/identity";
import { useEffect, useState } from "react";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FileText,
  Filter,
  MapPin,
  MoreHorizontal,
  Plus,
  Receipt,
  RotateCcw,
  Search,
  Star,
  StickyNote,
  Truck,
} from "lucide-react";
import { ADMIN, DEMO, useStore } from "../lib/store";
import { money } from "../lib/api";
import {
  campusOfOrder,
  orderLocationSnapshot,
  selectableBuildingsForCampus,
} from "../lib/campus";
import { CampusFilter, CampusTag, orderCampusId } from "./campus-filter";
import {
  hasWageBlocker,
  trashBlockers,
  type TrashBlocker,
} from "../lib/trash-blockers";
import type { Order } from "../lib/types";
import type { AdminOrderView } from "../v1/admin-api";
import { OrderSlotChangeDialog } from "./order-slot-change";
import {
  Badge,
  Button,
  Empty,
  Field,
  FileRow,
  Modal,
  Notice,
  PageHeading,
  Panel,
} from "../components/ui";
import { ResourceSkeleton, RefreshStatus } from "../components/feedback";
import { ErrorState } from "../components/ui";
import { DeliveryProofPanel } from "../components/delivery-proof";
import "./order-fulfillment.css";

const completedOrders = ["DELIVERED", "PICKED_UP", "COMPLETED", "CANCELLED"];
const nonVoidableOrders = ["DELIVERING", ...completedOrders, "CLOSED", "REFUNDED"];

function OrderPagination({ total, page, pages, go }: {
  total: number;
  page: number;
  pages: number;
  go: (page: number) => void;
}) {
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const media = matchMedia("(max-width: 499px)");
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return (
    <nav className="pagination" aria-label="订单分页">
      <span>{total} 条订单 · 共 {pages} 页</span>
      <button type="button" disabled={page === 1} onClick={() => go(page - 1)} aria-label="上一页">
        <ChevronLeft size={18} />
      </button>
      <div className="order-page-numbers">
        {pageNumbers(page, pages, compact).map((n, i) =>
          typeof n === "number" ? (
            <button key={n} type="button" aria-current={n === page ? "page" : undefined}
              aria-label={`第 ${n} 页`} onClick={() => go(n)}>
              {n}
            </button>
          ) : <span key={`gap-${i}`} aria-hidden="true">{n}</span>
        )}
      </div>
      <button type="button" disabled={page === pages} onClick={() => go(page + 1)} aria-label="下一页">
        <ChevronRight size={18} />
      </button>
    </nav>
  );
}

export function AdminOrders() {
  const { data, resources, refresh } = useStore();
  const resource = resources.orders;
  const ready = !resource || resource.hasData;
  const [params, setParams] = useSearchParams();
  const [more, setMore] = useState(false);
  const q = params.get("q") || "";
  const status = params.get("status") || "";
  const method = params.get("fulfillmentMethod") || "";
  const campus = params.get("campus") || "";
  const building = params.get("building") || "";
  const patch = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === "campus") next.delete("building");
    next.delete("page");
    setParams(next);
  };
  const date = params.get("date");
  const slot = params.get("slot");
  const batch = params.get("batch");
  // Live results are already filtered, ranked and paged. Demo data is local.
  const serverTotal = resource?.total;
  const filtered = serverTotal != null ? data.orders : data.orders.filter(
    (o) =>
      (!date || shanghaiToday(new Date(o.createdAt)) === date) &&
      (!slot || o.slotId === slot) &&
      (!batch || o.batchId === batch) &&
      (!status || o.status === status) &&
      (!method || (o.fulfillmentMethod ?? "DELIVERY") === method) &&
      (!campus ||
        campusOfOrder(data.campuses, data.buildings, o)?.id === campus) &&
      (!building || o.locationId === building) &&
      `${o.pickupCode} ${o.nickname} ${o.phone} ${o.files.map((f) => f.name).join(" ")}`
        .toLowerCase()
        .includes(q.trim().toLowerCase()),
  ).sort((a, b) => adminOrderRank(a) - adminOrderRank(b));
  const total = serverTotal ?? filtered.length;
  const pages = Math.max(1, Math.ceil(total / ordersPerPage));
  const requested = orderPage(params);
  const page = Math.min(requested, pages);
  const rows = serverTotal != null ? filtered :
    filtered.slice((page - 1) * ordersPerPage, page * ordersPerPage);
  const pageParams = (target: number) => {
    const next = new URLSearchParams(params);
    if (target === 1) next.delete("page");
    else next.set("page", String(target));
    return next;
  };
  useEffect(() => {
    if (ready && requested > pages) {
      const next = new URLSearchParams(params);
      next.set("page", String(pages));
      setParams(next, { replace: true });
    }
  }, [ready, requested, pages, params, setParams]);
  return (
    <>
      <PageHeading
        title="订单管理"
        description="从付款确认到资料交付，查看每一份订单的完整进度。"
      />
      <Panel className="filter-panel">
        <div className="filter-row">
          <SearchSuggestions
            wrapperClassName="search-input grow"
            icon={<Search size={18} aria-hidden="true" />}
            aria-label="搜索订单"
            placeholder="搜索提取码、昵称、手机号或文件名"
            value={q}
            options={filtered.map((order) => ({
              value: order.pickupCode,
              detail: [order.nickname, order.files[0]?.name].filter(Boolean).join(" · "),
              keywords: `${order.phone} ${order.files.map((file) => file.name).join(" ")}`,
            }))}
            onValueChange={(value) => patch("q", value)}
          />
          <select
            aria-label="订单状态"
            className="order-status-filter"
            value={status}
            onChange={(e) => patch("status", e.target.value)}
          >
            <option value="">全部状态</option>
            {[
              ["PENDING_CONFIRMATION", "待确认"],
              ["PENDING_PRINT", "生产中"],
              ["READY_FOR_DELIVERY", "待配送"],
              ["DELIVERING", "配送中"],
              ["DELIVERED", "已送达"],
              ["READY_FOR_PICKUP", "待自取"],
              ["PICKED_UP", "已领取"],
              ["DELIVERY_EXCEPTION", "配送异常"],
              ["CANCELLED", "已撤销"],
            ].map(([v, l]) => (
              <option value={v} key={v}>
                {l}
              </option>
            ))}
          </select>
          <select
            aria-label="领取方式"
            value={method}
            onChange={(event) => patch("fulfillmentMethod", event.target.value)}
          >
            <option value="">全部领取方式</option>
            <option value="DELIVERY">配送</option>
            <option value="PICKUP">自取</option>
          </select>
          <CampusFilter
            campuses={data.campuses}
            value={campus}
            onChange={(value) => patch("campus", value)}
          />
          <select
            aria-label="楼栋筛选"
            value={building}
            onChange={(e) => patch("building", e.target.value)}
          >
            <option value="">全部楼栋</option>
            {data.buildings
              .filter((b) => !campus || b.campusId === campus)
              .map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
          </select>
          <Button variant="secondary" onClick={() => setMore(!more)}>
            <Filter size={16} />
            更多筛选
          </Button>
        </div>
        {more && (
          <div className="filter-extra">
            <Field label="下单日期">
              <input
                type="date"
                value={params.get("date") || ""}
                onChange={(e) => patch("date", e.target.value)}
              />
            </Field>
            <Field label="预约时段">
              <select
                value={params.get("slot") || ""}
                onChange={(e) => patch("slot", e.target.value)}
              >
                <option value="">全部时段</option>
                {data.slots.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.date} {s.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="配送批次">
              <select
                value={params.get("batch") || ""}
                onChange={(e) => patch("batch", e.target.value)}
              >
                <option value="">全部批次</option>
                {data.batches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </Field>
            <Button variant="text" onClick={() => setParams({})}>
              重置筛选
            </Button>
          </div>
        )}
      </Panel>
      <Panel>
        <div className="panel-heading">
          <h2>
            全部订单{" "}
            <span className="muted">{ready ? total : "—"}</span>
          </h2>
          <span className="muted">进行中的优先单置顶 · 其余按下单时间</span>
        </div>
        {ready && resource && (
          <RefreshStatus
            loading={resource.loading}
            error={resource.error || undefined}
            retry={refresh}
          />
        )}
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th className="order-pickup-heading">提取码 / 下单时间</th>
                <th>联系人</th>
                <th>打印文件</th>
                <th>领取方式</th>
                <th>金额</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {!ready && (
                <tr>
                  <td colSpan={7}>
                    {resource?.error ? (
                      <ErrorState message={resource.error} retry={refresh} />
                    ) : (
                      <ResourceSkeleton variant="table" />
                    )}
                  </td>
                </tr>
              )}
              {ready &&
                rows.map((o) => (
                    <tr key={o.id}>
                      <td>
                        <OrderPickupCode
                          pickup={adminPickupOf(o)}
                          href={`${ADMIN}/orders/${o.id}`}
                          subline={formatDisplayTime(o.createdAt)}
                          trailing={
                            <>
                              {o.priority && <Star size={12} className="order-priority-star" aria-hidden="true" />}
                              {o.customerNote?.trim() && (
                                <span className="order-note-tag">
                                  <StickyNote size={12} strokeWidth={1.7} aria-hidden="true" />
                                  有备注
                                </span>
                              )}
                            </>
                          }
                        />
                      </td>
                      <td>
                        {o.nickname}
                        <small>{o.phone}</small>
                      </td>
                      <td>
                        <span className="table-filename">
                          {o.files[0]?.name}
                        </span>
                        <small>
                          {o.files.length} 个文件 /{" "}
                          {o.files.reduce(
                            (sum, f) => sum + f.segments.length,
                            0,
                          )}{" "}
                          个任务
                        </small>
                      </td>
                      <td>
                        {o.fulfillmentMethod === "PICKUP" ? (
                          <><span className="badge purple">自取</span><small className="order-pickup-address">{o.pickupSnapshot?.address}</small></>
                        ) : (
                          <>
                            <span className="badge gray">配送</span>
                            <CampusTag campus={campusOfOrder(data.campuses, data.buildings, o)} />
                            <small>
                              {data.buildings.find((b) => b.id === o.locationId)?.name}{" "}
                              · {data.slots.find((s) => s.id === o.slotId)?.name}{" "}
                              {o.addressReview && "· 地址待复核"}
                            </small>
                          </>
                        )}
                      </td>
                      <td className="numeric">{money(o.totalCents)}</td>
                      <td className="order-stage">
                        <Badge status={orderBadgeStatus(o)} />
                      </td>
                      <td>
                        <Link
                          className="text-link"
                          to={`${ADMIN}/orders/${o.id}`}
                        >
                          {o.status === "PENDING_CONFIRMATION"
                            ? "核对收款"
                            : "查看详情"}
                          <ChevronRight size={14} />
                        </Link>
                      </td>
                    </tr>
                  ))}
            </tbody>
          </table>
        </div>
        {ready && !total && (
          <Empty title="没有符合条件的订单" text="调整筛选条件再试试。" />
        )}
        {ready && total > 0 && (
          <OrderPagination total={total} page={page} pages={pages} go={(target) => setParams(pageParams(target))} />
        )}
      </Panel>
    </>
  );
}
export function AdminOrderDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { data, act, updateOrder, toast, refresh, pendingActions, resources } =
    useStore();
  const [payment, setPayment] = useState(false);
  const [changingSlot, setChangingSlot] = useState(false);
  const [locationId, setLocationId] = useState<string | null>(null);
  const [reopening, setReopening] = useState(false);
  const [reopenIssue, setReopenIssue] = useState("");
  const [voiding, setVoiding] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteBlockers, setDeleteBlockers] = useState<TrashBlocker[]>([]);
  const [reason, setReason] = useState("");
  const [received, setReceived] = useState("");
  const [zeroConfirmed, setZeroConfirmed] = useState(false);
  const [paymentDifferenceAccepted, setPaymentDifferenceAccepted] =
    useState(false);
  const [receiptId, setReceiptId] = useState("");
  const [receiptNotice, setReceiptNotice] = useState("");
  const [recordedReceiptOrder, setRecordedReceiptOrder] = useState<
    string | null
  >(null);
  const { staff, generation } = useIdentity();
  const [note, setNote] = useState("");
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState(false);
  const order = data.orders.find((o) => o.id === id);
  if (!order)
    return (
      <Empty
        title="订单不存在或无权访问"
        action={<Link to={`${ADMIN}/orders`}>返回订单列表</Link>}
      />
    );
  const customerNote = order.customerNote?.trim();
  const receivedCents = order.settlement?.cashReceivedCents;
  const isPickup = order.fulfillmentMethod === "PICKUP";
  const hasActualCash = receivedCents != null;
  const orderForChange = order as Order & AdminOrderView;
  const assignment = orderForChange.arrangement?.assignment;
  const reviewAddressPath = assignment
    ? `/admin/assignments/${encodeURIComponent(assignment.id)}/address-review`
    : null;
  const canManageDelivery = staff?.capabilities?.some(
    (capability) => capability === "*" || capability === "delivery.manage",
  );
  const canChangeLocation =
    !isPickup &&
    canManageDelivery &&
    order.allowedActions?.includes("ORDER_CHANGE_LOCATION_PRE_DELIVERY");
  const campusId = orderCampusId(data.buildings, orderForChange);
  const campus = data.campuses.find((item) => item.id === campusId);
  const locationChoices = selectableBuildingsForCampus(
    data.buildings,
    campus?.selectionEnabled ? campusId : undefined,
  ).filter((building) => building.id !== order.locationId);
  const selectedLocation = locationChoices.find(
    (building) => building.id === locationId,
  );
  const currentLocationName =
    data.buildings.find((building) => building.id === order.locationId)?.name ||
    orderLocationSnapshot(order)?.name || "尚未设置";
  const savingLocation =
    !!pendingActions?.[`/admin/orders/${order.id}/location`];
  const canSeeOrderEmails = staff?.capabilities?.some((capability) =>
    ["*", "delivery.manage", "mail.manage"].includes(capability),
  );
  const canReopen =
    order.status === "CANCELLED" &&
    order.allowedActions?.includes("ADMIN_REOPEN_TIMED_OUT_ORDER");
  const { unpaid, current, previous, hasLegacyProposal } = deliveryWindowOf(
    order,
    data.slots.find((slot) => slot.id === order.slotId),
  );
  const canChangeSlot =
    !isPickup &&
    (unpaid ||
      (!!orderForChange.confirmedSlotId &&
        ![
          "DELIVERING",
          "DELIVERY_EXCEPTION",
          "DELIVERED",
          "CANCELLED",
        ].includes(order.status))) &&
    (staff?.capabilities?.includes("*") ||
      staff?.capabilities?.includes(
        unpaid ? "payment.manage" : "delivery.manage",
      ));
  const paymentBlockers = (order.blockers || []).filter(
    (blocker) => blocker.code !== "PAYMENT_MISMATCH",
  );
  let paymentDifference: number | null = null;
  try {
    paymentDifference =
      settlementInput(order.totalCents, received, true, true).receivedCents -
      order.totalCents;
  } catch {
    // A difference is shown only for a valid cash amount; submit explains invalid input.
  }
  const confirmingWaiver =
    order.totalCents > 0 && paymentDifference === -order.totalCents;
  const reopen = async () => {
    setBusy(true);
    setReopenIssue("");
    let reopened: Order | undefined;
    const ok = await act(
      `/admin/orders/${order.id}/reopen`,
      { expectedVersion: order.version, confirmed: true },
      (state) => ({
        ...state,
        orders: state.orders.map((item) =>
          reopened && item.id === reopened.id ? reopened : item,
        ),
      }),
      "POST",
      (result) => {
        reopened = result as Order;
      },
      (_error, message) => {
        setReopenIssue(message);
        return true;
      },
    );
    setBusy(false);
    if (ok) {
      setReopening(false);
      toast("订单已恢复为待确认");
    }
  };
  const confirm = async () => {
    let settlement: ReturnType<typeof settlementWithReceipt>;
    try {
      if (!order.quote) throw new Error("缺少完整报价快照，请刷新订单后核对");
      assertQuote(order.quote);
      if (
        order.quote.id !== order.currentQuoteId ||
        order.quote.totalCents !== order.totalCents
      )
        throw new Error("订单报价不一致，请重新加载");
      settlement = settlementWithReceipt(
        order.totalCents,
        received,
        zeroConfirmed,
        order.unmatchedReceipts || [],
        receiptId,
        recordedReceiptOrder === order.id,
        paymentDifferenceAccepted,
      );
      if (!order.currentQuoteId)
        throw new Error("缺少订单锁定报价，请刷新订单后核对");
      if (paymentBlockers.length)
        throw new Error("订单存在风控阻断，请先人工核对处理");
    } catch (e) {
      toast((e as Error).message, "error");
      return;
    }
    const settlementCopy = {
      CASH_MANUAL: { history: "线下付款已确认", toast: "收款已确认" },
      ZERO_PAYABLE: { history: "人工零元结算已确认", toast: "零元结算已确认" },
      WAIVED_MANUAL: { history: "免单已确认", toast: "免单已确认" },
    }[settlement.settlementKind];
    setBusy(true);
    const ok = await act(
      `/admin/orders/${id}/confirm-payment`,
      {
        expectedVersion: order.version,
        contentRevision: order.contentRevision,
        quoteId: order.currentQuoteId,
        ...settlement,
        note,
      },
      (s) => ({
        ...s,
        orders: s.orders.map((o) =>
          o.id === id
            ? {
                ...o,
                status: "PENDING_PRINT",
                settlement: {
                  settlementKind: settlement.settlementKind,
                  cashReceivedCents: settlement.receivedCents,
                  discountCents: o.quote?.discountCents ?? 0,
                  confirmedAt: new Date().toISOString(),
                  confirmedBy: staff?.id || "admin",
                  payableCents: o.totalCents,
                  paymentDifferenceCents:
                    settlement.receivedCents - o.totalCents,
                  paymentDifferenceAccepted:
                    !!settlement.paymentDifferenceAccepted,
                  note,
                },
                version: o.version + 1,
                history: [
                  {
                    title: settlementCopy.history,
                    time: new Date().toLocaleString("zh-CN"),
                    description:
                      settlement.settlementKind === "ZERO_PAYABLE"
                        ? "优惠后应付0元，经人工确认进入生产"
                        : `实收 ${money(settlement.receivedCents)}`,
                  },
                  ...o.history,
                ],
              }
            : o,
        ),
      }),
      "POST",
      undefined,
      (error, message) => {
        const { code, details } = error as {
          code?: string;
          details?: { receiptId?: string };
        };
        if (details?.receiptId) {
          setRecordedReceiptOrder(order.id);
          setReceiptNotice(
            code === "ORDER_CLOSED_CASH_REVIEW"
              ? message
              : "款项已登记为待核对实收。处理上方提示后，请选择原记录完成结算，无需再次付款。",
          );
          void refresh();
        }
      },
    );
    setBusy(false);
    if (ok) {
      setPayment(false);
      toast(`${settlementCopy.toast}，订单进入待打印`);
    }
  };
  return (
    <>
      <Link className="back-link" to={`${ADMIN}/orders`}>
        <ArrowLeft size={16} />
        返回订单列表
      </Link>
      <PageHeading
        className={hasActualCash ? "order-detail-heading" : undefined}
        title={`订单 ${order.pickupCode}`}
        description={`下单 ${formatDisplayTime(order.createdAt)}`}
        action={
          <>
            {hasActualCash && (
              <dl className="order-detail-cash">
                <dt>实际收款</dt>
                <dd>{money(receivedCents)}</dd>
              </dl>
            )}
            <div className="button-row order-detail-actions">
              <Button
                variant="secondary"
                onClick={() => {
                  setNote(order.note);
                  setInternal(true);
                }}
              >
                内部备注
              </Button>
              {(staff?.capabilities?.includes("*") ||
                staff?.capabilities?.includes("orders.manage")) && (
                <Button
                  variant="secondary"
                  aria-pressed={!!order.priority}
                  onClick={() =>
                    updateOrder(order.id, { priority: !order.priority }, "priority")
                  }
                >
                  <Star
                    size={16}
                    className={order.priority ? "order-priority-star" : undefined}
                    aria-hidden="true"
                  />
                  {order.priority ? "取消优先" : "设为优先"}
                </Button>
              )}
              {canReopen && (
                <Button
                  onClick={() => {
                    setReopenIssue("");
                    setReopening(true);
                  }}
                >
                  <RotateCcw size={16} aria-hidden="true" />
                  恢复订单
                </Button>
              )}
              {order.status === "PENDING_PRINT" && order.packingStatus === "READY" &&
                !order.refundLocked && staff?.capabilities?.some(
                  (capability) => capability === "*" || capability === "production.manage",
                ) && (
                  <Link className="btn" to={`${ADMIN}/packing?order=${encodeURIComponent(order.id)}`}>
                    去装袋 <ArrowRight size={16} />
                  </Link>
                )}
              {!isPickup && order.status === "DELIVERING" && (
                <Link
                  className="btn secondary"
                  to={`/courier/orders/${order.id}/proof`}
                >
                  <Truck size={16} />
                  处理配送交付
                </Link>
              )}
              {order.status === "PENDING_CONFIRMATION" &&
                (staff?.capabilities?.includes("*") ||
                  staff?.capabilities?.includes("payment.manage")) && (
                  <Button
                    disabled={!!paymentBlockers.length || !order.currentQuoteId}
                    onClick={() => {
                      setZeroConfirmed(false);
                      setPaymentDifferenceAccepted(false);
                      setNote("");
                      setReceived("");
                      setReceiptId("");
                      setReceiptNotice("");
                      setPayment(true);
                    }}
                  >
                    <Receipt size={17} />
                    {order.totalCents === 0 ? "确认零元结算" : "确认线下收款"}
                  </Button>
                )}
            </div>
          </>
        }
      />
      <OrderCustomerIdentity order={order} />
      {customerNote && (
        <section className="order-customer-note" aria-labelledby="customer-note-heading">
          <h2 id="customer-note-heading">
            <StickyNote size={18} strokeWidth={1.7} aria-hidden="true" />
            客户备注
          </h2>
          <p>{customerNote}</p>
        </section>
      )}
      <div className="admin-detail-banner">
        {isPickup && <span className="badge purple">自取</span>}
        <Badge status={orderBadgeStatus(order)} />
        {order.files.some((f) => f.printStatus !== "CANCELLED") && (
          <span>
            打印 {order.files.filter((f) => f.printStatus === "COMPLETED").length}
            /{order.files.filter((f) => f.printStatus !== "CANCELLED").length}
          </span>
        )}
        {order.packingStatus === "PACKED" && <span>已装袋</span>}
        {order.note && <b>内部备注：{order.note}</b>}
      </div>
      {!!order.blockers?.length && (
        <Notice type="warning">
          {order.blockers.map((b) => b.message).join("；")}
          {paymentBlockers.length
            ? "。当前保留锁定金额，解除阻断前不能结算或生产。"
            : "。请在核对收款中复用原实收记录，确认差额后完成结算。"}
        </Notice>
      )}
      <div className="detail-grid">
        <div>
          <OrderFilesPanel
            key={order.id}
            title="打印文件与任务"
            files={order.files}
            action={
              <Link className="text-link" to={`${ADMIN}/print?order=${encodeURIComponent(order.id)}`}>
                去打印中心
                <ArrowRight size={15} />
              </Link>
            }
          >
            {order.files.map((f) => f.printStatus === "CANCELLED" ? (
              <div className="admin-file" key={f.id}>
                <FileRow file={f} details={<small>已取消打印 · 不交付</small>} />
              </div>
            ) : (
              <div className="admin-file" key={f.id}>
                <FileRow file={f} action={<Badge status={f.printStatus} />} />
                {f.segments.map((s, i) => (
                  <div className="task-line" key={s.id}>
                    <span className="task-number">{i + 1}</span>
                    <div>
                      <b>
                        第 {s.range} 页 ·{" "}
                        {s.colorMode === "BW" ? "黑白" : "彩色"} ·{" "}
                        {s.sides === "DUPLEX" ? "双面" : "单面"} · {s.copies} 份
                      </b>
                      <small>
                        A4 /{" "}
                        {s.flip === "LONG_EDGE"
                          ? "长边翻转"
                          : s.flip === "SHORT_EDGE"
                            ? "短边翻转"
                            : "无翻转"}
                      </small>
                    </div>
                    <Link
                      className="text-link"
                      to={DEMO
                        ? `${ADMIN}/print/${f.id}?segment=${s.id}`
                        : `${ADMIN}/print/${encodeURIComponent(s.id)}`}
                    >
                      查看任务
                      <ChevronRight size={14} />
                    </Link>
                  </div>
                ))}
                <div className="task-binding">
                  装订：
                  {f.bindingType === "PAPERCLIP" ? (
                    <PaperclipAmount count={f.paperclipCount} />
                  ) : f.bindingType === "NONE" ? (
                    "无需装订"
                  ) : f.bindingType === "CORNER" ? (
                    "左上角单钉"
                  ) : (
                    "左侧双钉"
                  )}{" "}
                  ·{" "}
                  {f.bindingStatus === "COMPLETED"
                    ? "已完成"
                    : f.bindingType === "NONE"
                      ? "散页整理"
                      : "待生产完成"}
                </div>
              </div>
            ))}
          </OrderFilesPanel>
          {!isPickup && <DeliveryProofPanel
            key={`${order.id}:${generation}:${order.proof?.deliveredAt || ""}`}
            proof={order.proof}
            delivered={order.status === "DELIVERED"}
          />}
          <Panel title="订单动态与操作记录">
            <div className="history-list">
              {order.history.map((h, i) => (
                <div key={i}>
                  <i />
                  <div>
                    <strong>{h.title}</strong>
                    <span>{formatDisplayTime(h.time)}</span>
                    <p>{h.description}</p>
                  </div>
                </div>
              ))}
            </div>
          </Panel>
          <Panel title="受控操作">
            <Notice>
              纠错操作必须记录原因并重新检查生产依赖，不能直接改订单状态。
            </Notice>
            <div className="button-row">
              <Link className="btn secondary" to={`${ADMIN}/exceptions`}>
                记录生产问题
              </Link>
              <Button variant="secondary" disabled title="D-01 未批准">
                付款后替换内容 · 未批准
              </Button>
              <Button
                variant="secondary"
                disabled={nonVoidableOrders.includes(order.status)}
                title={
                  nonVoidableOrders.includes(order.status)
                    ? "订单已开始交付或已经结束，不能再作废"
                    : "生产、交付、收款一旦开始就不能作废，只能走交付或售后"
                }
                onClick={() => {
                  setReason("");
                  setVoiding(true);
                }}
              >
                作废订单
              </Button>
              <Button
                variant="danger"
                disabled={!completedOrders.includes(order.status)}
                title={
                  completedOrders.includes(order.status)
                    ? "删除后进入回收站，24 小时内可恢复"
                    : "仅已结束的订单可删除；履约未结束不能通过删除中断"
                }
                onClick={() => {
                  setReason("");
                  setDeleteBlockers([]);
                  setDeleting(true);
                }}
              >
                删除订单
              </Button>
            </div>
          </Panel>
        </div>
        <aside className="order-detail-sidebar">
          <div className="order-detail-column">
            <Panel title={isPickup ? "联系与自取" : "联系与配送"}>
              <dl className="detail-dl vertical">
                <div>
                  <dt>微信昵称</dt>
                  <dd>{order.nickname}</dd>
                </div>
                <div>
                  <dt>手机号</dt>
                  <dd>
                    <a href={`tel:${order.phone}`}>{order.phone}</a>
                  </dd>
                </div>
                {isPickup ? (
                  <>
                    <div><dt>自取地址</dt><dd className="order-pickup-address">{order.pickupSnapshot?.address || "尚未记录"}</dd></div>
                    {order.pickupSnapshot?.hours && <div><dt>领取时间</dt><dd>{order.pickupSnapshot.hours}</dd></div>}
                    {order.pickupSnapshot?.photoUrl && <div><dt>现场照片</dt><dd><img className="order-pickup-photo" src={order.pickupSnapshot.photoUrl} alt="自取现场照片" /></dd></div>}
                  </>
                ) : <>
                <div>
                  <dt>目标楼栋</dt>
                  <dd>
                    <CampusTag campus={campus} />
                    <div>{currentLocationName}</div>
                  </dd>
                </div>
                <div>
                  <dt>{unpaid ? "申请时段" : "当前配送时段"}</dt>
                  <dd>{slotBlockLabel(current) || "待安排"}</dd>
                </div>
                {previous && (
                  <div>
                    <dt>原确认时段</dt>
                    <dd>{slotBlockLabel(previous)}</dd>
                  </div>
                )}
                <div>
                  <dt>最新批次</dt>
                  <dd>
                    {(order as any).arrangement?.batch?.name ||
                      data.batches.find((b) => b.id === order.batchId)?.name ||
                      "尚未安排"}
                  </dd>
                </div>
                </>}
              </dl>
              {!isPickup && hasLegacyProposal && <Notice>有一条旧改期建议待处理。</Notice>}
              {(canChangeLocation || canChangeSlot) && (
                <div className="button-row order-detail-actions">
                  {canChangeLocation && (
                    <Button
                      variant="secondary"
                      onClick={() => setLocationId("")}
                    >
                      修改配送楼栋
                    </Button>
                  )}
                  {canChangeSlot && (
                    <Button
                      variant="secondary"
                      onClick={() => setChangingSlot(true)}
                    >
                      调整配送时段
                    </Button>
                  )}
                </div>
              )}
              {locationId !== null && (
                <Modal
                  className="delivery-building-dialog"
                  title="修改配送楼栋"
                  onClose={() => !savingLocation && setLocationId(null)}
                >
                  <Field label="选择同校区的新楼栋">
                    <select
                      value={selectedLocation?.id ?? ""}
                      disabled={
                        savingLocation || !canChangeLocation || !locationChoices.length
                      }
                      onChange={(event) => setLocationId(event.target.value)}
                    >
                      <option value="">请选择楼栋</option>
                      {locationChoices.map((building) => (
                        <option key={building.id} value={building.id}>
                          {building.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                  {!canChangeLocation ? (
                    <Notice type="warning">当前订单已无法修改配送楼栋。</Notice>
                  ) : resources?.buildings?.error ? (
                    <Notice type="error">楼栋加载失败。{resources.buildings.error}</Notice>
                  ) : !locationChoices.length ? (
                    <Notice>
                      {resources?.buildings?.loading
                        ? "正在加载配送楼栋。"
                        : "同校区暂无其他可选楼栋。"}
                    </Notice>
                  ) : null}
                  <Button
                    busy={savingLocation}
                    disabled={!canChangeLocation || !selectedLocation}
                    onClick={async () => {
                      if (!selectedLocation || !canChangeLocation) return;
                      const saved = await updateOrder(
                        order.id,
                        {
                          locationId: selectedLocation.id,
                          locationSnapshot: {
                            id: selectedLocation.id,
                            name: selectedLocation.name,
                            campusId: selectedLocation.campusId,
                            campusName: campus?.name,
                          },
                        },
                        "location",
                      );
                      if (saved) {
                        setLocationId(null);
                        toast("配送楼栋已更新");
                      }
                    }}
                  >
                    保存楼栋
                  </Button>
                </Modal>
              )}
              {changingSlot && canChangeSlot && (
                <OrderSlotChangeDialog
                  order={orderForChange}
                  slots={data.slots}
                  campusId={campusId}
                  onClose={() => setChangingSlot(false)}
                  onSaved={() => {
                    setChangingSlot(false);
                    toast("配送时段已更新");
                    void refresh();
                  }}
                />
              )}
              {!isPickup && order.addressReview && (
                <>
                  <Notice type="warning">这笔订单的地址仍待核对。请核实目标楼栋后再开始配送。</Notice>
                  {canManageDelivery && reviewAddressPath && assignment && (
                    <Button
                      busy={pendingActions?.[reviewAddressPath]}
                      busyLabel="正在确认复核"
                      onClick={async () => {
                        if (await act(reviewAddressPath, {
                          expectedVersion: assignment.version,
                          decision: "APPROVED",
                          reason: "已核对订单配送地址",
                        }, (state) => ({
                          ...state,
                          orders: state.orders.map((item) =>
                            item.id === order.id ? { ...item, addressReview: false } : item,
                          ),
                        }))) toast("配送地址已复核");
                      }}
                    >
                      确认配送地址已复核
                    </Button>
                  )}
                  {canManageDelivery && !reviewAddressPath && (
                    <Button variant="secondary" onClick={() => void refresh()}>
                      刷新配送执行
                    </Button>
                  )}
                </>
              )}
            </Panel>
            <AdminOrderAccess order={order} />
          </div>
          <div className="order-detail-column">
            <AdminSupplementaryPanel orderId={order.id} />
            {canSeeOrderEmails && (
              <OrderEmailPanel
                key={order.id}
                emails={order.emails}
                notices={order.deliveryNotices ?? []}
                canRetry={!isPickup || order.status === "READY_FOR_PICKUP"}
                canRetryWithoutEmail={!!(order.accountOwned || order.checkoutAccountId)}
                onRetry={async (notice, reason) => {
                  await growthRequest(
                    `/admin/delivery-notices/${encodeURIComponent(notice.id)}/retry`,
                    {
                      method: "POST",
                      body: { expectedVersion: notice.version, reason },
                    },
                  );
                  await refresh();
                  toast("通知已重新检查，发送状态以最新记录为准");
                }}
              />
            )}
            <OrderFeeSnapshot key={order.id} order={order} />
          </div>
        </aside>
      </div>
      {payment && (
        <Modal
          title={`核对收款 · ${order.pickupCode}`}
          onClose={() => setPayment(false)}
        >
          <Notice>
            {order.totalCents === 0
              ? "本单优惠后应付0元，无需转账。请人工核对优惠快照并确认零元结算。"
              : confirmingWaiver
                ? "免单后保留原应收，实收记为 0 元。"
                : "请在微信中核对实际收款。此操作不会发起任何线上支付。"}
          </Notice>
          <dl className="detail-dl">
            <div>
              <dt>微信昵称</dt>
              <dd>{order.nickname}</dd>
            </div>
            <div>
              <dt>应收金额</dt>
              <dd className="amount">{money(order.totalCents)}</dd>
            </div>
          </dl>
          {receiptNotice && <Notice>{receiptNotice}</Notice>}
          {!!order.unmatchedReceipts?.length && (
            <Field label="复用待核对实收（必选，不再登记新款）">
              <select
                value={receiptId}
                onChange={(event) => {
                  setReceiptId(event.target.value);
                  setPaymentDifferenceAccepted(false);
                  const receipt = order.unmatchedReceipts?.find(
                    (item) => item.id === event.target.value,
                  );
                  setReceived(
                    receipt
                      ? (
                          (receipt.refundableCents ??
                            receipt.amountCents -
                              (receipt.refundedCents || 0)) / 100
                        ).toFixed(2)
                      : "",
                  );
                }}
              >
                <option value="">请选择实收记录</option>
                {order.unmatchedReceipts?.map((receipt) => (
                  <option key={receipt.id} value={receipt.id}>
                    {formatDisplayTime(receipt.createdAt)} · 净额{" "}
                    {money(
                      receipt.refundableCents ??
                        receipt.amountCents - (receipt.refundedCents || 0),
                    )}{" "}
                    · {receipt.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="实际收到金额（元）" hint="仅支持数字，最多两位小数。">
            <AmountInput
              value={received}
              onValueChange={(value) => {
                setReceived(value);
                setPaymentDifferenceAccepted(false);
              }}
            />
          </Field>
          {paymentDifference !== null && paymentDifference !== 0 && (
            <>
              <p role="status">
                差额：
                <span
                  className={paymentDifference > 0 ? "green-text" : "red-text"}
                >
                  {paymentDifference > 0 ? "+" : "-"}
                  {money(Math.abs(paymentDifference))}
                </span>
              </p>
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={paymentDifferenceAccepted}
                  onChange={(event) =>
                    setPaymentDifferenceAccepted(event.target.checked)
                  }
                />
                <span>{confirmingWaiver ? "确认免单并结算" : "接受差额并结算"}</span>
              </label>
            </>
          )}
          {order.totalCents === 0 && (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={zeroConfirmed}
                onChange={(e) => setZeroConfirmed(e.target.checked)}
              />
              <span>
                我已核对本单应付为0，确认按零元结算进入打印；这不属于实付首单。
              </span>
            </label>
          )}
          <Field label="收款备注（选填）">
            <textarea value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          <Button
            className="full"
            busy={busy}
            disabled={
              busy ||
              (paymentDifference !== null &&
                paymentDifference !== 0 &&
                !paymentDifferenceAccepted)
            }
            onClick={confirm}
          >
            {busy
              ? "正在确认…"
              : order.totalCents === 0
                ? "已核对，确认零元结算"
                : confirmingWaiver
                  ? "已核对，确认免单"
                  : "已核对，确认实际收款"}
          </Button>
        </Modal>
      )}
      {reopening && canReopen && (
        <Modal
          title={`恢复超时订单 · ${order.pickupCode}`}
          onClose={() => {
            if (!busy) setReopening(false);
          }}
        >
          <Notice>订单将恢复为待确认，待确认期限从现在重新计算。</Notice>
          {order.unmatchedReceipts?.length ? (
            <p>已有待核对实收，确认收款时请选择原记录。</p>
          ) : (
            <p>{isPickup ? "恢复后请核对实际收款。" : "恢复后请核对实际收款和配送时段。"}</p>
          )}
          {reopenIssue && <Notice type="error" reveal>{reopenIssue}</Notice>}
          <div className="button-row order-reopen-actions">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => setReopening(false)}
            >
              取消
            </Button>
            <Button busy={busy} disabled={busy} onClick={reopen}>
              {busy ? "正在恢复…" : "确认恢复"}
            </Button>
          </div>
        </Modal>
      )}
      {voiding && (
        <Modal
          title={`作废订单 · ${order.pickupCode}`}
          onClose={() => setVoiding(false)}
        >
          <Notice>
            作废只关闭尚未交付的订单，不删除数据。已收款、已开始生产或已开始配送的订单必须走交付或售后，不能作废。
          </Notice>
          <Field label="作废原因（必填，写入审计记录）">
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="例如：客户重复下单，本人已知悉"
            />
          </Field>
          <Button
            busy={busy}
            disabled={busy || !reason.trim()}
            onClick={async () => {
              setBusy(true);
              const ok = await act(
                `/admin/orders/${order.id}/void`,
                { expectedVersion: order.version, reason: reason.trim() },
                (s) => ({
                  ...s,
                  orders: s.orders.map((o) =>
                    o.id === order.id
                      ? {
                          ...o,
                          status: "CANCELLED",
                          version: o.version + 1,
                          history: [
                            {
                              title: "订单已作废",
                              time: new Date().toLocaleString("zh-CN"),
                              description: reason.trim(),
                            },
                            ...o.history,
                          ],
                        }
                      : o,
                  ),
                }),
              );
              setBusy(false);
              if (ok) {
                setVoiding(false);
                toast("订单已作废");
              }
            }}
          >
            确认作废
          </Button>
        </Modal>
      )}
      {deleting && (
        <Modal
          title={`删除订单 · ${order.pickupCode}`}
          onClose={() => {
            setDeleting(false);
            setDeleteBlockers([]);
          }}
        >
          <Notice>
            订单将移入回收站，24
            小时内可恢复；超过保留期会被永久清理。删除前必须确保履约、售后、退款和工资全部结清。
          </Notice>
          {!!order.blockers?.length && (
            <Notice>{order.blockers.map((b) => b.message).join("；")}</Notice>
          )}
          {!!deleteBlockers.length && (
            <Notice type="error">
              <div>
                删除被以下未结业务拦下：
                {deleteBlockers.map((blocker) => blocker.label).join("；")}
              </div>
              {hasWageBlocker(deleteBlockers) && (
                <div>
                  请先到{" "}
                  <Link className="text-link" to={`${ADMIN}/payroll`}>
                    工资结算
                  </Link>{" "}
                  为这单的配送工资记录发放（若仍待配置，先补录策略），再回来删除。
                </div>
              )}
            </Notice>
          )}
          <Field label="删除原因（必填，写入审计记录）">
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="例如：测试订单，已完成清理核对"
            />
          </Field>
          <Button
            variant="danger"
            busy={busy}
            disabled={busy || !reason.trim()}
            onClick={async () => {
              setBusy(true);
              const ok = await act(
                "/admin/trash",
                {
                  targetType: "ORDER",
                  targetId: order.id,
                  expectedVersion: order.version,
                  reason: reason.trim(),
                },
                (s) => ({
                  ...s,
                  orders: s.orders.filter((o) => o.id !== order.id),
                }),
                "POST",
                undefined,
                (e) => setDeleteBlockers(trashBlockers(e)),
              );
              setBusy(false);
              if (ok) {
                setDeleting(false);
                toast("订单已移入回收站，24 小时内可恢复");
                navigate(`${ADMIN}/orders`);
              }
            }}
          >
            确认删除
          </Button>
        </Modal>
      )}
      {internal && (
        <Modal title="内部备注" onClose={() => setInternal(false)}>
          <Field label="仅员工可见">
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：资料请按原页序整理"
            />
          </Field>
          <Button
            onClick={async () => {
              if (await updateOrder(order.id, { note }, "note")) {
                setInternal(false);
                toast("备注已保存");
              }
            }}
          >
            保存备注
          </Button>
        </Modal>
      )}
    </>
  );
}
