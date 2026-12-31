import { spawn, type ChildProcess } from "node:child_process";
import { expect, test, type Page, type TestInfo } from "@playwright/test";

let base = "";
let server: ChildProcess | undefined;
test.beforeAll(async () => {
  const port = ["mobile", "webkit"].includes(test.info().project.name)
    ? 5227
    : 5226;
  base = `http://127.0.0.1:${port}`;
  server = spawn(
    "npx",
    ["vite", "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
    {
      env: { ...process.env, VITE_DEMO_MODE: "false" },
      stdio: "ignore",
    },
  );
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      if ((await fetch(base)).ok) return;
    } catch {
      /* starting */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Real-mode Vite server did not start");
});
test.afterAll(() => server?.kill("SIGTERM"));

const ended = {
  id: "as-ended",
  orderId: "order-1",
  orderCode: "DP1001",
  version: 7,
  status: "REFUNDED",
  source: "CUSTOMER",
  responsibility: "MERCHANT",
  solution: "REFUND",
  reason: "漏印已退款",
  suggestedCents: 500,
  approvedCents: 500,
  data: {},
  createdAt: "2026-11-03T08:00:00Z",
};

async function fixture(
  page: Page,
  options: { capabilities?: string[]; failure?: string; status?: string } = {},
) {
  const writes: unknown[] = [];
  let removed = false;
  let reads = 0;
  const item = { ...ended, status: options.status || ended.status };
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    let data: unknown = {};
    if (path === "/auth/me")
      data = {
        id: "admin",
        role: "ADMIN",
        capabilities: options.capabilities || ["payment.manage", "data.manage"],
        emailVerified: true,
      };
    if (path === "/customer/auth/me")
      data = { authKind: "GUEST", role: "CUSTOMER" };
    if (path === "/admin/after-sales") {
      reads++;
      data = {
        items: removed
          ? []
          : [
              item,
              {
                ...ended,
                id: "as-active",
                orderCode: "DP1002",
                status: "REQUESTED",
              },
            ],
      };
    }
    if (path === "/admin/after-sales/as-ended") {
      reads++;
      data = item;
    }
    if (path === "/admin/orders/order-1")
      data = { id: "order-1", status: "DELIVERED" };
    if (path === "/admin/trash" && route.request().method() === "POST") {
      writes.push(route.request().postDataJSON());
      if (options.failure) {
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: {
              code: options.failure,
              message: "对象仍存在有效引用或未结业务",
              details: {
                blockers: [
                  "AFTER_SALE_ACTIVE:as-ended",
                  "REFUND_REVIEW_PENDING",
                ],
              },
            },
          }),
        });
        return;
      }
      removed = true;
      data = { id: "trash-1", targetType: "AFTER_SALE", targetId: item.id };
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ data }),
    });
  });
  return { writes, reads: () => reads };
}

test("ended cases enter the existing trash with a trimmed reason and refresh the list", async ({
  page,
}, info) => {
  const state = await fixture(page);
  await page.goto(`${base}/manage/after-sales`);
  const row = page.getByRole("row").filter({ hasText: "DP1001" });
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "删除售后单" }).click();
  const dialog = page.getByRole("dialog", { name: "删除售后单" });
  await expect(dialog).toContainText("24 小时");
  await expect(dialog).toContainText("自动清理");
  await expect(dialog).toContainText("退款记录与订单财务记录保留");
  await expect(
    dialog.getByRole("button", { name: "移入回收站" }),
  ).toBeDisabled();
  await dialog.getByLabel("删除原因").fill("  已处理完毕，清理重复售后  ");
  await expect(dialog).toHaveCSS("opacity", "1");
  await page.screenshot({
    path: info.outputPath("after-sale-trash-confirm.png"),
    fullPage: false,
  });
  await dialog.getByRole("button", { name: "移入回收站" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(row).toHaveCount(0);
  expect(state.writes).toEqual([
    {
      targetType: "AFTER_SALE",
      targetId: "as-ended",
      expectedVersion: 7,
      reason: "已处理完毕，清理重复售后",
    },
  ]);
});

test("blocked deletion preserves the reason and explains concrete unfinished work", async ({
  page,
}) => {
  await fixture(page, { failure: "TRASH_BLOCKED" });
  await page.goto(`${base}/manage/after-sales`);
  await page
    .getByRole("row")
    .filter({ hasText: "DP1001" })
    .getByRole("button", { name: "删除售后单" })
    .click();
  const dialog = page.getByRole("dialog", { name: "删除售后单" });
  await dialog.getByLabel("删除原因").fill("复核后删除");
  await dialog.getByRole("button", { name: "移入回收站" }).click();
  await expect(dialog.getByRole("alert")).toContainText("售后仍在处理中");
  await expect(dialog.getByRole("alert")).toContainText("退款仍待审核");
  await expect(dialog.getByLabel("删除原因")).toHaveValue("复核后删除");
  await expect(dialog).not.toContainText("配置已被其他管理员修改");
});

test("version conflict offers reload and leaves the entered reason visible", async ({
  page,
}) => {
  const state = await fixture(page, { failure: "VERSION_CONFLICT" });
  await page.goto(`${base}/manage/after-sales`);
  await page
    .getByRole("row")
    .filter({ hasText: "DP1001" })
    .getByRole("button", { name: "删除售后单" })
    .click();
  const dialog = page.getByRole("dialog", { name: "删除售后单" });
  await dialog.getByLabel("删除原因").fill("清理重复记录");
  await dialog.getByRole("button", { name: "移入回收站" }).click();
  await expect(dialog.getByRole("alert")).toContainText("售后单已更新");
  await expect(dialog.getByLabel("删除原因")).toHaveValue("清理重复记录");
  const before = state.reads();
  await dialog.getByRole("button", { name: "重新加载售后单" }).click();
  await expect.poll(state.reads).toBeGreaterThan(before);
  await expect(dialog).not.toBeVisible();
});

async function checkDeleteLayout(
  page: Page,
  info: TestInfo,
  state: "list" | "ongoing" | "ended",
) {
  const area = page.locator(
    state === "list"
      ? ".case-list .growth-table-wrap"
      : ".case-detail .page-heading",
  );
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      ),
    ).toBeLessThanOrEqual(1);
    expect(
      await area.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    if (state !== "ongoing") {
      const button = area.getByRole("button", { name: "删除售后单" });
      const bounds = await button.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const parent = el.parentElement!;
        const box = parent.getBoundingClientRect();
        const style = getComputedStyle(parent);
        const icon = el.querySelector("svg")!.getBoundingClientRect();
        return {
          height: rect.height,
          left: rect.left - box.left - parseFloat(style.paddingLeft),
          right: box.right - rect.right - parseFloat(style.paddingRight),
          offset: Math.abs(
            icon.top + icon.height / 2 - rect.top - rect.height / 2,
          ),
        };
      });
      expect(bounds.height).toBeGreaterThanOrEqual(44);
      expect(Math.min(bounds.left, bounds.right)).toBeGreaterThanOrEqual(-1);
      expect(bounds.offset).toBeLessThanOrEqual(1);
    }
    await area.screenshot({
      path: info.outputPath(`case-${state}-${width}.png`),
      scale: "css",
    });
  }
}

test("only ended cases offer deletion in the list", async ({ page }, info) => {
  await fixture(page);
  await page.goto(`${base}/manage/after-sales`);
  const row = page.getByRole("row").filter({ hasText: "DP1002" });
  await expect(row.getByRole("link", { name: "查看与审核" })).toBeVisible();
  await expect(row.getByRole("button", { name: "删除售后单" })).toHaveCount(0);
  await expect(row).not.toContainText("请先结束售后处理");
  const button = page.getByRole("button", { name: "删除售后单" });
  await expect(button).toBeEnabled();
  await checkDeleteLayout(page, info, "list");
});

test("admins without data.manage see no delete entry in list or detail", async ({
  page,
}) => {
  await fixture(page, { capabilities: ["payment.manage"] });
  await page.goto(`${base}/manage/after-sales`);
  await expect(page.getByText("DP1001", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "删除售后单" })).toHaveCount(0);
  await page.goto(`${base}/manage/after-sales/as-ended`);
  await expect(page.getByRole("heading", { name: /售后案件/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "删除售后单" })).toHaveCount(0);
});

test("wildcard admin can delete from detail and return to list", async ({
  page,
}, info) => {
  const state = await fixture(page, { capabilities: ["*"] });
  await page.goto(`${base}/manage/after-sales/as-ended`);
  await expect(page.getByRole("button", { name: "删除售后单" })).toBeEnabled();
  await checkDeleteLayout(page, info, "ended");
  await page.getByRole("button", { name: "删除售后单" }).click();
  const dialog = page.getByRole("dialog", { name: "删除售后单" });
  await dialog.getByLabel("删除原因").fill("售后已结束");
  await dialog.getByRole("button", { name: "移入回收站" }).click();
  await expect(page).toHaveURL(`${base}/manage/after-sales`);
  expect(state.writes).toHaveLength(1);
});

test("ongoing detail omits the delete action and hint", async ({
  page,
}, info) => {
  await fixture(page, { status: "REPRINTING" });
  await page.goto(`${base}/manage/after-sales/as-ended`);
  await expect(page.getByRole("heading", { name: /售后案件/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "删除售后单" })).toHaveCount(0);
  await expect(page.getByText("请先结束售后处理")).toHaveCount(0);
  await checkDeleteLayout(page, info, "ongoing");
});

test("部分退款长清单独立滚动，金额和提交栏不与退款项目重叠", async ({
  page,
}, info) => {
  await fixture(page);
  const names = [
    "1 Chapter1 Basics of international trade.pdf",
    "2 Chapter2 Business negotiation and conclusion of contract.pdf",
    "4 Chapter4 Export price.pdf",
    "5 Chapter5 Goods descriptions and quantity.pdf",
    "3 Chapter3 International trade terms.pdf",
    "长文件名" + "Chapter6".repeat(12) + " · 期末.pdf",
  ];
  const lines = names.flatMap((name, i) => [
    {
      lineKey: "file-" + i + ":print",
      label: 2 * i + 1 + ". A4 打印 · " + name,
      unit: "张",
      remainingQuantity: 18,
      unitCents: 60,
      extraCentUnits: 0,
    },
    {
      lineKey: "file-" + i + ":binding",
      label: 2 * i + 2 + ". 装订 · " + name,
      unit: "份",
      remainingQuantity: 1,
      unitCents: 5,
      extraCentUnits: 0,
    },
  ]);
  const order = {
    id: "order-1",
    pickupCode: "K7ABC",
    nickname: "小林",
    status: "DELIVERED",
    createdAt: ended.createdAt,
    version: 1,
    started: true,
    settled: true,
    fullyRefunded: false,
    openCaseId: null,
    lines,
    cashReceivedCents: 6510,
    totalCents: 6510,
    refundedCents: 0,
    remainingCashCents: 6510,
    deliveryFeeCents: 0,
  };
  await page.route("**/admin/after-sale-orders?*", (route) =>
    route.fulfill({ json: { data: { items: [order], hasMore: false } } }),
  );
  await page.route("**/admin/orders/order-1/after-sale-options", (route) =>
    route.fulfill({ json: { data: order } }),
  );
  const written: unknown[] = [];
  await page.route("**/admin/orders/order-1/after-sales", (route) => {
    written.push(route.request().postDataJSON());
    return route.fulfill({ json: { data: { id: ended.id } } });
  });
  await page.goto(base + "/manage/after-sales");
  await page.getByRole("button", { name: "代建售后" }).click();
  const modal = page.getByRole("dialog");
  await modal.getByRole("searchbox").fill("k7");
  await modal.getByRole("button", { name: /K7ABC/ }).click();
  await modal.getByRole("button", { name: "部分退款" }).click();
  const rows = modal.getByRole("checkbox");
  const submit = modal.getByRole("button", { name: "提交售后" });
  const scroll = modal.locator(".case-body");
  const footer = modal.locator(".case-actions");
  await expect(rows).toHaveCount(12);
  await expect(modal.locator(".case-file")).toHaveCount(names.length);
  await expect(modal.locator(".case-filename")).toHaveText(names);
  await expect(submit).toBeDisabled();
  for (const width of [1440, 320, 375, 390, 430, 768]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 800 });
    await rows
      .nth(3)
      .evaluate((node) => node.scrollIntoView({ block: "center" }));
    await expect(submit).toBeInViewport({ ratio: 1 });
    const bounds = await modal.evaluate((el) => {
      const area = el.querySelector(".case-body")!;
      const bar = el.querySelector(".case-actions")!;
      return {
        outer: el.scrollHeight - el.clientHeight,
        inner: area.scrollHeight - area.clientHeight,
        y: area.scrollTop,
        gap:
          bar.getBoundingClientRect().top - area.getBoundingClientRect().bottom,
        page: document.documentElement.scrollWidth - innerWidth,
        invalid: [
          ...el.querySelectorAll(
            ".case-line,.case-check,.case-body,.case-actions,.case-total,.case-lines",
          ),
        ]
          .filter(
            (n) =>
              n.scrollWidth > n.clientWidth + 1 ||
              (n.matches(".case-check") &&
                n.getBoundingClientRect().height < 44),
          )
          .map((n) => n.className),
      };
    });
    expect(bounds.outer).toBeLessThanOrEqual(1);
    expect(bounds.inner).toBeGreaterThan(0);
    expect(bounds.y).toBeGreaterThan(0);
    expect(bounds.gap).toBeGreaterThanOrEqual(0);
    expect(bounds.page).toBeLessThanOrEqual(1);
    expect(bounds.invalid).toEqual([]);
    await rows.nth(2).check();
    const count = modal.getByRole("spinbutton").first();
    await count.fill("19");
    await expect(footer).toContainText("—");
    await count.fill("2");
    await expect(footer).toContainText("¥1.20");
    await expect(modal.locator(".case-price").nth(2)).toContainText("¥1.20");
    await expect(modal.locator(".case-price").nth(3)).toHaveText("¥0.05");
    await count.evaluate((node) => node.scrollIntoView({ block: "center" }));
    await modal.screenshot({
      path: info.outputPath("partial-long-" + width + ".png"),
      scale: "css",
    });
    await rows.nth(2).uncheck();
    const top = (await footer.boundingBox())!.y;
    await scroll.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await expect(modal.getByLabel("售后原因")).toBeInViewport({ ratio: 1 });
    expect((await footer.boundingBox())!.y).toBeCloseTo(top, 0);
    await expect(submit).toBeInViewport({ ratio: 1 });
  }
  await rows.first().check();
  await modal.getByRole("spinbutton").first().fill("3");
  await rows.last().check();
  await modal.getByLabel("售后原因").fill("漏印三张，另一本装订损坏");
  await expect(footer).toContainText("¥1.85");
  await submit.click();
  await expect
    .poll(() => written)
    .toEqual([
      expect.objectContaining({
        affectedItems: [
          { lineKey: "file-0:print", quantity: 3 },
          { lineKey: "file-5:binding", quantity: 1 },
        ],
      }),
    ]);
});
