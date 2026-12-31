import { orderBadgeStatus } from "../lib/print-state";
import { OrderFilesPanel } from "../components/order-files-panel";
import { PaperclipAmount } from "../components/paperclip";
import { SearchSuggestions } from "../components/search-suggestions";
import { formatDisplayTime } from "../lib/display-format";
import {
  orderLocationSnapshot,
  selectableBuildingsForCampus,
} from "../lib/campus";
import { CustomerSupplementaryPanel } from "../v1/supplementary";
import { useIdentity } from "../growth/identity";
import { canOrderAction, effectiveOrderAccess } from "../growth/order-security";
import {
  guestAccessPath,
  guestOrderLink,
  ownsAccountOrder,
  type CustomerGuestAccess,
} from "./guest-order-policy";
import { GuestOrderBoundary, useGuestOrderLink } from "./guest-order-access";
import { PickupLocationPanel } from "./pickup-location";
import { growthRequest } from "../growth/client";
import { DocPreview } from "../components/doc-preview";
import type { PrintFile } from "../lib/types";
import { useEffect, useRef, useState } from "react";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Download,
  FileText,
  MapPin,
  MessageCircle,
  PackageCheck,
  Plus,
  Printer,
  RefreshCw,
  Search,
} from "lucide-react";
import { DEMO, useStore } from "../lib/store";
import { money } from "../lib/api";
import {
  Badge,
  Button,
  CopyButton,
  Empty,
  ErrorState,
  Field,
  FileRow,
  LinkButton,
  Modal,
  Notice,
  PageHeading,
  Panel,
  PriceRows,
} from "../components/ui";
import { DeliveryProofGallery, proofPhotoSources } from "../components/delivery-proof";
import { RefreshStatus, ResourceSkeleton } from "../components/feedback";
import type { Order } from "../lib/types";
import {
  AfterSalesPanel,
  autoCloseNotice,
  deliveryWindowOf,
  slotBlockLabel,
  slotBlockParts,
  type SlotBrief,
} from "../v1/customer";
const statusFilters = [
  ["全部订单", ""],
  ["待确认", "PENDING_CONFIRMATION"],
  ["待打印", "PENDING_PRINT"],
  ["打印中", "PRINTING"],
  ["待配送", "READY_FOR_DELIVERY"],
  ["配送中", "DELIVERING"],
  ["已送达", "DELIVERED"],
  ["待自取", "READY_FOR_PICKUP"],
  ["已领取", "PICKED_UP"],
];
function filterStatus(order: Order) {
  const stage = orderBadgeStatus(order);
  return stage === "READY" || stage === "READY_FOR_BINDING" ? "PRINTING" : stage;
}
function orderClosureReason(order: Order) {
  return order.history.find(({ title }) =>
    [
      "订单已关闭",
      "订单已作废",
      "订单已撤销",
      "零元结算已取消",
      "管理员已登记线下退款",
    ].includes(title),
  )?.description;
}

function OrderContactCopy({
  order,
  guestLink,
}: {
  order: Order;
  guestLink?: string;
}) {
  const { data, resources, savedAccessLinks } = useStore();
  const { customer } = useIdentity();
  const accountOrder =
    order.accessKind === "OWNER" || ownsAccountOrder(order, customer);
  const config = resources.config;
  const orderLines = [
    `订单提取码：${order.pickupCode}`,
    `本次应付：${money(order.totalCents)}`,
    `微信昵称：${order.nickname.replace(/[\r\n\u2028\u2029]+/g, " ").trim()}`,
    order.totalCents === 0
      ? "请联系管理员确认零元结算，无需转账"
      : "请核对线下付款",
    "",
  ];
  const website =
    data.config.officialWebsiteUrl ||
    new URL("/u/", window.location.origin).href;
  const guestMessage = (link?: string) =>
    [
      ...orderLines,
      "游客订单",
      link ? `订单访问链接：${link}` : `网站访问链接：${website}`,
    ].join("\n");
  // CopyButton also uses text on failed preparation. Never fall back to an
  // unverified private link when the status request fails.
  const text = accountOrder
    ? [
        ...orderLines,
        "用户账号订单",
        "请登录账号查看订单详情",
        `网站访问链接：${website}`,
      ].join("\n")
    : guestMessage();
  const prepareGuestMessage = async () => {
    const path = guestAccessPath(order.id);
    if (guestLink) {
      const access = await growthRequest<CustomerGuestAccess>(path);
      const saved = savedAccessLinks[order.id];
      if (
        access.status !== "ACTIVE" ||
        !access.expiresAt ||
        !Number.isInteger(access.version) ||
        access.version < 1 ||
        !(Date.parse(access.expiresAt) > Date.parse(access.serverNow))
      )
        return text;
      if (
        saved?.url === guestLink &&
        (saved.version === undefined || saved.version === access.version)
      )
        return guestMessage(guestLink);
    }
    // A new tab may still own the checkout cookie but have no sessionStorage.
    // Only the original guest device may recover the current, unexpired link.
    if (order.accessKind !== "GUEST_OWNER" && !DEMO) return text;
    const current = await growthRequest<{
      orderId: string;
      accessToken: string;
    }>(`${path}/open`);
    if (current.orderId !== order.id || !current.accessToken) return text;
    return guestMessage(
      guestOrderLink(window.location.origin, order.id, current.accessToken),
    );
  };
  return (
    <CopyButton
      key={accountOrder ? "account" : guestLink ? "guest-link" : "guest"}
      text={text}
      prepareText={accountOrder ? undefined : prepareGuestMessage}
      label="复制联系文案"
      iconOnly
      disabled={accountOrder && !DEMO && !config?.hasData && !config?.error}
    />
  );
}

const closedUnsettledGuidance =
  "如已转账，请联系管理员核对。如需继续打印，可重新下单。";

export function OrderList() {
  const { data, resources, refreshing, refreshError, refresh } = useStore();
  const ordersResource = resources.orders;
  const firstLoading =
    !DEMO && !ordersResource?.hasData && !ordersResource?.error;
  const firstError =
    !DEMO && !ordersResource?.hasData ? ordersResource?.error : "";
  const { customer } = useIdentity();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState(params.get("q") || "");
  const status = params.get("status") || "";
  const listedOrders = data.orders.filter(
    (order) => order.accessKind !== "ORDER_GRANT",
  );
  const statusTabs = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = statusTabs.current;
    const active = strip?.querySelector("button.active");
    if (!strip || !active) return;
    const reveal = () => {
      const tab = active.getBoundingClientRect();
      const bounds = strip.getBoundingClientRect();
      if (tab.left < bounds.left || tab.right > bounds.right)
        strip.scrollLeft += tab.left - bounds.left - (bounds.width - tab.width) / 2;
    };
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [status, listedOrders.length]);
  const orders = listedOrders.filter(
    (o) =>
      (!status || filterStatus(o) === status) &&
      (!search ||
        `${o.pickupCode} ${o.files.map((f) => f.name).join(" ")}`
          .toLowerCase()
          .includes(search.trim().toLowerCase())),
  );
  return (
    <main className="content-page">
      <PageHeading
        title="我的订单"
        description={
          customer.authKind === "REGISTERED"
            ? undefined
            : "仅显示本机有效期内的游客订单"
        }
        action={
          <LinkButton to="/u/new">
            <Plus size={17} />
            新建打印
          </LinkButton>
        }
      />
      <div className="order-list-toolbar">
        <div className="tabs" ref={statusTabs} role="group" aria-label="订单状态">
          {statusFilters.map(([label, s]) => (
            <button
              key={s}
              aria-pressed={s === status}
              className={s === status ? "active" : ""}
              onClick={() => setParams(s ? { status: s } : {})}
            >
              {label}
              {s === "" && (
                <b>
                  {!DEMO && !ordersResource?.hasData
                    ? "—"
                    : listedOrders.length}
                </b>
              )}
            </button>
          ))}
        </div>
        <SearchSuggestions
          wrapperClassName="search-input"
          icon={<Search size={17} aria-hidden="true" />}
          aria-label="搜索提取码或文件名"
          placeholder="搜索提取码或文件名"
          value={search}
          options={listedOrders
            .filter((order) => !status || filterStatus(order) === status)
            .flatMap((order) => [
              order.pickupCode,
              ...order.files.map((file) => ({
                value: file.name,
                detail: order.pickupCode,
              })),
            ])}
          onValueChange={(value) => {
            setSearch(value);
            setParams({ ...Object.fromEntries(params), q: value });
          }}
        />
      </div>
      <RefreshStatus
        loading={refreshing && !firstLoading}
        error={ordersResource?.hasData ? refreshError : undefined}
        retry={refresh}
      />
      <div className="customer-orders">
        {firstLoading ? (
          <ResourceSkeleton variant="cards" />
        ) : firstError ? (
          <ErrorState message={firstError} retry={refresh} />
        ) : orders.length ? (
          orders.map((o) => (
            <Link
              to={`/u/orders/${o.id}`}
              className="customer-order-card"
              key={o.id}
            >
              <div className="order-card-header">
                <div>
                  <span>提取码</span>
                  <strong>{o.pickupCode}</strong>
                </div>
                <Badge status={orderBadgeStatus(o)} />
              </div>
              {o.files.slice(0, 2).map((f) => (
                <FileRow key={f.id} file={f} />
              ))}
              <div className="order-meta">
                <span className={o.fulfillmentMethod === "PICKUP" ? "order-pickup-meta" : undefined}>
                  <MapPin size={14} aria-hidden="true" />
                  {o.fulfillmentMethod === "PICKUP" ? (
                    <span>{["自取", o.pickupSnapshot?.address].filter(Boolean).join(" · ")}</span>
                  ) : (
                    data.buildings.find((b) => b.id === o.locationId)?.name ||
                    orderLocationSnapshot(o)?.name
                  )}
                </span>
                <span>
                  <Clock size={14} />
                  {formatDisplayTime(o.createdAt)}
                </span>
              </div>
              <OrderArrangementSummary order={o} />
              <div className="order-card-footer">
                <span>
                  {o.files.length} 个文件 <i>·</i> 合计{" "}
                  <b>{money(o.totalCents)}</b>
                </span>
                <span>
                  查看订单
                  <ChevronRight size={16} />
                </span>
              </div>
            </Link>
          ))
        ) : (
          <Empty
            title="还没有这样的订单"
            text="试试其他筛选，或开始你的第一份打印。"
            action={
              <LinkButton to="/u/new">
                开始打印
                <ArrowRight size={16} />
              </LinkButton>
            }
          />
        )}
      </div>
    </main>
  );
}
export function Contact() {
  const { id } = useParams();
  return (
    <GuestOrderBoundary orderId={id || ""}>
      <ContactContent />
    </GuestOrderBoundary>
  );
}
function ContactContent() {
  const { id } = useParams();
  const guestLink = useGuestOrderLink();
  const {
    data,
    refresh,
    refreshing,
    refreshError,
    toast,
    setDraft,
    setEditingOrderId,
    setCheckoutMemory,
  } = useStore();
  useEffect(() => {
    setDraft([]);
    setEditingOrderId(null);
    setCheckoutMemory({});
  }, []);
  const order = data.orders.find((o) => o.id === id);
  const [qr, setQr] = useState(false);
  if (!order)
    return (
      <main className="content-page">
        <Empty
          title="找不到这份订单"
          text="请使用当前会话或保存的专属链接。"
          action={<LinkButton to="/u/orders">返回订单</LinkButton>}
        />
      </main>
    );
  const pickup = order.fulfillmentMethod === "PICKUP";
  const wechatPanel = (
    <Panel className="wechat-panel">
      <div className="wechat-title">
        <span>
          <MessageCircle size={24} />
        </span>
        <h2>{data.config.displayName || "联系管理员"}</h2>
      </div>
      {data.config.guide && <p>{data.config.guide}</p>}
      {data.config.phone && <p>联系电话：{data.config.phone}</p>}
      {data.config.qrUrl ? (
        <>
          <button className="qr-image" onClick={() => setQr(true)}>
            <img src={data.config.qrUrl} alt="管理员微信二维码" />
          </button>
          <a className="btn secondary full" href={data.config.qrUrl} download>
            保存二维码
            <Download size={16} />
          </a>
        </>
      ) : !data.config.wechat && !data.config.phone ? (
        <p className="form-hint">管理员微信暂未配置</p>
      ) : null}
      {data.config.wechat && (
        <div className="wechat-id">
          <span>微信号：{data.config.wechat}</span>
          <CopyButton text={data.config.wechat} />
        </div>
      )}
    </Panel>
  );
  const qrPreview = qr && (
    <Modal title="长按保存二维码" onClose={() => setQr(false)}>
      <img
        className="qr-large"
        src={data.config.qrUrl}
        alt="管理员微信二维码"
      />
    </Modal>
  );

  if (order.status === "CANCELLED")
    return (
      <main className="contact-page closed-contact-page">
        <PageHeading
          title="订单已关闭"
          description={orderClosureReason(order)}
        />
        <Panel title="订单提取码">
          <div className="pickup-code">
            <span>{order.pickupCode}</span>
            <OrderContactCopy order={order} guestLink={guestLink} />
          </div>
          {!order.settlement && <Notice>{closedUnsettledGuidance}</Notice>}
        </Panel>
        {!order.settlement && data.config.qrUrl && wechatPanel}
        <div className="contact-actions">
          <LinkButton to={`/u/orders/${id}`}>
            查看订单详情
            <ArrowRight size={17} />
          </LinkButton>
          {!order.settlement && (
            <LinkButton to="/u/help#contact-admin" variant="secondary">
              联系管理员
            </LinkButton>
          )}
        </div>
        {qrPreview}
      </main>
    );

  return (
    <main className="contact-page">
      <div className="success-heading">
        <div className="success-art">
          <div className="success-paper">
            <FileText size={47} />
          </div>
          <div className="success-box" />
          <span>
            <Check size={25} />
          </span>
          <i />
          <i />
          <i />
        </div>
        <h1>订单提交成功！</h1>
        {!order.settlement?.confirmedAt && (
          <p>
            {order.totalCents === 0
              ? "无需转账，请将提取码发给管理员确认。"
              : "请发提取码给管理员，确认付款后打印。"}
          </p>
        )}
      </div>
      <div className="contact-grid">
        <Panel className="contact-order">
          <Badge status={orderBadgeStatus(order)} />
          <p>订单提取码</p>
          <div className="pickup-code">
            <span>{order.pickupCode}</span>
            <OrderContactCopy order={order} guestLink={guestLink} />
          </div>
          <div className="contact-amount">
            本次应付<strong>{money(order.totalCents)}</strong>
          </div>
        </Panel>
        {wechatPanel}
      </div>
      {pickup && (
        <PickupLocationPanel
          pickup={order.pickupSnapshot}
          waitUntilReady={order.status !== "READY_FOR_PICKUP"}
          showInstructions={order.status !== "PICKED_UP"}
        />
      )}
      <div className="contact-actions">
        <LinkButton to={`/u/orders/${id}`}>
          查看订单详情
          <ArrowRight size={17} />
        </LinkButton>
        {order.settlement?.confirmedAt ? (
          <div className="settlement-confirmed" role="status">
            <CheckCircle2 size={18} />
            <span>
              {order.settlement.settlementKind === "ZERO_PAYABLE"
                ? "零元结算已确认"
                : order.settlement.settlementKind === "WAIVED_MANUAL"
                  ? "免单已确认"
                  : "收款已确认"}
            </span>
          </div>
        ) : (
          <Button
            variant="secondary"
            busy={refreshing}
            onClick={async () => {
              await refresh();
              if (DEMO) toast("演示订单等待管理员确认收款");
            }}
          >
            <RefreshCw size={16} /> 查看是否已确认
          </Button>
        )}
      </div>
      <RefreshStatus loading={false} error={refreshError} retry={refresh} />
      {qrPreview}
    </main>
  );
}
export function OrderDetail() {
  const { id } = useParams();
  return (
    <GuestOrderBoundary
      orderId={id || ""}
      navigation={
        <Link className="back-link" to="/u/orders">
          <ArrowLeft size={16} />
          返回我的订单
        </Link>
      }
    >
      <OrderDetailContent />
    </GuestOrderBoundary>
  );
}
function OrderDetailContent() {
  const { id } = useParams();
  const guestLink = useGuestOrderLink();
  const {
    data,
    resources,
    setDraft,
    setEditingOrderId,
    updateOrder,
    toast,
    refresh,
    refreshing,
    refreshError,
    pendingActions,
  } = useStore();
  const { orderAccess, customer } = useIdentity();
  const [pdf, setPdf] = useState<PrintFile | null>(null);
  const [edit, setEdit] = useState(false);
  const [cancel, setCancel] = useState(false);
  const [building, setBuilding] = useState("");
  const [reason, setReason] = useState("");
  const [afterSalesPriorityTarget, setAfterSalesPriorityTarget] =
    useState<HTMLDivElement | null>(null);
  const nav = useNavigate();
  const order = data.orders.find((o) => o.id === id);
  const locationSnapshot = orderLocationSnapshot(order);
  const currentLocation = data.buildings.find(
    (b) => b.id === order?.locationId,
  );
  const campusId = locationSnapshot?.campusId || currentLocation?.campusId;
  const campusAvailable = data.campuses.some(
    (c) => c.id === campusId && c.selectionEnabled,
  );
  const locationChoices = selectableBuildingsForCampus(
    data.buildings,
    campusAvailable ? campusId : undefined,
  );
  const locationsReady = DEMO || !!resources.buildings?.hasData;
  useEffect(() => {
    if (
      edit &&
      building &&
      locationsReady &&
      !locationChoices.some((item) => item.id === building)
    )
      setBuilding("");
  }, [edit, building, locationsReady, data.buildings, data.campuses, campusId]);
  if (!order)
    return (
      <main className="content-page">
        <Empty
          title="这份订单暂不可访问"
          text="可能链接已失效，或当前会话没有权限。"
          action={<LinkButton to="/u/orders">返回订单</LinkButton>}
        />
      </main>
    );
  const access = effectiveOrderAccess(order, customer, orderAccess);
  const can = (action: string) => canOrderAction(order, action, access);
  const pickup = order.fulfillmentMethod === "PICKUP";
  const canChangeBuilding = !pickup && can("ORDER_CHANGE_LOCATION_PRE_DELIVERY");
  const location = currentLocation;
  const slot = data.slots.find((s) => s.id === order.slotId);
  const batch = data.batches.find((b) => b.id === order.batchId);
  const unpaidTimeoutMinutes = (
    data.config as unknown as { unpaidTimeoutMinutes?: number | null }
  ).unpaidTimeoutMinutes;
  const closeNotice = autoCloseNotice(order, unpaidTimeoutMinutes);
  const status = orderBadgeStatus(order);
  const awaitingPayment = status === "PENDING_CONFIRMATION";
  const closed = status === "CANCELLED";
  const deliveryException = status === "DELIVERY_EXCEPTION";
  const showDeliveryPriority =
    !pickup && (status === "READY_FOR_DELIVERY" || status === "DELIVERING");
  const proof =
    !pickup && order.proof && (!access || access.scopes.includes("DELIVERY_PROOF_VIEW"))
      ? order.proof
      : null;
  const locationName = location?.name || locationSnapshot?.name || "尚未设置";
  const openLocationEditor = () => {
    setBuilding(order.locationId ?? "");
    setEdit(true);
  };
  const statusHeading = {
    PENDING_CONFIRMATION: "等待管理员确认付款",
    PENDING_PRINT: "资料等待打印",
    FILES_CANCELLED: "全部文件已取消打印",
    PRINTING: "正在打印你的资料",
    READY_FOR_BINDING: "资料已打印，等待装订",
    READY: "资料已打印，等待装袋",
    READY_FOR_DELIVERY: "资料已准备好，等待配送",
    DELIVERING: "你的资料正在路上",
    DELIVERED: "资料已送达，请及时领取",
    READY_FOR_PICKUP: "资料已装袋，可以自取",
    PICKED_UP: "资料已领取",
    CANCELLED: "订单已撤销",
    DELIVERY_EXCEPTION: "配送遇到一点问题",
  }[status];
  const timeline = pickup
    ? ["订单提交", "付款确认", "打印整理", "待自取", "已领取"]
    : ["订单提交", "付款确认", "打印整理", "开始配送", "送达完成"];
  const stage = {
    PENDING_CONFIRMATION: 0,
    PENDING_PRINT: 2,
    READY_FOR_DELIVERY: 2,
    DELIVERING: 3,
    DELIVERED: 4,
    READY_FOR_PICKUP: 3,
    PICKED_UP: 4,
    CANCELLED: 0,
    DELIVERY_EXCEPTION: 3,
  }[order.status];
  return (
    <main className="content-page order-detail-page">
      <PageHeading
        title="订单详情"
        description={`下单时间 ${formatDisplayTime(order.createdAt)}`}
        action={
          <Button
            variant="secondary"
            busy={refreshing}
            onClick={() => void refresh()}
          >
            <RefreshCw size={16} />
            刷新状态
          </Button>
        }
      />
      <RefreshStatus loading={false} error={refreshError} retry={refresh} />
      <div className="detail-status">
        <div>
          <Badge status={status} />
          <h2>{statusHeading}</h2>
          {closed ? (
            <>
              <p className="order-status-message">
                {orderClosureReason(order) || "本单已关闭。"}
              </p>
              {!order.settlement && (
                <p className="order-status-message">
                  {closedUnsettledGuidance}
                </p>
              )}
            </>
          ) : deliveryException ? (
            <>
              <p className="order-status-message">
                {order.blockers?.find(
                  ({ code }) => code === "DELIVERY_EXCEPTION",
                )?.message ||
                  batch?.reason ||
                  "管理员正在核对配送情况。"}
              </p>
              <p className="order-status-message">
                如需协调，请联系管理员并提供提取码。
              </p>
            </>
          ) : order.status === "PENDING_PRINT" ? (
            order.packingStatus === "PACKED" && <p>资料已装袋</p>
          ) : (
            batch?.reason && !closeNotice && <p>{batch.reason}</p>
          )}
          {order.addressReview && showDeliveryPriority && (
            <p className="order-status-message" role="status">
              地址待管理员复核
            </p>
          )}
          {closeNotice && (
            <p className="v1-deadline" role="status">
              {closeNotice}
            </p>
          )}
        </div>
        <div className="detail-code">
          <span>订单提取码</span>
          <strong>
            <span>{order.pickupCode}</span>
            <OrderContactCopy order={order} guestLink={guestLink} />
          </strong>
        </div>
      </div>
      <div className="order-timeline">
        {timeline.map((t, i) => (
          <div className={i <= stage ? "done" : ""} key={t}>
            <span>{i < stage ? <Check size={15} /> : i + 1}</span>
            <b>{t}</b>
          </div>
        ))}
      </div>
      {awaitingPayment && (
        <Panel title="订单费用" className="order-payment-priority">
          <div className="order-payment-primary">
            <div className="price-total">
              <span>合计应付</span>
              <strong>{money(order.totalCents)}</strong>
            </div>
            <LinkButton to={`/u/orders/${id}/contact`}>
              {order.totalCents === 0
                ? "联系管理员确认零元结算"
                : "联系管理员付款"}
              <ArrowRight size={16} />
            </LinkButton>
          </div>
          <PriceRows
            total={order.totalCents}
            quote={order.quote}
            fulfillmentMethod={order.fulfillmentMethod}
            showTotal={false}
          />
          {(can("ORDER_REVISE_PENDING") || can("ORDER_CANCEL_PENDING")) && (
            <div className="order-payment-secondary">
              {can("ORDER_REVISE_PENDING") && (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setDraft(order.files);
                    setEditingOrderId(order.id);
                    toast("已载入现有文件，请修改并重新确认最终预览");
                    nav(`/u/new?revise=${id}`);
                  }}
                >
                  修改文件与参数
                </Button>
              )}
              {can("ORDER_CANCEL_PENDING") && (
                <Button variant="text" onClick={() => setCancel(true)}>
                  撤销订单
                </Button>
              )}
            </div>
          )}
        </Panel>
      )}
      {showDeliveryPriority && (
        <ArrangementPanel
          order={order}
          fallback={slot}
          locationName={locationName}
          onChangeLocation={canChangeBuilding ? openLocationEditor : undefined}
        />
      )}
      {pickup && !closed && (
        <PickupLocationPanel
          pickup={order.pickupSnapshot}
          waitUntilReady={status !== "READY_FOR_PICKUP"}
          showInstructions={status !== "PICKED_UP"}
        />
      )}
      {status === "DELIVERED" && proof && <OrderDeliveryProof proof={proof} />}
      <div ref={setAfterSalesPriorityTarget} />
      <div className={awaitingPayment ? undefined : "detail-grid"}>
        <div>
          <OrderFilesPanel key={order.id} title="打印文件" files={order.files}>
            {order.files.map((f) => (
              <div className="detail-file" key={f.id}>
                <FileRow
                  file={f}
                  details={
                    <div className="detail-file-meta">
                      {f.pdfUrl &&
                        (!access || access.scopes.includes("FINAL_PDF_PREVIEW")) && (
                          <button
                            type="button"
                            className="text-button detail-file-preview"
                            onClick={() => setPdf(f)}
                          >
                            查看最终 PDF
                          </button>
                        )}
                      <div className="detail-file-settings">
                        {f.kind === "PHOTO" ? (
                          <span>5 寸照片 · {f.photo.copies} 张</span>
                        ) : (
                          f.segments.map((s) => (
                            <span key={s.id}>
                              第 {s.range} 页 ·{" "}
                              {s.colorMode === "BW" ? "黑白" : "彩色"} ·{" "}
                              {s.sides === "DUPLEX" ? "双面" : "单面"} · {s.copies} 份
                            </span>
                          ))
                        )}
                        {f.bindingType === "PAPERCLIP" && (
                          <span>
                            装订方式 <PaperclipAmount count={f.paperclipCount} />
                          </span>
                        )}
                      </div>
                      <div className="production-chips">
                        {f.printStatus === "CANCELLED" ? (
                          <span>已取消打印 · 不交付</span>
                        ) : (
                          <>
                            <span>
                              <Printer size={14} />
                              {f.printStatus === "COMPLETED"
                                ? "打印已完成"
                                : order.actualStartedAt && f.printStatus === "ATTEMPTED"
                                  ? "等待打印结果确认"
                                  : "等待打印"}
                            </span>
                            <span>
                              {f.bindingType === "NONE"
                                ? "无需装订"
                                : f.bindingStatus === "COMPLETED"
                                  ? "装订已完成"
                                  : "等待装订"}
                            </span>
                            <span>
                              <PackageCheck size={14} />
                              {order.packingStatus === "PACKED" ? "已装袋" : "待装袋"}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  }
                />
              </div>
            ))}
          </OrderFilesPanel>
          {!pickup && !showDeliveryPriority && (
            <ArrangementPanel order={order} fallback={slot} />
          )}
          <Panel title={pickup ? "联系方式" : "配送与联系信息"}>
            <dl className="detail-dl">
              {!pickup && !showDeliveryPriority && (
                <div>
                  <dt>目标楼栋</dt>
                  <dd>
                    {locationName}
                    {canChangeBuilding && (
                      <button
                        className="text-button"
                        onClick={openLocationEditor}
                      >
                        修改楼栋
                      </button>
                    )}
                  </dd>
                </div>
              )}
              {!pickup && (!showDeliveryPriority || !order.addressReview) && (
                <div>
                  <dt>当前配送批次</dt>
                  <dd>
                    {order.addressReview
                      ? "地址待管理员复核"
                      : (order as any).arrangement?.batch
                        ? (order as any).arrangement.batch.name
                        : batch
                          ? `${batch.date} ${batch.name} ${batch.time}`
                          : "待分配批次"}
                  </dd>
                </div>
              )}
              <div>
                <dt>微信昵称</dt>
                <dd>{order.nickname}</dd>
              </div>
              <div>
                <dt>联系电话</dt>
                <dd>{order.phone}</dd>
              </div>
              {order.customerNote && (
                <div>
                  <dt>订单备注</dt>
                  <dd className="order-note-text">{order.customerNote}</dd>
                </div>
              )}
            </dl>
          </Panel>
          {status !== "DELIVERED" && proof && (
            <OrderDeliveryProof proof={proof} />
          )}
          {order.history.length > 0 && (
            <Panel title="订单动态">
              <div className="history-list">
                {order.history.map((h, i) => (
                  <div key={i}>
                    <i />
                    <div>
                      <strong>{h.title}</strong>
                      <span>{formatDisplayTime(h.time)}</span>
                      {h.description && <p>{h.description}</p>}
                    </div>
                  </div>
                ))}
              </div>
            </Panel>
          )}
          <CustomerSupplementaryPanel
            orderId={order.id}
            canDispute={
              order.accessKind === "OWNER" ||
              order.accessKind === "GUEST_OWNER" ||
              order.allowedActions?.includes("ORDER_AFTER_SALES")
            }
          />
          <AfterSalesPanel
            orderId={order.id}
            order={order}
            priorityTarget={afterSalesPriorityTarget}
          />
        </div>
        {!awaitingPayment && (
          <aside>
            <Panel title="订单费用">
              <PriceRows
                total={order.totalCents}
                quote={order.quote}
                fulfillmentMethod={order.fulfillmentMethod}
                totalLabel={closed ? "原订单金额" : undefined}
              />
            </Panel>
          </aside>
        )}
      </div>
      {edit && (
        <Modal
          title="修改目标楼栋"
          onClose={() =>
            !pendingActions[`/orders/${order.id}/location`] && setEdit(false)
          }
        >
          <Field label="选择同校区的新楼栋">
            <select
              value={building}
              onChange={(e) => setBuilding(e.target.value)}
            >
              <option value="">请选择楼栋</option>
              {locationChoices.map((b) => {
                const campus = data.campuses.find((c) => c.id === b.campusId);
                return (
                  <option value={b.id} key={b.id}>
                    {campus ? `${campus.name} · ${b.name}` : b.name}
                  </option>
                );
              })}
            </select>
          </Field>
          <Notice>
            {canChangeBuilding
              ? "保存后立即更新配送楼栋。跨校区配送请联系管理员协调。"
              : "当前无法自行修改楼栋，请联系管理员协调。"}
          </Notice>
          <Button
            busy={!!pendingActions[`/orders/${order.id}/location`]}
            disabled={
              !canChangeBuilding ||
              !locationsReady ||
              building === order.locationId ||
              !locationChoices.some((item) => item.id === building)
            }
            onClick={async () => {
              const selected = locationChoices.find(
                (item) => item.id === building,
              );
              if (
                !canChangeBuilding ||
                !locationsReady ||
                !selected ||
                selected.id === order.locationId
              )
                return;
              if (
                await updateOrder(
                  order.id,
                  {
                    locationId: selected.id,
                    locationSnapshot: {
                      id: selected.id,
                      name: selected.name,
                      campusId: selected.campusId,
                      campusName: data.campuses.find(
                        (item) => item.id === selected.campusId,
                      )?.name,
                    },
                    addressReview: false,
                  },
                  "location",
                )
              ) {
                setEdit(false);
                toast("楼栋已修改");
              }
            }}
          >
            保存楼栋
          </Button>
        </Modal>
      )}
      {cancel && (
        <Modal
          title={`撤销订单 ${order.pickupCode}`}
          onClose={() =>
            !pendingActions[`/orders/${order.id}/cancel`] && setCancel(false)
          }
        >
          <p>撤销后不会继续打印。需要打印时可以重新下单。</p>
          <Field label="撤销原因（选填）">
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="告诉我们撤销的原因"
            />
          </Field>
          <Button
            variant="danger"
            busy={!!pendingActions[`/orders/${order.id}/cancel`]}
            onClick={async () => {
              if (
                await updateOrder(
                  order.id,
                  { status: "CANCELLED", note: reason },
                  "cancel",
                )
              ) {
                setCancel(false);
                toast("订单已撤销");
              }
            }}
          >
            确认撤销订单
          </Button>
        </Modal>
      )}
      {pdf && (
        <Modal title="订单最终 PDF" wide onClose={() => setPdf(null)}>
          <DocPreview file={pdf} pdfUrl={pdf.pdfUrl} />
        </Modal>
      )}
    </main>
  );
}

const ARRANGEMENT_LABELS: Record<string, string> = {
  REQUESTED: "已提交申请，等待确认收款",
  CONFIRMED: "配送时段已确认",
  CONFIRMED_WAITING_ASSIGNMENT: "配送时段已确认，待安排配送员",
  ASSIGNED_NOT_DISPATCHED: "已安排，等待出发",
  READY_TO_DEPART: "已准备，等待出发",
  DELIVERING: "配送中",
  WAITING_CUSTOMER: "配送时段待管理员协调",
  NEEDS_COORDINATION: "配送时段待管理员协调",
  CANCELLED: "订单已取消",
  DELIVERED: "已送达",
};

function OrderDeliveryProof({ proof }: { proof: NonNullable<Order["proof"]> }) {
  const photos = proofPhotoSources(proof);
  return (
    <Panel title="交付凭证" className="order-delivery-proof">
      <p className="order-proof-placement">
        <strong>摆放说明</strong>
        <span>{proof.placementNote || "无补充说明"}</span>
      </p>
      {photos.length ? (
        <DeliveryProofGallery photos={photos} />
      ) : (
        <Notice>
          {proof.skipPhotoReason
            ? `免拍照说明：${proof.skipPhotoReason}`
            : "未提供交付照片。"}
        </Notice>
      )}
      <dl className="detail-dl">
        <div>
          <dt>交付时间</dt>
          <dd>{formatDisplayTime(proof.deliveredAt)}</dd>
        </div>
        <div>
          <dt>实际位置</dt>
          <dd>
            {proof.position
              ? `${proof.position.latitude.toFixed(6)}, ${proof.position.longitude.toFixed(6)}（WGS84，精度 ±${Math.round(proof.position.accuracyMeters)} m）`
              : `定位例外：${proof.skipLocationReason}`}
          </dd>
        </div>
      </dl>
    </Panel>
  );
}

function DeliverySlotDetails({ slot }: { slot?: SlotBrief | null }) {
  const parts = slotBlockParts(slot);
  if (!parts || !(parts.context || parts.name || parts.time)) return "待管理员安排";
  return (
    <>
      {parts.name && <span className="delivery-slot-name">{parts.name}</span>}
      {parts.context && <span className="delivery-slot-context">{parts.context}</span>}
      {parts.time && <span className="delivery-slot-time">{parts.time}</span>}
    </>
  );
}

export function ArrangementPanel({
  order,
  fallback,
  locationName,
  onChangeLocation,
}: {
  order: Order;
  fallback?: import("../lib/types").Slot;
  locationName?: string;
  onChangeLocation?: () => void;
}) {
  const { unpaid, current, previous, hasLegacyProposal } = deliveryWindowOf(
    order,
    fallback,
  );
  return (
    <Panel
      title="配送时段"
      className="order-delivery-window"
      action={previous && <span className="delivery-changed">已改期</span>}
    >
      <dl className="detail-dl">
        <div className={previous ? "delivery-current" : undefined}>
          <dt>{unpaid ? "申请时段" : "当前配送时段"}</dt>
          <dd className="delivery-slot-details"><DeliverySlotDetails slot={current} /></dd>
        </div>
        {locationName && (
          <div>
            <dt>目标楼栋</dt>
            <dd>
              {locationName}
              {onChangeLocation && (
                <button
                  type="button"
                  className="text-button order-location-action"
                  onClick={onChangeLocation}
                >
                  修改楼栋
                </button>
              )}
            </dd>
          </div>
        )}
      </dl>
      {previous && (
        <details className="delivery-history" key={slotBlockLabel(current)}>
          <summary>原确认时段<ChevronRight size={16} aria-hidden="true" /></summary>
          <p>{slotBlockLabel(previous)}</p>
        </details>
      )}
      {unpaid && <p className="form-hint">管理员确认收款后占用名额。</p>}
      {hasLegacyProposal && (
        <Notice>有一条旧改期建议待管理员处理，请以当前显示的时段为准。</Notice>
      )}
    </Panel>
  );
}

export function OrderArrangementSummary({ order }: { order: Order }) {
  if (order.fulfillmentMethod === "PICKUP") return null;
  const arrangement = (order as any).arrangement;
  if (!arrangement) return null;
  const slotLabel = slotBlockLabel(deliveryWindowOf(order).current);
  return (
    <p className="form-hint">
      {ARRANGEMENT_LABELS[arrangement.status] || arrangement.status}
      {slotLabel && <span> · {slotLabel}</span>}
    </p>
  );
}
