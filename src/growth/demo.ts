import { hasCourierRole } from "../lib/staff-roles";
import { financeDemoRequest } from './finance-demo';
import {
  grantCampaignCoupons,
  qualifyReferral,
  promotionSummary,
  type PromotionCoupon,
  type PromotionReferral,
} from "./demo-promotions";
import { DEFAULT_TEMPLATE_HTML } from "./mailTemplates";
import type {
  Campaign,
  Coupon,
  CustomerAccount,
  CustomerRecord,
  CustomerSession,
  MailConfig,
  MailTemplate,
  ManualCouponIssueResult,
  ManualCouponRecipient,
  OrderAccess,
  PromotionRecord,
  Quote,
  ReferralRecord,
  StaffSession,
  VolumePolicy,
} from "./types";
import type { FulfillmentSettings, Order } from "../lib/types";
import { ApiError } from "../lib/api";
import { buildQuote, validateVolumePolicy } from "./pricing";
const date = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
export const defaultVolume: VolumePolicy = {
  id: "volume-policy",
  version: 1,
  enabled: false,
  effectiveAt: null,
  description: "未配置满量档位，暂未启用",
  tiers: [],
};
const account: CustomerAccount = {
  id: "demo-account",
  emailMasked: "s***@example.invalid",
  displayName: "演示同学",
  verified: true,
  status: "ACTIVE",
  version: 1,
  notificationPreferences: {
    orderCreated: false,
    orderStatusUpdated: false,
    referralReward: false,
  },
};
const templateDefinitions: Array<{
  key: string;
  name: string;
  subject: string;
  textBody: string;
  variables: string[];
  critical?: boolean;
}> = [
  {
    key: "CUSTOMER_VERIFY_EMAIL",
    name: "验证邮箱",
    subject: "请验证你的邮箱",
    textBody:
      "你好，{{displayName}}：\n欢迎使用{{brandName}}。请打开以下链接，并点击页面中的确认按钮验证邮箱：\n{{actionUrl}}\n链接在{{expiresMinutes}}分钟内有效。若非本人操作，请忽略。",
    variables: ["brandName", "displayName", "expiresMinutes", "actionUrl"],
    critical: true,
  },
  {
    key: "CUSTOMER_RESET_PASSWORD",
    name: "重置客户密码",
    subject: "重置你的登录密码",
    textBody:
      "你好，{{displayName}}：\n我们收到了你的密码重置申请。请打开{{actionUrl}}，在页面上明确确认并设置新密码。\n链接有效期{{expiresMinutes}}分钟。若非本人操作，请忽略。",
    variables: ["brandName", "displayName", "expiresMinutes", "actionUrl"],
    critical: true,
  },
  {
    key: "ADMIN_ORDER_CREATED",
    name: "新订单通知（管理员）",
    subject: "{{brandName}}｜新订单 {{orderCode}} 待处理",
    textBody:
      "{{brandName}} 收到一笔新订单 {{orderCode}}，金额 {{orderAmount}}。\n领取方式：{{fulfillmentDetail}}\n客户昵称：{{customerNickname}}\n联系电话：{{customerPhone}}\n请及时核对文件并安排打印，留意添加客户微信以便沟通。\n查看订单：{{orderLink}}",
    variables: [
      "brandName",
      "orderCode",
      "orderAmount",
      "customerNickname",
      "customerPhone",
      "fulfillmentDetail",
      "orderLink",
    ],
  },
  {
    key: "ADMIN_AFTER_SALE_CREATED",
    name: "售后单通知（管理员）",
    subject: "{{brandName}}｜订单 {{orderCode}} 有新的售后单待处理",
    textBody:
      "{{brandName}} 收到一笔售后申请，请及时核实处理。\n售后单号：{{afterSaleId}}\n关联订单：{{orderCode}}\n申请来源：{{afterSaleSource}}\n申请责任类型：{{afterSaleResponsibility}}\n处理诉求：{{afterSaleSolution}}\n客户昵称：{{customerNickname}}\n联系电话：{{customerPhone}}\n申请原因：{{afterSaleReason}}\n申请仍待审核，不代表已批准或已退款；请核实后按售后流程处理。\n查看售后单：{{afterSaleLink}}",
    variables: [
      "brandName", "afterSaleId", "orderCode", "afterSaleSource",
      "afterSaleResponsibility", "afterSaleSolution", "customerNickname",
      "customerPhone", "afterSaleReason", "afterSaleLink",
    ],
  },
  {
    key: "COURIER_DISPATCH",
    name: "配送派单通知（配送员）",
    subject:
      "{{brandName}}｜配送任务 {{batchName}}（{{deliveryDate}} {{deliverySlot}}）",
    textBody:
      "{{courierName}}，你好！{{brandName}} 的配送任务已发布。\n批次「{{batchName}}」：{{deliveryDate}} {{deliverySlot}}，共 {{orderCount}} 单。\n请按页面指引领取并配送：{{courierLink}}\n出发前请核对订单数量与包装。",
    variables: [
      "brandName",
      "courierName",
      "batchName",
      "deliveryDate",
      "deliverySlot",
      "orderCount",
      "courierLink",
    ],
  },
  {
    key: "DELIVERY_UPDATED",
    name: "配送信息变更",
    subject: "{{brandName}}｜订单 {{orderCode}} 配送安排已更新",
    textBody:
      "您好！{{brandName}} 订单 {{orderCode}} 的配送安排已更新。\n变更类型：{{changeType}}\n原配送时间：{{originalWindow}}\n最新安排：{{newWindow}}\n调整说明：{{changeReason}}\n{{confirmationRequired}}\n配送楼栋：{{deliveryLocation}}\n配送时段：{{deliverySlot}}\n查看订单：{{orderLink}}",
    variables: [
      "brandName",
      "orderCode",
      "deliveryLocation",
      "deliverySlot",
      "orderLink",
      "changeType",
      "originalWindow",
      "newWindow",
      "changeReason",
      "confirmationRequired",
    ],
  },
  {
    key: "COURIER_BATCH_UPDATED",
    name: "配送批次变动（配送员）",
    subject: "{{brandName}}｜配送批次 {{batchName}} 有变动",
    textBody:
      "{{courierName}}，你好！{{brandName}} 的批次「{{batchName}}」有变动。\n{{batchChange}}。\n配送时段：{{deliveryDate}} {{deliverySlot}}，当前共 {{orderCount}} 单。\n查看配送任务：{{courierLink}}",
    variables: [
      "brandName",
      "courierName",
      "batchName",
      "batchChange",
      "deliveryDate",
      "deliverySlot",
      "orderCount",
      "courierLink",
    ],
  },
  {
    key: "PAYMENT_SUCCESS",
    name: "付款成功",
    subject: "{{brandName}}｜订单 {{orderCode}} 付款成功",
    textBody:
      "您好！{{brandName}} 已确认收到订单 {{orderCode}} 的付款 {{paidAmount}}。\n领取方式：{{fulfillmentDetail}}\n{{fulfillmentNextStep}}\n查看订单：{{orderLink}}",
    variables: ["brandName", "orderCode", "paidAmount", "orderLink", "fulfillmentDetail", "fulfillmentNextStep"],
  },
  {
    key: "ORDER_DELIVERED",
    name: "签收成功",
    subject: "{{brandName}}｜订单 {{orderCode}} 已签收",
    textBody:
      "您好！{{brandName}} 订单 {{orderCode}} 已于 {{deliveredAt}} 签收。\n配送楼栋：{{deliveryLocation}}\n查看订单：{{orderLink}}\n请及时取回资料并妥善保管。",
    variables: [
      "brandName",
      "orderCode",
      "deliveredAt",
      "deliveryLocation",
      "orderLink",
    ],
  },
  {
    key: "PICKUP_READY",
    name: "自取提醒",
    subject: "{{brandName}}｜订单 {{orderCode}} 可以自取",
    textBody:
      "您好！{{brandName}} 已装好您的打印资料，可以前来自取。\n提取码：{{orderCode}}\n自取地点：{{pickupAddress}}\n开放时间：{{pickupHours}}\n请自行核对资料袋上的提取码，确认无误后取走。\n查看订单：{{orderLink}}",
    variables: ["brandName", "orderCode", "pickupAddress", "pickupHours", "orderLink"],
  },
  {
    key: "ACCOUNT_DELETED",
    name: "账号注销受理",
    subject: "{{brandName}}｜账号注销申请已受理",
    textBody:
      "你的 {{brandName}} 账号注销申请已受理。\n我们将在 {{deletionDeadline}} 前完成注销，并停止发送后续通知。\n在此之前登录账号可撤销申请。注销完成后订单、优惠券与历史记录将无法恢复。",
    variables: ["brandName", "deletionDeadline"],
  },
  {
    key: "ORDER_CREATED",
    name: "下单回执",
    subject: "订单{{orderCode}}已提交",
    textBody:
      "你好，{{displayName}}：\n你的订单{{orderCode}}已经提交，当前进度：{{orderStatus}}。请按订单页面说明联系管理员，核对线下结算。\n{{brandName}}",
    variables: ["brandName", "displayName", "orderCode", "orderStatus", "orderLink"],
  },
  {
    key: "ORDER_STATUS_UPDATED",
    name: "订单进度",
    subject: "订单{{orderCode}}进度更新",
    textBody:
      "你好，{{displayName}}：\n你的订单{{orderCode}}当前状态为{{orderStatus}}。请进入你保存的订单页面查看最新安排。\n{{brandName}}",
    variables: ["brandName", "displayName", "orderCode", "orderStatus", "orderLink"],
  },
  {
    key: "REFERRAL_REWARD_GRANTED",
    name: "邀请奖励到账",
    subject: "你的邀请奖励已更新",
    textBody:
      "你好，{{displayName}}：\n{{rewardText}}\n请登录{{brandName}}查看奖励详情及使用条件。",
    variables: ["brandName", "displayName", "rewardText"],
  },
];
const variableList = [
  { key: "brandName", description: "品牌名称" },
  { key: "logoUrl", description: "系统品牌 Logo（固定资源）" },
  { key: "displayName", description: "脱敏展示名" },
  { key: "expiresMinutes", description: "安全链接有效分钟数" },
  { key: "actionUrl", description: "一次性操作链接（测试仅非操作样例）" },
  { key: "orderCode", description: "订单短提取码" },
  { key: "orderStatus", description: "订单状态文字" },
  { key: "orderLink", description: "订单详情链接" },
  { key: "orderAmount", description: "订单金额（含币种）" },
  { key: "paidAmount", description: "实付金额（含币种）" },
  { key: "fulfillmentDetail", description: "领取方式和地点" },
  { key: "fulfillmentNextStep", description: "订单领取指引" },
  { key: "pickupAddress", description: "自取地点详细地址" },
  { key: "pickupHours", description: "自取地点开放时间" },
  { key: "customerNickname", description: "客户昵称" },
  { key: "customerPhone", description: "客户联系电话" },
  { key: "afterSaleId", description: "售后单号" },
  { key: "afterSaleSource", description: "售后申请来源" },
  { key: "afterSaleResponsibility", description: "申请责任类型（待审核）" },
  { key: "afterSaleSolution", description: "申请处理方式（退款或重做）" },
  { key: "afterSaleReason", description: "售后申请原因" },
  { key: "afterSaleLink", description: "管理员售后单详情入口（需登录并具备售后权限）" },
  { key: "courierName", description: "配送员称呼" },
  { key: "courierLink", description: "配送员任务入口" },
  { key: "batchName", description: "配送批次名称" },
  { key: "batchChange", description: "配送批次变动说明" },
  { key: "deliveryDate", description: "配送日期" },
  { key: "deliverySlot", description: "配送时段" },
  { key: "changeType", description: "配送变更类型" },
  { key: "originalWindow", description: "原配送日期与时间" },
  { key: "newWindow", description: "最新配送日期与时间" },
  { key: "changeReason", description: "对客户可见的调整原因" },
  { key: "confirmationRequired", description: "是否需要客户确认" },
  { key: "deliveryLocation", description: "配送楼栋或地点" },
  { key: "deliveredAt", description: "签收时间" },
  { key: "orderCount", description: "本批订单数量" },
  { key: "deletionDeadline", description: "注销完成期限" },
  { key: "rewardText", description: "奖励说明" },
];
const defaults = templateDefinitions.map(
  (definition): MailTemplate => ({
    key: definition.key,
    name: definition.name,
    subject: definition.subject,
    textBody: definition.textBody,
    htmlBody: DEFAULT_TEMPLATE_HTML[definition.key] ?? "",
    version: 1,
    enabled: true,
    critical: definition.critical === true,
    variables: variableList.filter(
      (v) => definition.variables.includes(v.key) || v.key === "logoUrl",
    ),
    updatedBy: "系统默认",
    updatedAt: date(),
  }),
);
const db = {
  deliveryFeeCents: 0 as number | null,
  fulfillment: {
    version: 1,
    acceptingOrders: true,
    deliveryEnabled: true,
    pickupEnabled: false,
    pickupAvailable: false,
    pickup: { address: "", hours: "", locationId: null, photoAssetId: null, photoUrl: "" },
  } as FulfillmentSettings & { version: number },
  pickupPhotoUrls: new Map<string, string>(),
  customer: {
    role: "CUSTOMER",
    authKind: "ANONYMOUS", recovered: false,
    capabilities: [],
  } as CustomerSession,
  staff: null as StaffSession | null,
  guestPrincipalId: "guest-initial",
  account,
  accounts: [
    {
      ...account,
      email: "student@example.invalid",
      createdAt: date(),
      orderCount: 0,
      couponCount: 0,
      inviteCode: "DEMO",
      referralCount: 0,
      allowedActions: [
        "suspend",
        "restore",
        "resend-verification",
        "send-recovery",
      ],
      orders: [],
    },
  ] as CustomerRecord[],
  coupons: [] as PromotionCoupon[],
  campaigns: [] as Campaign[],
  volume: structuredClone(defaultVolume),
  mail: {
    version: 1,
    enabled: false,
    host: "",
    port: 587,
    security: "STARTTLS",
    authEnabled: true,
    username: "",
    secretConfigured: false,
    fromName: "DormPrint",
    fromAddress: "",
    replyTo: "",
    timeoutSeconds: 15,
  } as MailConfig,
  templates: structuredClone(defaults),
  records: [] as PromotionRecord[],
  manualIssues: new Map<string, ManualCouponIssueResult>(),
  referrals: [] as PromotionReferral[],
  links: [] as AccessLink[],
  orders: new Map<string, Order>(),
  tokens: new Map<string, { orderId: string; grantId: string; token: string }>(),
  guestVersions: new Map<string, number>(),
  access: null as OrderAccess | null,
  preps: new Map<string, Record<string, unknown>>(),
  exports: new Map<
    string,
    { status: string; downloadUrl: string; expiresAt: string }
  >(),
  registrations: new Map<
    string,
    { email: string; token: string; inviteCode?: string }
  >(),
  qualified: new Set<string>(),
};
type AccessLink = {
  id: string;
  orderId: string;
  version: number;
  scopes: string[];
  createdAt: string;
  createdBy: string;
  expiresAt: string;
  revokedAt: string | null;
};
export function setDemoStaff(staff: StaffSession | null) {
  db.staff = staff;
}
function validLink(id: string) {
  const link = db.links.find((l) => l.id === id);
  return link &&
    !link.revokedAt &&
    (!link.expiresAt || Date.parse(link.expiresAt) > Date.now())
    ? link
    : null;
}
function couponFor(order: Order) {
  const chosen = order.quote?.discounts[0];
  return chosen?.kind === "COUPON"
    ? db.coupons.find((c) => c.couponGrantId === chosen.couponGrantId)
    : undefined;
}
export function syncDemoOrders(orders: Order[]) {
  for (const projected of orders) {
    const previous = db.orders.get(projected.id);
    const restricted =
      projected.accessKind === "ORDER_GRANT";
    const order =
      restricted && previous
        ? {
            ...projected,
            files: previous.files,
            proof: previous.proof,
            allowedActions: previous.allowedActions,
          }
        : projected;
    const coupon = couponFor(order);
    if (
      coupon &&
      coupon.reservedOrderId === order.id &&
      coupon.status === "RESERVED"
    ) {
      if (order.status === "CANCELLED") {
        coupon.status =
          coupon.validUntil && Date.parse(coupon.validUntil) <= Date.now()
            ? "EXPIRED"
            : "AVAILABLE";
        delete coupon.reservedOrderId;
        coupon.version++;
      } else if (order.settlement && !previous?.settlement) {
        coupon.status = "USED";
        coupon.realizedDiscountCents = order.quote?.discountCents ?? 0;
        coupon.version++;
        db.records.unshift({
          id: uid(),
          accountId: coupon.accountId,
          campaignId: coupon.campaignId,
          accountMasked: db.account.emailMasked,
          campaignName: coupon.name,
          couponGrantId: coupon.couponGrantId,
          type: "USED",
          status: coupon.status,
          riskHold: coupon.riskHold,
          amountCents: order.quote?.discountCents || 0,
          reason: "人工结算成功",
          time: date(),
          version: coupon.version,
        });
      }
    }
    // Customer projections omit internal payment notes. Syncing such a view
    // must not erase the canonical admin ledger or mutate the public view.
    db.orders.set(order.id, previous?.settlement && order.settlement && !("note" in order.settlement)
      ? { ...order, settlement: { ...order.settlement, note: previous.settlement.note } }
      : order);
    qualifyReferral(db, order);
  }
}
const readScopes = ["ORDER_VIEW", "FINAL_PDF_PREVIEW", "DELIVERY_PROOF_VIEW"];
function currentGuestLink(orderId: string) {
  return db.links.find(link => link.orderId === orderId && !link.revokedAt);
}
function openGuestLink(orderId: string) {
  const link = currentGuestLink(orderId);
  if (!link || !validLink(link.id)) fail("游客订单链接已到期", "ORDER_GRANT_EXPIRED", 410);
  const credential = [...db.tokens.values()].find(value => value.grantId === link!.id);
  if (!credential) fail("请重置链接", "GUEST_LINK_RESET_REQUIRED", 409);
  return { orderId, accessToken: credential!.token };
}
function guestAccessView(orderId: string) {
  const root = currentGuestLink(orderId) || [...db.links].reverse().find(link => link.orderId === orderId);
  const order = db.orders.get(orderId);
  const status = order?.ownerAccountId || root?.revokedAt ? "CLOSED" : !root ? "NO_LINK"
    : Date.parse(root.expiresAt) <= Date.now() ? "EXPIRED" : "ACTIVE";
  return { status, version: db.guestVersions.get(orderId) ?? 1, openedAt: root?.createdAt ?? null,
    expiresAt: root?.expiresAt ?? null, serverNow: date(), canOpen: status === "ACTIVE",
    canClaimOnDevice: status === "ACTIVE" && order?.ownerPrincipalId === db.guestPrincipalId &&
      db.customer.authKind === "REGISTERED" };
}
function closeGuestAccess(orderId: string) {
  for (const link of db.links) if (link.orderId === orderId && !link.revokedAt) link.revokedAt = date();
  db.guestVersions.set(orderId, (db.guestVersions.get(orderId) ?? 1) + 1);
  if (db.access?.orderId === orderId) db.access = null;
}
async function createGuestLink(orderId: string, days = 14) {
  const token = uid().replaceAll("-", "") + uid().replaceAll("-", "");
  const grant: AccessLink = { id: uid(), orderId, version: 1, scopes: [...readScopes],
    createdAt: date(), createdBy: "演示会话", expiresAt: new Date(Date.now() + days * 86400000).toISOString(), revokedAt: null };
  db.links.push(grant);
  db.tokens.set(await hash(token), { orderId, grantId: grant.id, token });
  return token;
}
function grantedSources(orderId: string, _customer = db.customer, access = db.access) {
  if (db.orders.get(orderId)?.ownerAccountId || access?.orderId !== orderId) return [];
  const link = validLink(access.sourceGrantId);
  return link ? [link] : [];
}
function customerOrderView(order: Order): Order {
  if (!order.settlement) return { ...order };
  const { note: _note, ...settlement } = order.settlement;
  return { ...order, settlement };
}

function grantOrderView(
  order: Order,
  scopes: string[],
  kind: Order["accessKind"],
): Order {
  return {
    ...customerOrderView(order),
    accessKind: kind,
    allowedActions: [...(order.allowedActions || []), ...readScopes].filter(
      (action) => scopes.includes(action),
    ),
    proof: scopes.includes("DELIVERY_PROOF_VIEW") ? order.proof : undefined,
    files: (order.files || []).map((f) => ({
      ...f,
      url: "",
      pdfUrl: scopes.includes("FINAL_PDF_PREVIEW") ? f.pdfUrl : undefined,
      finalArtifacts: scopes.includes("FINAL_PDF_PREVIEW")
        ? f.finalArtifacts
        : undefined,
    })),
  };
}
export function visibleDemoOrders(
  view: string,
  customer: CustomerSession,
  access: OrderAccess | null,
) {
  const all = [...db.orders.values()];
  if (view === "admin") {
    const canCustomer = db.staff?.role === "ADMIN" && !db.staff.mustChangePassword &&
      (db.staff.capabilities || []).some(capability => ["*", "customer.manage"].includes(capability));
    return all.map(order => {
      const customer = canCustomer ? db.accounts.find(account => account.id === order.ownerAccountId) : null;
      const placedWithAccount = !!order.ownerAccountId;
      return {
        ...order,
        accountOwned: !!order.ownerAccountId,
        adminPickup: { pickupCode: order.pickupCode, placedWithAccount,
          customerDetailId: placedWithAccount && canCustomer ? order.ownerAccountId ?? null : null },
        customerSummary: customer ? { accountId: customer.id, email: customer.email,
          displayName: customer.displayName, createdAt: customer.createdAt, verified: customer.verified } : null,
      };
    });
  }
  if (view === "courier") return all.map(order => ({ ...order, accountOwned: !!order.ownerAccountId }));
  if (view !== "customer") return all;
  return all.flatMap((order) => {
    const owned =
      (!order.ownerAccountId && order.ownerPrincipalId === db.guestPrincipalId && guestAccessView(order.id).status === "ACTIVE") ||
      (customer.authKind === "REGISTERED" &&
        !!order.ownerAccountId &&
        order.ownerAccountId === customer.account?.id);
    if (owned)
      return [
        {
          ...customerOrderView(order),
          accessKind:
            order.ownerAccountId ? "OWNER" : "GUEST_OWNER",
        } as Order,
      ];
    const sources = grantedSources(order.id, customer, access);
    const scopes = [...new Set(sources.flatMap((source) => source.scopes))];
    if (!scopes.includes("ORDER_VIEW")) return [];
    return [grantOrderView(order, scopes, "ORDER_GRANT")];
  });
}
export function validateDemoOrderAction(path: string, input: unknown) {
  const body = (input || {}) as Record<string, any>;
  const match = path.match(/^\/admin\/orders\/([^/]+)\/confirm-payment$/);
  if (!match) return;
  const order = db.orders.get(match[1]) || fail("订单不存在", "NOT_FOUND", 404);
  if (
    order.version !== body.expectedVersion ||
    order.contentRevision !== body.contentRevision ||
    order.currentQuoteId !== body.quoteId ||
    order.status !== "PENDING_CONFIRMATION"
  )
    fail("订单报价或状态已变化，请重新核对", "VERSION_CONFLICT", 409);
  if (order.blockers?.some((blocker) => blocker.code !== "PAYMENT_MISMATCH"))
    fail("订单有风控阻断，请先人工核对", "ORDER_BLOCKED", 409);
  const waived = body.settlementKind === "WAIVED_MANUAL";
  if (
    !Number.isSafeInteger(body.receivedCents) ||
    body.receivedCents > 2147483647 ||
    !(
      (order.totalCents > 0 && body.receivedCents > 0 && body.settlementKind === "CASH_MANUAL") ||
      (order.totalCents === 0 && body.receivedCents === 0 && body.settlementKind === "ZERO_PAYABLE") ||
      (order.totalCents > 0 && body.receivedCents === 0 && waived && body.receiptId == null)
    )
  )
    fail("结算类型或实收金额无效");
  if (body.receivedCents !== order.totalCents && body.paymentDifferenceAccepted !== true)
    fail("请确认接受本次收款差额", "PAYMENT_DIFFERENCE_CONFIRMATION_REQUIRED", 409);
  if (waived && order.unmatchedReceipts?.length)
    fail("请先处理待核对实收，再确认免单", "RECEIPT_REVIEW_REQUIRED", 409);
  const coupon = couponFor(order);
  if (
    coupon &&
    (coupon.status !== "RESERVED" ||
      coupon.reservedOrderId !== order.id ||
      coupon.riskHold === "FROZEN")
  )
    fail("预约优惠需人工核对", "COUPON_RISK_HOLD", 409);
}
export function getDemoGrowth() {
  return db;
}
const fail = (
  message: string,
  code = "VALIDATION_FAILED",
  status = 422,
): never => {
  throw new ApiError(code, message, status);
};
const requireAccount = () => {
  if (
    db.customer.authKind !== "REGISTERED" ||
    !db.customer.account?.verified ||
    db.customer.account.status !== "ACTIVE"
  )
    fail("请先登录已验证邮箱账号", "AUTH_REQUIRED", 401);
  return db.customer.account!;
};
const mailReady = () => {
  if (!db.mail.enabled)
    fail("邮箱服务暂不可用，仍可使用游客打印", "MAIL_UNAVAILABLE", 503);
};
const queued = () => ({
  message: "开发演示：仅模拟邮件入队，未发送真实邮件",
  status: "QUEUED",
  mailStatus: "QUEUED",
  deliveryStatus: "UNKNOWN",
  queuedAt: date(),
  retryAfterSeconds: 30,
});
const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
const hash = async (value: string) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
function ownsOrder(order: Order) {
  return (
    (!order.ownerAccountId && order.ownerPrincipalId === db.guestPrincipalId && guestAccessView(order.id).status === "ACTIVE") ||
    (db.customer.authKind === "REGISTERED" &&
      !!order.ownerAccountId &&
      order.ownerAccountId === db.customer.account?.id)
  );
}
function requirePrepPrincipal(prep: Record<string, unknown>) {
  if (prep.replacesOrderId) {
    const order = db.orders.get(String(prep.replacesOrderId));
    if (!order || !ownsOrder(order)) fail("请由订单持有人编辑", "NOT_FOUND", 404);
  }
  if (
    !prep.replacesOrderId &&
    prep.guestPrincipalId !== db.guestPrincipalId &&
    !(
      prep.linkedAccountId &&
      db.customer.authKind === "REGISTERED" &&
      prep.linkedAccountId === db.customer.account?.id
    )
  )
    fail("原游客会话已轮换，请重新准备文件并报价", "AUTH_CONTEXT_CHANGED", 409);
}
const TEMPLATE_TAGS = new Set([
  "p", "br", "strong", "b", "em", "i", "h1", "h2", "h3", "h4",
  "ul", "ol", "li", "blockquote", "pre", "span", "div", "hr", "a",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th", "img",
]);
const TEMPLATE_ATTRIBUTES = new Set([
  "style", "href", "role", "width", "height", "align", "valign", "bgcolor",
  "cellpadding", "cellspacing", "border", "colspan", "rowspan",
  "src", "alt",
]);
const BLOCKED_TEMPLATE_TOKENS = [
  "<script", "<iframe", "<object", "<embed", "<link", "<meta",
  "javascript:", "vbscript:", "data:text/html", "expression(", "url(",
  "@import", "-moz-binding",
];
const BLOCKED_TEMPLATE_STYLES = [
  "url(", "expression(", "@import", "javascript:", "vbscript:",
  "behavior:", "-moz-binding", "position:fixed", "position:absolute",
];
function safeTemplateHtml(content: string) {
  // Mirrors backend/app/mail.py: a bounded marketing-email subset with inline styles.
  const lowered = content.toLowerCase();
  for (const token of BLOCKED_TEMPLATE_TOKENS)
    if (lowered.includes(token))
      fail("HTML 模板包含不允许的标签、属性或远程资源");
  const tagPattern = /<\s*\/?\s*([a-zA-Z][\w-]*)((?:\s[^<>]*?)?)\s*\/?>/g;
  let cursor = 0;
  let tag: RegExpExecArray | null;
  while ((tag = tagPattern.exec(content))) {
    if (content.slice(cursor, tag.index).includes("<"))
      fail("HTML 模板包含不允许的标签、属性或远程资源");
    cursor = tagPattern.lastIndex;
    if (!TEMPLATE_TAGS.has(tag[1].toLowerCase()))
      fail("HTML 模板包含不允许的标签、属性或远程资源");
    const attributes = tag[2] || "";
    const attrPattern = /([a-zA-Z-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
    let consumed = 0;
    let attr: RegExpExecArray | null;
    while ((attr = attrPattern.exec(attributes))) {
      if (attributes.slice(consumed, attr.index).trim())
        fail("HTML 模板包含不允许的标签、属性或远程资源");
      consumed = attrPattern.lastIndex;
      const name = attr[1].toLowerCase();
      const value = (attr[2] ?? attr[3] ?? attr[4] ?? "").trim();
      if (!TEMPLATE_ATTRIBUTES.has(name) || name.startsWith("on"))
        fail("HTML 模板包含不允许的标签、属性或远程资源");
      if (name === "src" && tag[1].toLowerCase() !== "img")
        fail("HTML 模板只允许品牌 Logo 使用图片地址");
      if (
        tag[1].toLowerCase() === "img" &&
        name === "src" &&
        value !== "{{logoUrl}}"
      )
        fail("HTML 模板的图片只允许使用系统品牌 Logo");
      if (
        name === "href" &&
        !/^(https?:|mailto:)/i.test(value) &&
        !/^\{\{\s*[A-Za-z][A-Za-z0-9_]*\s*\}\}$/.test(value)
      )
        fail("HTML 模板包含不允许的链接协议");
      if (name === "style")
        for (const blocked of BLOCKED_TEMPLATE_STYLES)
          if (value.toLowerCase().includes(blocked))
            fail("HTML 模板包含不允许的样式");
    }
    if (attributes.slice(consumed).trim())
      fail("HTML 模板包含不允许的标签、属性或远程资源");
  }
  if (content.slice(cursor).includes("<"))
    fail("HTML 模板包含不允许的标签、属性或远程资源");
  return content;
}
function filteredRecords(filters: URLSearchParams) {
  return db.records.filter((r) => {
    for (const field of [
      "status",
      "riskHold",
      "type",
      "campaignId",
      "accountId",
    ] as const) {
      const value = filters.get(field);
      if (
        value &&
        String((r as unknown as Record<string, unknown>)[field] ?? "") !== value
      )
        return false;
    }
    const search = (filters.get("q") || "").toLowerCase();
    if (
      search &&
      ![r.id, r.accountMasked, r.campaignName, r.reason]
        .join(" ")
        .toLowerCase()
        .includes(search)
    )
      return false;
    if (
      filters.get("from") &&
      Date.parse(r.time) < Date.parse(filters.get("from")!)
    )
      return false;
    if (
      filters.get("to") &&
      Date.parse(r.time) > Date.parse(filters.get("to")!)
    )
      return false;
    return true;
  });
}
function quoteCoupons(accountId: string | null, original?: Order) {
  const owned =
    original &&
    (original.ownerPrincipalId === db.guestPrincipalId ||
      (original.ownerAccountId === db.customer.account?.id &&
        db.customer.authKind === "REGISTERED"));
  const old = couponFor(original || ({} as Order));
  if (old?.riskHold === "FROZEN")
    fail(
      "原预约优惠已冻结，请管理员先人工核对，不会静默改价",
      "COUPON_RISK_HOLD",
      409,
    );
  return db.coupons.filter(
    (c) =>
      (!c.accountId || c.accountId === accountId) &&
      (!original || owned || c.couponGrantId === old?.couponGrantId),
  );
}
function grantCampaigns() {
  grantCampaignCoupons(db, db.customer.account!.id, "NEW_CUSTOMER");
}

function requireFulfillmentStaff(capability: string, courier = false) {
  const staff = db.staff;
  if (!staff || staff.mustChangePassword || !(
    (courier && hasCourierRole(staff)) ||
    (staff.role === "ADMIN" && staff.capabilities?.some((item) => item === "*" || item === capability))
  )) fail("没有权限执行此操作", "FORBIDDEN", 403);
}

function demoPickupView(order: Order) {
  return {
    id: order.id,
    pickupCode: order.pickupCode,
    status: order.status,
    createdAt: order.createdAt,
    pickedUpAt: order.history.find((item) => item.title === "自取完成")?.time ?? null,
    version: order.version,
    pickupSnapshot: order.pickupSnapshot,
    fileCount: order.files.length,
  };
}

export async function demoRequest(
  rawPath: string,
  options: { method?: string; body?: unknown } = {},
) {
  const [path, queryString = ""] = rawPath.split("?");
  const query = new URLSearchParams(queryString);
  const method = options.method || "GET";
  const body = (options.body || {}) as Record<string, any>;
  const seg = path.split("/").filter(Boolean);
  const write = method !== "GET";
  if (path === "/admin/config/fulfillment") {
    requireFulfillmentStaff("config.manage");
    if (!write) return db.fulfillment;
    if (body.expectedVersion !== db.fulfillment.version)
      fail("领取方式配置已更新，请刷新后重试", "VERSION_CONFLICT", 409);
    const { address = "", hours = "", locationId = null, photoAssetId = null } = body.pickup || {};
    const photoUrl = photoAssetId ? db.pickupPhotoUrls.get(photoAssetId) : "";
    if (photoAssetId && !photoUrl) fail("请选择已上传的自取点照片");
    db.fulfillment = {
      version: db.fulfillment.version + 1,
      acceptingOrders: body.acceptingOrders === true,
      deliveryEnabled: body.deliveryEnabled === true,
      pickupEnabled: body.pickupEnabled === true,
      pickupAvailable: body.pickupEnabled === true && !!address.trim(),
      pickup: { address: address.trim(), hours: hours.trim(), locationId, photoAssetId, photoUrl: photoUrl ?? "" },
    };
    return db.fulfillment;
  }
  if (path === "/assets" && method === "POST" && options.body instanceof FormData &&
      options.body.get("purpose") === "PUBLIC_PICKUP_PHOTO") {
    requireFulfillmentStaff("config.manage");
    const file = options.body.get("file");
    if (!(file instanceof Blob)) return fail("请选择现场照片");
    const assetId = uid();
    const url = URL.createObjectURL(file);
    db.pickupPhotoUrls.set(assetId, url);
    return { assetId, url };
  }
  if (path === "/courier/pickups") {
    requireFulfillmentStaff("delivery.manage", true);
    const orders = [...db.orders.values()].filter((order) => order.fulfillmentMethod === "PICKUP" &&
      !!order.pickupSnapshot && (order.status === "READY_FOR_PICKUP" || order.status === "PICKED_UP"));
    const status = query.get("status");
    const q = query.get("q")?.trim().toLowerCase() ?? "";
    const matches = orders.filter((order) => (!status || order.status === status) && order.pickupCode.toLowerCase().includes(q))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const cursor = query.get("cursor");
    const offset = cursor ? matches.findIndex((order) => order.id === cursor) + 1 : 0;
    if (cursor && !offset) fail("领取列表已变化，请刷新后重试", "INVALID_CURSOR");
    const limit = Math.min(100, Math.max(1, Number(query.get("limit")) || 100));
    const items = matches.slice(offset, offset + limit).map(demoPickupView);
    const ready = orders.filter((order) => order.status === "READY_FOR_PICKUP").length;
    return { items, nextCursor: matches.length > offset + limit ? items.at(-1)?.id : null,
      counts: { ready, pickedUp: orders.length - ready } };
  }
  const pickupConfirm = path.match(/^\/courier\/pickups\/([^/]+)\/confirm$/);
  if (pickupConfirm && method === "POST") {
    requireFulfillmentStaff("delivery.manage", true);
    const order = db.orders.get(decodeURIComponent(pickupConfirm[1]));
    if (order?.fulfillmentMethod !== "PICKUP" || !order.pickupSnapshot)
      return fail("自取订单不存在", "NOT_FOUND", 404);
    if (order.version !== body.expectedVersion)
      fail("自取订单已更新，请刷新后重试", "VERSION_CONFLICT", 409);
    if (order.status !== "READY_FOR_PICKUP" || order.packingStatus !== "PACKED" || !order.settlement?.confirmedAt || order.refundLocked)
      fail("订单暂不能登记领取", "PICKUP_NOT_READY", 409);
    const picked: Order = {
      ...order,
      status: "PICKED_UP",
      version: order.version + 1,
      history: [{ title: "自取完成", description: "配送工作台已登记领取", time: date() }, ...order.history],
    };
    db.orders.set(order.id, picked);
    return demoPickupView(picked);
  }
  if (path.startsWith("/admin/finance/"))
    return financeDemoRequest(path, query, method, body, db.staff, [...db.orders.values()]);
  if (path === "/__demo/staff") {
    db.staff = body as StaffSession;
    return db.staff;
  }
  if (path === "/__demo/customer") {
    db.customer = {
      role: "CUSTOMER",
      authKind: "REGISTERED", recovered: false,
      account: db.account,
      capabilities: ["COUPONS", "REFERRALS"],
    };
    grantCampaigns();
    return db.customer;
  }
  if (path === "/customer/auth/me") return db.customer;
  if (path === "/auth/me") return db.staff;
  if (path === "/auth/logout") {
    db.staff = null;
    return { success: true };
  }
  if (path === "/customer/auth/logout") {
    db.customer = { role: "CUSTOMER", authKind: "ANONYMOUS", recovered: false, capabilities: [] };
    return { success: true };
  }
  if (path === "/customer/auth/login") {
    if (!String(body.email).includes("@") || !body.password)
      fail("邮箱或密码不正确", "INVALID_CREDENTIALS", 401);
    if (db.account.status === "SUSPENDED")
      fail("账号已停用，请联系管理员", "ACCOUNT_SUSPENDED", 403);
    db.customer = {
      role: "CUSTOMER",
      authKind: "REGISTERED", recovered: false,
      account: db.account,
      capabilities: ["COUPONS", "REFERRALS"],
    };
    grantCampaigns();
    return db.customer;
  }
  if (path === "/customer/auth/register") {
    mailReady();
    const id = uid();
    db.registrations.set(id, {
      email: body.email,
      token: uid(),
      inviteCode: body.inviteCode,
    });
    return {
      ...queued(),
      registrationChallengeId: id,
      emailMasked: String(body.email).replace(/^(.).*(@.*)$/, "$1***$2"),
    };
  }
  if (path === "/customer/auth/change-pending-email") {
    mailReady();
    const pending = db.registrations.get(body.registrationChallengeId);
    if (!pending)
      fail("需要有效的待验证会话", "PENDING_REGISTRATION_REQUIRED", 403);
    pending!.email = body.newEmail;
    pending!.token = uid();
    return {
      ...queued(),
      registrationChallengeId: body.registrationChallengeId,
      emailMasked: String(body.newEmail).replace(/^(.).*(@.*)$/, "$1***$2"),
    };
  }
  if (path === "/customer/auth/verify-email") {
    const pending = [...db.registrations.entries()].find(
      ([, r]) => r.token === body.token,
    );
    if (!pending) fail("验证链接已失效，请重新申请", "TOKEN_EXPIRED", 410);
    const registration = pending![1];
    const next: CustomerAccount = {
      ...structuredClone(account),
      id: uid(),
      emailMasked: registration.email.replace(/^(.).*(@.*)$/, "$1***$2"),
      displayName: "",
      version: 1,
    };
    db.account = next;
    const record = {
      ...next,
      email: registration.email,
      createdAt: date(),
      orderCount: 0,
      couponCount: 0,
      inviteCode: uid().slice(0, 8).toUpperCase(),
      referralCount: 0,
      allowedActions: [
        "suspend",
        "restore",
        "resend-verification",
        "send-recovery",
      ],
      orders: [],
    };
    db.accounts.push(record);
    const referrer = db.accounts.find(
      (a) => a.inviteCode === registration.inviteCode && a.id !== next.id,
    );
    if (referrer) {
      const now = Date.now();
      const snapshot = db.campaigns.filter(
        (c) =>
          c.kind === "REFERRER" &&
          c.enabled &&
          (!c.startsAt || Date.parse(c.startsAt) <= now) &&
          (!c.endsAt || Date.parse(c.endsAt) > now),
      );
      db.referrals.push({
        id: uid(),
        inviteeAccountId: next.id,
        referrerAccountId: referrer.id,
        inviteeLabel: next.emailMasked,
        status: "WAITING_FIRST_ORDER",
        createdAt: date(),
        rewardText: "等待首笔符合规则的实付订单送达",
        rewardCampaigns: structuredClone(snapshot),
      });
      grantCampaignCoupons(db, next.id, "INVITEE");
    }
    db.registrations.delete(pending![0]);
    db.customer = {
      role: "CUSTOMER",
      authKind: "REGISTERED", recovered: false,
      account: next,
      capabilities: ["COUPONS", "REFERRALS"],
    };
    grantCampaigns();
    return db.customer;
  }
  if (
    path.startsWith("/customer/auth/") &&
    ["resend-verification", "forgot-password"].includes(seg.at(-1)!)
  ) {
    mailReady();
    return queued();
  }
  if (path === "/customer/auth/reset-password") {
    fail(
      "演示中不生成可操作的密码重置凭据，请申请真实邮件",
      "TOKEN_EXPIRED",
      410,
    );
  }
  if (path === "/customer/account" && !write) return requireAccount();
  if (path === "/customer/account" && write) {
    const a = requireAccount();
    if (body.expectedVersion !== a.version)
      fail("账号资料已变化，请刷新", "VERSION_CONFLICT", 409);
    if (body.displayName) a.displayName = body.displayName;
    a.version++;
    return a;
  }
  if (path === "/customer/account/notification-preferences") {
    const a = requireAccount();
    Object.assign(
      a.notificationPreferences,
      body.notificationPreferences || body,
    );
    delete (a.notificationPreferences as any).expectedVersion;
    a.version++;
    return a;
  }
  if (path.includes("/customer/account/") && path.endsWith("sessions")) {
    requireAccount();
    return {
      items: [
        {
          id: "current",
          device: "当前浏览器 · 开发演示",
          current: true,
          lastSeenAt: date(),
        },
      ],
    };
  }
  if (path.includes("/customer/account/") && path.endsWith("revoke")) {
    requireAccount();
    return { success: true };
  }
  if (path === "/customer/account/change-password") {
    requireAccount();
    if (!body.currentPassword || String(body.newPassword).length < 8)
      fail("请填写当前密码及至少8位新密码");
    return { success: true };
  }
  if (path === "/customer/account/request-email-change") {
    requireAccount();
    mailReady();
    return queued();
  }
  if (path === "/customer/account/confirm-email-change")
    fail("链接已失效，请重新申请", "TOKEN_EXPIRED", 410);
  if (path === "/customer/coupons") {
    const a = requireAccount();
    return {
      items: db.coupons.filter((c) => !c.accountId || c.accountId === a.id),
    };
  }
  if (path === "/customer/referrals/code") {
    const a = requireAccount();
    const code = db.accounts.find((x) => x.id === a.id)?.inviteCode || "";
    return {
      code,
      shareText: `欢迎体验宿舍打印。注册时可填写邀请码 ${code}，实际权益以已启用活动为准。`,
      rules:
        db.campaigns
          .filter((c) => c.enabled)
          .map((c) => c.description)
          .join("\n") || "当前没有启用邀请奖励活动，不承诺奖励金额。",
    };
  }
  if (path === "/customer/referrals") {
    const a = requireAccount();
    const items = db.referrals.filter((r) => r.referrerAccountId === a.id);
    return {
      items,
      total: items.length,
      qualified: items.filter((r) =>
        ["QUALIFIED", "PENDING_BUDGET", "GRANTED"].includes(r.status),
      ).length,
      granted: items.filter((r) => r.status === "GRANTED").length,
    };
  }
  if (path === "/preparations" && write) {
    const id = body.id || uid();
    const original = body.replacesOrderId
      ? db.orders.get(body.replacesOrderId)
      : undefined;
    if (original && !ownsOrder(original))
      fail("请由订单持有人编辑", "NOT_FOUND", 404);
    if (original && original.status !== "PENDING_CONFIRMATION")
      fail("订单已经结算，不能改版", "ORDER_STATUS_CONFLICT", 409);
    const accountId = original
      ? original.checkoutAccountId || null
      : body.checkoutAccountId || null;
    if (accountId && !original && accountId !== requireAccount().id)
      fail("结算身份不匹配", "AUTH_CONTEXT_CHANGED", 409);
    const fulfillmentMethod = original
      ? original.fulfillmentMethod ?? "DELIVERY"
      : body.fulfillmentMethod === "PICKUP" ? "PICKUP" : "DELIVERY";
    if (original && body.fulfillmentMethod && body.fulfillmentMethod !== fulfillmentMethod)
      fail("修订订单时领取方式保持原样", "FULFILLMENT_METHOD_CHANGED", 409);
    const quote = buildQuote(
      body.lines,
      db.volume,
      quoteCoupons(accountId, original),
      body.promotionIntent,
      accountId,
      original?.id,
      db.deliveryFeeCents,
      fulfillmentMethod,
    );
    const prep = {
      ...body,
      fulfillmentMethod,
      checkoutAccountId: accountId,
      guestPrincipalId: db.guestPrincipalId,
      id,
      version: 1,
      status: "READY",
      contentRevision: (original?.contentRevision || 0) + 1,
      quote,
    };
    db.preps.set(id, prep);
    return prep;
  }
  if (seg[0] === "preparations") {
    const prep = db.preps.get(seg[1]);
    if (!prep)
      fail("结算准备记录已失效，请重新准备", "PREPARATION_NOT_FOUND", 404);
    requirePrepPrincipal(prep!);
    if (seg[2] === "withdraw-checkout" && prep!.linkedAccountId)
      fail(
        "当前主体已明确关联账号，不能撤回为旧游客身份，请继续核验账号报价",
        "CHECKOUT_OWNER_LINKED",
        409,
      );
    if (["adopt-checkout", "withdraw-checkout"].includes(seg[2])) {
      requireAccount();
      if (prep!.replacesOrderId)
        fail("委托修订不可改变结算主体", "ORDER_SCOPE_DENIED", 403);
      if (body.expectedVersion !== prep!.version)
        fail("准备记录已变化", "VERSION_CONFLICT", 409);
      if (body.confirm !== true) fail("请明确确认仅关联本次结算");
      if (
        seg[2] === "withdraw-checkout" &&
        prep!.checkoutAccountId !== db.customer.account!.id
      )
        fail("结算授权不属于当前账号", "ORDER_SCOPE_DENIED", 403);
      prep!.checkoutAccountId =
        seg[2] === "withdraw-checkout" ? null : db.customer.account!.id;
      prep!.version = Number(prep!.version) + 1;
    }
    if (["requote", "adopt-checkout", "withdraw-checkout"].includes(seg[2])) {
      const old = prep!.quote as Quote;
      const fulfillmentMethod = seg[2] === "requote" && body.fulfillmentMethod
        ? body.fulfillmentMethod === "PICKUP" ? "PICKUP" : "DELIVERY"
        : old.fulfillmentMethod ?? "DELIVERY";
      if (prep!.replacesOrderId && fulfillmentMethod !== old.fulfillmentMethod)
        fail("修订订单时领取方式保持原样", "FULFILLMENT_METHOD_CHANGED", 409);
      prep!.fulfillmentMethod = fulfillmentMethod;
      prep!.quote = buildQuote(
        prep!.lines as Quote["lines"],
        db.volume,
        quoteCoupons(
          (prep!.checkoutAccountId as string) || null,
          prep!.replacesOrderId
            ? db.orders.get(String(prep!.replacesOrderId))
            : undefined,
        ),
        (seg[2] === "withdraw-checkout"
          ? { selectionMode: "AUTO" as const }
          : body.promotionIntent) || {
          selectionMode: old.selectionMode,
          couponGrantId:
            old.discounts[0]?.kind === "COUPON"
              ? old.discounts[0].couponGrantId
              : undefined,
        },
        (prep!.checkoutAccountId as string) || null,
        prep!.replacesOrderId as string | undefined,
        db.deliveryFeeCents,
        fulfillmentMethod,
      );
      return prep!.quote;
    }
    return prep;
  }
  if (path === "/__demo/reserve") {
    const prep = db.preps.get(body.preparationId);
    if (!prep) fail("准备记录已失效", "PREPARATION_NOT_FOUND", 404);
    requirePrepPrincipal(prep!);
    const quote = prep!.quote as Quote;
    if (
      body.expectedVersion !== undefined &&
      body.expectedVersion !== prep!.version
    )
      fail("准备单已更新", "VERSION_CONFLICT", 409);
    if (body.quoteId !== quote.id || Date.parse(quote.expiresAt) <= Date.now())
      fail("报价已失效，请重新获取", "QUOTE_EXPIRED", 409);
    if (
      quote.checkoutAccountId &&
      !prep!.replacesOrderId &&
      quote.checkoutAccountId !== requireAccount().id
    )
      fail("结算身份已变化", "AUTH_CONTEXT_CHANGED", 409);
    const original = prep!.replacesOrderId
      ? db.orders.get(String(prep!.replacesOrderId))
      : undefined;
    if (
      original &&
      (original.status !== "PENDING_CONFIRMATION" ||
        original.version !== prep!.expectedOrderVersion)
    )
      fail("原订单已变化", "VERSION_CONFLICT", 409);
    if (original && !ownsOrder(original)) fail("请由订单持有人编辑", "NOT_FOUND", 404);
    const chosen = quote.discounts[0];
    let coupon: Coupon | undefined;
    if (chosen?.kind === "COUPON") {
      coupon = db.coupons.find((c) => c.couponGrantId === chosen.couponGrantId);
      if (
        !coupon ||
        coupon.riskHold === "FROZEN" ||
        !(
          (coupon.status === "AVAILABLE" &&
            (!coupon.validUntil ||
              Date.parse(coupon.validUntil) > Date.now())) ||
          (coupon.status === "RESERVED" &&
            coupon.reservedOrderId === body.orderId)
        )
      )
        fail("优惠券已不可用，请重新报价", "COUPON_REQUIRES_REQUOTE", 409);
    }
    const old = original && couponFor(original);
    if (
      old &&
      old.couponGrantId !== coupon?.couponGrantId &&
      old.status === "RESERVED" &&
      old.reservedOrderId === body.orderId
    ) {
      old.status =
        old.validUntil && Date.parse(old.validUntil) <= Date.now()
          ? "EXPIRED"
          : "AVAILABLE";
      delete old.reservedOrderId;
      old.version++;
    }
    if (coupon) {
      coupon.status = "RESERVED";
      coupon.reservedOrderId = body.orderId;
      coupon.version++;
    }
    let accessToken: string | undefined;
    if (!original && quote.checkoutAccountId && body.wechatNickname) {
      const customer = requireAccount();
      if (!customer.displayName.trim()) {
        customer.displayName = body.wechatNickname.trim().slice(0, 40);
        customer.version++;
      }
    }
    if (!original && !quote.checkoutAccountId) {
      accessToken = await createGuestLink(body.orderId);
    }
    return {
      accessToken,
      ownerPrincipalId:
        original?.ownerPrincipalId ||
        (quote.checkoutAccountId
          ? `account-${quote.checkoutAccountId}`
          : db.guestPrincipalId),
    };
  }
  if (path === "/order-access/exchange") {
    const found = db.tokens.get(await hash(body.accessToken || ""));
    const link = found && db.links.find((l) => l.id === found.grantId);
    if (
      !link ||
      link.orderId !== body.orderId ||
      link.revokedAt ||
      db.orders.get(body.orderId)?.ownerAccountId ||
      (link.expiresAt && Date.parse(link.expiresAt) <= Date.now())
    )
      fail("链接已停止访问或已到期，请联系管理员", link?.revokedAt || db.orders.get(body.orderId)?.ownerAccountId ? "ORDER_GRANT_REVOKED" : "ORDER_GRANT_EXPIRED", 410);
    const order = db.orders.get(body.orderId);
    if (!order) fail("订单不存在", "NOT_FOUND", 404);
    db.access = {
      orderId: body.orderId,
      sourceGrantId: link!.id,
      scopes: link!.scopes,
      allowedActions: [...readScopes],
      expiresAt: link!.expiresAt,
    };
    const serialized = ownsOrder(order!)
      ? ({
          ...customerOrderView(order!),
          accessKind:
            order!.ownerAccountId ? "OWNER" : "GUEST_OWNER",
        } as Order)
      : grantOrderView(order!, link!.scopes, "ORDER_GRANT");
    return { order: serialized, access: db.access, serverNow: date() };
  }
  const adminGuest = path.match(/^\/admin\/orders\/([^/]+)\/(guest-access(?:\/(open|close|reset))?|guest-owner)$/);
  if (adminGuest) {
    const orderId = adminGuest[1];
    const order = db.orders.get(orderId) || fail("订单不存在", "NOT_FOUND", 404);
    const capabilities = db.staff?.capabilities ?? [];
    if (!db.staff || !["*", "order.access-link.manage"].some(cap => capabilities.includes(cap)))
      fail("无权管理订单访问", "FORBIDDEN", 403);
    if (order.ownerAccountId) fail("订单已关联账号", "ORDER_ALREADY_OWNED", 409);
    if (!write && adminGuest[3] !== "open") return guestAccessView(orderId);
    if (adminGuest[3] === "open") {
      return openGuestLink(orderId);
    }
    if (body.expectedVersion !== (db.guestVersions.get(orderId) ?? 1)) fail("链接状态已变化", "VERSION_CONFLICT", 409);
    if (typeof body.reason !== "string" || !body.reason.trim()) fail("请填写原因");
    if (adminGuest[2] === "guest-owner") {
      if (!["*", "customer.manage"].some(cap => capabilities.includes(cap))) fail("无权关联客户", "FORBIDDEN", 403);
      const account = db.accounts.find(account => account.id === body.accountId);
      if (!account?.verified || account.status !== "ACTIVE") fail("客户账号不可用", "ACCOUNT_UNAVAILABLE", 409);
      order.ownerAccountId = account!.id;
      order.accountOwned = true;
    } else if (adminGuest[3] === "reset") {
      const days = body.days === undefined ? 14 : body.days;
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 14) fail("请选择 1–14 天");
      closeGuestAccess(orderId);
      await createGuestLink(orderId, days);
      return guestAccessView(orderId);
    }
    closeGuestAccess(orderId);
    return adminGuest[2] === "guest-owner" ? { orderId, ownerAccountId: order.ownerAccountId } : guestAccessView(orderId);
  }
  const guestOrder = path.match(/^\/customer\/orders\/([^/]+)\/(guest-access(?:\/open)?|claim)$/);
  if (guestOrder) {
    const orderId = guestOrder[1];
    const order = db.orders.get(orderId) || fail("订单不存在", "NOT_FOUND", 404);
    if (guestOrder[2] === "guest-access/open") {
      if (order.ownerAccountId || order.ownerPrincipalId !== db.guestPrincipalId)
        fail("订单不存在或不可访问", "NOT_FOUND", 404);
      return openGuestLink(orderId);
    }
    if (guestOrder[2] === "guest-access") {
      if (order!.ownerPrincipalId !== db.guestPrincipalId && db.access?.orderId !== orderId)
        fail("订单不存在或不可访问", "NOT_FOUND", 404);
      return guestAccessView(orderId);
    }
    const account = requireAccount();
    if (order!.ownerAccountId === account.id) return { orderId, ownerAccountId: account.id };
    if (body.confirm !== true || order!.ownerAccountId || order!.ownerPrincipalId !== db.guestPrincipalId ||
        guestAccessView(orderId).status !== "ACTIVE") fail("订单不存在或不可访问", "NOT_FOUND", 404);
    order!.ownerAccountId = account.id;
    order!.accountOwned = true;
    closeGuestAccess(orderId);
    return { orderId, ownerAccountId: account.id };
  }
  if (path === "/admin/config/volume-discounts") {
    if (!write) return db.volume;
    const errors = validateVolumePolicy(body as VolumePolicy);
    if (errors.length) fail(errors.join("；"));
    if (body.expectedVersion !== db.volume.version)
      fail("规则版本已变化", "VERSION_CONFLICT", 409);
    db.volume = {
      ...body,
      id: db.volume.id,
      version: db.volume.version + 1,
    } as VolumePolicy;
    return db.volume;
  }
  if (path === "/admin/config/mail") {
    if (!write) return db.mail;
    if (body.expectedVersion !== db.mail.version)
      fail("邮件配置已变化", "VERSION_CONFLICT", 409);
    const { secret, password, clearSecret, expectedVersion, ...safe } = body;
    db.mail = {
      ...db.mail,
      ...safe,
      secretConfigured: clearSecret
        ? false
        : secret || password
          ? true
          : db.mail.secretConfigured,
      version: db.mail.version + 1,
    };
    return db.mail;
  }
  if (path === "/admin/mail/test-connection") {
    mailReady();
    return {
      status: "SIMULATED",
      message: "开发演示：仅校验表单结构，未连接真实 SMTP",
      testedAt: date(),
      deliveryStatus: "UNKNOWN",
    };
  }
  if (path === "/admin/mail/test-send") {
    mailReady();
    return queued();
  }
  if (path === "/admin/mail/templates") return { items: db.templates };
  if (seg[0] === "admin" && seg[1] === "mail" && seg[2] === "templates") {
    const item = db.templates.find((t) => t.key === seg[3]);
    if (!item) fail("模板不存在", "NOT_FOUND", 404);
    if (!write) return item;
    if (seg[4] === "restore-default") {
      if (body.expectedVersion !== item!.version)
        fail("模板版本冲突", "VERSION_CONFLICT", 409);
      const original = defaults.find((t) => t.key === item!.key)!;
      Object.assign(item!, structuredClone(original), {
        version: item!.version + 1,
        updatedAt: date(),
      });
      return item;
    }
    if (seg[4] === "test-send") {
      mailReady();
      return queued();
    }
    if (seg[4] === "preview") {
      const subject = body.subject ?? item!.subject;
      const text = body.textBody ?? item!.textBody;
      const sample = {
        brandName: "DormPrint",
        logoUrl: "/assets/icon-192.png",
        displayName: "示例同学",
        expiresMinutes: "示例有效期",
        actionUrl: "[不可操作的安全样例链接]",
        orderCode: "DEMO",
        orderStatus: "待人工核对",
        orderLink: "[不可操作的订单样例链接]",
        orderAmount: "¥36.00",
        paidAmount: "¥36.00",
        fulfillmentDetail: "自取 · 示例校区文印室东门",
        fulfillmentNextStep: "我们正在安排打印，资料装袋后会发送自取提醒。",
        pickupAddress: "示例校区文印室东门",
        pickupHours: "每日 09:00–22:00",
        customerNickname: "示例同学",
        customerPhone: "138****0000",
        afterSaleId: "00000000-0000-4000-8000-000000000001",
        afterSaleSource: "客户申请",
        afterSaleResponsibility: "商家原因（待审核）",
        afterSaleSolution: "退款",
        afterSaleReason: "材料错误，申请退款",
        afterSaleLink: "https://example.invalid/manage/after-sales/sample",
        courierName: "示例配送员",
        courierLink: "[不可操作的配送样例链接]",
        batchName: "10月31日 晚班",
        batchChange: "配送时间已调整",
        deliveryDate: "2026-10-31",
        deliverySlot: "19:00–20:00",
        changeType: "配送时间调整",
        originalWindow: "2026-10-31 19:00 – 20:00",
        newWindow: "2026-11-01 12:00 – 13:00",
        changeReason: "原时段运力调整，请以最新安排为准。",
        confirmationRequired: "无需再次确认，请以最新安排为准。",
        deliveryLocation: "示例公寓 3 栋",
        deliveredAt: "2026-10-31 20:12",
        orderCount: "6",
        deletionDeadline: "2026-11-14",
        rewardText: "奖励以真实活动规则为准",
      };
      const render = (value: string) =>
        value.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key) => {
          if (!(key in sample) || !item!.variables.some((v) => v.key === key))
            fail("模板存在未授权变量");
          return sample[key as keyof typeof sample];
        });
      return {
        subject: render(subject),
        textBody: render(text),
        htmlBody:
          body.htmlBody || item!.htmlBody
            ? render(safeTemplateHtml(body.htmlBody ?? item!.htmlBody))
            : `<pre>${escape(render(text))}</pre>`,
      };
    }
    if (body.expectedVersion !== item!.version)
      fail("模板版本冲突", "VERSION_CONFLICT", 409);
    if (item!.critical && body.enabled === false) fail("关键安全邮件不能关闭");
    for (const content of [body.subject, body.textBody, body.htmlBody])
      for (const match of String(content || "").matchAll(
        /\{\{\s*(\w+)\s*\}\}/g,
      ))
        if (!item!.variables.some((v) => v.key === match[1]))
          fail("模板存在未授权变量");
    const content = safeTemplateHtml(String(body.htmlBody || ""));
    if (/<script|on\w+\s*=|javascript:|<iframe/i.test(content))
      fail("HTML 模板包含不允许的脚本或远程资源");
    Object.assign(item!, body, {
      version: item!.version + 1,
      updatedBy: "演示管理员",
      updatedAt: date(),
    });
    return item;
  }
  if (path === "/admin/promotions/campaigns") {
    if (!write) return { items: db.campaigns };
    const item = {
      ...body,
      id: uid(),
      version: 1,
      stackable: false,
    } as Campaign;
    db.campaigns.push(item);
    return item;
  }
  if (
    seg[0] === "admin" &&
    seg[1] === "promotions" &&
    seg[2] === "campaigns" &&
    write
  ) {
    const c = db.campaigns.find((c) => c.id === seg[3]);
    if (!c) fail("活动不存在", "NOT_FOUND", 404);
    if (body.expectedVersion !== c!.version)
      fail("活动版本冲突", "VERSION_CONFLICT", 409);
    Object.assign(c!, body, { version: c!.version + 1, stackable: false });
    return c;
  }
  if (path === "/admin/promotions/coupons/recipient") {
    const email = (query.get("email") || "").trim().toLowerCase();
    if (!email.endsWith("@example.invalid"))
      fail("未找到该邮箱对应的客户账号", "ACCOUNT_NOT_FOUND", 404);
    const eligible =
      db.account.status === "ACTIVE" && Boolean(db.account.verified);
    const recipient: ManualCouponRecipient = {
      accountId: db.account.id,
      emailMasked: db.account.emailMasked,
      displayName: db.account.displayName,
      status: db.account.status,
      verified: Boolean(db.account.verified),
      eligible,
      ineligibleReason: eligible
        ? null
        : db.account.verified
          ? "账号状态异常，不能接收优惠券"
          : "账号邮箱尚未验证，不能接收优惠券",
      availableCouponCount: db.coupons.filter(
        (c) => c.accountId === db.account.id && c.status === "AVAILABLE",
      ).length,
      isStaff: false,
      createdAt: db.accounts[0]?.createdAt || date(),
    };
    return recipient;
  }
  if (path === "/admin/promotions/coupons/manual") {
    const email = String(body.email || "").trim().toLowerCase();
    if (!email.endsWith("@example.invalid"))
      fail("未找到该邮箱对应的客户账号", "ACCOUNT_NOT_FOUND", 404);
    if (!body.reason?.trim()) fail("请填写发放原因");
    if (Number(body.amountCents) < 1 || Number(body.amountCents) > 20000)
      fail("单张优惠券面额不能超过 ¥200");
    if (!String(body.validUntil || ""))
      fail("请选择到期时间");
    if (!db.account.verified || db.account.status !== "ACTIVE")
      fail("账号不符合收券条件", "ACCOUNT_NOT_ELIGIBLE");
    const requestKey = JSON.stringify(body);
    const replay = db.manualIssues.get(requestKey);
    if (replay) return { ...replay, replayed: true };
    const id = uid();
    const coupon: PromotionCoupon = {
      id,
      couponGrantId: id,
      campaignId: "MANUAL",
      name: String(body.name || "专享优惠券"),
      amountCents: Number(body.amountCents),
      minSpendCents: Number(body.minSpendCents || 0),
      service: body.service || "ALL",
      status: "AVAILABLE",
      riskHold: "NONE",
      validUntil: String(body.validUntil),
      version: 1,
      accountId: db.account.id,
      sourceKey: `MANUAL_ISSUE:${id}`,
      issuedAt: date(),
    };
    db.coupons.push(coupon);
    db.records.unshift({
      id: uid(),
      accountId: db.account.id,
      accountMasked: db.account.emailMasked,
      campaignName: "人工发放",
      couponGrantId: id,
      type: "MANUAL_ISSUE",
      status: "AVAILABLE",
      riskHold: "NONE",
      amountCents: coupon.amountCents,
      reason: String(body.reason),
      time: date(),
      version: 1,
    });
    const result: ManualCouponIssueResult = {
      coupon,
      accountId: db.account.id,
      accountMasked: db.account.emailMasked,
      displayName: db.account.displayName,
      replayed: false,
      notified: false,
    };
    db.manualIssues.set(requestKey, result);
    return result;
  }
  if (path === "/admin/promotions/records")
    return { items: filteredRecords(query), summary: promotionSummary(db) };
  if (
    seg[0] === "admin" &&
    seg[1] === "promotions" &&
    seg[2] === "coupons" &&
    write
  ) {
    const c = db.coupons.find(
      (c) => c.couponGrantId === seg[3] || c.id === seg[3],
    );
    if (!c) fail("优惠券不存在", "NOT_FOUND", 404);
    if (!body.reason?.trim()) fail("请填写处理原因");
    if (body.expectedVersion !== c!.version)
      fail("券状态已变化", "VERSION_CONFLICT", 409);
    if (seg[4] === "freeze") c!.riskHold = "FROZEN";
    if (seg[4] === "unfreeze") c!.riskHold = "NONE";
    if (seg[4] === "revoke") {
      if (c!.status === "AVAILABLE") c!.status = "REVOKED";
      else if (c!.status === "RESERVED" || c!.status === "USED")
        c!.riskHold = "FROZEN";
    }
    c!.version++;
    if (c!.status === "RESERVED" && c!.reservedOrderId) {
      const order = db.orders.get(c!.reservedOrderId);
      if (order)
        db.orders.set(order.id, {
          ...order,
          blockers: ["freeze", "revoke"].includes(seg[4])
            ? [
                ...(order.blockers || []).filter(
                  (b) => b.code !== "COUPON_FROZEN",
                ),
                {
                  code:
                    seg[4] === "revoke" ? "COUPON_REVOKED" : "COUPON_FROZEN",
                  message:
                    seg[4] === "revoke"
                      ? "预约优惠已申请撤销，保留锁价，等待人工核对"
                      : "预约优惠已风控冻结，请管理员人工核对",
                },
              ]
            : seg[4] === "unfreeze"
              ? (order.blockers || []).filter((b) => b.code !== "COUPON_FROZEN")
              : order.blockers,
        });
    }
    db.records.unshift({
      id: uid(),
      accountId: c!.accountId,
      campaignId: c!.campaignId,
      accountMasked:
        db.accounts.find((a) => a.id === c!.accountId)?.emailMasked ||
        account.emailMasked,
      campaignName: c!.name,
      couponGrantId: c!.couponGrantId,
      type: seg[4] === "revoke" ? "REVOKED" : seg[4].toUpperCase(),
      status: c!.status,
      riskHold: c!.riskHold,
      amountCents: c!.amountCents,
      reason: body.reason,
      time: date(),
      version: c!.version,
    });
    return c;
  }
  if (path === "/admin/promotions/records/export") {
    const id = uid();
    const permitted = [
      "id",
      "accountMasked",
      "campaignName",
      "type",
      "status",
      "riskHold",
      "amountCents",
      "reason",
      "time",
    ];
    const fields: string[] = (body.fields || permitted).filter((f: string) =>
      permitted.includes(f),
    );
    if (!fields.length) fail("请选择有效的导出字段");
    const cell = (value: unknown) =>
      '"' +
      String(value ?? "")
        .replace(/^[=+@-]/, "'$&")
        .replaceAll('"', '""') +
      '"';
    const rows = filteredRecords(new URLSearchParams(body.filters || {}));
    const csv =
      fields.join(",") +
      "\n" +
      rows
        .map((r) =>
          fields
            .map((f) => cell((r as unknown as Record<string, unknown>)[f]))
            .join(","),
        )
        .join("\n");
    const downloadUrl = URL.createObjectURL(
      new Blob(["\ufeff" + csv], { type: "text/csv" }),
    );
    db.exports.set(id, {
      status: "READY",
      downloadUrl,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    });
    return { exportJobId: id };
  }
  if (seg[2] === "exports")
    return db.exports.get(seg[3]) || fail("导出已过期", "NOT_FOUND", 404);
  if (path === "/admin/customers") {
    const items = db.accounts
      .map((a) => ({
        ...a,
        orderCount: [...db.orders.values()].filter(
          (o) => o.ownerAccountId === a.id,
        ).length,
        couponCount: db.coupons.filter((c) => c.accountId === a.id).length,
        referralCount: db.referrals.filter((r) => r.referrerAccountId === a.id)
          .length,
      }))
      .filter(
        (a) =>
          (!query.get("status") || a.status === query.get("status")) &&
          (!query.get("q") ||
            [a.id, a.displayName, a.email, a.inviteCode]
              .join(" ")
              .toLowerCase()
              .includes(query.get("q")!.toLowerCase())) &&
          (!query.get("verified") ||
            String(a.verified) === query.get("verified")) &&
          (!query.get("inviteCode") ||
            a.inviteCode === query.get("inviteCode")) &&
          (!query.get("createdFrom") ||
            Date.parse(a.createdAt) >= Date.parse(query.get("createdFrom")!)) &&
          (!query.get("createdTo") ||
            Date.parse(a.createdAt) <
              Date.parse(query.get("createdTo")!) + 86400000) &&
          (!query.get("minOrders") ||
            a.orderCount >= Number(query.get("minOrders"))) &&
          (!query.get("minCoupons") ||
            a.couponCount >= Number(query.get("minCoupons"))),
      );
    const limit = query.get("limit");
    return { items: limit ? items.slice(0, Number(limit)) : items };
  }
  if (seg[0] === "admin" && seg[1] === "customers") {
    const a = db.accounts.find((a) => a.id === seg[2]);
    if (!a) fail("客户不存在", "NOT_FOUND", 404);
    if (!write)
      return {
        ...a,
        orders: [...db.orders.values()]
          .filter(
            (o) => o.ownerAccountId === a!.id || o.checkoutAccountId === a!.id,
          )
          .map((o) => ({
            id: o.id,
            pickupCode: o.pickupCode,
            totalCents: o.totalCents,
            status: o.status,
          })),
      };
    if (!body.reason?.trim()) fail("请填写操作原因");
    if (seg[3] === "suspend") a!.status = "SUSPENDED";
    if (seg[3] === "restore") a!.status = "ACTIVE";
    if (["resend-verification", "send-recovery"].includes(seg[3])) {
      mailReady();
      return queued();
    }
    a!.version++;
    if (db.customer.account?.id === a!.id) {
      db.customer.account.status = a!.status;
      db.customer.account.version = a!.version;
    }
    return a;
  }
  if (path === "/auth/sessions")
    return {
      items: [
        {
          id: "current",
          device: "当前浏览器",
          current: true,
          lastSeenAt: date(),
        },
      ],
    };
  if (path === "/auth/change-password") {
    if (String(body.newPassword).length < 8 || !body.currentPassword)
      fail("请输入当前密码及至少8位新密码");
    if (db.staff) db.staff.mustChangePassword = false;
    return { success: true };
  }
  if (path === "/auth/sessions/revoke") return { success: true };
  if (
    path === "/auth/email/request-verification" ||
    path === "/auth/forgot-password"
  ) {
    mailReady();
    return queued();
  }
  if (
    [
      "/auth/setup-password",
      "/auth/reset-password",
      "/auth/email/verify",
    ].includes(path)
  )
    fail("链接已失效，请重新申请", "TOKEN_EXPIRED", 410);
  if (seg[0] === "admin" && seg[1] === "staff" && write) {
    if (seg[3] === "issue-temporary-password")
      return {
        temporaryPassword: "Demo-" + uid().slice(0, 12),
        mustChangePassword: true,
      };
    if (seg[3] === "send-setup") {
      mailReady();
      return queued();
    }
    return { success: true };
  }
  fail("此能力尚待真实后端联调", "SERVICE_UNAVAILABLE", 503);
}
