import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { test, expect, type Page, type Route } from "@playwright/test";

/**
 * V1 customer frontend contract tests.
 *
 * These tests run the app in REAL API mode (VITE_DEMO_MODE=false) against a
 * dedicated Vite server and intercept /api/v1 at the network boundary. They
 * verify the frontend's exact requests, pending/error/uncertain/retry states and
 * read-only gating. They are NOT a substitute for backend acceptance: Codex's
 * PostgreSQL/browser suite must still exercise the real API and files.
 */

// Each Playwright worker/project owns its own dev server so one project's
// teardown cannot break the other while sharing a port.
let REAL_BASE = "http://127.0.0.1:5199";
let server: ChildProcess | null = null;
let startedHere = false;
const appUrl = (path: string) => `${REAL_BASE}${path}`;

async function reachable(url: string) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return response.ok || response.status < 500;
  } catch {
    return false;
  }
}

test.beforeAll(async () => {
  const port = 5270 + test.info().parallelIndex;
  REAL_BASE = `http://127.0.0.1:${port}`;
  if (await reachable(`${REAL_BASE}/u/`)) return;
  server = spawn(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["vite", "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
    {
      cwd: process.cwd(),
      env: { ...process.env, VITE_DEMO_MODE: "false" },
      stdio: "ignore",
    },
  );
  startedHere = true;
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await reachable(`${REAL_BASE}/u/`)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Vite real-mode server did not start on ${REAL_BASE}`);
});

test.afterAll(() => {
  if (startedHere) server?.kill("SIGTERM");
});

test.use({
  // Shared test-results can be cleaned by parallel module workers; this suite
  // checks behavior, so avoid racing trace artifacts.
  trace: "off",
});

type Call = {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
};

const envelope = (data: unknown) => ({
  data,
  requestId: "e2e-contract",
});

const errorEnvelope = (code: string, message: string) => ({
  error: { code, message },
  requestId: "e2e-contract",
});

const customerSession = {
  role: "CUSTOMER",
  authKind: "REGISTERED",
  account: {
    id: "ACC-1",
    emailMasked: "t***@example.com",
    displayName: "验收同学",
    verified: true,
    status: "ACTIVE",
    version: 2,
    notificationPreferences: {
      orderCreated: false,
      orderStatusUpdated: false,
      referralReward: false,
    },
  },
  capabilities: [],
};

const publicConfig = {
  serviceEnabled: true,
  announcement: "",
  orderWebsiteUrl: "https://print.example.test/campus?from=workflow#login",
  prices: {
    bwSingle: 50,
    bwDuplex: 80,
    colorSingle: 150,
    colorDuplex: 250,
    photo: 300,
    corner: 100,
    side: 150,
  },
  wechat: "dormprint",
  phone: "13800138000",
  qrUrl: "",
  photoWidthMm: 127,
  photoHeightMm: 89,
  margins: { top: 3, bottom: 3, left: 3, right: 3 },
  maxFiles: 10,
  maxMb: 50,
  bindingApproved: true,
  quoteMinutes: 15,
  unpaidTimeoutMinutes: 60,
  formats: [
    "pdf",
    "doc",
    "docx",
    "ppt",
    "pptx",
    "xls",
    "xlsx",
    "jpg",
    "png",
    "heic",
  ],
  features: {
    resumableUploads: true,
    serverDrafts: true,
    afterSales: true,
    selfDeletionRequest: true,
  },
};

function orderFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "ORD-1",
    pickupCode: "ABC12",
    version: 3,
    contentRevision: 1,
    status: "PENDING_PRINT",
    nickname: "验收同学",
    phone: "13800138000",
    locationId: "B1",
    slotId: "S1",
    requestedSlotId: "S1",
    confirmedSlotId: "S1",
    slotStatus: "CONFIRMED",
    createdAt: "2026-10-30T02:00:00.000Z",
    closeAt: "2026-10-30T03:00:00.000Z",
    totalCents: 1200,
    refundedCents: 0,
    currentQuoteId: "Q1",
    quote: {
      id: "Q1",
      priceVersion: 3,
      expiresAt: "2026-10-30T12:00:00.000Z",
      lines: [
        {
          key: "L1",
          relatedId: "F1",
          unit: "SHEET",
          quantity: 10,
          unitPriceCents: 50,
          amountCents: 500,
          service: "A4",
        },
        {
          key: "L2",
          relatedId: "F1",
          unit: "BOOKLET",
          quantity: 1,
          unitPriceCents: 100,
          amountCents: 100,
          service: "BINDING",
        },
      ],
      subtotalCents: 600,
      discountCents: 0,
      totalCents: 1200,
      deliveryFeeCents: 600,
      checkoutAccountId: "ACC-1",
      selectedEligibleSubtotalCents: 600,
      promotionRuleVersion: "v1",
      selectionMode: "AUTO",
      selectedPromotionType: "NONE",
      volumeDiscountCandidate: null,
      discounts: [],
      discountAllocations: [],
    },
    checkoutAccountId: "ACC-1",
    checkoutAuthKind: "REGISTERED",
    ownerAccountId: "ACC-1",
    ownerPrincipalId: "P-1",
    accessKind: "OWNER",
    files: [],
    packingStatus: "BLOCKED",
    addressReview: false,
    note: "",
    customerNote: "",
    priority: false,
    history: [],
    settlement: {
      settlementKind: "CASH_MANUAL",
      cashReceivedCents: 1200,
      discountCents: 0,
      confirmedAt: "2026-10-30T02:10:00.000Z",
      confirmedBy: "admin",
    },
    actualStartedAt: null,
    allowedActions: ["ORDER_VIEW", "FINAL_PDF_PREVIEW", "ORDER_AFTER_SALES"],
    ...overrides,
  };
}

for (const guest of [false, true]) {
  test(`${guest ? "游客" : "账号用户"}订单默认折叠打印文件，展开可查看最终 PDF`, async ({ page }, info) => {
    const names = ["课堂笔记.pdf", "实验数据.xlsx", "参考资料.docx", "课堂展示.pptx", "阅读材料.pdf", "复习提纲.pdf"];
    const files = names.map((name, index) => ({
      id: `file-${index}`, kind: "DOCUMENT", name, size: 48100, pages: 2,
      pdfUrl: "/api/v1/assets/dummy/content", printStatus: "COMPLETED",
      bindingType: index === 0 ? "PAPERCLIP" : "NONE",
      paperclipCount: index === 0 ? 3 : null,
      bindingStatus: index === 0 ? "COMPLETED" : "NOT_REQUIRED",
      segments: [{ id: "segment", range: "1–2", copies: 1, colorMode: "BW", sides: "DUPLEX", flip: "LONG_EDGE" }],
    }));
    await installApi(page, {
      guest,
      order: orderFixture({
        files,
        ...(guest ? { ownerAccountId: null, checkoutAccountId: null, accessKind: "GUEST_OWNER", checkoutAuthKind: "ANONYMOUS" } : {}),
      }),
    });
    await page.goto(appUrl("/u/orders/ORD-1"));
    const panel = page.locator("section.panel").filter({ has: page.getByRole("heading", { name: "打印文件", exact: true }) });
    const toggle = panel.getByRole("button", { name: "展开打印文件", exact: true });
    const strip = panel.locator(".order-file-strip");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(panel.getByRole("button", { name: "查看最终 PDF" })).toHaveCount(0);
    await expect(strip.locator("li")).toHaveText(["PDF", "XLSX", "DOCX", "PPTX", "PDF", "PDF"]);
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const bounds = await toggle.evaluate((control) => {
        const rect = control.getBoundingClientRect();
        const panel = control.closest(".panel")!;
        const box = panel.getBoundingClientRect();
        const strip = panel.querySelector(".order-file-strip")!.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          offset: scrollX,
          hitWidth: rect.width, hitHeight: rect.height, gap: rect.left - strip.right,
          rowDifference: Math.abs((rect.top + rect.bottom - strip.top - strip.bottom) / 2),
          rightOverflow: rect.right - box.right + parseFloat(getComputedStyle(panel).paddingRight),
        };
      });
      expect(bounds.scrollWidth).toBeLessThanOrEqual(width + 1);
      expect(bounds.offset).toBe(0);
      expect(bounds.hitWidth).toBeGreaterThanOrEqual(44);
      expect(bounds.hitHeight).toBeGreaterThanOrEqual(44);
      expect(bounds.gap).toBeGreaterThanOrEqual(8);
      expect(bounds.rowDifference).toBeLessThanOrEqual(1);
      expect(bounds.rightOverflow).toBeLessThanOrEqual(1);
      if (!guest && (width === 390 || width === 1440))
        await panel.screenshot({ path: info.outputPath(`customer-files-collapsed-${width}.png`) });
    }
    await toggle.click();
    await expect(panel.locator(".file-info strong")).toHaveText(names);
    await expect(panel.getByText("第 1–2 页 · 黑白 · 双面 · 1 份").first()).toBeVisible();
    const paperclip = panel.getByRole("img", { name: "每份回形针 3 枚" });
    await expect(paperclip).toHaveText("×3");
    if (!guest) {
      for (const width of [320, 375, 390, 430, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await paperclip.evaluate((element) => element.scrollIntoView({ block: "center" }));
        expect(await paperclip.evaluate((element) => {
          const mark = element.getBoundingClientRect();
          const panel = element.closest(".panel")!;
          const box = panel.getBoundingClientRect();
          const style = getComputedStyle(panel);
          const navigation = document.querySelector(".bottom-nav");
          const visibleBottom = navigation && getComputedStyle(navigation).display !== "none"
            ? navigation.getBoundingClientRect().top
            : innerHeight;
          return mark.left >= box.left + parseFloat(style.paddingLeft) - 1 &&
            mark.right <= box.right - parseFloat(style.paddingRight) + 1 &&
            mark.bottom <= visibleBottom + 1 &&
            scrollX === 0 && document.documentElement.scrollWidth <= innerWidth + 1;
        })).toBe(true);
        if (width === 320 || width === 1440)
          await panel.locator(".detail-file-settings").first().screenshot({ path: info.outputPath(`order-paperclip-${width}.png`) });
      }
    }
    await panel.getByRole("button", { name: "查看最终 PDF" }).first().click();
    const dialog = page.getByRole("dialog", { name: "订单最终 PDF" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await panel.getByRole("button", { name: "收起打印文件", exact: true }).click();
    await expect(panel.getByRole("button", { name: "查看最终 PDF" })).toHaveCount(0);
  });
}

type ApiState = {
  calls: Call[];
  order: Record<string, unknown>;
  cases: Record<string, unknown>[];
  deletionBlockers: string[];
  sessions: Record<string, unknown>[];
};

test("a customer saves the new building on a published delivery without review", async ({
  page,
}, info) => {
  const campus = {
    id: "east",
    name: "东校区",
    selectionEnabled: true,
    themeColor: "#a76a43",
  };
  const locations = [
    { id: "B1", name: "知行苑 1 栋" },
    { id: "B2", name: "知行苑 2 栋" },
  ];
  const state = await installApi(page, {
    order: orderFixture({
      status: "READY_FOR_DELIVERY",
      batchId: "batch-1",
      locationSnapshot: { ...locations[0], campusId: campus.id },
      allowedActions: ["ORDER_VIEW", "ORDER_CHANGE_LOCATION_PRE_DELIVERY"],
    }),
  });
  let holdNextRead = false;
  let staleReadStarted = false;
  let releaseStaleRead = () => {};
  await page.route("**/api/v1/orders/ORD-1", async (route) => {
    if (!holdNextRead) return route.fallback();
    holdNextRead = false;
    const staleOrder = state.order;
    await new Promise<void>((resolve) => {
      releaseStaleRead = resolve;
      staleReadStarted = true;
    });
    await route.fulfill({ json: envelope(staleOrder) }).catch(() => {
      // The successful save cancels this older request.
    });
  });
  await page.route("**/api/v1/public/map", (route) =>
    route.fulfill({
      json: envelope({
        campuses: [campus],
        items: locations.map((item) => ({
          ...item,
          campusId: campus.id,
          type: "DORMITORY",
          x: 0.5,
          y: 0.5,
          enabled: true,
        })),
      }),
    }),
  );
  await page.route("**/api/v1/orders/ORD-1/location", async (route) => {
    expect(route.request().method()).toBe("PATCH");
    expect(route.request().postDataJSON()).toEqual({
      expectedVersion: 3,
      locationId: "B2",
    });
    state.order = {
      ...state.order,
      version: 4,
      locationId: "B2",
      locationSnapshot: { ...locations[1], campusId: campus.id },
      addressReview: false,
    };
    await route.fulfill({ json: envelope(state.order) });
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  await page.getByRole("button", { name: "修改楼栋" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("选择同校区的新楼栋").selectOption("B2");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(dialog.getByText(/保存后立即更新配送楼栋/)).toBeVisible();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    if (width === 390 || width === 1440)
      await dialog.screenshot({
        path: info.outputPath(`building-update-form-${width}.png`),
      });
  }
  holdNextRead = true;
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect.poll(() => staleReadStarted).toBe(true);
  try {
    await dialog.getByRole("button", { name: "保存楼栋" }).click();
    await expect(dialog).toBeHidden();
  } finally {
    releaseStaleRead();
  }
  const destination = page
    .getByRole("definition")
    .filter({ hasText: locations[1].name });
  await expect(destination).toBeVisible();
  await expect(page.getByText(/地址待管理员复核/)).toHaveCount(0);

  state.order = {
    ...state.order,
    status: "DELIVERING",
    version: 5,
    allowedActions: ["ORDER_VIEW"],
  };
  await page.reload();
  await expect(destination).toBeVisible();
  await expect(page.getByRole("button", { name: "修改楼栋" })).toHaveCount(0);
});

async function installApi(
  page: Page,
  options: {
    order?: Record<string, unknown>;
    cases?: Record<string, unknown>[];
    deletionBlockers?: string[];
    admin?: boolean;
    guest?: boolean;
    guestAccessVersion?: number;
    sessions?: Record<string, unknown>[];
  } = {},
) {
  const state: ApiState = {
    calls: [],
    order: options.order || orderFixture(),
    cases: options.cases || [],
    deletionBlockers: options.deletionBlockers || [],
    sessions: options.sessions || [],
  };

  const json = (route: Route, data: unknown, status = 200) =>
    route.fulfill({
      status,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
      body: JSON.stringify(
        status >= 400
          ? errorEnvelope(
              (data as { code: string }).code,
              (data as { message: string }).message,
            )
          : envelope(data),
      ),
    });

  const guestSession = { role: "CUSTOMER", authKind: "ANONYMOUS" };
  let signedIn = !options.guest;
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = request.method();
    let body: unknown;
    try {
      body = request.postData() ? JSON.parse(request.postData()!) : undefined;
    } catch {
      body = request.postData();
    }
    state.calls.push({
      method,
      path,
      body,
      headers: request.headers(),
    });

    if (path === "/customer/auth/logout" && method === "POST") {
      signedIn = false;
      return json(route, { success: true });
    }
    if (path === "/customer/auth/me")
      return json(route, signedIn ? customerSession : guestSession);
    if (path === "/auth/me")
      return options.admin
        ? json(route, {
            id: "staff-1",
            role: "ADMIN",
            name: "验收管理员",
            capabilities: ["customer.manage"],
            emailVerified: true,
          })
        : json(route, { code: "AUTH_REQUIRED", message: "未登录" }, 401);
    if (path === "/customer/session")
      return json(route, options.guest ? guestSession : customerSession);
    if (path === "/customer/orders/ORD-1/guest-access" && options.guest)
      return json(route, {
        status: "ACTIVE",
        serverNow: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 13 * 86_400_000).toISOString(),
        canClaimOnDevice: true,
        version: options.guestAccessVersion ?? 1,
      });
    if (path === "/order-access/exchange" && method === "POST") {
      const payload = body as { orderId?: string; accessToken?: string };
      if (payload.orderId !== "ORD-1" || payload.accessToken !== "t".repeat(64))
        return json(
          route,
          { code: "ORDER_GRANT_INVALID", message: "链接无效" },
          401,
        );
      return json(route, {
        order: state.order,
        access: {
          orderId: "ORD-1",
          sourceGrantId: "root",
          scopes: ["ORDER_VIEW", "FINAL_PDF_PREVIEW"],
          allowedActions: ["ORDER_VIEW"],
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        },
      });
    }
    if (path === "/public/config") return json(route, publicConfig);
    if (path === "/public/map")
      return json(route, {
        items: [
          {
            id: "B1",
            name: "知行苑 1 栋",
            type: "DORMITORY",
            x: 50,
            y: 50,
            enabled: true,
          },
        ],
        mapUrl: "",
      });
    if (path === "/public/slots")
      return json(route, {
        items: [
          {
            id: "S1",
            date: "2026-10-30",
            weekday: "星期四",
            name: "晚间配送",
            start: "19:00",
            end: "20:00",
            enabled: true,
            capacity: 5,
            occupied: 2,
            remaining: 3,
            selectable: true,
            version: 2,
          },
        ],
      });
    if (path === "/customer/account")
      return json(route, customerSession.account);
    if (path === "/customer/account/sessions" && method === "GET")
      return json(route, { items: state.sessions });
    if (path === "/customer/account/sessions/revoke" && method === "POST") {
      const sessionId = (body as { sessionId?: string })?.sessionId;
      state.sessions =
        sessionId === "ALL_OTHERS"
          ? state.sessions.filter((item) => item.current)
          : state.sessions.filter((item) => item.id !== sessionId);
      return json(route, { success: true });
    }
    if (path === "/customer/account/deletion-request" && method === "POST") {
      if (state.deletionBlockers.length)
        return json(route, {
          status: "BLOCKED",
          blockers: state.deletionBlockers,
          message: "有未完成事项",
        });
      const created = {
        id: "DEL-1",
        deletionRequestId: "DEL-1",
        status: "RECOVERY",
        requestedAt: "2026-10-30T04:10:00.000Z",
        recoveryUntil: "2026-11-06T04:10:00.000Z",
        canRecover: true,
        recovered: false,
        message:
          "注销申请已进入 7 天恢复期；此期间使用账号密码登录可恢复账号。期满后将按数据保留与账务规则完成注销，不会立即不可逆删除。",
        reason: (body as { reason?: string })?.reason || "",
        blockers: [],
      };
      return json(route, created);
    }
    if (path === "/orders/ORD-1/after-sales" && method === "GET")
      return json(route, { items: state.cases, nextCursor: null });
    if (path === "/orders/ORD-1/supplementary-charges" && method === "GET")
      return json(route, { items: [] });
    if (path === "/orders/ORD-1/after-sales" && method === "POST") {
      const payload = body as {
        responsibility: string;
        solution: string;
        reason: string;
        affectedItems?: { lineKey: string; quantity: number }[];
      };
      const created = {
        id: "AS-NEW",
        orderId: "ORD-1",
        version: 1,
        status: "REQUESTED",
        source: "CUSTOMER",
        responsibility: payload.responsibility,
        solution: payload.solution,
        reason: payload.reason,
        suggestedCents: 500,
        approvedCents: null,
        adjustmentBasis: "",
        data: payload.affectedItems
          ? { affectedItems: payload.affectedItems }
          : {},
        createdAt: "2026-10-30T04:20:00.000Z",
      };
      state.cases = [
        created,
        ...state.cases.filter((item) => item.id !== created.id),
      ];
      return json(route, created);
    }
    const choice = path.match(
      /^\/orders\/ORD-1\/after-sales\/([^/]+)\/choice$/,
    );
    if (choice && method === "POST") {
      const id = decodeURIComponent(choice[1]);
      const payload = body as { expectedVersion: number; solution: string };
      state.cases = state.cases.map((item) =>
        item.id === id
          ? {
              ...item,
              solution: payload.solution,
              version: item.version + 1,
              data: {
                ...(item.data as object),
                customerChoiceAt: "2026-10-30T04:21:00.000Z",
              },
            }
          : item,
      );
      return json(
        route,
        state.cases.find((item) => item.id === id),
      );
    }
    if (path === "/orders/ORD-1" && method === "GET")
      return json(route, state.order);
    return json(
      route,
      { code: "NOT_FOUND", message: `未在契约测试中模拟 ${method} ${path}` },
      404,
    );
  });
  return state;
}

for (const scenario of [
  { status: "PENDING_CONFIRMATION", title: "订单费用", key: "payment" },
  {
    status: "READY_FOR_DELIVERY",
    title: "配送时段",
    key: "ready-for-delivery",
  },
  { status: "DELIVERING", title: "配送时段", key: "delivering" },
  { status: "DELIVERED", title: "交付凭证", key: "delivered" },
] as const) {
  test(`order detail prioritizes ${scenario.key} in its reading order`, async ({
    page,
  }, info) => {
    const photoUrl = "/assets/study-desk-mobile.webp";
    await installApi(page, {
      order: orderFixture({
        status: scenario.status,
        ...(scenario.key === "payment" ? { settlement: null } : {}),
        ...(scenario.key === "ready-for-delivery"
          ? { addressReview: true }
          : {}),
        ...(scenario.key === "delivered"
          ? {
              proof: {
                photoUrl,
                deliveredAt: "2026-10-30T11:10:00Z",
                placementNote: "放在门厅靠窗的桌上",
                skipLocationReason: "室内无定位",
              },
            }
          : {}),
      }),
    });
    await page.goto(appUrl("/u/orders/ORD-1"));
    const panel = page.locator("section.panel").filter({
      has: page.getByRole("heading", { name: scenario.title, exact: true }),
    });
    await expect(panel).toBeVisible();
    const timeline = page.locator(".order-timeline");
    const files = page.getByRole("heading", { name: "打印文件", exact: true });
    const payment = panel.getByRole("link", {
      name: "联系管理员付款",
      exact: true,
    });
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const panelBounds = (await panel.boundingBox())!;
      const timelineBounds = (await timeline.boundingBox())!;
      expect(panelBounds.y).toBeGreaterThanOrEqual(
        timelineBounds.y + timelineBounds.height - 1,
      );
      expect(panelBounds.y).toBeLessThan((await files.boundingBox())!.y);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width + 1);
      if (scenario.key === "payment") {
        const total = panel.getByText("合计应付", { exact: true });
        await expect(total).toBeVisible();
        const actionBounds = (await payment.boundingBox())!;
        expect(actionBounds.height).toBeGreaterThanOrEqual(44);
        expect(actionBounds.y).toBeLessThan(
          (await panel.getByText("费用小计").boundingBox())!.y,
        );
        const card = await panel.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return {
            left: rect.left + parseFloat(style.paddingLeft),
            right: rect.right - parseFloat(style.paddingRight),
          };
        });
        expect(actionBounds.x).toBeGreaterThanOrEqual(card.left - 1);
        expect(actionBounds.x + actionBounds.width).toBeLessThanOrEqual(
          card.right + 1,
        );
      }
      if (
        scenario.key === "ready-for-delivery" ||
        scenario.key === "delivering"
      ) {
        await expect(
          panel.getByText("知行苑 1 栋", { exact: true }),
        ).toBeVisible();
      }
      if (scenario.key === "ready-for-delivery") {
        await expect(
          page
            .locator(".detail-status")
            .getByText("地址待管理员复核", { exact: true }),
        ).toBeVisible();
      }
      if (scenario.key === "delivered") {
        await expect(
          panel.getByRole("img", { name: "资料实际交付照片" }),
        ).toBeVisible();
        await expect(
          panel.getByText("放在门厅靠窗的桌上", { exact: true }),
        ).toBeVisible();
      }
      if (width === 390 || width === 1440) {
        await page.screenshot({
          path: info.outputPath(`${scenario.key}-${width}.png`),
        });
      }
    }
  });
}

test("客户查看带编号的交付照片并保存服务器返回的原文件", async ({ page }, info) => {
  const photoUrl = "/api/v1/assets/signed-photo/content";
  await installApi(page, { order: orderFixture({
    status: "DELIVERED",
    proof: { photoUrl, deliveredAt: "2026-10-30T11:10:00Z", placementNote: "门厅" },
  }) });
  const jpeg = await page.screenshot({ type: "jpeg", clip: { x: 0, y: 0, width: 300, height: 420 } });
  await page.route("**" + photoUrl, (route) => route.fulfill({
    body: jpeg, contentType: "image/jpeg", headers: { "X-Delivery-Receipt": "DP-0123456789ABCDEF" },
  }));
  await page.goto(appUrl("/u/orders/ORD-1"));
  await page.getByRole("button", { name: "查看交付照片大图" }).click();
  const dialog = page.getByRole("dialog", { name: "交付照片" });
  await expect(dialog.getByText("服务端校验通过")).toBeVisible();
  await expect(dialog.getByText("DP-0123456789ABCDEF")).toBeVisible();
  const save = dialog.getByRole("link", { name: "保存凭证" });
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
    await expect(save).toBeInViewport();
    expect(await dialog.evaluate((box) => {
      const style = getComputedStyle(box);
      const b = box.getBoundingClientRect();
      const left = b.left + parseFloat(style.paddingLeft);
      const right = b.right - parseFloat(style.paddingRight);
      return document.documentElement.scrollWidth <= innerWidth + 1 && scrollX === 0 &&
        [...box.querySelectorAll("img,button,a,strong,small")].every((el) => {
          const r = el.getBoundingClientRect();
          return r.left >= left-1 && r.right <= right+1 &&
            (!el.matches("a,button") || Math.min(r.width, r.height) >= 44);
        });
    })).toBe(true);
    await dialog.screenshot({ path: info.outputPath(`receipt-${width}.png`), scale: "css" });
  }
  const downloaded = page.waitForEvent("download");
  await save.click();
  const file = await downloaded;
  expect(file.suggestedFilename()).toBe("DP-0123456789ABCDEF.jpg");
  const chunks: Buffer[] = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  expect(Buffer.concat(chunks).equals(jpeg)).toBe(true);
});

test("guest order access notice keeps its position when payment is prioritized", async ({
  page,
}, info) => {
  await installApi(page, {
    guest: true,
    order: orderFixture({
      status: "PENDING_CONFIRMATION",
      settlement: null,
      ownerAccountId: null,
      checkoutAccountId: null,
      checkoutAuthKind: "ANONYMOUS",
      accessKind: "GUEST_OWNER",
      allowedActions: ["ORDER_VIEW", "ORDER_CANCEL_PENDING"],
    }),
  });
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(appUrl("/u/orders/ORD-1"));
  const notice = page.getByRole("status", { name: "游客订单访问期限" });
  await expect(
    notice.getByText("游客订单链接默认有效 14 天", { exact: true }),
  ).toBeVisible();
  await expect(
    notice.getByRole("link", { name: "注册或登录，保存到我的订单" }),
  ).toBeVisible();
  const heading = page.getByRole("heading", { name: "订单详情", exact: true });
  expect((await notice.boundingBox())!.y).toBeLessThan(
    (await heading.boundingBox())!.y,
  );
  const payment = page.getByRole("link", {
    name: "联系管理员付款",
    exact: true,
  });
  const actionBounds = (await payment.boundingBox())!;
  expect(actionBounds.y).toBeLessThan(
    (await page
      .getByRole("heading", { name: "打印文件", exact: true })
      .boundingBox())!.y,
  );
  expect(actionBounds.y + actionBounds.height).toBeLessThanOrEqual(
    (await page.locator(".bottom-nav").boundingBox())!.y + 1,
  );
  await page.screenshot({ path: info.outputPath("guest-payment-390.png") });
});

const guestOrderFixture = () =>
  orderFixture({
    status: "PENDING_CONFIRMATION",
    settlement: null,
    ownerAccountId: null,
    checkoutAccountId: null,
    checkoutAuthKind: "ANONYMOUS",
    accessKind: "GUEST_OWNER",
    allowedActions: ["ORDER_VIEW"],
  });

for (const customerNote of ["", "请放在一楼取件架"]) {
  test(`contact copy recovers an active guest link in a new tab (note: ${!!customerNote})`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            (window as any).guestCopiedText = text;
          },
        },
      });
    });
    await installApi(page, {
      guest: true,
      order: { ...guestOrderFixture(), customerNote },
    });
    const token = "t".repeat(64);
    await page.route(
      "**/api/v1/customer/orders/ORD-1/guest-access/open",
      (route) =>
        route.fulfill({
          json: {
            data: { orderId: "ORD-1", accessToken: token },
            requestId: "copy",
          },
        }),
    );
    await page.goto(appUrl("/u/orders/ORD-1/contact"));
    await page.getByRole("button", { name: "复制联系文案" }).click();
    await expect
      .poll(() => page.evaluate(() => (window as any).guestCopiedText))
      .toContain(
        `订单访问链接：${new URL(page.url()).origin}/u/order-link?orderId=ORD-1#token=${token}`,
      );
    if (customerNote)
      expect(
        await page.evaluate(() => (window as any).guestCopiedText),
      ).not.toContain(customerNote);
  });
}

test("a guest link saved at exchange survives reload and is copied with its token", async ({
  page,
}) => {
  await page.addInitScript(() => {
    class TestClipboardItem {
      items: Record<string, Blob | Promise<Blob>>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items;
      }
      async getType(type: string) {
        return await this.items[type];
      }
    }
    Object.defineProperty(window, "ClipboardItem", {
      configurable: true,
      value: TestClipboardItem,
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as any).guestCopiedText = text;
        },
        write: async ([item]: ClipboardItem[]) => {
          (window as any).guestCopiedText = await (
            await item.getType("text/plain")
          ).text();
        },
      },
    });
  });
  const token = "t".repeat(64);
  await installApi(page, { guest: true, order: guestOrderFixture() });
  await page.goto(appUrl(`/u/order-link?orderId=ORD-1#token=${token}`));
  await expect(
    page.getByRole("heading", { name: "订单详情", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("dormprint:savedAccessLinks:v1"),
    ),
  ).toContain(`#token=${token}`);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = sessionStorage.getItem("dormprint:savedAccessLinks:v1");
        return raw ? JSON.parse(raw)["ORD-1"]?.version : null;
      }),
    )
    .toBe(1);

  await page.reload();
  await expect(
    page.getByRole("heading", { name: "订单详情", exact: true }),
  ).toBeVisible();
  await page
    .locator(".detail-code")
    .getByRole("button", { name: "复制联系文案", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => (window as any).guestCopiedText as string))
    .toContain(
      `订单访问链接：${new URL(appUrl("/")).origin}/u/order-link?orderId=ORD-1#token=${token}`,
    );
  const copied = await page.evaluate(
    () => (window as any).guestCopiedText as string,
  );
  expect(copied).toContain("\n游客订单\n");
  expect(copied).not.toContain("请联系管理员获取订单访问链接");

  // The copied URL alone is enough in a fresh browser profile: no session
  // storage or cookies from this tab are shared.
  const sharedLink = copied.match(/订单访问链接：(\S+)/)?.[1];
  expect(sharedLink).toBeTruthy();
  const otherContext = await page.context().browser()!.newContext();
  const otherPage = await otherContext.newPage();
  await installApi(otherPage, { guest: true, order: guestOrderFixture() });
  await otherPage.goto(sharedLink!);
  await expect(
    otherPage.getByRole("heading", { name: "订单详情", exact: true }),
  ).toBeVisible();
  await otherContext.close();
});

test("a reset guest link is not copied and the guest label stays", async ({
  page,
}) => {
  await page.addInitScript(() => {
    sessionStorage.setItem(
      "dormprint:savedAccessLinks:v1",
      JSON.stringify({
        "ORD-1": {
          url: `https://print.example/u/order-link?orderId=ORD-1#token=${"t".repeat(64)}`,
          version: 1,
        },
      }),
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as any).guestCopiedText = text;
        },
        write: async ([item]: ClipboardItem[]) => {
          (window as any).guestCopiedText = await (
            await item.getType("text/plain")
          ).text();
        },
      },
    });
  });
  await installApi(page, {
    guest: true,
    guestAccessVersion: 2,
    order: guestOrderFixture(),
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  await expect(
    page.getByRole("heading", { name: "订单详情", exact: true }),
  ).toBeVisible();
  await page
    .locator(".detail-code")
    .getByRole("button", { name: "复制联系文案", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => (window as any).guestCopiedText as string))
    .not.toContain("订单访问链接");
  expect(
    await page.evaluate(() => (window as any).guestCopiedText as string),
  ).toMatch(/\n\n游客订单\n网站访问链接：https?:\/\/[^#]+$/);
});

test("a newly issued link after reset can be copied with its own version", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as any).guestCopiedText = text;
        },
        write: async ([item]: ClipboardItem[]) => {
          (window as any).guestCopiedText = await (
            await item.getType("text/plain")
          ).text();
        },
      },
    });
  });
  const token = "t".repeat(64);
  await installApi(page, {
    guest: true,
    guestAccessVersion: 2,
    order: guestOrderFixture(),
  });
  await page.goto(appUrl(`/u/order-link?orderId=ORD-1#token=${token}`));
  await expect(
    page.getByRole("heading", { name: "订单详情", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = sessionStorage.getItem("dormprint:savedAccessLinks:v1");
        return raw ? JSON.parse(raw)["ORD-1"]?.version : null;
      }),
    )
    .toBe(2);

  await page
    .locator(".detail-code")
    .getByRole("button", { name: "复制联系文案", exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => (window as any).guestCopiedText as string))
    .toContain(
      `订单访问链接：${new URL(appUrl("/")).origin}/u/order-link?orderId=ORD-1#token=${token}`,
    );
  const copied = await page.evaluate(
    () => (window as any).guestCopiedText as string,
  );
  expect(copied).toContain("\n游客订单\n");
});

test("timed-out orders show the close reason immediately and stop inviting payment", async ({
  page,
}, info) => {
  const reason = "超过待确认期限自动关闭";
  await installApi(page, {
    order: orderFixture({
      status: "CANCELLED",
      settlement: null,
      history: [
        {
          title: "订单已关闭",
          description: reason,
          time: "2026-10-30T03:00:00Z",
        },
      ],
      allowedActions: ["ORDER_VIEW"],
    }),
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  const status = page.locator(".detail-status");
  await expect(status.getByText(reason, { exact: true })).toBeVisible();
  await expect(status.getByText(/如已转账，请联系管理员/)).toBeVisible();
  await expect(page.getByText("原订单金额", { exact: true })).toBeVisible();
  await expect(
    page.getByText(/订单已确认收款或进入履约|未结算订单请直接在订单费用中撤销/),
  ).toHaveCount(0);
  await page.goto(appUrl("/u/orders/ORD-1/contact"));
  await expect(
    page.getByRole("heading", { name: "订单已关闭", exact: true }),
  ).toBeVisible();
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "查看订单详情" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "联系管理员", exact: true }),
  ).toHaveAttribute("href", "/u/help#contact-admin");
  await expect(
    page.getByText(/本次应付|核对线下付款，确认后安排打印|查看是否已确认/),
  ).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440)
      await page.screenshot({
        path: info.outputPath(`closed-contact-${width}.png`),
      });
  }
});

test("delivery exceptions explain the current issue in the status card", async ({
  page,
}) => {
  await installApi(page, {
    order: orderFixture({
      status: "DELIVERY_EXCEPTION",
      blockers: [{ code: "DELIVERY_EXCEPTION", message: "楼栋暂时无法进入" }],
    }),
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  const status = page.locator(".detail-status");
  await expect(
    status.getByText("楼栋暂时无法进入", { exact: true }),
  ).toBeVisible();
  await expect(status.getByText(/如需协调，请联系管理员/)).toBeVisible();
});

test("order after-sales requires allowedActions, posts exact DTOs and separates applied/approved/registered refund", async ({
  page,
}) => {
  const cases = [
    {
      id: "AS-CHOICE",
      orderId: "ORD-1",
      version: 4,
      status: "REQUESTED",
      source: "ADMIN",
      responsibility: "MERCHANT",
      solution: "REFUND",
      reason: "商家核实错印",
      suggestedCents: 600,
      approvedCents: 600,
      adjustmentBasis: "按受影响 A4 项目折后金额",
      data: {},
      createdAt: "2026-10-29T04:00:00.000Z",
    },
    {
      id: "AS-APPROVED",
      orderId: "ORD-1",
      version: 5,
      status: "REFUND_APPROVED",
      source: "CUSTOMER",
      responsibility: "MERCHANT",
      solution: "REFUND",
      reason: "装订散页",
      suggestedCents: 400,
      approvedCents: 500,
      adjustmentBasis: "管理员自定义调整：补装订损耗",
      data: {},
      createdAt: "2026-10-29T04:30:00.000Z",
    },
    {
      id: "AS-DONE",
      orderId: "ORD-1",
      version: 7,
      status: "REFUNDED",
      source: "CUSTOMER",
      responsibility: "MERCHANT",
      solution: "REFUND",
      reason: "缺页",
      suggestedCents: 500,
      approvedCents: 600,
      adjustmentBasis: "管理员自定义调整：补打纸张损耗",
      data: {
        refundAmountCents: 600,
        refundRecordedAt: "2026-10-30T03:30:00.000Z",
      },
      refund: {
        amountCents: 600,
        registeredAt: "2026-10-30T03:30:00.000Z",
      },
      createdAt: "2026-10-28T04:00:00.000Z",
    },
  ];
  const state = await installApi(page);

  await page.goto(appUrl("/u/orders/ORD-1"));
  await expect(page.getByRole("heading", { name: "订单详情" })).toBeVisible();
  const pendingChoice = page.getByRole("button", {
    name: "选择售后处理方式",
    exact: true,
  });
  await expect(page.getByRole("button", { name: "申请售后", exact: true })).toBeVisible();
  await expect(page.getByText("还没有售后记录")).toHaveCount(0);
  await expect(pendingChoice).toHaveCount(0);
  state.cases = cases;
  state.order = { ...state.order, version: 4 };
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await expect(pendingChoice).toBeVisible();
  expect((await pendingChoice.boundingBox())!.y).toBeLessThan(
    (await page
      .getByRole("heading", { name: "打印文件", exact: true })
      .boundingBox())!.y,
  );
  await pendingChoice.click();
  await expect(
    page.getByRole("button", { name: "免费重做 / 补打" }),
  ).toBeFocused();
  await expect(page.getByText("当前配送时段", { exact: true })).toBeVisible();
  const afterSales = page
    .locator("section.panel")
    .filter({ hasText: "售后与退款" });
  await expect(afterSales).toBeVisible();
  await afterSales.getByRole("button", { name: "申请售后" }).click();
  const form = afterSales.locator(".v1-form");
  await form.getByRole("button", { name: "商家责任" }).click();
  await form
    .getByRole("button", { name: "免费重做 / 补打", exact: true })
    .click();
  await form.getByLabel("申请原因 *").fill("第 3 页漏印，申请补打受影响部分");
  await form.locator(".v1-affected input[type=checkbox]").first().check();
  await form.locator(".v1-affected input[type=number]").fill("2");
  await form.getByRole("button", { name: "提交售后申请" }).click();

  await expect
    .poll(
      () =>
        state.calls.filter(
          (call) =>
            call.path === "/orders/ORD-1/after-sales" && call.method === "POST",
        ).length,
    )
    .toBe(1);
  const created = state.calls.find(
    (call) =>
      call.path === "/orders/ORD-1/after-sales" && call.method === "POST",
  );
  expect(created?.body).toEqual({
    expectedVersion: 4,
    responsibility: "MERCHANT",
    solution: "REPRINT",
    reason: "第 3 页漏印，申请补打受影响部分",
    affectedItems: [{ lineKey: "L1", quantity: 2 }],
  });

  await expect(page.getByText("已提交，等待管理员核实").first()).toBeVisible();
  await expect(
    page.getByText("管理员已核实商家责任，请选择处理方式：").first(),
  ).toBeVisible();
  await expect(
    page.locator(".v1-status").filter({ hasText: "管理员已登记退款" }),
  ).toHaveCount(1);
  await expect(
    page
      .locator(".v1-status")
      .filter({ hasText: "已批准退款，等待管理员线下登记" }),
  ).toHaveCount(1);
  await expect(
    page.getByText("调整依据：管理员自定义调整：补装订损耗"),
  ).toBeVisible();
  await expect(page.locator(".order-detail-page aside .notice")).toHaveCount(0);
  await expect(
    page.getByText("调整依据：管理员自定义调整：补打纸张损耗"),
  ).toBeVisible();

  await page
    .locator(".v1-case")
    .filter({ hasText: "商家核实错印" })
    .getByRole("button", { name: "退受影响部分" })
    .click();
  await expect
    .poll(
      () => state.calls.filter((call) => call.path.endsWith("/choice")).length,
    )
    .toBe(1);
  const choice = state.calls.find((call) => call.path.endsWith("/choice"));
  expect(choice?.body).toEqual({ expectedVersion: 4, solution: "REFUND" });
  await expect(pendingChoice).toHaveCount(0);
});

test("订单只显示实际费用和可用的售后操作", async ({ page }, info) => {
  await installApi(page, {
    order: orderFixture({
      actualStartedAt: "2026-10-30T03:30:00Z",
      files: [{
        id: "F1", kind: "DOCUMENT", name: "课堂笔记.pdf", size: 48100, pages: 10,
        bindingType: "NONE", bindingStatus: "NOT_REQUIRED", printStatus: "ATTEMPTED",
        segments: [{ id: "segment", range: "1–10", copies: 1, colorMode: "BW", sides: "SIMPLEX" }],
      }],
    }),
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  const fee = page.locator("section.panel").filter({ hasText: "订单费用" });
  const service = page.locator("section.panel").filter({ hasText: "售后与退款" });
  const toggle = service.getByRole("button", { name: "申请售后", exact: true });
  await expect(fee.locator(".price-total strong")).toHaveText("¥12.00");
  await expect(toggle).toBeVisible();
  await expect(service.locator(".notice, .empty, .loading")).toHaveCount(0);
  await expect(fee.locator(".notice")).toHaveCount(0);
  await expect(page.getByText(/保存订单访问方式|如有疑问，请向管理员|暂无补充费用/)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "补充费用" })).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    if (width >= 768) {
      expect(await page.locator(".site-header nav a").evaluateAll(links => links.every(link => {
        const range = document.createRange();
        range.selectNodeContents(link);
        return range.getBoundingClientRect().height < 25;
      }))).toBe(true);
    }
    await page.screenshot({ path: info.outputPath(`order-compact-${width}.png`), fullPage: true, scale: "css" });
    await toggle.click();
    await expect(service.getByRole("button", { name: "自身原因" })).toBeDisabled();
    await expect(service.getByRole("button", { name: "商家责任" })).toHaveAttribute("aria-pressed", "true");
    await service.getByRole("checkbox").first().check();
    for (const panel of [fee, service]) {
      const errors = await panel.evaluate((card) => {
        const r = card.getBoundingClientRect();
        const css = getComputedStyle(card);
        return [...card.querySelectorAll("button, textarea, input[type=number], .checkbox-label, .price-rows > div, .price-total strong")].filter((el) => {
          const box = el.getBoundingClientRect();
          return box.left < r.left + parseFloat(css.paddingLeft) - 1 ||
            box.right > r.right - parseFloat(css.paddingRight) + 1 ||
            (el.matches("button, textarea, input, label") && Math.min(box.height, box.width) < 44) ||
            (el.matches("textarea, input") && parseFloat(getComputedStyle(el).fontSize) < 16);
        }).map(el => el.outerHTML);
      });
      expect(errors).toEqual([]);
    }
    expect(await page.evaluate(() => scrollX === 0 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await service.evaluate(el => el.scrollIntoView({ block: "center" }));
    const submit = service.getByRole("button", { name: "提交售后申请" });
    await expect(submit).toBeInViewport({ ratio: 1 });
    if (width < 768) {
      const nav = (await page.locator(".bottom-nav").boundingBox())!;
      const button = (await submit.boundingBox())!;
      expect(button.y + button.height).toBeLessThanOrEqual(nav.y);
    }
    await service.screenshot({ path: info.outputPath(`order-request-${width}.png`), scale: "css" });
    await service.getByRole("button", { name: "收起申请" }).click();
  }
});

test("read-only or disallowed order never exposes after-sales creation", async ({
  page,
}) => {
  await installApi(page, {
    order: orderFixture({
      allowedActions: ["ORDER_VIEW", "FINAL_PDF_PREVIEW"],
    }),
    cases: [],
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  await expect(page.getByRole("heading", { name: "订单费用" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "售后与退款" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "申请售后" })).toHaveCount(0);
});

test("account settings has two identity actions and mobile-only rewards navigation", async ({
  page,
}, info) => {
  await installApi(page);
  await page.goto(appUrl("/u/account"));
  const identity = page.locator("section.panel").filter({
    has: page.getByRole("heading", { name: "订单与身份", exact: true }),
  });
  await expect(identity.getByRole("button")).toHaveCount(0);
  await expect(identity.getByRole("link")).toHaveText([
    "前往本机订单",
    "注销账号",
  ]);
  await expect(
    page.getByRole("heading", { name: "导出我的个人资料" }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "提交注销申请" })).toHaveCount(
    0,
  );
  await expect(page.getByRole("button", { name: "退出客户账号" })).toHaveCount(
    0,
  );

  const trigger = page.getByRole("button", { name: "我的账户", exact: true });
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width + 1);
    await expect(identity.getByRole("link")).toHaveCount(2);
    const heights = await identity
      .locator(".account-actions .btn")
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getBoundingClientRect().height),
      );
    for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
    await trigger.click();
    const menu = page.locator(".account-menu-panel");
    for (const label of ["我的优惠", "邀请好友"]) {
      const link = menu.getByRole("link", { name: label });
      if (width <= 767) {
        await expect(link).toBeVisible();
        expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      } else await expect(link).toBeHidden();
    }
    if (width === 390 || width === 1440) {
      await identity.screenshot({
        path: info.outputPath(`account-identity-${width}.png`),
        scale: "css",
      });
      await trigger.scrollIntoViewIfNeeded();
      await menu.screenshot({
        path: info.outputPath(`account-menu-${width}.png`),
        scale: "css",
      });
    }
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
  await page.goto(appUrl("/u/account/security"));
  const logout = page.getByRole("button", {
    name: "退出客户账号",
    exact: true,
  });
  await expect(logout).toBeVisible();
  await logout.click();
  await expect(page).toHaveURL(/\/u\/$/);
  await expect(
    page.getByRole("link", { name: "登录 / 注册" }).first(),
  ).toBeVisible();
});

test("account deletion keeps the form visible when unfinished work blocks it", async ({
  page,
}, info) => {
  await installApi(page, { deletionBlockers: ["ACTIVE_ORDER:ORD-1"] });
  await page.goto(appUrl("/u/account/deletion"));
  const panel = page.locator(".account-deletion-panel");
  const reason = panel.getByLabel("注销原因（选填）");
  const confirm = panel.getByRole("checkbox");
  const submit = panel.getByRole("button", { name: "提交注销申请" });
  await reason.fill("测试未结束订单");
  await confirm.check();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width + 1);
    expect(
      await reason.evaluate((input) =>
        parseFloat(getComputedStyle(input).fontSize),
      ),
    ).toBeGreaterThanOrEqual(16);
    expect((await submit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (width === 390 || width === 1440)
      await panel.screenshot({
        path: info.outputPath(`account-deletion-${width}.png`),
        scale: "css",
      });
  }
  await submit.click();
  await expect(panel.getByText("暂不能注销：仍有未完成的订单")).toBeVisible();
  await expect(reason).toHaveValue("测试未结束订单");
  await expect(page).toHaveURL(/\/account\/deletion$/);
});

test("an uncertain deletion asks to verify the session before resubmitting", async ({
  page,
}) => {
  await installApi(page);
  await page.route("**/api/v1/customer/account/deletion-request", (route) =>
    route.fulfill({
      status: 503,
      json: errorEnvelope("SERVICE_UNAVAILABLE", "请求结果未知"),
    }),
  );
  await page.goto(appUrl("/u/account/deletion"));
  const panel = page.locator(".account-deletion-panel");
  await panel.getByRole("checkbox").check();
  const submit = panel.getByRole("button", { name: "提交注销申请" });
  await submit.click();
  await expect(panel.getByRole("alert")).toContainText(
    "请刷新页面核实登录状态",
  );
  await expect(panel.getByRole("button", { name: "刷新页面" })).toBeVisible();
  await expect(submit).toBeDisabled();
});

test("admin customer search submits an email and shows it on list and detail", async ({
  page,
}, info) => {
  await installApi(page, { admin: true });
  const email =
    "averylongcustomeremailaddressfortesting@school-print.example.test";
  const customer = {
    ...customerSession.account,
    id: "a1b2c3d4-1234-4abc-8def-123456789abc",
    email,
    createdAt: "2026-10-30T04:00:00Z",
    orderCount: 2,
    couponCount: 1,
    referralCount: 0,
    inviteCode: "TEST",
    allowedActions: [],
    orders: [],
  };
  const searches: URLSearchParams[] = [];
  await page.route("**/api/v1/admin/customers**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/customers")) {
      const query = url.searchParams.get("q") ?? "";
      searches.push(url.searchParams);
      return route.fulfill({
        json: envelope({
          items: email.includes(query.toLowerCase()) ? [customer] : [],
        }),
      });
    }
    return route.fulfill({ json: envelope(customer) });
  });
  await page.goto(appUrl("/manage/customers"));
  const search = page.getByRole("combobox", { name: "客户搜索" });
  const submit = page.getByRole("button", { name: "筛选客户" });
  const more = page.getByRole("button", { name: /更多筛选/ });
  const verified = page.getByLabel("邮箱验证");
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(verified).toBeHidden();
  await expect(search).toHaveAttribute("placeholder", "客户名称、编号或邮箱");
  await search.fill("AVERYLONGCUSTOMER");
  await expect(
    page.getByRole("option", { name: new RegExp(email) }),
  ).toBeVisible();
  await search.press("ArrowDown");
  await expect(search).toHaveAttribute("aria-activedescendant", /-options-0$/);
  await search.press("Enter");
  await expect(search).toHaveValue(email);
  await expect(page.getByRole("listbox")).toBeHidden();
  await search.fill("SCHOOL-PRINT.EXAMPLE.TEST");
  await submit.click();
  await expect
    .poll(() => searches.at(-1)?.get("q"))
    .toBe("SCHOOL-PRINT.EXAMPLE.TEST");
  const table = page.locator(".growth-table-wrap");
  await expect(table.getByText(email, { exact: true })).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await search.evaluate((input) => {
      const panel = input.closest(".panel")!;
      const { left, right } = panel.getBoundingClientRect();
      const { paddingLeft, paddingRight } = getComputedStyle(panel);
      const box = input.getBoundingClientRect();
      return {
        fits:
          box.left >= left + parseFloat(paddingLeft) - 1 &&
          box.right <= right - parseFloat(paddingRight) + 1,
        scrollWidth: document.documentElement.scrollWidth,
        height: box.height,
        font: parseFloat(getComputedStyle(input).fontSize),
      };
    });
    expect(metrics.fits).toBe(true);
    expect(metrics.scrollWidth).toBeLessThanOrEqual(width + 1);
    expect(metrics.height).toBeGreaterThanOrEqual(44);
    expect(metrics.font).toBeGreaterThanOrEqual(16);
    if (width === 390 || width === 1440)
      await search.locator("xpath=ancestor::section").screenshot({
        path: info.outputPath(`customer-search-${width}.png`),
        scale: "css",
      });
  }
  await more.click();
  await expect(verified).toBeVisible();
  await verified.selectOption("true");
  await page.getByLabel("账号状态").selectOption("ACTIVE");
  await more.click();
  await expect(verified).toBeHidden();
  await search.press("Enter");
  await expect.poll(() => searches.at(-1)?.get("verified")).toBe("true");
  expect(searches.at(-1)?.get("status")).toBe("ACTIVE");
  await expect(more).toContainText("2 项");
  await more.click();
  await expect(verified).toHaveValue("true");
  const minimumOrders = page.getByLabel("最低订单数");
  await minimumOrders.fill("-1");
  await more.click();
  await submit.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(minimumOrders).toBeFocused();
  await minimumOrders.clear();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await verified.evaluate((select) => {
      const section = select.closest("section")!;
      const { left, right } = section.getBoundingClientRect();
      const { paddingLeft, paddingRight } = getComputedStyle(section);
      const controls = select
        .closest(".customer-extra-filters")!
        .querySelectorAll("input, select");
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        controls: [...controls].map((control) => {
          const box = control.getBoundingClientRect();
          return {
            fits:
              box.left >= left + parseFloat(paddingLeft) - 1 &&
              box.right <= right - parseFloat(paddingRight) + 1,
            height: box.height,
            font: parseFloat(getComputedStyle(control).fontSize),
          };
        }),
      };
    });
    expect(layout.overflow).toBeLessThanOrEqual(1);
    expect(layout.controls).toHaveLength(7);
    for (const control of layout.controls) {
      expect(control.fits).toBe(true);
      expect(control.height).toBeGreaterThanOrEqual(44);
      expect(control.font).toBeGreaterThanOrEqual(16);
    }
    if (width === 390 || width === 1440)
      await search.locator("xpath=ancestor::section").screenshot({
        path: info.outputPath(`customer-filters-${width}.png`),
        scale: "css",
      });
  }
  await table.getByRole("link", { name: "查看详情" }).click();
  const details = page.locator(".growth-facts").filter({ hasText: email });
  await expect(details.getByText(email, { exact: true })).toBeVisible();
  const accountId = details.locator(":scope > div:last-child > dd");
  await expect(
    details.locator(":scope > div:nth-last-child(2) > dt"),
  ).toHaveText("邀请码");
  await expect(details.locator(":scope > div:last-child > dt")).toHaveText(
    "客户账号 ID",
  );
  await expect(accountId).toHaveText(customer.id);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width + 1);
    const fits = await accountId.evaluate((value) => {
      const facts = value.closest("dl")!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(value);
      return [...range.getClientRects()].every(
        (line) => line.left >= facts.left - 1 && line.right <= facts.right + 1,
      );
    });
    expect(fits).toBe(true);
    if (width === 390 || width === 1440)
      await details.screenshot({
        path: info.outputPath(`customer-details-${width}.png`),
        scale: "css",
      });
  }
});

for (const denial of [
  {
    status: 401,
    code: "AUTH_REQUIRED",
    message: "请先建立客户会话",
    name: "expired session",
  },
  {
    status: 403,
    code: "ACCOUNT_VERIFICATION_REQUIRED",
    message: "请登录已验证账号",
    name: "replaced session with a guest cookie",
  },
]) {
  test(`account reload opens login after ${denial.name}`, async ({
    page,
  }, info) => {
    await installApi(page);
    let signedIn = true;
    await page.route("**/api/v1/customer/auth/me", (route) =>
      route.fulfill({
        json: envelope(
          signedIn
            ? customerSession
            : { role: "CUSTOMER", authKind: "ANONYMOUS" },
        ),
      }),
    );
    await page.route("**/api/v1/customer/account", (route) =>
      signedIn
        ? route.fulfill({ json: envelope(customerSession.account) })
        : route.fulfill({
            status: denial.status,
            json: errorEnvelope(denial.code, denial.message),
          }),
    );
    await page.route("**/api/v1/customer/auth/login", (route) => {
      signedIn = true;
      return route.fulfill({ json: envelope(customerSession) });
    });

    await page.goto(appUrl("/u/account"));
    await expect(page.getByRole("heading", { name: "账号设置" })).toBeVisible();
    signedIn = false;
    await page.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    const reload = page.getByRole("button", { name: "重新加载" });
    await expect(reload).toBeVisible();
    await expect(page.getByText(denial.message, { exact: true })).toBeVisible();
    expect((await reload.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await reload.click();

    await expect(page).toHaveURL(
      /\/u\/account\/login\?returnTo=%2Fu%2Faccount$/,
    );
    await expect(page.getByRole("heading", { name: "欢迎回来" })).toBeVisible();
    await expect(page.locator("a.header-profile")).toHaveAttribute(
      "href",
      "/u/account/login",
    );
    const email = page.getByRole("textbox", { name: "邮箱" });
    const password = page.getByLabel("密码", { exact: true });
    const submit = page.getByRole("button", { name: "登录", exact: true });
    const showPassword = page.getByRole("button", { name: "显示密码" });
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width + 1);
      for (const control of [email, password, showPassword, submit]) {
        const layout = await control.evaluate((element) => {
          const panel = element.closest(".panel")!;
          const panelBox = panel.getBoundingClientRect();
          const { paddingLeft, paddingRight } = getComputedStyle(panel);
          const box = element.getBoundingClientRect();
          return {
            fits:
              box.left >= panelBox.left + parseFloat(paddingLeft) - 1 &&
              box.right <= panelBox.right - parseFloat(paddingRight) + 1,
            height: box.height,
            font: parseFloat(getComputedStyle(element).fontSize),
          };
        });
        expect(layout.fits).toBe(true);
        expect(layout.height).toBeGreaterThanOrEqual(44);
        if (control === email || control === password)
          expect(layout.font).toBeGreaterThanOrEqual(16);
      }
      if (width === 390 || width === 1440)
        await page.screenshot({
          path: info.outputPath(`account-relogin-${width}.png`),
          scale: "css",
        });
    }
    await email.fill("test@example.com");
    await password.fill("fixture-password");
    await submit.click();
    await expect(page).toHaveURL(/\/u\/account$/);
    await expect(page.getByRole("heading", { name: "账号设置" })).toBeVisible();
  });
}

test("account reload retries temporary failures without redirecting to login", async ({
  page,
}) => {
  const state = await installApi(page);
  let unavailable = true;
  await page.route("**/api/v1/customer/account", (route) =>
    unavailable
      ? route.fulfill({
          status: 503,
          json: errorEnvelope("SERVICE_UNAVAILABLE", "暂时无法连接服务"),
        })
      : route.fulfill({ json: envelope(customerSession.account) }),
  );
  await page.goto(appUrl("/u/account"));
  const reload = page.getByRole("button", { name: "重新加载" });
  await expect(reload).toBeVisible();
  const probes = state.calls.filter(
    (call) => call.path === "/customer/auth/me",
  ).length;
  unavailable = false;
  await reload.click();
  await expect(page.getByRole("heading", { name: "账号设置" })).toBeVisible();
  await expect(page).toHaveURL(/\/u\/account$/);
  expect(
    state.calls.filter((call) => call.path === "/customer/auth/me"),
  ).toHaveLength(probes);
});

test("deletion request needs explicit confirmation, posts the current DTO and signs out into seven-day recovery", async ({
  page,
}) => {
  const state = await installApi(page);
  await page.goto(appUrl("/u/account"));
  await page.getByRole("link", { name: "注销账号", exact: true }).click();
  await expect(page).toHaveURL(/\/u\/account\/deletion$/);
  await expect(page.getByRole("heading", { name: "我的注销申请" })).toHaveCount(
    0,
  );
  const deletion = page
    .locator("section.panel")
    .filter({ hasText: "申请注销账号" });
  await deletion.getByLabel("注销原因（选填）").fill("不再使用");
  const confirm = deletion.getByRole("checkbox");
  await expect(
    deletion.getByRole("button", { name: "提交注销申请" }),
  ).toBeDisabled();
  await confirm.check();
  await deletion.getByRole("button", { name: "提交注销申请" }).click();
  await expect(page).toHaveURL(/\/u\/account\/login$/);
  await expect(page.getByText(/注销申请已进入 7 天恢复期/)).toBeVisible();
  await expect(page.getByText(/恢复截止：/)).toBeVisible();
  const signedOutProfile = page.locator("a.header-profile");
  await expect(signedOutProfile).toBeVisible();
  await expect(signedOutProfile).toHaveAttribute("href", "/u/account/login");
  await expect(
    page.getByRole("button", { name: "我的账户", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText("已按保留规则处理")).toHaveCount(0);

  const posted = state.calls.find(
    (call) =>
      call.path === "/customer/account/deletion-request" &&
      call.method === "POST",
  );
  expect(posted?.body).toEqual({ reason: "不再使用" });
  const listed = state.calls.some(
    (call) =>
      call.path === "/customer/account/deletion-requests" &&
      call.method === "GET",
  );
  expect(listed).toBe(false);
  const stored = await page.evaluate(() => Object.keys(window.localStorage));
  expect(stored).toEqual([]);
});

/* ------------------------------------------------------------------------- */
/* Upload: Excel options, HEIC normalized preview, resume and cancellation    */
/* ------------------------------------------------------------------------- */

type UploadState = {
  calls: {
    method: string;
    path: string;
    body: unknown;
    headers: Record<string, string>;
    raw?: string;
  }[];
  excel: unknown;
  sessionCreates: number;
  chunkAttempts: number;
  normalizedFetches: number;
  assetCanceled: boolean;
  assetReady: boolean;
};

const onePixelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n1kAAAAASUVORK5CYII=",
  "base64",
);

function preparationFixture() {
  return {
    id: "P1",
    version: 2,
    status: "READY",
    contentRevision: 1,
    expiresAt: "2026-10-31T04:00:00.000Z",
    cancelRequested: false,
    quote: {
      ...orderFixture().quote,
      id: "Q1",
      subtotalCents: 600,
      discountCents: 0,
      totalCents: 600,
      selectedEligibleSubtotalCents: 600,
      expiresAt: "2026-10-31T12:00:00.000Z",
    },
    files: [
      {
        clientFileId: "F1",
        assetId: "A1",
        kind: "DOCUMENT",
        name: "资料.pdf",
        status: "READY",
        pages: 3,
        excludedPages: [],
        bindingType: "NONE",
        segments: [
          {
            clientSegmentId: "SEG1",
            ranges: [{ from: 1, to: 3 }],
            colorMode: "BW",
            sides: "SINGLE",
            flip: "NONE",
            copies: 1,
          },
        ],
        copies: null,
        orientation: null,
        fit: null,
        rotationDegrees: null,
        crop: null,
      },
    ],
    artifacts: [
      {
        id: "ART1",
        fileId: "F1",
        segmentId: "SEG1",
        sha256: "c".repeat(64),
        url: "/api/v1/assets/A2/content",
        pages: 3,
        sheets: 3,
        blankBacks: 0,
        range: "1-3",
        copies: 1,
        color: "BW",
        sides: "SINGLE",
        flip: "NONE",
      },
    ],
    validation: { ok: true, errors: [], warnings: [] },
    checkoutAccountId: null,
    canAdopt: true,
    failureCode: null,
    failureMessage: null,
    replacesOrderId: null,
    expectedOrderVersion: null,
    createdAt: "2026-10-30T04:00:00.000Z",
    updatedAt: "2026-10-30T04:05:00.000Z",
  };
}

async function installUploadApi(
  page: Page,
  options: {
    firstChunkFailure?: boolean;
    assetReady?: boolean;
    normalized?: boolean;
    failFirstChunk?: boolean;
    preparation?: boolean;
    documentPages?: number;
    paperclipPrice?: number;
  } = {},
) {
  // WebKit route interception can omit the body of XMLHttpRequest.send(Blob).
  // Verify its digest and acknowledge only the known test fixture bytes.
  const fixtureChunks = new Map(
    ["PK\u0003\u0004fake-xlsx", "PK\u0003\u0004pptx", "fake-heic-bytes", "%PDF-1.4 fake"].map(
      (payload) => [
        createHash("sha256").update(payload).digest("hex"),
        payload,
      ],
    ),
  );
  const state: UploadState = {
    calls: [],
    excel: undefined,
    sessionCreates: 0,
    chunkAttempts: 0,
    normalizedFetches: 0,
    assetCanceled: false,
    assetReady: !!options.assetReady,
  };
  const session = (received = 0, total = 0) => ({
    id: "S1",
    status: "UPLOADING",
    purpose: "PRINT_SOURCE",
    name: "upload.bin",
    totalBytes: total,
    receivedBytes: received,
    nextOffset: received,
    chunkSize: 1024 * 1024,
    ranges: received ? [{ start: 0, end: received - 1 }] : [],
    sha256: "a".repeat(64),
    mime: "application/octet-stream",
    expiresAt: "2026-10-31T04:00:00.000Z",
    assetId: null,
    cancelRequested: false,
  });

  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = request.method();
    const postData =
      request.postData() ??
      (method === "PUT"
        ? fixtureChunks.get(request.headers()["x-chunk-sha256"])
        : undefined);
    let body: unknown;
    try {
      body = postData ? JSON.parse(postData) : undefined;
    } catch {
      body = postData;
    }
    state.calls.push({
      method,
      path,
      body,
      headers: request.headers(),
      raw: postData || undefined,
    });
    const json = (data: unknown, status = 200) =>
      route.fulfill({
        status,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          status >= 400
            ? { error: data, requestId: "e2e-upload" }
            : { data, requestId: "e2e-upload" },
        ),
      });

    if (path === "/customer/auth/me") return json(customerSession);
    if (path === "/auth/me")
      return json({ code: "AUTH_REQUIRED", message: "未登录" }, 401);
    if (path === "/customer/session") return json(customerSession);
    if (path === "/public/config")
      return json({
        ...publicConfig,
        prices: { ...publicConfig.prices, paperclip: options.paperclipPrice ?? null },
        features: { ...publicConfig.features, resumableUploads: true },
      });
    if (path === "/preparations" && method === "GET")
      return json({
        items: options.preparation ? [preparationFixture()] : [],
        total: options.preparation ? 1 : 0,
      });
    if (path === "/preparations/P1" && method === "GET")
      return json(preparationFixture());
    if (path === "/preparations/P1/requote" && method === "POST")
      return json({ ...preparationFixture().quote, priceVersion: 4 });
    if (path === "/customer/coupons" && method === "GET")
      return json({ items: [] });
    if (path === "/public/map")
      return json({
        items: [
          {
            id: "B1",
            name: "知行苑 1 栋",
            type: "DORMITORY",
            x: 50,
            y: 50,
            enabled: true,
          },
        ],
        mapUrl: "",
      });
    if (path === "/public/slots")
      return json({
        items: [
          {
            id: "S1",
            date: "2026-10-30",
            weekday: "星期四",
            name: "晚间配送",
            start: "19:00",
            end: "20:00",
            enabled: true,
            capacity: 5,
            occupied: 2,
            remaining: 3,
            selectable: true,
            version: 2,
          },
        ],
      });
    if (path === "/upload-sessions" && method === "POST") {
      state.sessionCreates++;
      state.excel = (body as { excelOptions?: unknown })?.excelOptions;
      const total = (body as { totalBytes: number }).totalBytes;
      return json({
        ...session(0, total),
        name: (body as { name: string }).name,
      });
    }
    const chunk = path.match(/^\/upload-sessions\/S1\/chunks$/);
    if (chunk && method === "PUT") {
      state.chunkAttempts++;
      if (options.failFirstChunk && state.chunkAttempts === 1)
        return json(
          { code: "SERVICE_UNAVAILABLE", message: "服务暂时不可用" },
          503,
        );
      const offset = Number(url.searchParams.get("offset") || 0);
      const total = Number(
        state.calls.find((call) => call.path === "/upload-sessions")?.body &&
          (
            state.calls.find((call) => call.path === "/upload-sessions")!
              .body as { totalBytes: number }
          ).totalBytes,
      );
      const length = postData ? Buffer.byteLength(postData) : 0;
      if (!length)
        return json(
          { code: "INVALID_TEST_CHUNK", message: "未识别测试文件分片" },
          422,
        );
      return json({ ...session(offset + length, total), name: "upload.bin" });
    }
    if (path === "/upload-sessions/S1/complete" && method === "POST")
      return json({
        assetId: "A1",
        status: "QUEUED",
        kind: "XLSX",
        name: "upload.bin",
        size: 100,
        sha256: "b".repeat(64),
        pages: null,
        duplicate: false,
      });
    if (path === "/upload-sessions/S1" && method === "GET")
      return json({
        ...session(
          0,
          state.calls.find((c) => c.path === "/upload-sessions")?.body
            ? (
                state.calls.find((c) => c.path === "/upload-sessions")!
                  .body as { totalBytes: number }
              ).totalBytes
            : 100,
        ),
        name: "upload.bin",
      });
    if (path === "/upload-sessions/S1" && method === "DELETE")
      return json({ ...session(), status: "CANCELLED" });
    if (path === "/assets/A1" && method === "GET") {
      if (options.preparation || options.documentPages)
        return json({
          id: "A1",
          assetId: "A1",
          status: "READY",
          purpose: "PRINT_SOURCE",
          name: "资料.pdf",
          mime: "application/pdf",
          size: 2048,
          sha256: "b".repeat(64),
          pages: options.documentPages ?? 3,
          kind: "PDF",
          error: null,
          retryable: false,
          url: null,
          cancelRequested: false,
          normalizedAssetId: null,
          createdAt: "2026-10-30T04:00:00.000Z",
        });
      if (state.assetCanceled)
        return json({
          id: "A1",
          assetId: "A1",
          status: "FAILED",
          purpose: "PRINT_SOURCE",
          name: "upload.bin",
          mime: "application/octet-stream",
          size: 100,
          sha256: "b".repeat(64),
          pages: null,
          kind: "PDF",
          error: "任务已取消",
          failureCode: "CANCELED",
          retryable: false,
          url: null,
          cancelRequested: true,
          normalizedAssetId: null,
          createdAt: "2026-10-30T04:00:00.000Z",
        });
      if (state.assetReady)
        return json({
          id: "A1",
          assetId: "A1",
          status: "READY",
          purpose: "PRINT_SOURCE",
          name: "upload.bin",
          mime: "image/heic",
          size: 100,
          sha256: "b".repeat(64),
          pages: 1,
          kind: "HEIC",
          error: null,
          retryable: false,
          dimensions: { width: 10, height: 10 },
          url: "/api/v1/assets/A1/content",
          cancelRequested: false,
          normalizedAssetId: null,
          ...(options.normalized
            ? { normalizedUrl: "/api/v1/assets/A1-normalized/content" }
            : {}),
          createdAt: "2026-10-30T04:00:00.000Z",
        });
      return json({
        id: "A1",
        assetId: "A1",
        status: "PROCESSING",
        purpose: "PRINT_SOURCE",
        name: "upload.bin",
        mime: "application/octet-stream",
        size: 100,
        sha256: "b".repeat(64),
        pages: null,
        kind: "PDF",
        error: null,
        retryable: true,
        url: null,
        cancelRequested: false,
        normalizedAssetId: null,
        createdAt: "2026-10-30T04:00:00.000Z",
      });
    }
    if (path === "/assets/A1/cancel" && method === "POST") {
      state.assetCanceled = true;
      return json({
        id: "A1",
        assetId: "A1",
        status: "PROCESSING",
        purpose: "PRINT_SOURCE",
        name: "upload.bin",
        mime: "application/octet-stream",
        size: 100,
        sha256: "b".repeat(64),
        pages: null,
        kind: "PDF",
        error: null,
        retryable: false,
        url: null,
        cancelRequested: true,
        normalizedAssetId: null,
        createdAt: "2026-10-30T04:00:00.000Z",
      });
    }
    if (path === "/assets/A1-normalized/content" && method === "GET") {
      state.normalizedFetches++;
      return route.fulfill({
        status: 200,
        headers: { "content-type": "image/png", "cache-control": "no-store" },
        body: onePixelPng,
      });
    }
    return json(
      { code: "NOT_FOUND", message: `未模拟 ${method} ${path}` },
      404,
    );
  });
  return state;
}

test("upload waits for account hydration and the upload session before accepting files", async ({
  page,
}) => {
  await installUploadApi(page, { assetReady: true });
  let resolveAccount!: () => void;
  const accountGate = new Promise<void>((resolve) => {
    resolveAccount = resolve;
  });
  let resolveSession!: () => void;
  const sessionGate = new Promise<void>((resolve) => {
    resolveSession = resolve;
  });
  await page.route("**/api/v1/customer/auth/me", async (route) => {
    await accountGate;
    await route.fulfill({ json: envelope(customerSession) });
  });
  await page.route("**/api/v1/customer/session", async (route) => {
    await sessionGate;
    await route.fulfill({ json: envelope(customerSession) });
  });
  try {
    await page.goto(appUrl("/u/new"));
    const choose = page.getByLabel("选择文件", { exact: true });
    await expect(choose).toBeDisabled();
    resolveAccount();
    await expect(
      page.getByRole("button", { name: "我的账户", exact: true }),
    ).toBeVisible();
    await expect(choose).toBeDisabled();
    resolveSession();
    await expect(choose).toBeEnabled();
  } finally {
    resolveAccount();
    resolveSession();
  }
});

test("Excel upload asks for print area/pagination and sends strict excelOptions on the resumable session", async ({
  page,
}) => {
  const state = await installUploadApi(page, { assetReady: true });
  await page.goto(appUrl("/u/new"));
  await expect(page.getByLabel("选择文件", { exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "成绩表.xlsx",
    mimeType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from("PK\u0003\u0004fake-xlsx"),
  });
  await expect(
    page.getByRole("heading", { name: "Excel 打印区域与分页" }),
  ).toBeVisible();
  await page.getByLabel("打印区域（选填）").fill("a1:f40");
  await page.getByRole("button", { name: "确认并上传" }).click();

  await expect.poll(() => state.sessionCreates).toBe(1);
  expect(state.excel).toMatchObject({
    printArea: "A1:F40",
    fitToWidth: 1,
    fitToHeight: 0,
    gridlines: false,
  });
  const create = state.calls.find(
    (call) => call.path === "/upload-sessions" && call.method === "POST",
  );
  expect((create?.body as { sha256: string }).sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(create?.body).toMatchObject({
    name: "成绩表.xlsx",
    purpose: "PRINT_SOURCE",
  });
  expect(
    state.calls.some(
      (call) => call.path === "/assets" && call.method === "POST",
    ),
  ).toBe(false);
  await expect(page.getByRole("button", { name: "下一步" })).toBeEnabled({
    timeout: 8000,
  });
  expect(
    state.calls.filter((call) => call.method === "PUT").length,
  ).toBeGreaterThan(0);
});

test("HEIC upload uses the server READY normalized PNG for the local display source and never selects paper before it", async ({
  page,
}) => {
  const state = await installUploadApi(page, {
    assetReady: true,
    normalized: true,
  });
  await page.goto(appUrl("/u/new"));
  await expect(page.getByLabel("选择文件", { exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "IMG_0001.HEIC",
    mimeType: "image/heic",
    buffer: Buffer.from("fake-heic-bytes"),
  });
  await expect(
    page.getByRole("heading", { name: "选择图片打印纸张" }),
  ).toBeVisible({ timeout: 8000 });
  expect(state.normalizedFetches).toBe(1);
  await expect(page.locator(".image-medium-source img")).toHaveAttribute(
    "src",
    /^blob:/,
  );
  const create = state.calls.find(
    (call) => call.path === "/upload-sessions" && call.method === "POST",
  );
  expect(create?.body).toMatchObject({ name: "IMG_0001.HEIC" });
});

test("a lost chunk reuses the same session, offset and idempotency key on retry", async ({
  page,
}) => {
  const state = await installUploadApi(page, {
    failFirstChunk: true,
    assetReady: true,
    normalized: false,
  });
  await page.goto(appUrl("/u/new"));
  await expect(page.getByLabel("选择文件", { exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "资料.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4 fake"),
  });
  await expect(page.getByText(/上传结果待核实/)).toBeVisible({
    timeout: 8000,
  });
  await page
    .locator(".file-error")
    .getByRole("button", { name: "重试" })
    .click();
  await expect.poll(() => state.chunkAttempts).toBeGreaterThanOrEqual(2);
  expect(state.sessionCreates).toBe(1);
  expect(
    state.calls.some(
      (call) => call.path === "/upload-sessions/S1" && call.method === "GET",
    ),
  ).toBe(true);
  const puts = state.calls.filter(
    (call) => call.method === "PUT" && call.path.endsWith("/chunks"),
  );
  expect(puts).toHaveLength(2);
  expect(puts[0].headers["idempotency-key"]).toBe(
    puts[1].headers["idempotency-key"],
  );
  const offsets = state.calls
    .filter((call) => call.method === "PUT")
    .map((call) => (call.raw ? call.raw.length : 0));
  expect(offsets[0]).toBe(offsets[1]);
});

test("checkout shows complete duplex flip labels at narrow widths", async ({ page }, info) => {
  await installUploadApi(page, { documentPages: 4 });
  await page.goto(appUrl("/u/new"));
  await expect(page.getByLabel("选择文件", { exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "讲义.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4 fake"),
  });
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByRole("button", { name: "双面", exact: true }).click();
  const flip = page.getByLabel("双面翻转", { exact: true });
  const editor = page.locator(".segment-editor");
  await flip.selectOption("SHORT_EDGE");
  await expect(flip).toHaveValue("SHORT_EDGE");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await flip.evaluate((element: HTMLSelectElement) => {
      const style = getComputedStyle(element);
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = `${style.fontSize} ${style.fontFamily}`;
      const widestLabel = Math.max(...Array.from(element.options, (option) =>
        context.measureText(option.text).width));
      const labelSpace = element.clientWidth - parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight) - 20;
      const control = element.getBoundingClientRect();
      const panel = element.closest(".panel")!;
      const bounds = panel.getBoundingClientRect();
      const padding = getComputedStyle(panel);
      return {
        widestLabel, labelSpace, height: control.height, fontSize: parseFloat(style.fontSize),
        insidePanel: control.left >= bounds.left + parseFloat(padding.paddingLeft) - 1 &&
          control.right <= bounds.right - parseFloat(padding.paddingRight) + 1,
        noOverflow: window.scrollX === 0 && document.documentElement.scrollWidth <= innerWidth + 1,
      };
    });
    expect(layout.labelSpace, `space for selected duplex label at ${width}px`).toBeGreaterThanOrEqual(layout.widestLabel);
    expect(layout.insidePanel && layout.noOverflow).toBe(true);
    expect(layout.height).toBeGreaterThanOrEqual(44);
    if (width < 768) expect(layout.fontSize).toBeGreaterThanOrEqual(16);
    if (width === 390 || width === 1440) {
      await flip.selectOption("LONG_EDGE");
      await editor.screenshot({ path: info.outputPath(`checkout-duplex-${width}.png`), scale: "css" });
    }
  }
  await page.setViewportSize({ width: 320, height: 900 });
  await page.getByRole("button", { name: "高级分段", exact: true }).click();
  const pageRange = editor.getByLabel("打印页码", { exact: true });
  await expect(pageRange).toHaveAccessibleDescription("例如 1-4,7，共 4 页");
  await expect(pageRange).toHaveValue("1-4");
  await expect(flip).toHaveValue("LONG_EDGE");
});

test("one physical sheet allows paperclips but disables staples", async ({ page }, info) => {
  await installUploadApi(page, { documentPages: 2, paperclipPrice: 10 });
  await page.goto(appUrl("/u/new"));
  await expect(page.getByLabel("选择文件", { exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "资料.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4 fake"),
  });
  await page.getByRole("button", { name: "下一步" }).click();
  const section = page.locator(".binding-section");
  const none = section.getByRole("button", { name: /无需装订/ });
  const corner = section.getByRole("button", { name: /左上角单钉/ });
  const side = section.getByRole("button", { name: /左侧双钉/ });
  const paperclip = section.getByRole("button", { name: /^回形针/ });
  await expect(none).toBeEnabled();
  await expect(corner).toBeDisabled();
  await expect(side).toBeDisabled();
  await expect(none).toContainText("保持散页");
  await expect(corner).toContainText("¥1.00 / 册");
  await expect(side).toContainText("¥1.50 / 册");
  await expect(paperclip).toBeEnabled();
  await expect(section.getByText("每份只有 1 张纸，无法使用订书钉。")).toBeVisible();
  await paperclip.click();
  await expect(section.getByRole("spinbutton", { name: "每份回形针枚数" })).toHaveValue("1");

  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await section.evaluate((element) => element.scrollIntoView({ block: "center" }));
    expect(await section.evaluate((element) => {
      const panel = element.closest(".panel")!;
      const bounds = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      const nav = document.querySelector(".bottom-nav");
      const visibleBottom = nav && getComputedStyle(nav).display !== "none"
        ? nav.getBoundingClientRect().top
        : innerHeight;
      return Array.from(element.querySelectorAll("button")).every((button) => {
        const control = button.getBoundingClientRect();
        return control.height >= 44 &&
          control.left >= bounds.left + parseFloat(style.paddingLeft) - 1 &&
          control.right <= bounds.right - parseFloat(style.paddingRight) + 1;
      }) && document.documentElement.scrollWidth <= innerWidth + 1 &&
        element.getBoundingClientRect().bottom <= visibleBottom + 1;
    })).toBe(true);
    if ([320, 1440].includes(width)) {
      await section.screenshot({ path: info.outputPath(`binding-${width}.png`) });
    }
    if (width === 390 || width === 1440) {
      await section.evaluate((element) => element.scrollIntoView({ block: "start" }));
      await page.screenshot({
        path: info.outputPath(`checkout-one-sheet-${width}.png`),
        fullPage: width === 1440,
        scale: "css",
      });
    }
  }

  await page.getByRole("button", { name: "单面", exact: true }).click();
  await expect(paperclip).toHaveAttribute("aria-pressed", "true");
  await expect(corner).toBeEnabled();
  await expect(side).toBeEnabled();
  await side.click();
  await page.getByRole("button", { name: "双面", exact: true }).click();
  await expect(none).toHaveClass(/selected/);
  await expect(side).toBeDisabled();
  await expect(side).not.toHaveClass(/selected/);
  await expect(paperclip).toBeEnabled();
});

test("checkout selects the number of paperclips per copy and submits it for quoting", async ({ page }, info) => {
  const state = await installUploadApi(page, { documentPages: 4, paperclipPrice: 10 });
  await page.goto(appUrl("/u/new"));
  await expect(page.getByLabel("选择文件", { exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "讲义.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 fake"),
  });
  await page.getByRole("button", { name: "下一步" }).click();
  await page.getByRole("button", { name: "增加份数", exact: true }).click();
  await page.getByRole("button", { name: /回形针.*枚/ }).click();
  const card = page.locator(".paperclip-option");
  const add = card.getByRole("button", { name: "增加回形针枚数" });
  await add.click();
  await add.click();
  const count = card.getByRole("spinbutton", { name: "每份回形针枚数" });
  await expect(count).toHaveValue("3");
  await count.fill("999");
  await expect(add).toBeDisabled();
  await count.fill("");
  await expect(page.getByRole("button", { name: "生成最终预览" })).toBeDisabled();
  await count.fill("3");
  await expect(card).toContainText("¥0.60");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await count.evaluate((element) => parseFloat(getComputedStyle(element).fontSize))).toBeGreaterThanOrEqual(16);
    const countBounds = (await count.boundingBox())!;
    expect(countBounds.height).toBeGreaterThanOrEqual(44);
    expect(countBounds.width).toBeGreaterThanOrEqual(44);
    await card.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const quantityRow = card.locator(".paperclip-setting-row").first();
    const row = await quantityRow.evaluate((element) => {
      const label = element.firstElementChild!.getBoundingClientRect();
      const stepper = element.lastElementChild!.getBoundingClientRect();
      return {
        centerOffset: Math.abs((label.top + label.bottom - stepper.top - stepper.bottom) / 2),
        gap: stepper.left - label.right,
      };
    });
    expect(row.centerOffset).toBeLessThanOrEqual(1);
    expect(row.gap).toBeGreaterThanOrEqual(8);
    expect(await card.evaluate((element) => {
      const panel = element.closest(".panel")!;
      const boundary = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      return [...element.querySelectorAll("button")].every((button) => {
        const bounds = button.getBoundingClientRect();
        return bounds.width >= 44 && bounds.height >= 44 &&
          bounds.left >= boundary.left + parseFloat(style.paddingLeft) - 1 &&
          bounds.right <= boundary.right - parseFloat(style.paddingRight) + 1;
      }) && scrollX === 0 && document.documentElement.scrollWidth <= innerWidth + 1;
    })).toBe(true);
    if ([320, 390, 1440].includes(width)) {
      await count.blur();
      await card.screenshot({ path: info.outputPath(`paperclip-${width}.png`) });
    }
  }
  await page.getByRole("button", { name: "生成最终预览" }).click();
  await expect.poll(() => state.calls.find((call) => call.path === "/preparations" && call.method === "POST")?.body)
    .toMatchObject({ files: [{ bindingType: "PAPERCLIP", paperclipCount: 3, segments: [{ copies: 2 }] }] });
});

test("processing cancellation records a request, then polls the real final result instead of claiming an immediate cancel", async ({
  page,
}) => {
  const state = await installUploadApi(page, {
    assetReady: false,
    normalized: false,
  });
  await page.goto(appUrl("/u/new"));
  await expect(page.getByLabel("选择文件", { exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "资料.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4 fake"),
  });
  const cancel = page.getByRole("button", { name: "取消任务" });
  await expect(cancel).toBeVisible({ timeout: 8000 });
  await cancel.click();
  await expect(
    page.getByText(
      "取消申请已登记，等待当前处理结束；最终是否取消以服务端结果为准。",
    ),
  ).toBeVisible();
  await expect
    .poll(() =>
      state.calls.some(
        (call) => call.path === "/assets/A1/cancel" && call.method === "POST",
      ),
    )
    .toBe(true);
  await expect(page.getByText("任务已取消（服务端最终结果）")).toBeVisible({
    timeout: 15000,
  });
});

test("requested slot and auto-close deadline are shown before settlement; unpaid orders cannot open after-sales", async ({
  page,
}) => {
  await installApi(page, {
    order: orderFixture({
      status: "PENDING_CONFIRMATION",
      settlement: null,
      closeAt: "2026-10-31T12:00:00.000Z",
      allowedActions: ["ORDER_VIEW", "ORDER_CANCEL_PENDING"],
    }),
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  await expect(page.getByText("管理员确认收款后占用名额。")).toBeVisible();
  await expect(
    page.getByText(/2026\/10\/31 20:00:00 前未确认收款将自动关单/),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "撤销订单" })).toBeVisible();
  await expect(page.getByText(/未结算订单请直接/)).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "申请售后" }),
  ).toHaveCount(0);
});

test("order after-sales remains available and the legacy data route redirects to account deletion", async ({
  page,
}) => {
  await installApi(page, { cases: [] });
  await page.goto(appUrl("/u/orders/ORD-1/after-sales"));
  await expect(
    page.getByRole("heading", { level: 1, name: "售后与退款" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "申请售后" }),
  ).toBeVisible();

  await page.goto(appUrl("/u/account/data"));
  await expect(
    page.getByRole("heading", { name: "注销账号", level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "提交注销申请" }),
  ).toBeDisabled();
});

test("security page shows the owner's browser and login IP per session and marks unrecoverable history as 未记录", async ({
  page,
}) => {
  const state = await installApi(page, {
    sessions: [
      {
        id: "S-CURRENT",
        device: "Chrome · Windows",
        browser: "Chrome",
        platform: "Windows",
        ipAddress: "203.0.113.9",
        lastSeenAt: "2026-10-30T04:00:00.000Z",
        current: true,
      },
      {
        id: "S-IPV6",
        device: "Safari · macOS",
        browser: "Safari",
        platform: "macOS",
        ipAddress: "2001:db8::7",
        lastSeenAt: "2026-10-29T04:00:00.000Z",
        current: false,
      },
      {
        id: "S-HISTORY",
        device: "浏览器信息未记录",
        browser: null,
        platform: null,
        ipAddress: null,
        lastSeenAt: "2026-10-01T04:00:00.000Z",
        current: false,
      },
    ],
  });
  await page.goto(appUrl("/u/account/security"));
  const panel = page.locator("section.panel").filter({ hasText: "登录设备" });
  const current = panel
    .locator(".account-row")
    .filter({ hasText: "Chrome · Windows" });
  await expect(current).toBeVisible();
  await expect(current.getByText("登录 IP：203.0.113.9")).toBeVisible();
  const ipv6 = panel
    .locator(".account-row")
    .filter({ hasText: "Safari · macOS" });
  await expect(ipv6.getByText("登录 IP：2001:db8::7")).toBeVisible();
  // A session whose browser cannot be recovered shows 未记录, never a guess.
  const history = panel
    .locator(".account-row")
    .filter({ hasText: "浏览器信息未记录" });
  await expect(history).toHaveCount(1);
  await expect(history.getByText("登录 IP：未记录")).toBeVisible();
  await expect(history).not.toContainText(/Chrome|Safari|Edge|微信/);

  await ipv6
    .getByRole("button", {
      name: "撤销设备会话：Safari · macOS（登录 IP：2001:db8::7）",
    })
    .click();
  await expect(
    page.getByText(
      "撤销 Safari · macOS（登录 IP：2001:db8::7）的账号访问权限？",
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "确认撤销" }).click();
  await expect(page.getByText("会话已撤销。")).toBeVisible();
  await expect(
    panel.locator(".account-row").filter({ hasText: "Safari · macOS" }),
  ).toHaveCount(0);
  const revokes = state.calls.filter(
    (call) => call.path === "/customer/account/sessions/revoke",
  );
  expect(revokes).toHaveLength(1);
  expect(revokes[0].body).toEqual({ sessionId: "S-IPV6" });
  const reloads = state.calls.filter(
    (call) =>
      call.path === "/customer/account/sessions" && call.method === "GET",
  );
  expect(reloads.length).toBeGreaterThanOrEqual(2);
});

test("pickup-code icon copies the complete contact message without a separate module", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          (window as any).orderCopiedText = text;
        },
      },
    });
  });
  await installApi(page, {
    order: orderFixture({
      pickupCode: "AB12CD34",
      status: "PENDING_CONFIRMATION",
      settlement: null,
    }),
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  await expect(
    page.getByRole("heading", { name: "订单详情", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".order-contact-message")).toHaveCount(0);
  const copy = page
    .locator(".detail-code")
    .getByRole("button", { name: "复制联系文案", exact: true });
  await copy.click();
  const copied = await page.evaluate(() => (window as any).orderCopiedText);
  expect(copied).toBe(
    [
      "订单提取码：AB12CD34",
      "本次应付：¥12.00",
      "微信昵称：验收同学",
      "请核对线下付款",
      "",
      "用户账号订单",
      "请登录账号查看订单详情",
      `网站访问链接：${new URL("/u/", page.url()).href}`,
    ].join("\n"),
  );
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const metrics = await page.locator(".detail-code").evaluate((row) => {
      const bounds = row.getBoundingClientRect();
      const label = row.querySelector(":scope > span")!.getBoundingClientRect();
      const value = row.querySelector("strong > span")!.getBoundingClientRect();
      const button = row.querySelector("button")!.getBoundingClientRect();
      return {
        fits: label.left >= bounds.left - 1 && button.right <= bounds.right + 1,
        labelY: label.y + label.height / 2,
        valueY: value.y + value.height / 2,
        buttonY: button.y + button.height / 2,
        buttonW: button.width,
        buttonH: button.height,
        gap: button.left - value.right,
        scroll: document.documentElement.scrollWidth,
        overflow: [...document.querySelectorAll("body *")]
          .filter((el) => el.getBoundingClientRect().right > innerWidth + 1)
          .slice(0, 12)
          .map((el) => ({
            tag: el.tagName,
            cls: el.className,
            right: el.getBoundingClientRect().right,
          })),
      };
    });
    expect(metrics.fits).toBe(true);
    expect(Math.abs(metrics.labelY - metrics.valueY)).toBeLessThanOrEqual(1);
    expect(Math.abs(metrics.buttonY - metrics.valueY)).toBeLessThanOrEqual(1);
    expect(metrics.gap).toBeGreaterThanOrEqual(8);
    expect(metrics.buttonW).toBeGreaterThanOrEqual(44);
    expect(metrics.buttonH).toBeGreaterThanOrEqual(44);
    expect(
      metrics.scroll,
      JSON.stringify(metrics.overflow),
    ).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440)
      await page.screenshot({
        path: test.info().outputPath(`order-copy-${width}.png`),
      });
  }
  await page.goto(appUrl("/u/orders/ORD-1/contact"));
  await expect(page.locator(".contact-text")).toHaveCount(0);
  await expect(page.locator(".contact-order")).toBeVisible();
  await expect(page.locator(".contact-page .notice")).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => scrollX === 0 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    const contact = page.locator(".contact-page");
    await expect(page.locator(".site-header")).toHaveCount(1);
    await contact.screenshot({ path: test.info().outputPath(`contact-${width}.png`), scale: "css" });
  }
  await page
    .locator(".pickup-code")
    .getByRole("button", { name: "复制联系文案", exact: true })
    .click();
  expect(await page.evaluate(() => (window as any).orderCopiedText)).toBe(
    copied,
  );
});

test("address review uses the delivery execution and shows feedback at the current scroll position", async ({
  page,
}, info) => {
  const assignment = { id: "ASG-1", version: 7, status: "PLANNED" };
  const state = await installApi(page, {
    admin: true,
    order: orderFixture({
      status: "READY_FOR_DELIVERY",
      addressReview: true,
      deliveryAssignmentId: assignment.id,
      arrangement: { assignment },
    }),
  });
  await page.route("**/api/v1/auth/me", (route) =>
    route.fulfill({
      json: envelope({
        id: "staff-1",
        role: "ADMIN",
        name: "验收管理员",
        capabilities: ["*"],
        emailVerified: true,
      }),
    }),
  );
  await page.route("**/api/v1/admin/orders/ORD-1", (route) =>
    route.fulfill({
      json: envelope(state.order),
    }),
  );
  await page.route("**/api/v1/admin/orders", (route) =>
    route.fulfill({
      json: envelope({ items: [state.order] }),
    }),
  );
  await page.route("**/api/v1/admin/slots", (route) =>
    route.fulfill({
      json: envelope({ items: [] }),
    }),
  );
  await page.route("**/api/v1/admin/config", (route) =>
    route.fulfill({
      json: envelope(publicConfig),
    }),
  );
  let approve = false;
  const reviews: unknown[] = [];
  await page.route(
    "**/api/v1/admin/assignments/ASG-1/address-review",
    (route) => {
      reviews.push(route.request().postDataJSON());
      if (!approve)
        return route.fulfill({
          status: 422,
          json: errorEnvelope("VALIDATION_ERROR", "请核对配送楼栋"),
        });
      state.order = { ...state.order, addressReview: false };
      return route.fulfill({ json: envelope(state.order) });
    },
  );
  await page.setViewportSize({ width: 390, height: 750 });
  await page.goto(appUrl("/manage/orders/ORD-1"));
  const button = page.getByRole("button", { name: "确认配送地址已复核" });
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport();
  const currentScroll = await page.evaluate(() => scrollY);
  expect(currentScroll).toBeGreaterThan(100);
  await button.click();
  await expect
    .poll(() => reviews)
    .toEqual([
      {
        expectedVersion: 7,
        decision: "APPROVED",
        reason: "已核对订单配送地址",
      },
    ]);
  const alert = page.getByRole("alert").filter({ hasText: "请核对配送楼栋" });
  await expect(alert).toBeInViewport();
  expect(await page.evaluate(() => scrollY)).toBe(currentScroll);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 750 });
    await expect(alert).toBeInViewport({ ratio: 1 });
    const bounds = (await alert.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440)
      await page.screenshot({
        path: info.outputPath(`action-alert-${width}.png`),
      });
  }
  const close = page.getByRole("button", { name: "关闭提示" });
  expect((await close.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await close.click();
  await expect(alert).toHaveCount(0);
  approve = true;
  await button.click();
  await expect(button).toHaveCount(0);
  const success = page
    .getByRole("status")
    .filter({ hasText: "配送地址已复核" });
  await expect(success).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 750 });
  await page.screenshot({ path: info.outputPath("action-toast-390.png") });
  await expect(success).toHaveCount(0, { timeout: 5000 });

  // Shared feedback in a dialog keeps the error and its close action in the
  // active focus trap. Failed saves must preserve the current input.
  const notes: unknown[] = [];
  await page.route("**/api/v1/admin/orders/ORD-1", (route, request) => {
    if (request.method() !== "PATCH") return route.fallback();
    notes.push(request.postDataJSON());
    return route.fulfill({
      status: 422,
      json: errorEnvelope("VALIDATION_ERROR", "请检查备注内容"),
    });
  });
  await page.getByRole("button", { name: "内部备注", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "内部备注" });
  const note = dialog.getByLabel("仅员工可见");
  await note.fill("需要保留的输入");
  await dialog.getByRole("button", { name: "保存备注" }).click();
  await expect
    .poll(() => notes)
    .toEqual([{ expectedVersion: 3, note: "需要保留的输入" }]);
  const modalAlert = dialog
    .getByRole("alert")
    .filter({ hasText: "请检查备注内容" });
  await expect(modalAlert).toBeInViewport();
  await expect(note).toHaveValue("需要保留的输入");
  const closeModalAlert = dialog.getByRole("button", { name: "关闭提示" });
  await closeModalAlert.focus();
  await expect(closeModalAlert).toBeFocused();
  await closeModalAlert.click();
  await expect(modalAlert).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "保存备注" }).click();
  await expect(modalAlert).toBeInViewport();
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("请检查备注内容", { exact: true })).toHaveCount(
    0,
  );
  await page.getByRole("button", { name: "内部备注", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(modalAlert).toHaveCount(0);
});

test("rescheduled delivery emphasizes the effective time and keeps history collapsed", async ({ page }, info) => {
  await installApi(page, {
    order: orderFixture({
      arrangement: {
        effective: { name: "12.24周四午间配送", campusName: "崇明校区", date: "2026-12-24", start: "09:30", end: "09:50" },
        originalConfirmation: { name: "12.25周五午间配送", campusName: "崇明校区", date: "2026-12-25", start: "12:15", end: "12:35" },
      },
    }),
  });
  await page.goto(appUrl("/u/orders/ORD-1"));
  const panel = page.locator(".order-delivery-window");
  const current = panel.getByText("09:30–09:50", { exact: true });
  const history = panel.getByText("原确认时段", { exact: true });
  const old = panel.getByText(/12:15–12:35/);
  await expect(current).toBeVisible();
  await expect(history).toBeVisible();
  await expect(old).toBeHidden();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    expect((await history.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await panel.screenshot({ path: info.outputPath(`rescheduled-${width}.png`), scale: "css" });
    await history.click();
    await expect(old).toBeVisible();
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await current.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThan(
      await old.evaluate(el => parseFloat(getComputedStyle(el).fontSize)),
    );
    if (width === 320 || width === 1440)
      await panel.screenshot({ path: info.outputPath(`slot-history-${width}.png`), scale: "css" });
    await history.click();
    await expect(old).toBeHidden();
  }
});

test("admin order pagination uses the full filtered count and jumps beyond the first 50", async ({ page }, info) => {
  await installApi(page, { admin: true });
  await page.route("**/api/v1/admin/config", route => route.fulfill({ json: envelope(publicConfig) }));
  await page.route("**/api/v1/admin/orders{,?*}", route => {
    const params = new URL(route.request().url()).searchParams;
    const total = params.has("building") ? 12 : 193;
    const size = Number(params.get("limit") || 50);
    const offset = (Number(params.get("page") || 1) - 1) * size;
    const items = Array.from({ length: Math.min(total - offset, size) }, (_, i) =>
      orderFixture({ id: "o" + (offset + i), nickname: "同学" + (offset + i + 1) }));
    return route.fulfill({ json: envelope({ total, items }) });
  });
  await page.goto(appUrl("/manage/orders"));
  const pager = page.getByRole("navigation", { name: "订单分页" });
  const jump = (n: number) => pager.getByRole("button", { name: `第 ${n} 页`, exact: true });
  await expect(pager).toContainText("共 20 页");
  await expect(pager.getByRole("button", { name: "上一页" })).toBeDisabled();
  await expect(jump(1)).toHaveAttribute("aria-current", "page");
  await expect(pager).toContainText("…");
  await jump(20).click();
  await expect(page.locator("tbody tr")).toHaveCount(3);
  await expect(page.locator("tbody")).toContainText("同学193");
  await expect(pager.getByRole("button", { name: "下一页" })).toBeDisabled();
  await page.goto(appUrl("/manage/orders?page=10"));
  await expect(jump(10)).toHaveAttribute("aria-current", "page");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(jump(1)).toBeVisible();
    await expect(jump(20)).toBeVisible();
    expect(await pager.evaluate(el => {
      const box = el.getBoundingClientRect();
      return document.documentElement.scrollWidth <= innerWidth + 1 &&
        el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll("button")].every(button => {
          const rect = button.getBoundingClientRect();
          return rect.width >= 44 && rect.height >= 44 && rect.left >= box.left - 1 && rect.right <= box.right + 1;
        });
    })).toBe(true);
    await pager.screenshot({ path: info.outputPath(`order-pages-${width}.png`), scale: "css" });
  }
  await page.getByLabel("楼栋筛选").selectOption("B1");
  await expect(pager).toContainText("共 2 页");
  await expect(jump(1)).toHaveAttribute("aria-current", "page");
  await expect(pager).not.toContainText("…");
  await jump(2).click();
  await expect(page.locator("tbody tr")).toHaveCount(2);
  await expect(page.locator("tbody")).toContainText("同学12");
});

test("staff permissions use one email, locked super admin and scoped dual roles", async ({ page }, info) => {
  await installApi(page, { admin: true });
  const root = {
    id: "staff-1", name: "陈老师", username: "internal-staff-key",
    accountId: "internal-customer-key", accountEmail: "campus.coordinator.long.name@example.edu.cn",
    role: "ADMIN", enabled: true, status: "ACTIVE", version: 5,
    isSuperAdmin: true, capabilities: ["*"], emailVerified: true, phone: "",
  };
  const employee = { ...root, id: "staff-2", name: "小张", accountEmail: "zhang@example.edu.cn",
    isSuperAdmin: false, capabilities: ["orders.view"] };
  const items = [root, employee];
  await page.route("**/api/v1/auth/me", route => route.fulfill({ json: envelope(root) }));
  const writes: Record<string, unknown>[] = [];
  await page.route("**/api/v1/admin/staff**", route => {
    const req = route.request();
    if (req.url().includes("grantable-accounts"))
      return route.fulfill({ json: envelope({ items: [
        {id:"new-account", displayName:"李同学", emailMasked:"li***@example.edu.cn", verified:true},
      ] }) });
    if (req.method() !== "GET") {
      const body = req.postDataJSON();
      writes.push(body);
      if (req.method() === "PATCH") {
        const target = items.find(row => req.url().endsWith("/" + row.id));
        if (!target) return route.fulfill({ status: 404 });
        Object.assign(target, body);
      }
    }
    return route.fulfill({ json: envelope({ items }) });
  });
  await page.goto(appUrl("/manage/staff"));
  const dialog = page.getByRole("dialog");
  const check = (name:string) => dialog.getByRole("checkbox",{name,exact:true});
  await expect(page.locator(".staff-directory")).toContainText(root.accountEmail);
  await expect(page.locator("body")).not.toContainText("internal-");
  const sizes = [320, 375, 390, 430, 768, 1440];
  for (const width of sizes) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.locator(".staff-directory").evaluate(el =>
      document.documentElement.scrollWidth <= innerWidth + 1 && el.scrollWidth <= el.clientWidth+1 &&
      [...el.querySelectorAll("button")].every(b => b.offsetHeight >= 44 && b.offsetWidth >= 44)
    )).toBeTruthy();
    await page.locator(".staff-directory").screenshot({ path: info.outputPath("directory-"+width+".png"), scale:"css" });
  }
  await page.getByRole("button",{name:"编辑员工权限：陈老师"}).click();
  await expect(dialog).toContainText(root.accountEmail);
  await expect(dialog).not.toContainText("工作账号");
  const name = dialog.getByLabel("姓名", {exact:true});
  await expect(name).toHaveValue(root.name);
  await expect(name).not.toBeEditable();
  const phoneColor = await dialog.getByLabel("手机号").evaluate(el => getComputedStyle(el).backgroundColor);
  expect(await name.evaluate(el => getComputedStyle(el).backgroundColor)).not.toEqual(phoneColor);
  await expect(check("超级管理员")).toBeChecked();
  await expect(check("管理员")).toHaveCount(0);
  await expect(dialog.locator('input[type="checkbox"]:enabled, input[type="checkbox"]:not(:checked), select:enabled')).toHaveCount(0);
  for (const width of sizes) {
    await page.setViewportSize({ width, height: 844 });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate(el => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const left = box.left+parseFloat(style.paddingLeft), right = box.right-parseFloat(style.paddingRight);
      return el.scrollWidth <= el.clientWidth + 1 && box.left >= 0 && box.right <= innerWidth+1 &&
        [...el.querySelectorAll(".staff-choices label,input:not([type=checkbox]),select,button")].every(control=>{
          const rect = control.getBoundingClientRect();
          return rect.left >= left-1 && rect.right <= right+1 && rect.height>=44 && rect.width>=44 &&
            (!control.matches("input,select") || parseFloat(getComputedStyle(control).fontSize)>=16);
        });
    })).toBeTruthy();
    await dialog.screenshot({path:info.outputPath("permissions-"+width+".png"),scale:"css"});
  }
  await dialog.getByRole("button",{name:"关闭"}).click();
  await page.setViewportSize({width:375,height:844});
  await page.getByRole("button",{name:"编辑员工权限：小张"}).click();
  await expect(check("管理员")).toBeChecked();
  await expect(check("配送员")).not.toBeChecked();
  await check("管理员").uncheck();
  await expect(dialog.getByText("保存更改")).toBeDisabled();
  await check("管理员").check();
  await check("配送员").check();
  await expect(check("配送调度")).not.toBeChecked();
  await dialog.getByText("保存更改").click();
  await dialog.getByRole("textbox").fill("兼任配送");
  await dialog.getByText("确认操作").click();
  await expect(dialog).toHaveCount(0);
  expect(writes[0]).toMatchObject({role:"ADMIN", capabilities:["orders.view","courier.execute"], expectedVersion:5});
  expect(writes[0]).not.toHaveProperty("username");
  await expect(page.locator(".staff-directory")).toContainText("管理员、配送员");
  await page.getByRole("button",{name:"编辑员工权限：小张"}).click();
  await expect(check("配送员")).toBeChecked();
  await expect(check("管理员")).toBeChecked();
  await check("全部管理权限").check();
  await expect(check("配送调度")).toBeChecked();
  await expect(check("配送员")).toBeDisabled();
  await check("全部管理权限").uncheck();
  await expect(check("配送调度")).not.toBeChecked();
  await dialog.getByRole("button",{name:"关闭"}).click();
  await page.getByRole("button",{name:"授予员工权限"}).click();
  await dialog.getByRole("combobox").fill("li123");
  await dialog.getByRole("option").click();
  await expect(name).toHaveValue("李同学");
  await expect(name).not.toBeEditable();
  await expect(dialog.getByText("授予权限",{exact:true})).toBeDisabled();
  await check("配送员").check();
  await check("管理员").check();
  await check("订单只读").check();
  await dialog.getByText("授予权限",{exact:true}).click();
  await dialog.getByRole("textbox").fill("协助核对订单");
  await dialog.getByText("确认操作").click();
  await expect(dialog).toHaveCount(0);
  expect(writes[1]).toMatchObject({accountId:"new-account", role:"ADMIN", capabilities:["orders.view","courier.execute"]});
  expect(writes[1]).not.toHaveProperty("username");
  await page.getByRole("button",{name:"编辑员工权限：陈老师"}).click();
  await expect(dialog.getByText("保存更改")).toBeDisabled();
  expect(writes[0]).not.toHaveProperty("name");
  expect(writes[1]).not.toHaveProperty("name");
  await dialog.getByLabel("手机号").fill("13800000001");
  await dialog.getByText("保存更改").click();
  await dialog.getByRole("textbox").fill("更正手机号");
  await dialog.getByText("确认操作").click();
  await expect(dialog).toHaveCount(0);
  expect(writes[2]).toEqual({phone:"13800000001",reason:"更正手机号",expectedVersion:5});
  await page.route("**/api/v1/auth/me", route => route.fulfill({json:envelope(employee)}));
  await page.goto(appUrl("/u/account"));
  const portal = page.locator(".staff-portal");
  await expect(portal).toContainText("管理员、配送员");
  await expect(portal).not.toContainText("internal-");
  await expect(portal.getByText("进入管理端")).toBeVisible();
  await expect(portal.getByText("进入配送端")).toBeVisible();
  for (const width of sizes) {
    await page.setViewportSize({ width, height: 844 });
    expect(await portal.evaluate(el => el.scrollWidth <= el.clientWidth+1)).toBeTruthy();
    await portal.screenshot({path:info.outputPath("portal-"+width+".png"),scale:"css"});
  }
});

test("staff profile uses shared account security in both workspaces", async ({ page }, info) => {
  await installApi(page, {admin:true});
  await page.route("**/api/v1/auth/me", route => route.fulfill({json:envelope({
    id:"staff-2",name:"小张",role:"ADMIN",username:"internal-key",emailVerified:true,
    capabilities:["orders.view","courier.execute"],
  })}));
  for (const realm of ["manage", "courier"]) {
    await page.goto(appUrl("/" + realm + "/account"));
    const profile = page.locator(".staff-profile");
    await expect(profile).toContainText("管理员、配送员");
    await expect(profile).not.toContainText("internal-key");
    await expect(profile.getByRole("link", {name:"登录设备"})).toHaveAttribute("href","/u/account/security");
    await expect(profile.getByRole("link", {name:"邮箱与密码"})).toHaveAttribute("href","/u/account");
    await expect(page.getByText("员工邮箱验证")).toHaveCount(0);
    for (const width of [320,375,390,430,768,1440]) {
      await page.setViewportSize({ width, height:844 });
      expect(await profile.evaluate(el=>el.scrollWidth<=el.clientWidth+1 &&
        [...el.querySelectorAll("a, button")].every(b=>b.getBoundingClientRect().height>=44)
      )).toBeTruthy();
      await profile.screenshot({path:info.outputPath(realm+"-profile-"+width+".png"),scale:"css"});
    }
  }
});

test("admin customer notes are visible beside the pickup code and above production progress", async ({ page }, info) => {
  await installApi(page, { admin: true });
  const customerNote = "请将两份讲义和练习题分别配好装袋，封面朝外，送到楼下后请联系";
  const first = orderFixture({ customerNote, priority: true, note: "已核对收款" });
  const second = orderFixture({ id: "ORD-2", pickupCode: "M35HA", customerNote: "  ", note: "仅供内部查看" });
  const long = orderFixture({ id: "ORD-3", pickupCode: "WWWWWWWWWWWW", priority: true, customerNote: "A".repeat(30), note: "B".repeat(90) });
  const orders = [first, second, long];
  await page.route("**/api/v1/admin/config", route => route.fulfill({ json: envelope(publicConfig) }));
  await page.route("**/api/v1/admin/slots", route => route.fulfill({ json: envelope({ items: [] }) }));
  await page.route("**/api/v1/admin/orders{,?*}", route => route.fulfill({ json: envelope({ items: orders, total: orders.length }) }));
  for (const order of orders) {
    await page.route("**/api/v1/admin/orders/" + order.id, route => route.fulfill({ json: envelope(order) }));
  }
  await page.goto(appUrl("/manage/orders"));
  const tags = page.getByText("有备注", { exact: true });
  await expect(page.locator("tbody tr")).toHaveCount(3);
  await expect(tags).toHaveCount(2);
  await expect(page.locator("tbody")).not.toContainText(customerNote);
  const widths = [320, 375, 390, 430, 768, 1440];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => document.fonts.ready);
    expect(await tags.evaluateAll(nodes => nodes.every(tag => {
      const link = tag.closest("a")!;
      const code = link.querySelector("strong")!.getBoundingClientRect();
      const r = tag.getBoundingClientRect();
      const panel = tag.closest(".panel")!;
      const edge = panel.getBoundingClientRect().right - parseFloat(getComputedStyle(panel).paddingRight);
      return Math.abs(r.height - code.height) < 0.5 && r.right <= edge + 1 &&
        (code.width > 100 || Math.abs(code.y - r.y) < 0.5) &&
        link.getBoundingClientRect().height >= 44 && document.documentElement.scrollWidth <= innerWidth + 1 && !scrollX;
    }))).toBe(true);
    await page.locator(".table-scroll").screenshot({ path: info.outputPath(`note-list-${width}.png`), scale: "css" });
  }
  await tags.first().click();
  const card = page.getByRole("region", { name: "客户备注" });
  await expect(card).toContainText(customerNote);
  await expect(page.getByText(customerNote, { exact: true })).toHaveCount(1);
  await expect(page.locator(".admin-detail-banner")).toContainText("内部备注：已核对收款");
  await expect(page.locator(".order-customer-identity + section + .admin-detail-banner")).toBeVisible();
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    expect(await card.evaluate(el => {
      const r = el.getBoundingClientRect(), css = getComputedStyle(el);
      const parent = el.parentElement!, outer = parent.getBoundingClientRect(), style = getComputedStyle(parent);
      const p = el.querySelector("p")!, text = p.getBoundingClientRect();
      return r.left >= outer.left + parseFloat(style.paddingLeft) - 1 &&
        r.right <= outer.right - parseFloat(style.paddingRight) + 1 &&
        text.left >= r.left + parseFloat(css.paddingLeft) - 1 && text.right <= r.right - parseFloat(css.paddingRight) + 1 &&
        p.scrollWidth <= p.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1 && !scrollX;
    })).toBe(true);
    await page.screenshot({ path: info.outputPath(`note-detail-${width}.png`), scale: "css" });
  }
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(appUrl("/manage/orders/ORD-3"));
  await expect(card).toContainText(long.customerNote);
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
    document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath("note-long-320.png"), scale: "css" });
  await page.goto(appUrl("/manage/orders/ORD-2"));
  await expect(page.locator(".admin-detail-banner")).toContainText(second.note);
  await expect(card).toHaveCount(0);
});

test("customer order tabs fit the label and count and keep the selected status visible", async ({
  page,
}, info) => {
  await installApi(page);
  let count = 0;
  await page.route("**/api/v1/customer/orders", (route) =>
    route.fulfill({
      json: envelope({
        items: Array.from({ length: count }, (_, i) =>
          orderFixture({ id: "order-" + i, files: [] }),
        ),
      }),
    }),
  );
  const toolbar = page.locator(".order-list-toolbar");
  const tabs = toolbar.locator(".tabs");
  for (count of [0, 100]) {
    await page.goto(appUrl("/u/orders"));
    await expect(tabs.locator("b")).toHaveText(String(count));
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      const metrics = await tabs.evaluate((el) => {
        const buttons = [...el.querySelectorAll("button")];
        const first = buttons[0].getBoundingClientRect();
        const badge = el.querySelector("b")!.getBoundingClientRect();
        const second = buttons[1].getBoundingClientRect();
        return {
          fits: buttons.every(
            (button) =>
              button.scrollWidth <= button.clientWidth + 1 &&
              button.offsetWidth >= 44 &&
              button.offsetHeight >= 44,
          ),
          inside: badge.right <= first.right + 1 && badge.left > first.left,
          gap: second.left - badge.right,
          pageOverflow: document.documentElement.scrollWidth - innerWidth,
        };
      });
      expect(metrics, width + "px").toMatchObject({ fits: true, inside: true });
      expect(metrics.gap).toBeGreaterThanOrEqual(8);
      expect(metrics.pageOverflow).toBeLessThanOrEqual(1);
      await toolbar.screenshot({
        path: info.outputPath(`order-tabs-${count}-${width}.png`),
        scale: "css",
      });
    }
  }
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto(appUrl("/u/orders?status=PICKED_UP"));
  const last = tabs.getByRole("button", { name: "已领取" });
  await expect(last).toBeInViewport({ ratio: 1 });
  await tabs.getByRole("button", { name: "待确认" }).click();
  await expect(tabs.locator(".active")).toHaveText("待确认");
  await expect(tabs.locator(".active")).toBeInViewport({ ratio: 1 });
});

test("无法转换的 PPTX 给出 PDF 上传指引，长文件名不遮住关闭按钮", async ({
  page,
}, info) => {
  await installUploadApi(page, { assetReady: true });
  const message = "课件含无法直接打印的链接或对象，请导出为 PDF 后上传";
  await page.route("**/upload-sessions/S1/complete", (route) =>
    route.fulfill({
      status: 422,
      json: errorEnvelope("OFFICE_EXTERNAL_CONTENT_FORBIDDEN", message),
    }),
  );
  await page.goto(appUrl("/u/new?type=document"));
  await expect(page.getByLabel("选择文件", { exact: true })).toBeEnabled();
  await page.locator('input[type="file"]').setInputFiles({
    name: "8 Chapter8 Cargo insurance.pptx",
    mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    buffer: Buffer.from("PK\u0003\u0004pptx"),
  });
  const alert = page.locator(".operation-feedback-alert");
  await expect(alert).toContainText(message);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 840 });
    const body = (await alert.getByRole("alert").boundingBox())!;
    const close = (await alert.locator(".operation-feedback-close").boundingBox())!;
    expect(body.x + body.width).toBeLessThanOrEqual(close.x);
    expect(close.x + close.width).toBeLessThanOrEqual(width);
    expect(close.height).toBeGreaterThanOrEqual(44);
    expect(await alert.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await alert.screenshot({ path: info.outputPath("pptx-" + width + ".png"), scale: "css" });
  }
});
