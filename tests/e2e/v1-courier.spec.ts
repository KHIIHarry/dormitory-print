import { expectNoticeAligned } from "./notice-alignment";
import { spawn, type ChildProcess } from "node:child_process";
import { test, expect, type Page, type Route } from "@playwright/test";

/**
 * V1 courier delivery browser contracts.
 *
 * Runs the app in REAL API mode (VITE_DEMO_MODE=false) against a dedicated Vite
 * server and intercepts /api/v1 at the network boundary. It asserts the exact
 * requests the courier UI sends, the single-request atomic batch flow, field
 * retention after a refusal, and that a single proof only renders the server
 * DTO. It is a frontend contract test, not backend acceptance: the batch
 * endpoint must still be exercised against PostgreSQL.
 */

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
  const project = test.info().project.name;
  const port = project === "webkit" ? 5207 : project === "mobile" ? 5205 : 5204;
  REAL_BASE = `http://127.0.0.1:${port}`;
  if (await reachable(`${REAL_BASE}/courier/`)) return;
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
    if (await reachable(`${REAL_BASE}/courier/`)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Vite real-mode server did not start on ${REAL_BASE}`);
});

test.afterAll(() => {
  if (startedHere) server?.kill("SIGTERM");
});

test.use({ trace: "off" });

type Call = {
  method: string;
  path: string;
  search: string;
  body: unknown;
  headers: Record<string, string>;
};

type CourierState = {
  calls: Call[];
  batchStatus: "PUBLISHED" | "DELIVERING" | "COMPLETED";
  batchVersion: number;
  publicationWithdrawnAt?: string;
  orders: Record<string, unknown>[];
  batchProofStatus: number;
  loseBatchResponse?: boolean;
  rejectRefresh?: boolean;
  singleProofStatus: number;
  batches?: Record<string, unknown>[];
  batchUnavailable?: boolean;
  batchOrderIds?: string[];
};

const envelope = (data: unknown) => ({ data, requestId: "e2e-courier" });
const errorEnvelope = (
  code: string,
  message: string,
  details?: Record<string, unknown>,
) => ({ error: { code, message, details }, requestId: "e2e-courier" });

const staffSession = {
  id: "staff-2",
  role: "COURIER",
  name: "验收配送员",
  username: "courier",
  mustChangePassword: false,
  emailVerified: true,
  capabilities: ["delivery.proof"],
  emailMasked: "c***@example.com",
};

const publicConfig = {
  serviceEnabled: true,
  announcement: "",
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
  locationMaxAgeSeconds: 45,
  locationMaxAccuracyMeters: 25,
  formats: ["pdf", "doc", "docx", "jpg", "png"],
  features: {
    resumableUploads: true,
    serverDrafts: true,
    afterSales: true,
    selfDeletionRequest: true,
  },
};

const batch = (state: CourierState) => ({
  id: "batch-1",
  name: "晚间配送 · 东区",
  date: "2026-10-30",
  time: "19:00 – 20:00",
  courierId: "staff-2",
  status: state.batchStatus,
  orderIds: state.batchOrderIds ?? ["ORD-1", "ORD-2"],
  version: state.batchVersion,
  publicationWithdrawnAt: state.publicationWithdrawnAt,
});

function courierOrder(
  id: string,
  assignmentId: string,
  status: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    id,
    pickupCode: id === "ORD-1" ? "A1001" : "A1002",
    version: 4,
    contentRevision: 1,
    status,
    nickname: "验收同学",
    phone: "13800138000",
    locationId: "B1",
    locationName: "知行苑 1 栋",
    locationSnapshot: "知行苑 1 栋 101",
    packingStatus: "PACKED",
    packingVersion: 2,
    packingChecklistVersion: 1,
    addressReview: null,
    deliveryAssignmentId: assignmentId,
    batchId: "batch-1",
    deliveryStatus: status === "DELIVERED" ? "DELIVERED" : "STARTED",
    assignment: {
      id: assignmentId,
      orderId: id,
      batchId: "batch-1",
      batchName: "晚间配送 · 东区",
      courierId: "staff-2",
      courierName: "验收配送员",
      status: status === "DELIVERED" ? "DELIVERED" : "STARTED",
      version: 1,
      addressReview: null,
      locationSnapshot: "知行苑 1 栋 101",
      startedAt: "2026-10-30T10:00:00.000Z",
      deliveredAt: status === "DELIVERED" ? "2026-10-30T11:00:00.000Z" : null,
    },
    proof: null,
    requestedSlot: { id: "S1", name: "晚间配送", start: "19:00", end: "20:00" },
    confirmedSlot: { id: "S1", name: "晚间配送", start: "19:00", end: "20:00" },
    allowedActions:
      status === "DELIVERING" ? ["SUBMIT_PROOF", "REPORT_EXCEPTION", "REQUEST_LOCATION_EXCEPTION"] : [],
    blockers: [],
    ...overrides,
  };
}

function approvedException(assignmentId = "asg-1", assignmentVersion = 1) {
  return {
    id: `exception-${assignmentId}`,
    status: "APPROVED",
    assignmentId,
    assignmentVersion,
    reason: "设备无法定位，管理员已核验",
    failureCode: "DEVICE_UNAVAILABLE",
    approvedAt: "2026-10-30T10:30:00.000Z",
  };
}

function initialState(
  batchStatus: "PUBLISHED" | "DELIVERING" = "DELIVERING",
): CourierState {
  return {
    calls: [],
    batchStatus,
    batchVersion: batchStatus === "PUBLISHED" ? 5 : 6,
    orders: [
      courierOrder("ORD-1", "asg-1", "DELIVERING"),
      courierOrder("ORD-2", "asg-2", "DELIVERING"),
    ],
    batchProofStatus: 200,
    singleProofStatus: 200,
  };
}

async function installApi(page: Page, state: CourierState) {
  const json = (
    route: Route,
    data: unknown,
    status = 200,
    details?: Record<string, unknown>,
  ) =>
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
              details,
            )
          : envelope(data),
      ),
    });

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
      search: url.search,
      body,
      headers: request.headers(),
    });

    if (path === "/auth/me") return json(route, staffSession);
    if (path === "/courier/auth/me") return json(route, staffSession);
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
    if (path === "/courier/batches" && method === "GET") {
      const date = url.searchParams.get("date");
      const status = url.searchParams.get("status");
      return json(route, { items: (state.batches ?? [batch(state)]).filter(
        (item) => (!date || item.date === date) && (!status || item.status === status),
      ) });
    }
    if (path === "/courier/batches/batch-1" && method === "GET" &&
        state.rejectRefresh && state.orders.every(order => order.status === "DELIVERED"))
      return json(route, {code:"REFRESH_FAILED",message:"批次暂时无法刷新"}, 503);
    if (path === "/courier/batches/batch-1" && method === "GET")
      return state.batchUnavailable ? json(route, { code: "NOT_FOUND", message: "批次不存在或不可访问" }, 404) : json(route, {
        batch: batch(state),
        orders: state.orders,
        buildings: [{ id: "B1", name: "知行苑 1 栋", type: "DORMITORY" }],
      });
    if (method === "GET" && /^\/courier\/orders\/[^/]+$/.test(path)) {
      const order = state.orders.find((item) => item.id === path.split("/").at(-1));
      return order ? json(route, order) : json(route, { code: "NOT_FOUND", message: "订单不存在或不可访问" }, 404);
    }
    if (path === "/courier/batches/batch-1/start" && method === "POST") {
      state.batchStatus = "DELIVERING";
      state.batchVersion = 6;
      state.orders = state.orders.map((order) => ({
        ...order,
        status: "DELIVERING",
      }));
      return json(route, {
        action: "START",
        batches: [batch(state)],
        orders: state.orders,
      });
    }
    if (path === "/assets" && method === "POST") {
      const attempt = state.calls.filter((call) => call.method === "POST" && call.path === "/assets").length;
      return json(route, {
        assetId: `asset-${attempt}`,
        url: "https://example.test/shared-proof.jpg",
        status: "READY",
        purpose: "DELIVERY_PROOF",
      });
    }
    if (
      path === "/courier/batches/batch-1/delivery-proofs/batch" &&
      method === "POST"
    ) {
      if (state.batchProofStatus >= 400)
        return json(
          route,
          {
            code: "VERSION_CONFLICT",
            message: "订单状态已变化，整批未提交",
          },
          409,
          { blockers: ["VERSION_CONFLICT"] },
        );
      state.orders = state.orders.map((order) => ({
        ...order,
        status: "DELIVERED",
        deliveryStatus: "DELIVERED",
        proof: {
          assignmentId: order.deliveryAssignmentId,
          deliveredAt: "2026-10-30T11:00:00.000Z",
          placementNote: "一楼取件架第二层",
        },
        allowedActions: [],
      }));
      if (state.loseBatchResponse) return route.abort("failed");
      return json(route, {
        batchId: "batch-1",
        proofs: state.orders.map((order) => ({
          assignmentId: order.deliveryAssignmentId,
          deliveredAt: "2026-10-30T11:00:00.000Z",
        })),
        orders: state.orders,
      });
    }
    if (path === "/courier/orders/ORD-1/proof" && method === "POST") {
      if (state.singleProofStatus >= 400)
        return json(
          route,
          { code: "LOCATION_REQUIRED", message: "必须提交真实定位" },
          422,
          { blockers: ["LOCATION_REQUIRED"] },
        );
      await new Promise((resolve) => setTimeout(resolve, 800));
      state.orders = state.orders.map((order) =>
        order.id === "ORD-1"
          ? {
              ...order,
              status: "DELIVERED",
              deliveryStatus: "DELIVERED",
              version: 5,
              proof: {
                id: "proof-1",
                orderId: "ORD-1",
                assignmentId: "asg-1",
                photoUrl: null,
                skipPhotoReason: "客户要求放门口",
                placementNote: "门口鞋柜",
                deliveredAt: "2026-10-30T11:00:00.000Z",
              },
            }
          : order,
      );
      return json(route, {
        order: state.orders.find((order) => order.id === "ORD-1"),
        proof: {
          id: "proof-1",
          orderId: "ORD-1",
          assignmentId: "asg-1",
          photoAssetId: null,
          skipPhotoReason: "客户要求放门口",
          placementNote: "门口鞋柜",
          deliveredAt: "2026-10-30T11:00:00.000Z",
          operatorId: "staff-2",
        },
      });
    }
    return json(
      route,
      { code: "NOT_FOUND", message: `未覆盖的接口 ${method} ${path}` },
      404,
    );
  });
}

async function boot(page: Page, state: CourierState) {
  await page.addInitScript(() => {
    // Only replace the device. Play, draw, encode, persist and upload real browser frames.
    const tracks: MediaStreamTrack[] = [];
    Object.defineProperty(window, "cameraTracks", { value: tracks });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        async getUserMedia(options: MediaStreamConstraints) {
          const facing = (options.video as MediaTrackConstraints).facingMode;
          if (options.audio !== false || !facing || typeof facing !== "object" || !("ideal" in facing) || facing.ideal !== "environment")
            throw new Error("Expected rear camera without audio");
          const canvas = document.createElement("canvas");
          const direction = document.body.dataset.cameraDirection;
          const landscape = direction === "native";
          canvas.width = landscape ? 960 : 540;
          canvas.height = landscape ? 540 : 960;
          const ctx = canvas.getContext("2d")!;
          if (landscape) {
            ctx.translate(0, 540);
            ctx.rotate(-Math.PI / 2);
          }
          const stream = canvas.captureStream(12);
          const track = stream.getVideoTracks()[0];
          tracks.push(track);
          // A dark desk and a light print packet let us detect a missed or double crop.
          const desk = ctx.createLinearGradient(0, 0, 540, 960);
          desk.addColorStop(0, "#b19073");
          desk.addColorStop(1, "#634634");
          ctx.fillStyle = desk;
          ctx.fillRect(0, 0, 540, 960);
          ctx.save();
          ctx.translate(270, 480);
          // On a sideways phone the packet is sideways in a raw portrait feed.
          if (direction) {
            ctx.rotate(direction === "right" || direction === "manual" ? -Math.PI / 2 : Math.PI / 2);
            ctx.scale(0.8, 0.8);
          }
          ctx.rotate(-0.08);
          ctx.shadowColor = "#24140d88";
          ctx.shadowBlur = 24;
          ctx.shadowOffsetY = 12;
          ctx.fillStyle = "#f6f3ec";
          ctx.fillRect(-194, -276, 388, 552);
          ctx.shadowColor = "transparent";
          ctx.fillStyle = "#35302c";
          ctx.font = "bold 20px sans-serif";
          ctx.fillText("DormPrint", -164, -221);
          ctx.fillRect(-164, -197, 328, 2);
          ctx.font = "bold 62px sans-serif";
          ctx.fillText("A1001", -164, -117);
          ctx.font = "22px sans-serif";
          ctx.fillText("知行苑 1 栋", -164, -71);
          ctx.fillRect(-164, 195, 328, 1);
          ctx.font = "16px sans-serif";
          ctx.fillText("下次打印，扫码下单", -164, 237);
          ctx.restore();
          const timer = setInterval(() => {
            if (track.readyState === "ended") return clearInterval(timer);
            ctx.fillRect(0, 0, 1, 1);
          }, 90);
          return stream;
        },
      },
    });
    const result = {
      coords: {
        latitude: 31.2304,
        longitude: 121.4737,
        accuracy: 12,
        altitude: null,
        altitudeAccuracy: null,
        heading: null,
        speed: null,
      },
      timestamp: Date.now(),
    } as GeolocationPosition;
    Object.defineProperty(navigator, "geolocation", {
      configurable: true,
      value: {
        getCurrentPosition: (
          success: (value: GeolocationPosition) => void,
          error?: (value: GeolocationPositionError) => void,
        ) => {
          void error;
          success(result);
        },
        watchPosition: () => 1,
        clearWatch: () => undefined,
      },
    });
  });
  await installApi(page, state);
  await page.goto(appUrl("/courier/batches/batch-1"));
  await expect(page.getByText("知行苑 1 栋")).toBeVisible();
}

test("a published order moves to the updated building and shows the change", async ({
  page,
}, info) => {
  const state = initialState("PUBLISHED");
  state.orders = [courierOrder("ORD-1", "asg-1", "READY_FOR_DELIVERY")];
  await boot(page, state);
  const previous = state.orders[0].assignment as Record<string, unknown>;
  const location = { locationId: "B2", name: "知行苑新楼栋" };
  state.orders[0] = courierOrder("ORD-1", "asg-1", "READY_FOR_DELIVERY", {
    locationId: location.locationId,
    locationName: location.name,
    locationSnapshot: location,
    assignment: {
      ...previous,
      status: "PLANNED",
      locationSnapshot: location,
      locationChangedAt: "2026-10-30T10:30:00Z",
    },
  });
  state.batchVersion++;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const group = page.locator(".courier-building-group").filter({ hasText: location.name });
  await expect(group.getByText("楼栋已更新")).toBeVisible();
  await expect(page.getByRole("heading", { name: /知行苑 1 栋/ })).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(group.getByText("楼栋已更新")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (width === 390 || width === 1440)
      await group.screenshot({ path: info.outputPath(`building-update-batch-${width}.png`) });
  }

  await group.getByRole("link", { name: /A1001/ }).click();
  const destination = page.locator(".courier-destination");
  await expect(destination.getByRole("heading", { name: location.name })).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(destination.getByText("楼栋已更新")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    if (width === 390 || width === 1440)
      await destination.screenshot({ path: info.outputPath(`building-update-detail-${width}.png`) });
  }
});

test("starts a published batch once and opens batch proof after the server confirms", async ({
  page,
}) => {
  const state = initialState("PUBLISHED");
  await boot(page, state);

  await expect(page.getByText("批次已发布，确认后整批开始配送")).toBeVisible();
  await page.getByRole("button", { name: "开始整批配送" }).click();

  await expect(
    page.getByRole("button", { name: "批量送达本楼栋" }),
  ).toBeVisible();
  const starts = state.calls.filter(
    (call) => call.path === "/courier/batches/batch-1/start",
  );
  expect(starts).toHaveLength(1);
  expect(starts[0].body).toEqual({ expectedVersion: 5 });
});

test("courier filters by Shanghai delivery date and status without loading each batch", async ({
  page,
}, info) => {
  await page.clock.setFixedTime(new Date("2026-10-30T16:30:00Z"));
  const state = initialState("PUBLISHED");
  state.batches = [
    {
      ...batch(state),
      id: "previous",
      date: "2026-10-30",
      name: "昨天已完成",
      status: "COMPLETED",
      deliveredCount: 2,
    },
    {
      ...batch(state),
      date: "2026-10-31",
      name: "今天已发布",
      deliveredCount: 0,
    },
    {
      ...batch(state),
      id: "delivering",
      date: "2026-10-31",
      name: "今天配送中",
      status: "DELIVERING",
      deliveredCount: 1,
    },
    {
      ...batch(state),
      id: "empty",
      date: "2026-10-31",
      name: "空自动批次",
      status: "PLANNED",
      orderIds: [],
      isRegular: true,
    },
    { ...batch(state), id: "next", date: "2026-11-01", name: "明天的配送批次" },
  ];
  await installApi(page, state);
  await page.goto(appUrl("/courier/"));
  const date = page.getByLabel("配送日期", { exact: true });
  const status = page.getByLabel("批次状态", { exact: true });
  const today = page.getByRole("button", { name: "今天", exact: true });
  await expect(today).toHaveAttribute("aria-pressed", "true");
  await expect(date).toHaveValue("2026-10-31");
  await expect(page.getByRole("link", { name: /今天已发布/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /今天配送中/ })).toBeVisible();
  await expect(page.getByText("空自动批次")).toHaveCount(0);
  await expect(page.getByText("明天的配送批次")).toHaveCount(0);
  await expect(
    page.getByText("待送订单", { exact: true }).locator(".."),
  ).toHaveText("3待送订单");
  expect(
    state.calls.filter((call) => call.path.startsWith("/courier/batches/")),
  ).toEqual([]);
  expect(
    state.calls.some(
      (call) =>
        call.path === "/courier/batches" && call.search === "?date=2026-10-31",
    ),
  ).toBe(true);

  await page.locator(".courier-task-filters").evaluate((element) => {
    [...element.querySelectorAll("button")].find((button) => button.textContent === "昨天")!.click();
    const select = element.querySelector("select")!;
    select.value = "COMPLETED";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await expect(date).toHaveValue("2026-10-30");
  await expect(page.getByRole("link", { name: /昨天已完成/ })).toBeVisible();
  expect(
    state.calls.some(
      (call) => call.search === "?date=2026-10-30&status=COMPLETED",
    ),
  ).toBe(true);
  await page.getByRole("button", { name: "明天", exact: true }).click();
  await expect(page.getByText("没有符合筛选条件的配送批次")).toBeVisible();
  await status.selectOption("");
  await expect(date).toHaveValue("2026-11-01");
  await expect(
    page.getByRole("link", { name: /明天的配送批次/ }),
  ).toBeVisible();
  await date.fill("2026-10-31");
  await expect(today).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("link", { name: /今天已发布/ })).toBeVisible();

  const filter = page.locator(".courier-task-filters");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const measurements = await filter.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const left =
        bounds.left + element.clientLeft + parseFloat(style.paddingLeft);
      const right =
        bounds.right - element.clientLeft - parseFloat(style.paddingRight);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        scrollX,
        controls: [...element.querySelectorAll("input, select, button")].map(
          (control) => {
            const rect = control.getBoundingClientRect();
            return {
              contained: rect.left >= left - 1 && rect.right <= right + 1,
              height: rect.height,
              fontSize: parseFloat(getComputedStyle(control).fontSize),
            };
          },
        ),
      };
    });
    expect(measurements.scrollWidth).toBeLessThanOrEqual(width + 1);
    expect(measurements.scrollX).toBe(0);
    for (const control of measurements.controls) {
      expect(control.contained).toBe(true);
      expect(control.height).toBeGreaterThanOrEqual(44);
      expect(control.fontSize).toBeGreaterThanOrEqual(16);
    }
    if (width === 390 || width === 1440)
      await filter.screenshot({
        path: info.outputPath(`courier-filter-${width}.png`),
      });
  }
  await today.click();
  await page.clock.setFixedTime(new Date("2026-10-31T16:30:00Z"));
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(date).toHaveValue("2026-11-01");
  await expect(
    page.getByRole("link", { name: /明天的配送批次/ }),
  ).toBeVisible();
  await date.fill("2026-10-31");
  await page.getByRole("link", { name: /今天已发布/ }).click();
  await expect(
    page.getByRole("heading", { name: "晚间配送 · 东区" }),
  ).toBeVisible();
  expect(
    state.calls.some((call) => call.path === "/courier/batches/batch-1"),
  ).toBe(true);
});

test("a revoked batch clears cached orders while unrelated batches are never loaded", async ({
  page,
}) => {
  const state = initialState("DELIVERING");
  await boot(page, state);
  expect(
    state.calls.filter((call) => call.path === "/courier/batches"),
  ).toEqual([]);
  state.batchUnavailable = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByText("该批次暂无可访问任务")).toBeVisible();
  await expect(page.getByText("A1001")).toHaveCount(0);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  await expect(page.getByRole("heading", { name: "完成这次交付" })).toHaveCount(
    0,
  );
  await expect(page.getByText(/已不可访问/)).toBeVisible();
});

test("does not expose execution actions before the batch starts even when order flags are stale", async ({
  page,
}) => {
  const state = initialState("PUBLISHED");
  state.orders = [courierOrder("ORD-1", "asg-1", "DELIVERING")];
  await installApi(page, state);
  await page.goto(appUrl("/courier/orders/ORD-1"));
  await expect(page.getByRole("heading", { name: "配送订单" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: /完成交付|记录配送异常/ }),
  ).toHaveCount(0);
  await page.goto(appUrl("/courier/orders/ORD-1/exception"));
  await expect(page.getByText(/暂不能登记异常/)).toBeVisible();
  await expect(page.getByRole("button", { name: /提交异常/ })).toHaveCount(0);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  await expect(page.getByText(/当前不可交付/)).toBeVisible();
  await expect(page.getByRole("button", { name: /申请定位例外/ })).toHaveCount(0);
});

const activeCameras = (page: Page) => page.evaluate(() =>
  (window as unknown as { cameraTracks: MediaStreamTrack[] }).cameraTracks.filter(
    (track) => track.readyState === "live",
  ).length,
);

async function takePhoto(page: Page) {
  await expect(page.locator('.delivery-photo-picker input[type="file"]')).toHaveCount(0);
  await page.getByRole("button", { name: /^(现场拍照|继续拍照)$/ }).click();
  const camera = page.getByRole("dialog", { name: "现场拍照" });
  await camera.getByRole("button", { name: "拍摄", exact: true }).click();
  await camera.getByRole("button", { name: "使用照片" }).click();
  await expect(camera).toHaveCount(0);
  expect(await activeCameras(page)).toBe(0);
}

test("camera-only proof supports retaking and cancelling without uploading", async ({ page }, info) => {
  const state = initialState();
  await boot(page, state);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  const open = page.getByRole("button", { name: "现场拍照" });
  await expect(open).toBeEnabled();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  await open.click();
  const dialog = page.getByRole("dialog", { name: "现场拍照" });
  const shutter = dialog.getByRole("button", { name: "拍摄", exact: true });
  await expect(shutter).toBeEnabled();
  await expect.poll(() => dialog.locator("video").evaluate((v) => v.currentTime)).toBeGreaterThan(0);
  for (const phase of ["live", "review"]) {
    if (phase === "review") {
      await shutter.click();
      await expect(dialog.getByRole("button", { name: "使用照片" })).toBeEnabled();
      expect(await activeCameras(page)).toBe(0);
    }
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
      const geometry = await dialog.evaluate((box) => {
        const bounds = box.getBoundingClientRect();
        const style = getComputedStyle(box);
        const left = bounds.left + parseFloat(style.paddingLeft);
        const right = bounds.right - parseFloat(style.paddingRight);
        const media = box.querySelector("video, canvas:not([hidden])")!;
        const frame = media.getBoundingClientRect();
        const fits = document.documentElement.scrollWidth <= innerWidth + 1 && scrollX === 0 &&
          box.scrollHeight <= box.clientHeight + 1 &&
          [media, ...box.querySelectorAll("button")].every((el) => {
            const rect = el.getBoundingClientRect();
            return rect.left >= left - 1 && rect.right <= right + 1 &&
              rect.top >= 0 && rect.bottom <= innerHeight && Math.min(rect.width, rect.height) >= 44;
          });
        return { fits, width: frame.width, height: frame.height,
          fullscreen: Math.abs(bounds.width - innerWidth) <= 1 && Math.abs(bounds.height - innerHeight) <= 1 };
      });
      expect(geometry.fullscreen, `${phase} at ${width}`).toBe(true);
      expect(geometry.fits, `${phase} at ${width}`).toBe(true);
      expect(Math.abs(geometry.width - geometry.height * 9 / 16)).toBeLessThan(1);
      expect(geometry.width).toBeGreaterThanOrEqual(Math.min(width - 52, width === 320 ? 220 : 360));
      await dialog.screenshot({ path: info.outputPath(`camera-${phase}-${width}.png`), scale: "css" });
    }
  }
  await dialog.getByRole("button", { name: "重拍" }).click();
  await expect(shutter).toBeEnabled();
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect.poll(() => activeCameras(page)).toBe(0);
  expect(state.calls.some((call) => call.path === "/assets")).toBe(false);
});

test("camera-only pinch and shortcuts crop the saved frame without opening a picker", async ({ page }, info) => {
  const state = initialState();
  await boot(page, state);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  await page.getByRole("button", { name: "现场拍照" }).click();
  const camera = page.getByRole("dialog", { name: "现场拍照" });
  const lens = (factor: number) => camera.getByRole("button", { name: `${factor} 倍`, exact: true });
  await expect(lens(1)).toHaveAttribute("aria-pressed", "true");
  await expect(lens(0.5)).toHaveCount(0);
  await lens(3).click();
  await expect(lens(3)).toHaveAttribute("aria-pressed", "true");
  await lens(1).click();
  const video = camera.locator("video");
  const pointer = (type: string, pointerId: number, clientX: number) =>
    video.dispatchEvent(type, { pointerType: "touch", pointerId, clientX, clientY: 250, bubbles: true });
  await pointer("pointerdown", 1, 100);
  await pointer("pointerdown", 2, 200);
  await pointer("pointermove", 2, 250);
  await expect(camera.getByText("1.5×", { exact: true })).toBeVisible();
  await camera.screenshot({ path: info.outputPath("camera-pinch.png"), scale: "css" });
  await pointer("pointermove", 2, 300);
  await pointer("pointerup", 2, 300);
  await pointer("pointerup", 1, 100);
  await expect(lens(2)).toHaveAttribute("aria-pressed", "true");
  await expect(camera.locator('input[type="file"]')).toHaveCount(0);
  await camera.getByRole("button", { name: "拍摄", exact: true }).click();
  await camera.getByRole("button", { name: "使用照片" }).click();
  const photo = page.getByAltText("交付照片预览");
  await expect(photo).toBeVisible();
  // Only the centre of the test camera frame is light. At 2× it fills the JPEG.
  const pixel = await photo.evaluate(async (image: HTMLImageElement) => {
    await image.decode();
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0, 100, 100);
    return ctx.getImageData(4, 50, 1, 1).data[0];
  });
  expect(pixel).toBeGreaterThan(190);
  await page.getByRole("button", { name: "继续拍照" }).click();
  await expect(lens(1)).toHaveAttribute("aria-pressed", "true");
  await page.setViewportSize({ width: 844, height: 390 });
  await camera.screenshot({ path: info.outputPath("camera-landscape.png"), scale: "css" });
  await expect(camera.getByRole("button", { name: "拍摄", exact: true })).toBeInViewport();
  await camera.getByRole("button", { name: "关闭" }).click();
  await expect.poll(() => activeCameras(page)).toBe(0);
});

test("camera permission denial allows retry without a local file fallback", async ({ page }, info) => {
  const state = initialState();
  await boot(page, state);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  await page.evaluate(() => {
    const camera = navigator.mediaDevices;
    const original = camera.getUserMedia;
    camera.getUserMedia = async () => {
      camera.getUserMedia = original;
      throw new DOMException("Denied", "NotAllowedError");
    };
  });
  await page.getByRole("button", { name: "现场拍照" }).click();
  const dialog = page.getByRole("dialog", { name: "现场拍照" });
  await expect(dialog.getByText(/相机权限/)).toBeVisible();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expectNoticeAligned(dialog.locator(".notice.error"), ":scope > div");
    await dialog.locator(".camera-error").screenshot({ path: info.outputPath(`camera-error-${width}.png`), scale: "css" });
  }
  await dialog.getByRole("button", { name: "重新打开相机" }).click();
  await expect(dialog.getByRole("button", { name: "拍摄", exact: true })).toBeEnabled();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect.poll(() => activeCameras(page)).toBe(0);
  expect(state.calls.some((call) => call.path === "/assets")).toBe(false);
});

test("closing during authorization releases a late camera stream and unsupported browsers cannot pick files", async ({ page }) => {
  const state = initialState();
  await boot(page, state);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  await page.evaluate(() => {
    const camera = navigator.mediaDevices;
    const original = camera.getUserMedia;
    camera.getUserMedia = async (options) => {
      await new Promise<void>((resolve) => window.addEventListener("allow-camera", () => resolve(), { once: true }));
      return original.call(camera, options);
    };
  });
  const open = page.getByRole("button", { name: "现场拍照" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "现场拍照" });
  await expect(dialog.getByRole("button", { name: "拍摄", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "关闭" }).click();
  await page.evaluate(() => window.dispatchEvent(new Event("allow-camera")));
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { cameraTracks: MediaStreamTrack[] }).cameraTracks[0]?.readyState,
  )).toBe("ended");
  await page.evaluate(() => Object.defineProperty(navigator, "mediaDevices", { value: undefined }));
  await open.click();
  await expect(dialog.getByText(/当前浏览器无法调用相机/)).toBeVisible();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  expect(state.calls.some((call) => call.path === "/assets")).toBe(false);
});

test("a confirmed batch survives a failed background refresh", async ({
  page,
}) => {
  const state = initialState();
  state.rejectRefresh = true;
  await boot(page, state);
  await page.getByRole("button", { name: "批量送达本楼栋" }).click();
  await page.getByText("本次无法拍照，填写免拍照原因").click();
  await page.getByLabel("免拍照原因（必填，客户可见）").fill("已当面交付");
  await page.getByRole("button", { name: "获取当前位置" }).click();
  await page.getByRole("button", { name: "确认批量送达（2 单）" }).click();
  await expect(page.getByText("批次暂时无法刷新")).toBeVisible();
  await expect(
    page.locator(".courier-order").filter({ hasText: "已送达" }),
  ).toHaveCount(2);
  await expect(page.locator(".batch-proof")).toHaveCount(0);
});

test("a batch already delivered before submit needs no second write", async ({
  page,
}) => {
  const state = initialState();
  await boot(page, state);
  await page.getByRole("button", { name: "批量送达本楼栋" }).click();
  const submit = page.getByRole("button", { name: "确认批量送达（2 单）" });
  await expect(submit).toBeEnabled();
  state.orders = [
    courierOrder("ORD-1", "asg-1", "DELIVERED"),
    courierOrder("ORD-2", "asg-2", "DELIVERED"),
  ];
  await submit.click();
  await expect(
    page.locator(".courier-order").filter({ hasText: "已送达" }),
  ).toHaveCount(2);
  await expect(page.locator(".batch-proof")).toHaveCount(0);
  expect(
    state.calls.some((c) => c.path.endsWith("/delivery-proofs/batch")),
  ).toBe(false);
});

for (const lost of [false, true]) {
  test(`batch proof resolves delivered rows without false blockers (lost reply: ${lost})`, async ({
    page,
  }, info) => {
    const state = initialState();
    state.loseBatchResponse = lost;
    await boot(page, state);
    await page.getByRole("button", { name: "批量送达本楼栋" }).click();
    await page.getByText("本次无法拍照，填写免拍照原因").click();
    await page.getByLabel("免拍照原因（必填，客户可见）").fill("已当面交付");
    await page.getByRole("button", { name: "获取当前位置" }).click();
    await page.getByRole("button", { name: "确认批量送达（2 单）" }).click();
    await expect(
      page.locator(".courier-order").filter({ hasText: "已送达" }),
    ).toHaveCount(2);
    await expect(page.locator(".batch-proof")).toHaveCount(0);
    await expect(
      page.getByText(/尚未开始配送|整批未提交|提交结果未知/),
    ).toHaveCount(0);
    expect(
      state.calls.filter((c) => c.path.endsWith("/delivery-proofs/batch")),
    ).toHaveLength(1);
    if (!lost) {
      for (const width of [320, 375, 390, 430, 768, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        expect(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
        ).toBeTruthy();
        await page.screenshot({
          path: info.outputPath(`delivered-${width}.png`),
          scale: "css",
        });
      }
    }
  });
}

test("submits five shared photos in one atomic batch request with per-order assignment ids", async ({
  page,
}) => {
  const state = initialState("DELIVERING");
  await boot(page, state);

  await page.getByRole("button", { name: "批量送达本楼栋" }).click();
  const first = page.locator(".batch-proof-order").filter({ hasText: "A1001" });
  const second = page
    .locator(".batch-proof-order")
    .filter({ hasText: "A1002" });
  await first.locator('input[type="checkbox"]').first().check();
  await second.locator('input[type="checkbox"]').first().check();

  for (let i = 1; i <= 5; i++) {
    await takePhoto(page);
    await expect(page.getByText("照片已就绪", { exact: true })).toHaveCount(i);
  }
  await expect(page.getByRole("button", { name: "继续拍照" })).toBeDisabled();

  await page.getByRole("button", { name: "获取当前位置" }).click();
  await expect(page.getByText("已选 2 单")).toBeVisible();
  await page.locator(".batch-proof textarea").last().fill("一楼取件架第二层");

  await page.getByRole("button", { name: "确认批量送达（2 单）" }).click();
  await expect(
    page.getByText("已确认送达 2 单"),
  ).toBeVisible();

  const proofs = state.calls.filter(
    (call) =>
      call.path === "/courier/batches/batch-1/delivery-proofs/batch" &&
      call.method === "POST",
  );
  expect(proofs).toHaveLength(1);
  const payload = proofs[0].body as {
    photoAssetId: string;
    photoAssetIds: string[];
    placementNote: string;
    items: {
      orderId: string;
      deliveryAssignmentId: string;
      expectedVersion: number;
      expectedAssignmentVersion?: number;
      position?: { accuracyMeters: number; coordinateSystem: string };
    }[];
  };
  expect(payload.photoAssetId).toBe("asset-1");
  expect(payload.photoAssetIds).toEqual(["asset-1", "asset-2", "asset-3", "asset-4", "asset-5"]);
  expect(payload.placementNote).toBe("一楼取件架第二层");
  expect(payload.items.map((item) => item.orderId)).toEqual(["ORD-1", "ORD-2"]);
  expect(payload.items.map((item) => item.deliveryAssignmentId)).toEqual([
    "asg-1",
    "asg-2",
  ]);
  expect(payload.items.every((item) => item.expectedVersion === 4)).toBe(true);
  expect(
    payload.items.every((item) => item.expectedAssignmentVersion === 1),
  ).toBe(true);
  expect(payload.items[0].position).toMatchObject({
    accuracyMeters: 12,
    coordinateSystem: "WGS84",
  });
  expect(
    state.calls.some(
      (call) =>
        call.method === "POST" &&
        /\/courier\/orders\/.+\/proof$/.test(call.path),
    ),
  ).toBe(false);
});

test("batch proof discards a draft after withdrawal and restart between refreshes", async ({
  page,
}) => {
  const state = initialState();
  await boot(page, state);
  await page.getByRole("button", { name: "批量送达本楼栋" }).click();
  await takePhoto(page);
  await expect(page.getByAltText("批量交付照片预览")).toBeVisible();
  await page.getByRole("button", { name: "获取当前位置" }).click();
  const note = page.locator(".batch-proof textarea").last();
  await note.fill("上一轮放置备注");

  state.publicationWithdrawnAt = "2026-10-30T11:00:00Z";
  state.batchVersion = 9;
  state.orders = [
    courierOrder("ORD-1", "asg-new-1", "DELIVERING", { version: 6 }),
    courierOrder("ORD-2", "asg-new-2", "DELIVERING", { version: 6 }),
  ];
  await page.getByRole("button", { name: "确认批量送达（2 单）" }).click();
  await expect(
    page.getByText("该批次已重新安排，请重新填写本次送达凭证"),
  ).toBeVisible();
  await expect(note).toHaveValue("");
  await expect(page.getByAltText("批量交付照片预览")).toHaveCount(0);
  expect(
    state.calls.filter(
      (call) =>
        call.method === "POST" && call.path.includes("/delivery-proofs/"),
    ),
  ).toHaveLength(0);
});

test("a refused batch keeps every field and never falls back to single proofs", async ({
  page,
}) => {
  const state = initialState("DELIVERING");
  state.batchProofStatus = 409;
  await boot(page, state);

  await page.getByRole("button", { name: "批量送达本楼栋" }).click();
  const first = page.locator(".batch-proof-order").filter({ hasText: "A1001" });
  const second = page
    .locator(".batch-proof-order")
    .filter({ hasText: "A1002" });
  await first.locator('input[type="checkbox"]').first().check();
  await second.locator('input[type="checkbox"]').first().check();
  await takePhoto(page);
  await expect(page.getByAltText("批量交付照片预览")).toBeVisible();
  await page.getByRole("button", { name: "获取当前位置" }).click();
  const note = page.locator(".batch-proof textarea").last();
  await note.fill("提交失败也要保留这段说明");

  await page.getByRole("button", { name: "确认批量送达（2 单）" }).click();
  await expect(
    page.getByText("本次批量提交未生效，所有订单保持原状态"),
  ).toBeVisible();

  expect(
    await first.locator('input[type="checkbox"]').first().isChecked(),
  ).toBe(true);
  expect(
    await second.locator('input[type="checkbox"]').first().isChecked(),
  ).toBe(true);
  await expect(note).toHaveValue("提交失败也要保留这段说明");
  await expect(page.getByAltText("批量交付照片预览")).toBeVisible();
  const detailRefetches = state.calls.filter(
    (call) => call.method === "GET" && call.path === "/courier/batches/batch-1",
  );
  expect(detailRefetches.length).toBeGreaterThanOrEqual(2);
  expect(
    state.calls.some(
      (call) =>
        call.method === "POST" &&
        /\/courier\/orders\/.+\/proof$/.test(call.path),
    ),
  ).toBe(false);
});

test("batch approval comes from the server, never from a self-asserted checkbox", async ({
  page,
}) => {
  const state = initialState("DELIVERING");
  state.orders = [
    courierOrder("ORD-1", "asg-1", "DELIVERING", {
      locationExceptionApproval: approvedException(),
    }),
  ];
  await boot(page, state);
  await page.getByRole("button", { name: "批量送达本楼栋" }).click();

  await expect(
    page.getByText("服务端已批准定位例外 #exception-asg-1"),
  ).toBeVisible();
  await expect(
    page.getByText("该订单已获管理员定位例外批准（本次执行）"),
  ).toHaveCount(0);
  await expect(
    page.getByText("本次全部订单按各自当前配送执行的服务端批准提交"),
  ).toBeVisible();

  await takePhoto(page);
  await expect(page.getByAltText("批量交付照片预览")).toBeVisible();
  await page.getByRole("button", { name: "确认批量送达（1 单）" }).click();
  await expect(
    page.getByText("已确认送达 1 单"),
  ).toBeVisible();

  const proofs = state.calls.filter(
    (call) =>
      call.method === "POST" &&
      call.path === "/courier/batches/batch-1/delivery-proofs/batch",
  );
  expect(proofs).toHaveLength(1);
  const item = (proofs[0].body as { items: Record<string, unknown>[] })
    .items[0];
  expect(item.deliveryAssignmentId).toBe("asg-1");
  expect(item.position).toBeUndefined();
  expect(item.skipLocationReason).toBeUndefined();
  expect(item.locationFailureCode).toBeUndefined();
});

test("single proof offers the approved exception only from the server DTO", async ({
  page,
}) => {
  const state = initialState("DELIVERING");
  state.orders = [
    courierOrder("ORD-1", "asg-1", "DELIVERING", {
      locationExceptionApproval: approvedException(),
    }),
    courierOrder("ORD-2", "asg-2", "DELIVERING"),
  ];
  await boot(page, state);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  await expect(
    page.getByRole("heading", { name: "完成这次交付" }),
  ).toBeVisible();
  await expect(
    page.getByText("该订单已获管理员定位例外批准（本次配送执行）"),
  ).toHaveCount(0);
  const approvedControl = page.getByLabel(
    "使用服务端已批准的定位例外（本次配送执行）",
  );
  await expect(approvedControl).toBeVisible();
  await approvedControl.check();

  await page.getByLabel("因特殊情况无法拍照，填写免拍照原因").check();
  await page
    .getByLabel("免拍照原因（必填、独立记录，客户凭证可见）")
    .fill("设备无法定位且已获批准");
  await page.getByRole("button", { name: "确认资料已送达" }).click();
  await expect(page.getByText("服务端已确认交付，凭证已更新")).toBeVisible({
    timeout: 5000,
  });

  const proofs = state.calls.filter(
    (call) =>
      call.method === "POST" && call.path === "/courier/orders/ORD-1/proof",
  );
  expect(proofs).toHaveLength(1);
  expect(proofs[0].body).toMatchObject({
    deliveryAssignmentId: "asg-1",
    skipPhotoReason: "设备无法定位且已获批准",
    position: null,
    skipLocationReason: null,
    locationFailureCode: null,
  });
});

test("single proof waits for the server DTO and uses the real assignment id", async ({
  page,
}) => {
  const state = initialState("DELIVERING");
  await boot(page, state);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  await expect(
    page.getByRole("heading", { name: "完成这次交付" }),
  ).toBeVisible();

  await page.getByLabel("因特殊情况无法拍照，填写免拍照原因").check();
  await page
    .getByLabel("免拍照原因（必填、独立记录，客户凭证可见）")
    .fill("客户要求放门口");
  await page.getByRole("button", { name: "获取当前位置" }).click();
  await page
    .getByLabel("方便同学找到资料（选填，客户凭证可见）")
    .fill("门口鞋柜");

  await page.getByRole("button", { name: "确认资料已送达" }).click();
  await expect(
    page.getByRole("button", { name: "等待服务端确认…" }),
  ).toBeVisible();
  await expect(page.getByText("服务端已确认交付，凭证已更新")).toBeVisible({
    timeout: 5000,
  });

  const proofs = state.calls.filter(
    (call) =>
      call.method === "POST" && call.path === "/courier/orders/ORD-1/proof",
  );
  expect(proofs).toHaveLength(1);
  expect(proofs[0].body).toMatchObject({
    deliveryAssignmentId: "asg-1",
    skipPhotoReason: "客户要求放门口",
    placementNote: "门口鞋柜",
    expectedVersion: 4,
  });
  expect(
    (proofs[0].body as { deliveryAssignmentId: string }).deliveryAssignmentId,
  ).not.toBe("batch-1");
  await expect(
    page.getByRole("heading", { name: "交付凭证", exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(appUrl("/courier/orders/ORD-1"));
  await expect(page.getByText("门口鞋柜", { exact: true })).toBeVisible();
  await expect(page.locator(".app-error")).toHaveCount(0);
});


test("courier identity icons are shared, inert and update after account association", async ({
  page,
}, info) => {
  const state = initialState();
  state.orders[0].accountOwned = false;
  state.orders[1].accountOwned = true;
  await boot(page, state);
  await expect(page.locator(".courier-app")).toHaveCount(1);
  const guestCard = page.locator(".courier-order").filter({ hasText: "A1001" });
  const accountCard = page
    .locator(".courier-order")
    .filter({ hasText: "A1002" });
  const guest = guestCard.getByRole("img", { name: "游客订单", exact: true });
  const account = accountCard.getByRole("img", {
    name: "账号订单",
    exact: true,
  });
  await expect(guest.locator(".order-guest-icon")).toBeVisible();
  await expect(account.locator("svg")).toBeVisible();
  await guest.click();
  await account.click();
  await expect(page).toHaveURL(appUrl("/courier/batches/batch-1"));
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const icon of [guest, account]) {
      const box = (await icon.boundingBox())!;
      expect(box.width).toBe(44);
      expect(box.height).toBe(44);
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    await page.evaluate(async () => {
      window.scrollTo(0, 0);
      await document.fonts.ready;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    if (width === 390 || width === 1440)
      await page.screenshot({
        path: info.outputPath(`courier-identity-list-${width}.png`),
        fullPage: true,
      });
  }
  await guestCard.locator("strong").click();
  await expect(page).toHaveURL(appUrl("/courier/orders/ORD-1"));
  const recipient = page.locator(".courier-recipient");
  await expect(
    recipient.getByRole("img", { name: "游客订单", exact: true }),
  ).toBeVisible();
  await recipient.getByRole("img").click();
  await expect(page).toHaveURL(appUrl("/courier/orders/ORD-1"));
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const fits = await recipient.evaluate((row) => {
      const bounds = row.getBoundingClientRect();
      return [...row.children].every((child) => {
        const box = child.getBoundingClientRect();
        return box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
      });
    });
    expect(fits).toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    await page.evaluate(async () => {
      window.scrollTo(0, 0);
      await document.fonts.ready;
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });
    if (width === 390 || width === 1440)
      await page.screenshot({
        path: info.outputPath(`courier-identity-detail-${width}.png`),
        fullPage: true,
      });
  }
  state.orders[0].accountOwned = true;
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(
    recipient.getByRole("img", { name: "账号订单", exact: true }),
  ).toBeVisible();
  await expect(recipient.locator(".order-guest-icon")).toHaveCount(0);
  await recipient.getByRole("img").click();
  await expect(page).toHaveURL(appUrl("/courier/orders/ORD-1"));
  await expect(page.locator('a[href*="/customers/"]')).toHaveCount(0);
  expect(state.calls.some((call) => call.path.includes("/customers"))).toBe(
    false,
  );
});

test("offline capture automatically resumes with the original shutter time", async ({ page }, info) => {
  const state = initialState("DELIVERING");
  await boot(page, state);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));

  const panel = page.locator("section.panel").filter({
    has: page.getByRole("heading", { name: "记录交付照片" }),
  });
  const retry = page.getByRole("button", { name: "重新上传第 1 张照片" });
  await expect(panel.getByRole("button", { name: "现场拍照" })).toBeEnabled();
  await page.context().setOffline(true);
  await panel.getByRole("button", { name: "现场拍照" }).click();
  const camera = page.getByRole("dialog", { name: "现场拍照" });
  const shotAt = new Date();
  await page.clock.setFixedTime(shotAt);
  await camera.getByRole("button", { name: "拍摄", exact: true }).click();
  await page.clock.setFixedTime(new Date(shotAt.getTime() + 300000));
  await camera.getByRole("button", { name: "使用照片" }).click();
  await expect(panel.getByRole("alert")).toContainText("联网后自动补传");
  await expect(panel.getByAltText("交付照片预览")).toBeVisible();
  await expect(retry).toBeVisible();
  await expect(retry).toHaveText("");
  await expect(page.getByRole("button", { name: "确认资料已送达" })).toBeDisabled();

  await expect(retry).toBeEnabled();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(retry).toBeVisible();
    await expectNoticeAligned(panel.locator(".delivery-photo-picker .notice.error"), "p");
    const geometry = await retry.evaluate((button) => {
      const tile = button.closest(".delivery-photo-tile")!.getBoundingClientRect();
      const bounds = button.getBoundingClientRect();
      const notice = button.closest(".delivery-photo-picker")!.querySelector('[role="alert"]')!.getBoundingClientRect();
      return {
        pageWidth: document.documentElement.scrollWidth,
        target: Math.min(bounds.width, bounds.height),
        fits: bounds.left >= tile.left - 1 && bounds.right <= tile.right + 1,
        reasonAbove: notice.bottom < bounds.top,
      };
    });
    expect(geometry.pageWidth).toBeLessThanOrEqual(width + 1);
    expect(geometry.target).toBeGreaterThanOrEqual(44);
    expect(geometry.fits).toBe(true);
    expect(geometry.reasonAbove).toBe(true);
    if (width === 390 || width === 1440) {
      await panel.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await panel.screenshot({ path: info.outputPath(`courier-photo-retry-${width}.png`), scale: "css" });
    }
  }

  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(panel.getByText("照片已就绪", { exact: true })).toHaveCount(1);
  const uploaded = state.calls.filter((call) => call.path === "/assets");
  expect(uploaded).toHaveLength(1);
  expect(uploaded[0].body).toContain(shotAt.toISOString());
  expect(state.calls.some((call) => call.method === "POST" && call.path.endsWith("/proof"))).toBe(false);
  await page.reload();
  await expect(panel.getByText("照片已就绪", { exact: true })).toHaveCount(1);
  await takePhoto(page);
  await expect(panel.getByText("照片已就绪", { exact: true })).toHaveCount(2);
  expect(state.calls.filter((call) => call.path === "/assets" && call.method === "POST")).toHaveLength(2);
  await page.getByRole("button", { name: "获取当前位置" }).click();
  await page.getByRole("button", { name: "确认资料已送达" }).click();
  await expect(page).toHaveURL(appUrl("/courier/orders/ORD-1"));
  expect(state.calls.find((call) => call.path === "/courier/orders/ORD-1/proof" && call.method === "POST")?.body).toMatchObject({
    photoAssetId: "asset-1", photoAssetIds: ["asset-1", "asset-2"],
  });
});

test("offline batch resumes across reload without resending successful photos", async ({ page }) => {
  const state = initialState("DELIVERING");
  await boot(page, state);
  await page.getByRole("button", { name: "批量送达本楼栋" }).click();
  await takePhoto(page);
  const ready = page.getByText("照片已就绪", { exact: true });
  await expect(ready).toHaveCount(1);
  await page.context().setOffline(true);
  await takePhoto(page);
  await takePhoto(page);
  await expect(page.getByRole("button", { name: "重新上传第 3 张照片" })).toBeVisible();
  const url = page.url();
  await page.goto("about:blank");
  await page.context().setOffline(false);
  await page.goto(url);
  await page.getByRole("button", { name: "批量送达本楼栋" }).click();
  await expect(ready).toHaveCount(3);
  const uploads = state.calls.filter((call) => call.path === "/assets");
  expect(uploads).toHaveLength(3);
  expect(new Set(uploads.map((item) => item.headers["idempotency-key"])).size).toBe(3);
  expect(state.calls.some((call) => call.path.includes("/delivery-proofs/"))).toBe(false);
});

test("offline retry stops on a rejected upload and keeps manual retry", async ({ page }) => {
  const state = initialState("DELIVERING");
  await boot(page, state);
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  const attempts: string[] = [];
  await page.route("**/api/v1/assets", async (route) => {
    attempts.push(route.request().headers()["idempotency-key"]);
    if (attempts.length === 1) {
      await route.fulfill({ status: 403, json: { error: { code: "PHOTO_NOT_IN_SCOPE", message: "配送任务已变更" } } });
    } else await route.fallback();
  });
  await expect(page.getByRole("button", { name: "现场拍照" })).toBeEnabled();
  await page.context().setOffline(true);
  await takePhoto(page);
  await expect(page.getByText(/联网后自动补传/)).toBeVisible();
  await page.context().setOffline(false);
  await expect(page.getByText(/配送任务已变更/)).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.reload();
  await expect(page.getByText(/配送任务已变更/)).toBeVisible();
  await page.getByRole("button", { name: "重新上传第 1 张照片" }).click();
  await expect(page.getByText("照片已就绪", { exact: true })).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toBe(attempts[1]);
});

test("courier queues keep unfinished priority batches and orders above completed work", async ({
  page,
}, info) => {
  await page.clock.setFixedTime(new Date("2026-10-30T16:30:00Z"));
  const state = initialState("DELIVERING");
  state.batchOrderIds = ["ORD-1", "ORD-2", "ORD-3"];
  const current = { ...batch(state), date: "2026-10-31" };
  state.batches = [
    { ...current, id: "done", name: "早间已完成批次", status: "COMPLETED", hasPriorityOrders: true },
    { ...current, id: "regular", name: "普通待配送批次" },
    { ...current, name: "优先待配送批次", hasPriorityOrders: true },
  ];
  state.orders = [
    courierOrder("ORD-1", "assignment-1", "DELIVERED", { pickupCode: "FIN01", priority: true }),
    courierOrder("ORD-2", "assignment-2", "DELIVERING", { pickupCode: "REG01" }),
    courierOrder("ORD-3", "assignment-3", "DELIVERING", { pickupCode: "URG01", priority: true }),
  ];
  await installApi(page, state);
  await page.goto(appUrl("/courier/"));
  const batchLinks = page.locator('a[href^="/courier/batches/"]');
  await expect(batchLinks).toHaveCount(3);
  await expect(batchLinks.nth(0)).toContainText("优先待配送批次");
  await expect(batchLinks.nth(1)).toContainText("普通待配送批次");
  await expect(batchLinks.nth(2)).toContainText("早间已完成批次");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: info.outputPath(`courier-priority-${width}.png`) });
  }

  await batchLinks.nth(0).click();
  const orderLinks = page.locator('a.courier-order');
  await expect(orderLinks).toHaveCount(3);
  await expect(orderLinks.nth(0)).toContainText("URG01");
  await expect(orderLinks.nth(1)).toContainText("REG01");
  await expect(orderLinks.nth(2)).toContainText("FIN01");
  const proofButton = page.getByRole("button", { name: "批量送达本楼栋" });
  await expect(proofButton).toHaveCount(1);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: info.outputPath(`courier-priority-orders-${width}.png`) });
  }
});

test("landscape delivery photos rotate the uploaded JPEG in both directions and allow manual correction", async ({ page }, info) => {
  await boot(page, initialState());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(appUrl("/courier/orders/ORD-1/proof"));
  const camera = page.getByRole("dialog", { name: "现场拍照" });
  const shutter = camera.getByRole("button", { name: "拍摄", exact: true });
  // WebKit's network inspector omits multipart file bytes. Read the actual
  // File at the XHR boundary and still send the original form unchanged.
  await page.evaluate(() => {
    const files: File[] = [];
    Object.defineProperty(window, "proofUploads", { value: files });
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function(body) {
      if (body instanceof FormData && body.get("purpose") === "DELIVERY_PROOF")
        files.push(body.get("file") as File);
      return send.call(this, body);
    };
  });
  const uploadCount = () => page.evaluate(() => (window as any).proofUploads.length);
  for (const direction of ["right", "left", "manual", "screen", "native"]) {
    await page.evaluate(value => { document.body.dataset.cameraDirection = value; }, direction);
    if (direction === "screen") {
      await page.setViewportSize({ width: 844, height: 390 });
      await page.evaluate(() => Object.defineProperty(screen, "orientation", {
        configurable: true, value: { angle: 90, type: "landscape-primary" },
      }));
    }
    await page.getByRole("button", { name: /^(现场拍照|继续拍照)$/ }).click();
    await expect(shutter).toBeEnabled();
    if (direction === "left" || direction === "right") {
      await page.evaluate(gamma => {
        window.dispatchEvent(Object.assign(new Event("deviceorientation"), { beta: 0, gamma }));
      }, direction === "right" ? 75 : -75);
    }
    await shutter.click();
    const canvas = camera.locator("canvas");
    if (direction === "manual") {
      await expect(canvas).toHaveAttribute("width", "540");
      await camera.getByRole("button", { name: "向右旋转照片" }).click();
    }
    await expect(canvas).toHaveAttribute("width", "960");
    await expect(canvas).toHaveAttribute("height", "540");
    await camera.screenshot({ path: info.outputPath(`review-${direction}.png`), scale: "css" });
    const count = await uploadCount();
    await camera.getByRole("button", { name: "使用照片" }).click();
    await expect.poll(uploadCount).toBe(count + 1);
    const result = await page.evaluate(async index => {
      const photo = new Image();
      photo.src = URL.createObjectURL((window as any).proofUploads[index]);
      await photo.decode();
      URL.revokeObjectURL(photo.src);
      const sample = document.createElement("canvas").getContext("2d")!;
      sample.drawImage(photo, 0, 0, 100, 100);
      // The simulated desk fades from light at the top left to dark at the bottom right.
      return { width: photo.naturalWidth, height: photo.naturalHeight,
        contrast: sample.getImageData(95, 4, 1, 1).data[0] - sample.getImageData(4, 95, 1, 1).data[0] };
    }, count);
    expect([result.width, result.height]).toEqual([960, 540]);
    expect(result.contrast * (direction === "right" || direction === "manual" ? 1 : -1)).toBeGreaterThan(35);
  }
});

test("配送历史按实际结束时间倒序，跨楼栋不打乱先后", async ({ page }, info) => {
  await page.clock.setFixedTime(new Date("2026-10-30T16:30:00Z"));
  const state = initialState("DELIVERING");
  state.batchStatus = "COMPLETED";
  state.batchOrderIds = ["ORD-1", "ORD-2", "ORD-3"];
  const current = { ...batch(state), date: "2026-10-31" };
  state.batches = [
    { ...current, id: "older", name: "先结束批次", completedAt: "2026-10-31T00:10:00+08:00" },
    { ...current, name: "刚结束批次", completedAt: "2026-10-30T16:20:00Z" },
  ];
  state.orders = [1, 2, 3].map((n) => {
    const order = courierOrder("ORD-" + n, "asg-" + n, "DELIVERED", {
      pickupCode: "END0" + n, locationId: n === 2 ? "B2" : "B1",
      locationName: n === 2 ? "知行苑 2 栋" : "知行苑 1 栋",
    });
    order.assignment.deliveredAt = "2026-10-31T00:1" + n + ":00+08:00";
    return order;
  });
  await installApi(page, state);
  await page.goto(appUrl("/courier/"));
  const links = page.locator('a[href^="/courier/batches/"]');
  await expect(links.first()).toContainText("刚结束批次");
  await links.first().click();
  await expect(page.locator("a.courier-order")).toHaveText([/END03/, /END02/, /END01/]);
  await expect(page.getByRole("button", { name: "批量送达本楼栋" })).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: info.outputPath("delivery-history-" + width + ".png") });
  }
});

test("配送批次和订单详情显示待装袋，不再显示待打印", async ({ page }, info) => {
  const state = initialState("PUBLISHED");
  state.orders = [courierOrder("ORD-1", "asg-1", "PENDING_PRINT", {
    packingStatus: "READY", deliveryStatus: "PLANNED",
  })];
  await boot(page, state);
  const card = page.getByRole("link", { name: /A1001/ });
  await expect(card).toContainText("待装袋");
  await card.click();
  await expect(page.getByRole("heading", { name: "配送订单" })).toBeVisible();
  await expect(page.getByText("待装袋", { exact: true })).toBeVisible();
  await expect(page.getByText("待打印", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "完成交付" })).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440)
      await page.screenshot({ path: info.outputPath("courier-unpacked-" + width + ".png"), scale: "css" });
  }
});
