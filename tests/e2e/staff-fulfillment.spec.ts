import { spawn, type ChildProcess } from "node:child_process";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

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
              "input:not([type=file]), select, textarea, button[role=switch]",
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
    if (path === "/public/map") response = { items: [], campuses: [] };
    if (path === "/assets" && route.request().method() === "POST") {
      uploads.push(route.request().postDataBuffer()?.toString() ?? "");
      response = { assetId: "photo-a" };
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
  await page
    .getByRole("button", { name: "添加现场照片" })
    .evaluate((button, bytes) => {
      const dataTransfer = new DataTransfer();
      const file = new File(
        [Uint8Array.from(atob(bytes), (character) => character.charCodeAt(0))],
        "pickup.png",
        { type: "image/png" },
      );
      dataTransfer.items.add(file);
      button.dispatchEvent(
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
  expect(uploads).toHaveLength(1);
  expect(uploads[0]).toContain("PUBLIC_PICKUP_PHOTO");
  expect(uploads[0]).toContain('filename="pickup.png"');
  await checkLayouts(page, ".fulfillment-settings", info);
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
