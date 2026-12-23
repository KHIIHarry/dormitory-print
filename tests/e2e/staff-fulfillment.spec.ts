import { spawn, type ChildProcess } from "node:child_process";
import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { createDemo } from "../../src/lib/demo";
import { openFilePicker, requireDirectFilePicker } from "./native-file-picker";

let server: ChildProcess;
let base: string;

test.beforeAll(async ({}, info) => {
  const ports: Record<string, number> = {
    chromium: 5237,
    webkit: 5238,
    desktop: 5239,
    mobile: 5240,
  };
  const port = ports[info.project.name];
  base = `http://127.0.0.1:${port}`;
  server = spawn(
    "npx",
    ["vite", "--host", "127.0.0.1", "--port", `${port}`, "--strictPort"],
    {
      env: { ...process.env, VITE_DEMO_MODE: "false" },
      stdio: "ignore",
    },
  );
  await expect
    .poll(
      async () => {
        try {
          return (await fetch(base)).ok;
        } catch {
          return false;
        }
      },
      { timeout: 15000 },
    )
    .toBe(true);
});

test.afterAll(() => server?.kill("SIGTERM"));

const widths = [320, 375, 390, 430, 768, 1440];
const location = {
  locationId: null,
  address: "知行苑 2 栋一楼值班室旁，进门右转后沿走廊向前",
  hours: "周一至周五 16:00–21:00",
  photoAssetId: null,
  photoUrl: "",
};
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";

async function checkLayouts(page: Page, scope: string, info: TestInfo) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await expect
      .poll(() =>
        page.locator(scope).evaluate((element) => {
          const controls = Array.from(
            element.querySelectorAll(
              "input, select, textarea, button[role=switch]",
            ),
          );
          return (
            document.documentElement.scrollWidth <= window.innerWidth + 1 &&
            controls.every((control) => {
              const bounds = control.getBoundingClientRect();
              const parent = control.closest(".field, .panel")!;
              const parentBounds = parent.getBoundingClientRect();
              const style = getComputedStyle(parent);
              return (
                bounds.width > 0 &&
                bounds.height >= 44 &&
                bounds.left >=
                  parentBounds.left + parseFloat(style.paddingLeft) - 1 &&
                bounds.right <=
                  parentBounds.right - parseFloat(style.paddingRight) + 1 &&
                (!control.matches("input, select, textarea") ||
                  window.innerWidth > 430 ||
                  parseFloat(getComputedStyle(control).fontSize) >= 16)
              );
            })
          );
        }),
      )
      .toBe(true);
    if (width === 375 || width === 1440)
      await page.locator(scope).screenshot({
        path: info.outputPath(`${scope.slice(1)}-${width}.png`),
      });
  }
}

test("领取方式保存保留文字地址，关闭两种方式前确认停单", async ({
  page,
}, info) => {
  await requireDirectFilePicker(page);
  const writes: unknown[] = [];
  const uploads: string[] = [];
  const photoUrl = "/api/v1/assets/photo-a/content";
  let settings = {
    version: 4,
    acceptingOrders: true,
    deliveryEnabled: true,
    pickupEnabled: true,
    pickupAvailable: false,
    pickup: { ...location, address: "" },
  };
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    let response: unknown = {};
    if (path === "/auth/me")
      response = {
        id: "admin",
        role: "ADMIN",
        capabilities: ["*"],
        name: "测试管理员",
        emailVerified: true,
      };
    if (path === "/public/map")
      response = {
        items: [
          { id: "map-pickup", name: "协商地点", enabled: true, x: 45, y: 72 },
        ],
        campuses: [],
        mapUrl: "/api/v1/assets/pickup-map/content",
      };
    if (path === "/assets" && route.request().method() === "POST") {
      uploads.push(route.request().postDataBuffer()?.toString() ?? "");
      response = { assetId: "photo-a" };
    }
    if (path === "/assets/pickup-map/content") {
      await route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400"><rect width="640" height="400" fill="#eceee7"/><path d="M0 134h640M310 0v400M0 300h640" stroke="#fff" stroke-width="22"/><path d="M28 31h110v69H28zm140 0h100v69H168zm198 132h120v90H366zm144 0h90v90h-90zM75 320h110v60H75z" fill="#dad5ca"/></svg>',
      });
      return;
    }
    if (path === "/assets/photo-a/content") {
      await route.fulfill({
        contentType: "image/png",
        body: Buffer.from(png, "base64"),
      });
      return;
    }
    if (path === "/admin/config/fulfillment") {
      if (route.request().method() === "PATCH") {
        const body = route.request().postDataJSON();
        writes.push(body);
        settings = {
          ...body,
          version: settings.version + 1,
          pickupAvailable: body.pickupEnabled && !!body.pickup.address,
          pickup: {
            ...body.pickup,
            photoUrl: body.pickup.photoAssetId ? photoUrl : "",
          },
        };
      }
      response = settings;
    }
    await route.fulfill({ json: { data: response } });
  });
  await page.goto(`${base}/manage/settings/fulfillment`);
  await expect(page.getByRole("heading", { name: "领取方式" })).toBeVisible();
  await expect(page.getByText("待配置", { exact: false })).toBeVisible();
  await page.getByRole("switch", { name: "配送", exact: true }).click();
  await page.getByLabel("详细地址").fill(location.address);
  await page.getByLabel("领取时间（选填）").fill(location.hours);
  const dropzone = page.locator(".fulfillment-photo-field .file-dropzone");
  const chooser = await openFilePicker(page, dropzone);
  expect(chooser.isMultiple()).toBe(false);
  await chooser.setFiles({
    name: "现场照片.png",
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  });
  await expect(page.getByRole("img", { name: "自取现场照片" })).toHaveAttribute(
    "src",
    photoUrl,
  );
  await dropzone.evaluate((zone, bytes) => {
    const dataTransfer = new DataTransfer();
    const file = new File(
      [Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0))],
      "pickup.png",
      { type: "image/png" },
    );
    dataTransfer.items.add(file);
    zone.dispatchEvent(
      new DragEvent("drop", {
        dataTransfer,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, png);
  await expect(page.getByRole("img", { name: "自取现场照片" })).toHaveAttribute(
    "src",
    photoUrl,
  );
  await expect.poll(() => uploads.length).toBe(2);
  expect(uploads.every((body) => body.includes("PUBLIC_PICKUP_PHOTO"))).toBe(
    true,
  );
  expect(uploads[1]).toContain('filename="pickup.png"');
  await checkLayouts(page, ".fulfillment-settings", info);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const map = page.locator(".fulfillment-pickup-fields .campus-map");
    const spacing = await map.evaluate((element) => {
      const hint = element.nextElementSibling!;
      const labels = [
        hint,
        ...element.querySelectorAll(".map-hotspot > span, .map-label"),
      ];
      return {
        gap:
          hint.getBoundingClientRect().top -
          element.getBoundingClientRect().bottom,
        text: labels.map((label) => {
          const style = getComputedStyle(label);
          return {
            fontSize: parseFloat(style.fontSize),
            letterSpacing:
              style.letterSpacing === "normal"
                ? 0
                : parseFloat(style.letterSpacing),
          };
        }),
      };
    });
    expect(spacing.gap).toBeGreaterThanOrEqual(8);
    expect(
      spacing.text.every(
        ({ fontSize, letterSpacing }) => fontSize >= 10 && letterSpacing >= 0,
      ),
    ).toBe(true);
    if (width === 390 || width === 1440)
      await map
        .locator("..")
        .screenshot({ path: info.outputPath(`pickup-map-${width}.png`) });
  }
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toEqual({
    expectedVersion: 4,
    acceptingOrders: true,
    deliveryEnabled: false,
    pickupEnabled: true,
    pickup: {
      locationId: null,
      address: location.address,
      hours: location.hours,
      photoAssetId: "photo-a",
    },
  });
  await page.getByRole("switch", { name: "自取", exact: true }).click();
  await page.getByRole("button", { name: "保存设置", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "确认暂停接单" }),
  ).toBeVisible();
  expect(writes).toHaveLength(1);
  await page.getByRole("button", { name: "保存并暂停接单" }).click();
  await expect.poll(() => writes.length).toBe(2);
});

test("管理员可直接选择微信二维码与校园地图底图", async ({ page }, info) => {
  await requireDirectFilePicker(page);
  const uploads: string[] = [];
  const fallbackConfig = createDemo().config;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    if (path.endsWith("/content")) {
      await route.fulfill({
        contentType: "image/png",
        body: Buffer.from(png, "base64"),
      });
      return;
    }
    let response: unknown = {};
    if (path === "/auth/me")
      response = {
        id: "admin",
        role: "ADMIN",
        capabilities: ["*"],
        name: "测试管理员",
        emailVerified: true,
      };
    if (path === "/public/config") response = fallbackConfig;
    if (path === "/admin/config")
      response = {
        ...fallbackConfig,
        versions: { contact: 1 },
        sections: { contact: { version: 1 } },
      };
    if (path === "/admin/campuses")
      response = {
        items: [
          {
            id: "east",
            name: "东校区",
            themeColor: "#c67c4e",
            selectionEnabled: true,
            sortOrder: 0,
            version: 1,
            mapVersion: 1,
            hotspots: [],
          },
        ],
      };
    if (path === "/assets" && route.request().method() === "POST") {
      uploads.push(route.request().postDataBuffer()?.toString() ?? "");
      response = { assetId: `upload-${uploads.length}` };
    }
    await route.fulfill({ json: { data: response } });
  });

  const image = {
    name: "photo.png",
    mimeType: "image/png",
    buffer: Buffer.from(png, "base64"),
  };
  await page.goto(`${base}/manage/settings`);
  await page.getByRole("button", { name: "微信与联系" }).click();
  const contact = page.getByLabel("选择管理员微信二维码图片");
  const qrChooser = await openFilePicker(page, contact);
  await qrChooser.setFiles(image);
  await expect(page.getByAltText("已上传的管理员二维码")).toHaveAttribute(
    "src",
    "/api/v1/assets/upload-1/content",
  );
  expect(uploads[0]).toContain("PUBLIC_WECHAT_QR");

  await page.goto(`${base}/manage/map`);
  const mapPicker = page.getByLabel("更换底图");
  const mapChooser = await openFilePicker(page, mapPicker);
  await mapChooser.setFiles(image);
  await expect(page.getByAltText("校园地图底图")).toHaveAttribute(
    "src",
    "/api/v1/assets/upload-2/content",
  );
  expect(uploads[1]).toContain("PUBLIC_MAP");

  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await mapPicker.evaluate((input) => {
      const rect = input.getBoundingClientRect();
      const label = input.closest("label")!.getBoundingClientRect();
      const fontSize = parseFloat(getComputedStyle(input).fontSize);
      return {
        height: rect.height,
        targetWidth: rect.width,
        fontSize,
        contained: rect.left >= label.left && rect.right <= label.right,
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.targetWidth).toBeGreaterThanOrEqual(44);
    expect(bounds.fontSize).toBeGreaterThanOrEqual(16);
    expect(bounds.contained && bounds.overflow <= 1).toBe(true);
    if (width === 390 || width === 1440)
      await page
        .locator(".map-editor-main")
        .screenshot({ path: info.outputPath(`admin-map-${width}.png`) });
  }
});

test("配送员按提取码找到自取单并登记已领取", async ({ page }, info) => {
  let item = {
    id: "order-a",
    pickupCode: "ABC123",
    status: "READY_FOR_PICKUP",
    createdAt: "2026-12-06T17:00:00+08:00",
    version: 7,
    fileCount: 2,
    pickupSnapshot: location,
  };
  const writes: unknown[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    let response: unknown = {};
    if (path === "/auth/me")
      response = {
        id: "courier",
        role: "COURIER",
        capabilities: ["delivery.proof"],
        name: "测试配送员",
        emailVerified: true,
      };
    if (path === "/courier/pickups") {
      const params = new URL(route.request().url()).searchParams;
      const matches =
        item.status === params.get("status") &&
        item.pickupCode
          .toLowerCase()
          .includes((params.get("q") ?? "").toLowerCase());
      response = {
        items: matches ? [item] : [],
        counts: {
          ready: Number(item.status === "READY_FOR_PICKUP"),
          pickedUp: Number(item.status === "PICKED_UP"),
        },
      };
    }
    if (path === "/courier/pickups/order-a/confirm") {
      writes.push(route.request().postDataJSON());
      item = { ...item, status: "PICKED_UP", version: 8 };
      response = item;
    }
    await route.fulfill({ json: { data: response } });
  });
  await page.goto(`${base}/courier/pickup`);
  await expect(page.getByRole("heading", { name: "自取订单" })).toBeVisible();
  await page.getByLabel("搜索提取码").fill("wrong");
  await expect(page.getByText("没有找到匹配的自取订单")).toBeVisible();
  await page.getByLabel("搜索提取码").fill("abc123");
  await expect(page.getByText(location.address)).toBeVisible();
  await checkLayouts(page, ".courier-pickup-page", info);
  const desktopNav = page.getByRole("navigation", { name: "配送工作台" });
  const desktopPickup = desktopNav.getByRole("link", { name: "自取" });
  await expect(desktopPickup).toHaveAttribute("aria-current", "page");
  await desktopNav.getByRole("link", { name: "配送任务" }).click();
  await desktopPickup.click();
  await page.getByLabel("搜索提取码").fill("abc123");
  await page.getByRole("button", { name: "登记已领取 ABC123" }).click();
  const dialog = page.getByRole("dialog", { name: "登记已领取" });
  await expect(dialog.getByText("ABC123")).toBeVisible();
  await expect(dialog.locator("input")).toHaveCount(0);
  await dialog.getByRole("button", { name: "确认已领取" }).click();
  await expect.poll(() => writes.length).toBe(1);
  expect(writes[0]).toEqual({ expectedVersion: 7 });
  await page.getByRole("button", { name: "已领取", exact: true }).click();
  await expect(page.getByText("ABC123", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "登记已领取 ABC123" }),
  ).toHaveCount(0);
});

test("管理端和装袋中心展示自取，领取登记保留在配送端", async ({
  page,
}, info) => {
  const order = {
    id: "order-pickup",
    pickupCode: "ABC456",
    version: 3,
    contentRevision: 1,
    fulfillmentMethod: "PICKUP",
    status: "READY_FOR_PICKUP",
    pickupSnapshot: location,
    nickname: "示例客户",
    phone: "13800138000",
    locationId: null,
    slotId: null,
    createdAt: "2026-12-06T17:00:00+08:00",
    totalCents: 500,
    files: [],
    packingStatus: "PACKED",
    addressReview: false,
    note: "",
    priority: false,
    history: [],
    allowedActions: [],
    deliveryNotices: [
      {
        id: "notice",
        version: 1,
        changeId: null,
        kind: "PICKUP_READY",
        status: "NO_EMAIL",
        attempts: 0,
        createdAt: "2026-12-06T17:00:00+08:00",
        updatedAt: "2026-12-06T17:00:00+08:00",
      },
    ],
  };
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    let response: unknown = { items: [] };
    if (path === "/auth/me")
      response = {
        id: "admin",
        role: "ADMIN",
        capabilities: ["*"],
        name: "测试管理员",
        emailVerified: true,
      };
    if (path === "/admin/orders") response = { items: [order] };
    if (path === "/admin/config") response = { prices: { delivery: 500 } };
    if (path === "/admin/orders/order-pickup") response = order;
    if (path === "/admin/packing-tasks")
      response = {
        tasks: [
          {
            id: "packed-a",
            orderId: order.id,
            pickupCode: order.pickupCode,
            status: "PACKED",
            checklistVersion: 1,
            orderStatus: order.status,
            checklist: { version: 1, items: [], blockers: [] },
          },
        ],
      };
    await route.fulfill({ json: { data: response } });
  });
  await page.goto(`${base}/manage/orders`);
  await page.getByRole("combobox", { name: "领取方式" }).selectOption("PICKUP");
  await expect(page.getByText("待自取", { exact: true }).last()).toBeVisible();
  await page.getByRole("link", { name: "查看详情" }).click();
  await expect(page.getByRole("heading", { name: "联系与自取" })).toBeVisible();
  await expect(page.getByText(location.address, { exact: true })).toBeVisible();
  await expect(page.getByText("可自取通知")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /修改配送|调整配送|登记已领取/ }),
  ).toHaveCount(0);
  await checkLayouts(page, ".admin-detail-banner", info);
  await page.goto(`${base}/manage/packing`);
  await expect(
    page.locator(".packing-grid").getByText(location.address, { exact: false }),
  ).toBeVisible();
  await checkLayouts(page, ".packing-grid", info);
});

test("装袋地点紧跟头像左边缘，校区和楼栋在窄屏可换行", async ({
  page,
}, info) => {
  const campuses = ["崇明校区", "大学城东部教学园区研究生住宿区"].map(
    (name, i) => ({
      id: `campus-${i}`,
      name,
      selectionEnabled: true,
      themeColor: "#c67c4e",
    }),
  );
  const buildings = campuses.map((campus, i) => ({
    id: `building-${i}`,
    name: i ? "研究生公寓东区十号楼一楼大厅" : "CD栋",
    campusId: campus.id,
  }));
  const orders = buildings.map((building, i) => ({
    id: `order-${i}`,
    pickupCode: i ? "QZTKL" : "N3VGW",
    locationId: building.id,
    status: "PENDING_PRINT",
    files: [{ id: "file", pages: 3, finalArtifacts: [{ sheets: 3 }] }],
  }));
  const tasks = orders.map((order, i) => ({
    id: `task-${i}`,
    orderId: order.id,
    pickupCode: order.pickupCode,
    status: "READY",
    checklistVersion: 1,
    adminPickup: { pickupCode: order.pickupCode, placedWithAccount: !!i },
    checklist: {
      blockers: [],
      items: [
        {
          fileId: "file",
          name: "课程报告.pdf",
          complete: true,
          printStatus: "COMPLETED",
          bindingStatus: "NOT_REQUIRED",
        },
      ],
    },
  }));
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    const data =
      path === "/auth/me"
        ? { id: "admin", role: "ADMIN", capabilities: ["*"] }
        : path === "/admin/orders"
          ? { items: orders }
          : path === "/admin/config"
            ? { prices: { delivery: 500 } }
            : path === "/public/map"
              ? { items: buildings, campuses }
              : path === "/admin/packing-tasks"
                ? { tasks }
                : { items: [] };
    return route.fulfill({ json: { data } });
  });
  await page.goto(`${base}/manage/packing`);
  const grid = page.locator(".packing-grid");
  await expect(grid.getByText("CD栋")).toBeVisible();
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const cards = await grid.locator(".packing-card").evaluateAll((nodes) =>
      nodes.map((card) => {
        const avatar = card
          .querySelector(".order-pickup-origin > *")!
          .getBoundingClientRect();
        const badge = card
          .querySelector(".packing-code .badge")!
          .getBoundingClientRect();
        const campus = card
          .querySelector(".campus-inline")!
          .getBoundingClientRect();
        const building = card
          .querySelector(".packing-location > span:last-child")!
          .getBoundingClientRect();
        return {
          offset: Math.abs(avatar.left - campus.left),
          vertical: Math.abs(
            avatar.top + avatar.height / 2 - badge.top - badge.height / 2,
          ),
          gap: building.left - campus.right,
          overflow: card.scrollWidth - card.clientWidth,
        };
      }),
    );
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.offset).toBeLessThanOrEqual(1);
      expect(card.vertical).toBeLessThanOrEqual(1);
      expect(card.overflow).toBeLessThanOrEqual(1);
    }
    expect(cards[0].gap).toBeGreaterThanOrEqual(6);
    expect(cards[0].gap).toBeLessThanOrEqual(16);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    await grid.screenshot({
      path: info.outputPath(`packing-address-${width}.png`),
      scale: "css",
    });
  }
});
