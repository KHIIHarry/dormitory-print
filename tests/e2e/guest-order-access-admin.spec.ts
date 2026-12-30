import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import { createDemo } from "../../src/lib/demo";
import type { Order } from "../../src/lib/types";
import { demoDashboardSummary } from "../../src/growth/dashboard";

let server: ViteDevServer;
let baseURL: string;
test.use({ serviceWorkers: "block" });
test.beforeAll(async () => {
  process.env.VITE_DEMO_MODE = "false";
  server = await createServer({
    cacheDir: `node_modules/.vite-guest-admin-${test.info().project.name}`,
    server: {
      host: "127.0.0.1",
      port: 5325 + test.info().parallelIndex,
      hmr: false,
      watch: null,
    },
  });
  await server.listen();
  const address = server.httpServer!.address();
  if (!address || typeof address === "string")
    throw new Error("Vite failed to start");
  baseURL = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  await server?.close();
  delete process.env.VITE_DEMO_MODE;
});

type Surface =
  | "dashboard"
  | "orders"
  | "order-detail"
  | "guest-detail"
  | "print"
  | "print-detail"
  | "guest-print-detail"
  | "binding"
  | "after-sales"
  | "after-sale-detail"
  | "access"
  | "customer-detail";
async function mount(
  page: Page,
  surface: Surface,
  restricted = false,
  productionStates?: readonly (Pick<Order, "status" | "packingStatus"> & Partial<Pick<Order, "files" | "priority">>)[],
) {
  const data = createDemo();
  const customer = {
    accountId: "customer-1",
    email: `${"long-address-".repeat(9)}@example.com`,
    displayName: "同学",
    createdAt: "2026-10-01T00:00:00Z",
    verified: true,
  };
  data.orders = data.orders.slice(0, productionStates?.length ?? 2).map((order, index) => ({
    ...order,
    ...productionStates?.[index],
    createdAt: "2026-11-17T06:26:00Z",
    allowedActions: ["PENDING_CONFIRMATION", "PENDING_PRINT", "READY_FOR_DELIVERY"].includes(
      productionStates?.[index]?.status ?? order.status,
    ) ? ["ORDER_CHANGE_LOCATION_PRE_DELIVERY"] : [],
    accountOwned: index === 0,
    customerSummary: index === 0 && !restricted ? customer : null,
    identificationProgress:
      index === 0
        ? { enabled: true, completed: 0, total: 2, status: "PENDING" }
        : null,
    adminPickup: {
      pickupCode: order.pickupCode,
      placedWithAccount: index === 0,
      customerDetailId: index === 0 && !restricted ? "customer-1" : null,
    },
  }));
  const task = {
    id: "task-1",
    orderId: data.orders[0].id,
    pickupCode: data.orders[0].pickupCode,
    adminPickup: data.orders[0].adminPickup,
    fileId: data.orders[0].files[0].id,
    fileName: "课堂资料.pdf",
    kind: "DOCUMENT",
    bindingType: "CORNER",
    status: "PENDING",
    active: true,
    artifactId: "artifact-1",
    artifactSha256: "a".repeat(64),
    pages: 4,
    sheetCount: 2,
    copies: 1,
    sides: "DUPLEX",
    flip: "LONG_EDGE",
    colorMode: "BW",
    pageRange: "1-4",
    openAttemptId: null,
    lastAttempt: null,
    reprints: [],
    orderStatus: "PENDING_PRINT",
    orderVersion: 1,
    sheetCatalog: [],
    printStatus: "COMPLETED",
    version: 1,
  };
  const guest = {
    ...task,
    id: "task-2",
    orderId: data.orders[1].id,
    pickupCode: data.orders[1].pickupCode,
    adminPickup: data.orders[1].adminPickup,
  };
  let owned = false;
  let dashboardReads = 0;
  let view = {
    status: "ACTIVE",
    version: 1,
    openedAt: "2026-11-17T00:00:00Z",
    expiresAt: "2026-12-01T00:00:00Z",
    serverNow: "2026-11-17T00:00:00Z",
    canOpen: true,
  };
  const requests: { path: string; body: unknown }[] = [];
  const item = {
    id: "case-1",
    orderId: task.orderId,
    adminPickup: task.adminPickup,
    orderCode: task.pickupCode,
    version: 1,
    status: "REQUESTED",
    source: "CUSTOMER",
    responsibility: "MERCHANT",
    solution: "REFUND",
    reason: "错印",
    suggestedCents: 100,
    approvedCents: null,
    adjustmentBasis: "",
    data: {},
    createdAt: "2026-11-17T00:00:00Z",
  };
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    const body = route.request().postDataJSON();
    requests.push({ path, body });
    let result: unknown = {};
    if (path === "/auth/me")
      result = {
        id: "admin",
        role: "ADMIN",
        capabilities: restricted
          ? [
              "orders.view",
              "production.manage",
              "payment.manage",
              "order.access-link.manage",
            ]
          : ["*"],
        emailVerified: true,
      };
    else if (path === "/admin/dashboard")
      result = {
        ...demoDashboardSummary([]),
        pendingPrintTaskCount: dashboardReads++ === 0 ? 8 : 0,
      };
    else if (path === "/admin/customers") {
      const query = new URL(route.request().url()).searchParams;
      const exact = [customer.email, customer.accountId].some((value) =>
        value.includes(query.get("q")?.toLowerCase() ?? ""),
      );
      result = {
        items: [
          {
            ...customer,
            id: "other",
            email: `other-${customer.email}`,
            status: "ACTIVE",
          },
          ...(exact &&
          query.get("verified") === "true" &&
          query.get("status") === "ACTIVE"
            ? [{ ...customer, id: customer.accountId, status: "ACTIVE" }]
            : []),
        ],
      };
    } else if (path === "/admin/customers/customer-1") {
      result = {
        ...customer,
        id: customer.accountId,
        inviteCode: "a".repeat(48),
        status: "ACTIVE",
        allowedActions: ["suspend", "send-recovery"],
        orderCount: 2,
        couponCount: 0,
        referralCount: 0,
        orders: data.orders.map((order, index) => ({
          ...order,
          status: index === 0 ? "PENDING_PRINT" : "READY_FOR_DELIVERY",
          totalCents: index === 0 ? 1330 : 100000000,
        })),
      };
    } else if (path.endsWith("/guest-access/open"))
      result = { orderId: "order-2", accessToken: "x".repeat(40) };
    else if (path.endsWith("/guest-access/close")) {
      view = {
        ...view,
        status: "CLOSED",
        version: view.version + 1,
        canOpen: false,
      };
      result = view;
    } else if (path.endsWith("/guest-access/reset")) {
      view = {
        ...view,
        status: "ACTIVE",
        version: view.version + 1,
        expiresAt: new Date(
          Date.parse(view.serverNow) + Number(body.days) * 86400000,
        ).toISOString(),
        canOpen: true,
      };
      result = view;
    } else if (path.endsWith("/guest-owner")) {
      owned = true;
      result = { orderId: "order-2", ownerAccountId: "customer-1" };
    } else if (path.endsWith("/guest-access")) result = view;
    else if (path === "/admin/orders/order-1/location" && route.request().method() === "PATCH") {
      data.orders[0] = { ...data.orders[0], locationId: body.locationId, version: data.orders[0].version + 1 };
      result = data.orders[0];
    }
    else if (path === "/admin/orders/order-2")
      result = {
        ...data.orders[1],
        accountOwned: owned,
        customerSummary: owned && !restricted ? customer : null,
      };
    else if (path.startsWith("/admin/orders/"))
      result = {
        ...data.orders[0],
        customerSummary: restricted ? null : customer,
      };
    else if (path === "/admin/print-tasks")
      result = {
        tasks:
          surface === "print"
            ? [
                {
                  ...task,
                  id: "identification-1",
                  kind: "IDENTIFICATION",
                  fileId: "",
                  pages: 2,
                  status: "COMPLETED",
                },
                task,
                guest,
              ]
            : [task, guest],
        counts: {},
        nextTaskId: task.id,
      };
    else if (path === "/admin/print-tasks/task-2") result = guest;
    else if (path.startsWith("/admin/print-tasks/")) result = task;
    else if (path === "/admin/binding-tasks") result = { tasks: [task, guest] };
    else if (path === "/admin/after-sales")
      result = {
        items: [
          item,
          {
            ...item,
            id: "case-2",
            orderId: guest.orderId,
            orderCode: guest.pickupCode,
            adminPickup: guest.adminPickup,
          },
        ],
        nextCursor: null,
      };
    else if (path.startsWith("/admin/after-sales/")) result = item;
    return route.fulfill({ json: { ok: true, data: result } });
  });
  const main = await (await page.request.get(`${baseURL}/src/main.tsx`)).text();
  const react = main.match(/from "([^"]*\/react\.js\?[^"]*)"/)![1];
  const dom = main.match(/from "([^"]*\/react-dom_client\.js\?[^"]*)"/)![1];
  const query = main.match(/from "([^"]*\/@tanstack_react-query\.js\?[^"]*)"/)![1];
  const source = await (
    await page.request.get(`${baseURL}/src/admin/orders.tsx`)
  ).text();
  const router = source.match(
    /from "([^"]*\/react-router-dom\.js\?[^"]*)"/,
  )![1];
  await page.route("**/src/lib/store.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `import React from '${react}';
        export const ADMIN='/manage', DEMO=false;
        let data=${JSON.stringify(
          surface === "guest-print-detail"
            ? { ...data, orders: [data.orders[0]] }
            : data,
        )};
        const listeners = new Set();
        const subscribe = (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        };
        const refresh = async () => {
          if (${JSON.stringify(surface)} !== 'guest-detail') return;
          const response = await fetch('/api/v1/admin/orders/order-2');
          const result = await response.json();
          data = {...data, orders: [data.orders[0], result.data]};
          listeners.forEach(listener => listener());
        };
        export const useStore = () => ({
          data: React.useSyncExternalStore(subscribe, () => data),
          resources: {}, refresh, toast: () => {}, act: async () => true,
          updateOrder: async (id, patch, action) => {
            const order = data.orders.find(item => item.id === id);
            const response = await fetch('/api/v1/admin/orders/' + id + '/' + action, {
              method: 'PATCH', headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({locationId: patch.locationId, expectedVersion: order.version}),
            });
            if (!response.ok) return false;
            const {data: updated} = await response.json();
            data = {...data, orders: data.orders.map(item => item.id === id ? updated : item)};
            listeners.forEach(listener => listener());
            return true;
          },
        });`,
    }),
  );
  await page.route("**/src/growth/identity.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `export const useIdentity=()=>({generation:0,staff:{id:'admin',role:'ADMIN',capabilities:${JSON.stringify(restricted ? ["orders.view", "production.manage", "payment.manage", "order.access-link.manage"] : ["*"])}}});`,
    }),
  );
  await page.route("**/admin-guest-fixture", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script><script type="module">
import React from '${react}';import ReactDOM from '${dom}';import {MemoryRouter,Routes,Route} from '${router}';import {QueryClient,QueryClientProvider} from '${query}';
import {Dashboard} from '/src/admin/dashboard.tsx';import {AdminOrders,AdminOrderDetail} from '/src/admin/orders.tsx';import {PrintCenter,PrintTask,BindingCenter} from '/src/admin/production.tsx';import {AdminAfterSalesPage,AdminAfterSaleDetail} from '/src/v1/admin.tsx';import {AdminOrderAccess} from '/src/admin/order-access.tsx';import {CustomerDetailPage} from '/src/admin/growth/customers.tsx';import '/src/styles.css';
const surface=${JSON.stringify(surface)};const components={'dashboard':Dashboard,'orders':AdminOrders,'order-detail':AdminOrderDetail,'guest-detail':AdminOrderDetail,'print':PrintCenter,'print-detail':PrintTask,'guest-print-detail':PrintTask,'binding':BindingCenter,'after-sales':AdminAfterSalesPage,'after-sale-detail':AdminAfterSaleDetail,'customer-detail':CustomerDetailPage};
const component=surface==='access'?React.createElement(AdminOrderAccess,{order:${JSON.stringify(data.orders[1])}}):React.createElement(components[surface]);
function FixturePage(){const [visible,setVisible]=React.useState(true);window.leaveOrder=()=>setVisible(false);return visible?component:null;}
const routed=React.createElement(MemoryRouter,{initialEntries:[surface==='order-detail'?'/order-1':surface==='guest-detail'?'/order-2':surface==='print-detail'?'/task-1':surface==='guest-print-detail'?'/task-2':surface==='after-sale-detail'?'/case-1':surface==='customer-detail'?'/customer-1':'/']},React.createElement('main',{className:'admin-content',onClick:(event)=>event.currentTarget.setAttribute('data-row-clicked','true')},React.createElement(Routes,null,React.createElement(Route,{path:'/:id?',element:React.createElement(FixturePage)}))));
ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(QueryClientProvider,{client:new QueryClient()},routed));
</script></html>`,
    }),
  );
  await page.goto(`${baseURL}/admin-guest-fixture`);
  return requests;
}

test("admin changes the delivery building in the same campus from order detail", async ({ page }, info) => {
  const requests = await mount(page, "order-detail");
  const panel = page.locator(".panel").filter({ has: page.getByRole("heading", { name: "联系与配送" }) });
  const edit = panel.getByRole("button", { name: "修改配送楼栋" });
  await expect(edit).toBeVisible();
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "修改配送楼栋" });
  const building = dialog.getByLabel("选择同校区的新楼栋");
  await expect(building.locator('option[value="building-3"]')).toHaveCount(0);
  await building.selectOption("building-2");
  const save = dialog.getByRole("button", { name: "保存楼栋" });

  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await building.evaluate((element) => {
      const control = element.getBoundingClientRect();
      const modal = element.closest('[role="dialog"]')!;
      const container = modal.getBoundingClientRect();
      const style = getComputedStyle(modal);
      return {
        height: control.height,
        fontSize: parseFloat(getComputedStyle(element).fontSize),
        left: control.left - container.left - parseFloat(style.paddingLeft),
        right: container.right - parseFloat(style.paddingRight) - control.right,
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    if (width < 768) expect(layout.fontSize).toBeGreaterThanOrEqual(16);
    expect(layout.height).toBeGreaterThanOrEqual(44);
    expect(layout.left).toBeGreaterThanOrEqual(-1);
    expect(layout.right).toBeGreaterThanOrEqual(-1);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await edit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (width < 768) {
      expect((await dialog.getByRole("button", { name: "关闭", exact: true }).boundingBox())!.height)
        .toBeGreaterThanOrEqual(44);
    }
    if ([320, 1440].includes(width)) {
      await dialog.screenshot({ path: info.outputPath(`delivery-location-${width}.png`) });
    }
  }
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(panel.getByText("知行苑 2 栋", { exact: true })).toBeVisible();
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await panel.screenshot({ path: info.outputPath(`delivery-contact-${width}.png`) });
  }
  expect(requests.find((request) => request.path === "/admin/orders/order-1/location")?.body)
    .toEqual({ locationId: "building-2", expectedVersion: 1 });
});

test("admin delivery building entry requires delivery permission", async ({ page }) => {
  await mount(page, "order-detail", true);
  await expect(page.getByRole("heading", { name: "联系与配送" })).toBeVisible();
  await expect(page.getByRole("button", { name: "修改配送楼栋" })).toHaveCount(0);
});

for (const surface of [
  "dashboard",
  "orders",
  "order-detail",
  "print",
  "print-detail",
  "guest-print-detail",
  "binding",
  "after-sales",
  "after-sale-detail",
] as Surface[]) {
  test(`${surface} keeps registered and guest pickup targets aligned`, async ({
    page,
  }, info) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    if (surface === "dashboard") await page.clock.install();
    await mount(page, surface);
    if (surface === "dashboard") {
      const printCount = page
        .getByRole("link", { name: /待打印任务/ })
        .locator("strong");
      await expect(printCount).toHaveText("8");
      await page.clock.runFor(10_001);
      await expect(printCount).toHaveText("0");
    }
    const identity = page.locator(".order-customer-identity");
    const customerLink = identity.getByRole("link", { name: "查看客户详情" });
    if (surface === "order-detail" || surface === "print-detail") {
      await expect(customerLink).toHaveAttribute(
        "href",
        "/manage/customers/customer-1",
      );
      await expect(identity).toContainText("@example.com");
      await expect(page.locator(".order-pickup-code")).toHaveCount(0);
    } else if (surface === "guest-print-detail") {
      await expect(identity).toHaveText("游客订单");
      await expect(identity.locator("svg")).toHaveCount(0);
      await expect(identity.locator(".order-guest-icon")).toBeVisible();
      await expect(page.locator(".order-pickup-code")).toHaveCount(0);
    } else
      await expect(page.locator(".order-pickup-code").first()).toBeVisible();
    const guestIcon = page.locator(".order-guest-icon").first();
    if (
      [
        "dashboard",
        "orders",
        "print",
        "binding",
        "after-sales",
        "guest-print-detail",
      ].includes(surface)
    ) {
      await expect(guestIcon).toBeVisible();
      const slot = guestIcon.locator("..");
      await page
        .locator("main.admin-content")
        .evaluate((element) => element.removeAttribute("data-row-clicked"));
      await slot.click();
      await expect(page.locator("main.admin-content")).not.toHaveAttribute(
        "data-row-clicked",
        "true",
      );
      await expect(slot).not.toHaveAttribute("href");
      await expect(guestIcon).toBeVisible();
    }
    const printHeading = page.getByRole("heading", { name: /^打印任务 · / });
    const printDetail =
      surface === "print-detail" || surface === "guest-print-detail";
    if (printDetail) await expect(printHeading).toBeVisible();
    if (surface === "order-detail")
      await expect(
        page.locator(".admin-detail-banner .identification-progress"),
      ).toHaveCount(0);
    if (surface === "print") {
      const cards = page.locator(".print-order-card");
      await expect(cards.first().locator(".order-guest-icon")).toBeVisible();
      await expect(cards.first().locator(".identification-progress")).toHaveCount(0);
      await expect(cards.nth(1).locator(".identification-progress")).toHaveText("识别页 2/2");
    }
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      if (printDetail) {
        const row = (await identity.boundingBox())!;
        const heading = (await printHeading.boundingBox())!;
        expect(Math.abs(row.x - heading.x)).toBeLessThanOrEqual(1);
        if (surface === "print-detail") {
          const target = (await customerLink.boundingBox())!;
          expect(target.width).toBe(44);
          expect(target.height).toBe(44);
          const emailFits = await identity.evaluate((element) => {
            const email = element.lastElementChild!;
            return email.scrollWidth <= email.clientWidth + 1;
          });
          expect(emailFits).toBe(true);
        }
      }
      for (const icon of await page
        .locator(".order-guest-icon, .order-pickup-icon")
        .all()) {
        const box = (await icon.boundingBox())!;
        expect(box.width).toBe(28);
        expect(box.height).toBe(28);
      }
      const metrics = await page
        .locator(".order-pickup-code")
        .evaluateAll((nodes) =>
          nodes.map((node) => {
            const origin = node
              .querySelector(".order-pickup-origin")!
              .getBoundingClientRect();
            const code = node
              .querySelector(".order-pickup-value")!
              .getBoundingClientRect();
            const box = node.getBoundingClientRect();
            return {
              originWidth: origin.width,
              originHeight: origin.height,
              codeHeight: code.height,
              offset: code.left - box.left,
            };
          }),
        );
      for (const metric of metrics) {
        expect(metric.originWidth).toBe(44);
        expect(metric.originHeight).toBe(44);
        expect(metric.codeHeight).toBeGreaterThanOrEqual(44);
        expect(metric.offset).toBe(48);
      }
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        ),
      ).toBeLessThanOrEqual(1);
      if (surface === "print") {
        const controls = await page
          .locator(".filter-panel input,.filter-panel select")
          .evaluateAll((nodes) =>
            nodes.map((node) => ({
              height: node.getBoundingClientRect().height,
              fontSize: parseFloat(getComputedStyle(node).fontSize),
            })),
          );
        for (const control of controls) {
          expect(control.height).toBeGreaterThanOrEqual(44);
          if (width <= 430) expect(control.fontSize).toBeGreaterThanOrEqual(16);
        }
      }
      if (width === 390 || width === 1440)
        await page.screenshot({
          path: info.outputPath(`${surface}-${width}.png`),
          fullPage: true,
        });
    }
    if (surface === "orders") {
      const code = await page
        .locator(".order-pickup-line strong")
        .first()
        .innerText();
      const search = page.getByRole("combobox", { name: "搜索订单" });
      await search.fill(code.slice(0, 2));
      const suggestion = page
        .getByRole("option", { name: new RegExp(code) })
        .first();
      for (const width of [320, 375, 390, 430, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const dimensions = await suggestion.evaluate((option) => {
          const popup = option
            .closest(".search-suggestion-popover")!
            .getBoundingClientRect();
          const anchor = option
            .closest(".search-combobox")!
            .getBoundingClientRect();
          return {
            fits:
              popup.left >= anchor.left - 1 && popup.right <= anchor.right + 1,
            targetSize: option.getBoundingClientRect().height,
            pageFits: document.documentElement.scrollWidth <= innerWidth + 1,
          };
        });
        expect(dimensions).toMatchObject({ fits: true, pageFits: true });
        expect(dimensions.targetSize).toBeGreaterThanOrEqual(44);
        if (width === 390 || width === 1440) {
          await page.screenshot({
            path: info.outputPath(`order-suggestions-${width}.png`),
            scale: "css",
          });
        }
      }
      if (info.project.name === "webkit") await suggestion.tap();
      else await suggestion.click();
      await expect(search).toHaveValue(code);
      await expect(page.getByRole("listbox")).toBeHidden();
    }
    expect(errors).toEqual([]);
  });
}
test("restricted staff sees an identification icon with no customer request", async ({
  page,
}) => {
  const requests = await mount(page, "orders", true);
  await expect(
    page.locator('.order-pickup-origin[role="img"]').first(),
  ).toBeVisible();
  await expect(page.locator('a[href*="/customers/"]')).toHaveCount(0);
  expect(
    requests.filter((request) => request.path.startsWith("/admin/customers/")),
  ).toHaveLength(0);
});
test("print-detail reflects a guest association when the order is absent from the list", async ({
  page,
}) => {
  await page.clock.install();
  const requests = await mount(page, "guest-print-detail");
  const identity = page.locator(".order-customer-identity");
  await expect(identity).toHaveText("游客订单");
  await expect(identity.locator(".order-guest-icon")).toBeVisible();
  await expect
    .poll(
      () =>
        requests.filter(({ path }) => path === "/admin/orders/order-2").length,
    )
    .toBeGreaterThan(0);
  await page.evaluate(async () => {
    await fetch("/api/v1/admin/orders/order-2/guest-owner", { method: "POST" });
  });
  await page.clock.runFor(10_001);
  await expect(identity).toContainText("@example.com");
  await expect(identity.locator(".order-guest-icon")).toHaveCount(0);
  await expect(identity.locator("svg")).toHaveCount(1);
  await expect(
    identity.getByRole("link", { name: "查看客户详情" }),
  ).toHaveAttribute("href", "/manage/customers/customer-1");
});

test("print-detail respects customer permissions", async ({ page }) => {
  await mount(page, "print-detail", true);
  const identity = page.locator(".order-customer-identity");
  await expect(identity).toHaveText("账号订单");
  await expect(identity.getByRole("link")).toHaveCount(0);
});
test("guest link closes, resets and switches to customer facts after association", async ({
  page,
}, info) => {
  const requests = await mount(page, "guest-detail");
  const identity = page.locator(".order-customer-identity");
  await expect(identity).toHaveText("游客订单");
  await expect(identity.locator("svg")).toHaveCount(0);
  await expect(identity.locator(".order-guest-icon")).toBeVisible();
  await expect(page.getByText("开放中", { exact: true })).toBeVisible();
  const access = page.locator(".admin-order-access");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const measurements = await access.evaluate((panel) => {
      const rect = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      const left =
        rect.left +
        parseFloat(style.borderLeftWidth) +
        parseFloat(style.paddingLeft);
      const right =
        rect.right -
        parseFloat(style.borderRightWidth) -
        parseFloat(style.paddingRight);
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        left,
        right,
        controls: [
          ...panel.querySelectorAll(".order-access-actions button"),
        ].map((button) => {
          const { x, width, height } = button.getBoundingClientRect();
          return { x, width, height };
        }),
      };
    });
    expect(measurements.overflow).toBeLessThanOrEqual(1);
    expect(measurements.controls).toHaveLength(4);
    for (const control of measurements.controls) {
      expect(control.x).toBeGreaterThanOrEqual(measurements.left - 1);
      expect(control.x + control.width).toBeLessThanOrEqual(
        measurements.right + 1,
      );
      expect(control.height).toBeGreaterThanOrEqual(44);
    }
    if (width === 390 || width === 1440) {
      await access.screenshot({
        path: info.outputPath(`guest-link-${width}.png`),
      });
      await identity.screenshot({
        path: info.outputPath(`guest-identity-${width}.png`),
      });
    }
  }
  await page.getByRole("button", { name: "关闭链接", exact: true }).click();
  await page.getByLabel("操作原因").fill("客户要求关闭");
  await page.getByRole("button", { name: "确认操作", exact: true }).click();
  await expect(page.getByText("已关闭", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "重置链接", exact: true }).click();
  await expect(page.getByLabel("有效天数（1–14 天）")).toHaveValue("14");
  await page.getByLabel("有效天数（1–14 天）").fill("1");
  await page.getByLabel("操作原因").fill("核实后重置");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    const input = page.getByLabel("有效天数（1–14 天）");
    expect(
      await input.evaluate((node) => node.getBoundingClientRect().height),
    ).toBeGreaterThanOrEqual(44);
    if (width <= 430)
      expect(
        await input.evaluate((node) =>
          parseFloat(getComputedStyle(node).fontSize),
        ),
      ).toBeGreaterThanOrEqual(16);
    if (width === 390 || width === 1440)
      await page.screenshot({
        path: info.outputPath(`reset-${width}.png`),
        fullPage: true,
      });
  }
  await page.getByRole("button", { name: "确认操作", exact: true }).click();
  await expect(page.getByText("开放中", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "关联到客户账号", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "关联到客户账号" });
  const lookup = dialog.getByRole("combobox", {
    name: "目标客户邮箱或账号 ID",
  });
  const verified = dialog.getByLabel(
    "已核实订单与目标已验证账号，确认关联此单",
  );
  const confirm = dialog.getByRole("button", { name: "确认操作" });
  const email = `${"long-address-".repeat(9)}@example.com`;
  await lookup.fill("missing@example.com");
  await expect(dialog.getByText("未找到匹配的已验证账号。")).toBeVisible();
  await expect(confirm).toBeDisabled();
  await lookup.fill("customer-1");
  await expect(dialog.getByRole("option")).toHaveCount(1);
  await lookup.press("ArrowDown");
  await lookup.press("Enter");
  await expect(dialog.getByText(email, { exact: true })).toBeVisible();
  await verified.check();
  await lookup.fill("LONG-ADDRESS-LONG");
  await expect(verified).not.toBeChecked();
  await expect(confirm).toBeDisabled();
  await expect(dialog.getByRole("option")).toHaveCount(2);
  await lookup.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("listbox")).toBeHidden();
  await lookup.press("ArrowDown");
  await expect(dialog.getByRole("listbox")).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await lookup.evaluate((input) => {
      const modal = input.closest("[role=dialog]")!;
      const style = getComputedStyle(modal);
      const bounds = modal.getBoundingClientRect();
      const actions = input
        .closest(".search-combobox")!
        .querySelectorAll("input,[role=option]");
      return {
        pageFits: document.documentElement.scrollWidth <= innerWidth + 1,
        modalFits: modal.scrollWidth <= modal.clientWidth + 1,
        font: parseFloat(getComputedStyle(input).fontSize),
        controlsFit: [...actions].every((action) => {
          const box = action.getBoundingClientRect();
          return (
            box.height >= 44 &&
            box.left >= bounds.left + parseFloat(style.paddingLeft) - 1 &&
            box.right <= bounds.right - parseFloat(style.paddingRight) + 1
          );
        }),
      };
    });
    expect(metrics).toMatchObject({
      pageFits: true,
      modalFits: true,
      controlsFit: true,
    });
    expect(metrics.font).toBeGreaterThanOrEqual(16);
    if (width === 390 || width === 1440)
      await dialog.screenshot({
        path: info.outputPath(`owner-lookup-${width}.png`),
        scale: "css",
      });
  }
  expect(
    requests.some((request) => request.path.endsWith("/guest-owner")),
  ).toBe(false);
  await dialog.getByText(email, { exact: true }).click();
  await verified.check();
  await page.getByLabel("操作原因").fill("微信核实原订单与邮箱");
  await page.getByRole("button", { name: "确认操作", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "客户信息", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "订单专属链接", exact: true }),
  ).toHaveCount(0);
  await expect(identity).toContainText("@example.com");
  await expect(identity.locator(".order-guest-icon")).toHaveCount(0);
  await expect(identity.locator("svg")).toHaveCount(1);
  await expect(
    identity.getByRole("link", { name: "查看客户详情" }),
  ).toHaveAttribute("href", "/manage/customers/customer-1");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    if (width === 390 || width === 1440)
      await identity.screenshot({
        path: info.outputPath(`customer-identity-${width}.png`),
      });
  }
  expect(
    requests.find((request) => request.path.endsWith("/guest-access/reset"))
      ?.body,
  ).toEqual({ expectedVersion: 2, reason: "核实后重置", days: 1 });
  expect(
    requests.find((request) => request.path.endsWith("/guest-owner"))?.body,
  ).toEqual({
    expectedVersion: 3,
    reason: "微信核实原订单与邮箱",
    accountId: "customer-1",
  });
});

const readyForBinding = createDemo().orders[1].files.map((file) => ({
  ...file,
  printStatus: "COMPLETED",
  bindingType: "CORNER" as const,
  bindingStatus: "READY",
}));

test("order management distinguishes print, binding, packing and delivery stages", async ({
  page,
}, info) => {
  const states = [
    { status: "PENDING_PRINT", packingStatus: "BLOCKED" },
    { status: "PENDING_PRINT", packingStatus: "READY" },
    { status: "PENDING_PRINT", packingStatus: "BLOCKED", files: readyForBinding },
    { status: "READY_FOR_DELIVERY", packingStatus: "PACKED" },
  ] as const;
  await mount(page, "orders", false, states);
  const rows = page.locator("tbody tr");
  await expect(rows.nth(0).locator(".order-priority-star")).toBeVisible();
  await expect(rows.nth(0).locator(".order-stage .badge")).toHaveText("待装袋");
  await expect(rows.nth(1).locator(".order-stage .badge")).toHaveText("待打印");
  await expect(rows.nth(2).locator(".order-stage .badge")).toHaveText("待装订");
  await expect(rows.nth(3).locator(".order-stage .badge")).toHaveText("待配送");
  const filter = page.getByRole("combobox", { name: "订单状态" });
  await filter.selectOption({ label: "生产中" });
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0).locator(".order-stage .badge")).toHaveText("待装袋");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await filter.evaluate((control) => {
      const box = control.getBoundingClientRect();
      const parent = control.closest(".filter-panel")!;
      const bounds = parent.getBoundingClientRect();
      const style = getComputedStyle(parent);
      return {
        left: box.left,
        right: box.right,
        height: box.height,
        fontSize: parseFloat(getComputedStyle(control).fontSize),
        contentLeft: bounds.left + parseFloat(style.paddingLeft),
        contentRight: bounds.right - parseFloat(style.paddingRight),
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(metrics.scrollWidth).toBeLessThanOrEqual(width + 1);
    expect(metrics.left).toBeGreaterThanOrEqual(metrics.contentLeft - 1);
    expect(metrics.right).toBeLessThanOrEqual(metrics.contentRight + 1);
    if (width <= 430) {
      expect(metrics.height).toBeGreaterThanOrEqual(44);
      expect(metrics.fontSize).toBeGreaterThanOrEqual(16);
    }
    if (width === 390 || width === 1440) {
      await rows.nth(2).locator(".order-stage .badge").scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`pack-ready-orders-${width}.png`), scale: "css" });
    }
  }
});

test("order details show the same ready-to-pack stage as order management", async ({ page }, info) => {
  await mount(page, "guest-detail", false, [
    { status: "PENDING_PRINT", packingStatus: "BLOCKED" },
    { status: "PENDING_PRINT", packingStatus: "READY" },
  ]);
  const badge = page.locator(".admin-detail-banner .badge");
  await expect(badge).toHaveText("待装袋");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440) {
      await badge.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`pack-ready-detail-${width}.png`), scale: "css" });
    }
  }
});

test("order detail displays the pending binding stage", async ({ page }) => {
  await mount(page, "guest-detail", false, [
    { status: "PENDING_PRINT", packingStatus: "BLOCKED" },
    { status: "PENDING_PRINT", packingStatus: "BLOCKED", files: readyForBinding },
  ]);
  await expect(page.locator(".admin-detail-banner .badge")).toHaveText("待装订");
});

test("opening fetches the private link only after an explicit click", async ({
  page,
}) => {
  const requests = await mount(page, "access");
  await expect(
    page.getByRole("button", { name: "打开游客订单页" }),
  ).toBeEnabled();
  expect(
    requests.filter((request) => request.path.endsWith("/guest-access/open")),
  ).toHaveLength(0);
  await page
    .context()
    .route("**/u/order-link?orderId=order-2", (route) =>
      route.fulfill({ contentType: "text/html", body: "<p>客户订单入口</p>" }),
    );
  const popupPromise = page.waitForEvent("popup", { timeout: 8_000 });
  await page.getByRole("button", { name: "打开游客订单页" }).click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL(
    /\/u\/order-link\?orderId=order-2#token=x{40}$/,
  );
  await expect(page).toHaveURL(/\/admin-guest-fixture$/);
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  await popup.close();
  expect(
    requests.filter((request) => request.path.endsWith("/guest-access/open")),
  ).toHaveLength(1);
});

for (const scenario of ["left-order", "network-error", "timed-out", "wrong-order"] as const) {
  test(`a guest link popup explains ${scenario} when it cannot navigate`, async ({ page }, info) => {
    await mount(page, "access");
    if (scenario === "timed-out") await page.clock.install();
    let releaseRequest!: () => void;
    const pending = new Promise<void>((resolve) => { releaseRequest = resolve; });
    let markRequested!: () => void;
    const requested = new Promise<void>((resolve) => { markRequested = resolve; });
    await page.route("**/guest-access/open", async (route) => {
      markRequested();
      await pending;
      if (scenario === "network-error") await route.abort("failed");
      else if (scenario === "wrong-order")
        await route.fulfill({
          json: { data: { orderId: "another-order", accessToken: "x".repeat(40) }, requestId: "wrong-order" },
        });
      else await route.fallback();
    });
    const button = page.getByRole("button", { name: "打开游客订单页" });
    const popupReady = page.waitForEvent("popup");
    await button.click();
    await requested;
    const popup = await popupReady;
    try {
      await expect(popup.getByRole("heading", { name: "正在打开游客链接…" })).toBeVisible();
      if (scenario === "left-order") {
        await page.evaluate(() => (window as any).leaveOrder());
        await expect(button).toHaveCount(0);
      } else if (scenario === "timed-out") await page.clock.runFor(15_000);
      else releaseRequest();
      await expect(popup.getByRole("heading", { name: "游客链接没有打开" })).toBeVisible();
      const messages = {
        "left-order": "订单页面或登录状态已变化",
        "network-error": "请检查网络",
        "timed-out": "读取游客链接超时",
        "wrong-order": "链接与当前订单不匹配",
      };
      await expect(popup.getByText(messages[scenario], { exact: false })).toBeVisible();
      expect(popup.url()).toBe("about:blank");
      expect(await popup.evaluate(() => window.opener)).toBeNull();
      if (scenario !== "left-order") await expect(button).toBeEnabled();
      for (const width of [320, 375, 390, 430, 768, 1440]) {
        await popup.setViewportSize({ width, height: 900 });
        expect(await popup.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
        if (width === 390 || width === 1440)
          await popup.screenshot({ path: info.outputPath(`popup-${width}.png`), scale: "css" });
      }
    } finally {
      releaseRequest();
      await popup.close();
    }
  });
}

test("a concurrent access version refresh keeps the operator's reason", async ({
  page,
}) => {
  await mount(page, "access");
  await page.getByRole("button", { name: "重置链接", exact: true }).click();
  await page.getByLabel("操作原因").fill("已核实原始订单");
  await page.route("**/api/v1/admin/orders/order-2/guest-access", (route) =>
    route.fulfill({
      json: {
        ok: true,
        data: {
          status: "ACTIVE",
          version: 9,
          openedAt: "2026-11-17T00:00:00Z",
          expiresAt: "2026-12-01T00:00:00Z",
          serverNow: "2026-11-17T00:00:00Z",
          canOpen: true,
        },
      },
    }),
  );
  await page.getByRole("button", { name: "确认操作", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("访问状态已更新");
  await expect(page.getByLabel("操作原因")).toHaveValue("已核实原始订单");
});

test("an unknown reset result is reconciled before another mutation", async ({
  page,
}) => {
  await mount(page, "access");
  await page.getByRole("button", { name: "重置链接", exact: true }).click();
  await page.getByLabel("操作原因").fill("核实后重置");
  let attempted = 0;
  await page.route(
    "**/api/v1/admin/orders/order-2/guest-access/reset",
    async (route) => {
      attempted++;
      await page.route("**/api/v1/admin/orders/order-2/guest-access", (read) =>
        read.fulfill({
          json: {
            ok: true,
            data: {
              status: "ACTIVE",
              version: 2,
              openedAt: "2026-11-17T00:00:00Z",
              expiresAt: "2026-12-01T00:00:00Z",
              serverNow: "2026-11-17T00:00:00Z",
              canOpen: true,
            },
          },
        }),
      );
      return route.abort("failed");
    },
  );
  await page.getByRole("button", { name: "确认操作", exact: true }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "确认操作", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "上次操作后访问状态已更新",
  );
  await page.getByRole("button", { name: "确认操作", exact: true }).click();
  expect(attempted).toBe(1);
  await expect(page.getByLabel("操作原因")).toHaveValue("核实后重置");
});

test("customer detail shows Chinese order states and fits its actions at each width", async ({
  page,
}, info) => {
  await mount(page, "customer-detail");
  const orders = page
    .locator(".panel")
    .filter({ has: page.getByRole("heading", { name: "有权查看的订单" }) });
  const links = orders.getByRole("link", { name: "查看订单", exact: true });
  const controls = page.locator(".customer-detail-actions button");
  await expect(orders.getByText("待打印", { exact: true })).toBeVisible();
  await expect(orders.getByText("待配送", { exact: true })).toBeVisible();
  await expect(links).toHaveCount(2);
  await expect(links.first()).toHaveAttribute("href", "/manage/orders/order-1");

  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const geometry = await orders.evaluate((panel) => {
      const rect = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        left:
          rect.left +
          parseFloat(style.borderLeftWidth) +
          parseFloat(style.paddingLeft),
        right:
          rect.right -
          parseFloat(style.borderRightWidth) -
          parseFloat(style.paddingRight),
        tableWidth: panel.querySelector("table")!.getBoundingClientRect().width,
        targets: [
          ...panel.querySelectorAll(
            "tbody a, tbody .badge, .customer-order-total",
          ),
        ].map((node) => {
          const bounds = node.getBoundingClientRect();
          return {
            left: bounds.left,
            right: bounds.right,
            height: bounds.height,
            link: node.tagName === "A",
          };
        }),
      };
    });
    expect(geometry.overflow).toBeLessThanOrEqual(1);
    expect(geometry.tableWidth).toBeCloseTo(geometry.right - geometry.left, 0);
    expect(
      await controls.evaluateAll((buttons) =>
        Math.min(
          ...buttons.map((button) => button.getBoundingClientRect().height),
        ),
      ),
    ).toBeGreaterThanOrEqual(44);
    for (const target of geometry.targets) {
      expect(target.left).toBeGreaterThanOrEqual(geometry.left - 1);
      expect(target.right).toBeLessThanOrEqual(geometry.right + 1);
      if (target.link) expect(target.height).toBeGreaterThanOrEqual(44);
    }
    await orders.screenshot({
      path: info.outputPath(`customer-orders-${width}.png`),
    });
  }
});


test("order management returns a delivered priority order to normal chronological placement", async ({ page }) => {
  await mount(page, "orders", false, [
    { status: "DELIVERED", packingStatus: "PACKED", priority: true },
    { status: "READY_FOR_DELIVERY", packingStatus: "PACKED", priority: false },
    { status: "PENDING_PRINT", packingStatus: "READY", priority: true },
    { status: "CANCELLED", packingStatus: "BLOCKED", priority: false },
  ]);
  await expect(page.locator("tbody tr .order-stage .badge")).toHaveText([
    "待装袋", "已送达", "待配送", "已撤销",
  ]);
});

test("工作台仅展示上海当天配送，跨日更新且两栏独立排版", async ({
  page,
}, info) => {
  const { orders, buildings, config, batches } = createDemo();
  const days: (string | null)[] = [];
  const batch = (date: string, name: string, status = "COMPLETED") => ({
    ...batches[0],
    date,
    id: name,
    name: date + " " + name,
    status,
  });
  const items = [
    batch("2026-12-28", "历史配送"),
    batch("2026-12-29", "早间配送 · 崇明校区"),
    batch("2026-12-29", "晚间配送 · 崇明校区", "DELIVERING"),
    ...Array.from({ length: 7 }, (_, i) => batch("2026-12-31", "后天配送" + i)),
  ];
  await page.clock.install({ time: new Date("2026-12-29T15:59:00Z") });
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice("/api/v1".length);
    if (path === "/admin/batches") days.push(url.searchParams.get("date"));
    const data =
      path === "/auth/me"
        ? {
            id: "admin",
            role: "ADMIN",
            capabilities: ["*"],
            emailVerified: true,
          }
        : path.endsWith("/config")
          ? config
          : path === "/public/map"
            ? { items: buildings }
            : path === "/admin/dashboard"
              ? { ...demoDashboardSummary(orders), cashReceivedCents: 12345678 }
              : path === "/admin/orders"
                ? { items: orders }
                : path === "/admin/batches"
                  ? { items }
                  : { items: [] };
    return route.fulfill({ json: { data } });
  });
  await page.goto(baseURL + "/manage");
  const plan = page.locator(".today-plan");
  await expect(plan.locator(".mini-batch")).toHaveCount(2);
  await expect(plan).toContainText("早间配送");
  await expect(plan).toContainText("晚间配送");
  expect(days).toContain("2026-12-29");
  await expect(page.locator(".queue-item")).toHaveCount(6);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(plan).toBeVisible();
    const sizes = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      cards: Array.from(
        document.querySelectorAll(".dashboard-grid > .panel"),
        (el) => el.getBoundingClientRect().height,
      ),
      invalid: Array.from(
        document.querySelectorAll(
          ".queue-item,.mini-batch,.dashboard-summary .stat,.dashboard-grid .text-link,.financial-summary > div,.recent-orders .table-scroll",
        ),
      )
        .filter((el) => {
          const box = el.getBoundingClientRect(),
            parent = el.parentElement!,
            style = getComputedStyle(parent),
            bounds = parent.getBoundingClientRect();
          return (
            (el.matches("a") && box.height < 44) ||
            el.scrollWidth > el.clientWidth + 1 ||
            box.left < bounds.left + parseFloat(style.paddingLeft) - 1 ||
            box.right > bounds.right - parseFloat(style.paddingRight) + 1
          );
        })
        .map((el) => el.textContent),
    }));
    expect(sizes.overflow).toBeLessThanOrEqual(1);
    expect(sizes.invalid).toEqual([]);
    if (width === 1440) expect(sizes.cards[0]).toBeGreaterThan(sizes.cards[1]);
    await page.screenshot({
      path: info.outputPath("dashboard-" + width + ".png"),
      scale: "css",
      fullPage: true,
    });
  }
  await page.clock.fastForward(65_000);
  await page.evaluate(() =>
    document.dispatchEvent(new Event("visibilitychange")),
  );
  await expect(plan).toContainText("今天暂无配送批次");
  expect(days).toContain("2026-12-30");
  await page.clock.fastForward(86_400_000);
  await expect(plan.locator(".mini-batch")).toHaveCount(3);
  await plan.getByRole("button", { name: /展开/ }).click();
  await expect(plan.locator(".mini-batch")).toHaveCount(7);
  const todo = page.locator(".dashboard-grid > .panel").first();
  expect((await todo.boundingBox())!.height).toBeLessThan(
    (await plan.boundingBox())!.height,
  );
  await plan.getByRole("button", { name: /收起/ }).click();
  await expect(plan.locator(".mini-batch")).toHaveCount(3);
  await plan.getByRole("link", { name: "全部批次" }).click();
  await expect.poll(() => days.at(-1)).toBeNull();
});
