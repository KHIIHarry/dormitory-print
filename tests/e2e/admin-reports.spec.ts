import { expect, test, type Page } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";

let server: ViteDevServer;
let origin: string;
test.use({ serviceWorkers: "block" });

test.beforeAll(async () => {
  process.env.VITE_DEMO_MODE = "false";
  server = await createServer({
    cacheDir: `node_modules/.vite-reports-${test.info().project.name}`,
    // Vite falls back to 5173 for port 0, colliding with the mobile UI server.
    server: { host: "127.0.0.1", port: 5210 + test.info().parallelIndex, hmr: false, watch: null },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string")
    throw new Error("Vite did not start");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  await server?.close();
  delete process.env.VITE_DEMO_MODE;
});

const employees = [
  { id: "sample-lin", name: "小林" },
  { id: "sample-chen", name: "小陈" },
];
const row = {
  receivedCents: 12870,
  refundCents: 100,
  paperCents: 3500,
  inkCents: 27990,
  otherCents: 1000,
  paidWagesCents: 4600,
  bwFaces: 120,
  colorFaces: 45,
  sheets: 130,
  reprintFaces: 15,
  printRevenueCents: 10000,
  orders: 20,
  completedOrders: 14,
  processingOrders: 5,
  cancelledOrders: 1,
};
const long = { ...row, receivedCents: 2147483647 };
const small = { dueCents: 15500, paidCents: 12000, unpaidCents: 3500 };
const noData = { dueCents: 0, paidCents: 0, unpaidCents: 0 };
const widths = [320, 375, 390, 430, 768, 1440];
async function setup(page: Page, capabilities: string[]) {
  const requested: string[] = [];
  await page.clock.setFixedTime(new Date("2026-11-17T05:00:00Z"));
  await page.route("**/api/v1/**", async (request) => {
    const url = new URL(request.request().url());
    const path = url.pathname.replace("/api/v1", "");
    requested.push(path);
    const month = url.searchParams.get("month");
    const year = Number(url.searchParams.get("year")) || 2026;
    let data: unknown = {};
    if (path === "/auth/me")
      data = {
        id: "admin",
        name: "报表管理员",
        role: "ADMIN",
        capabilities,
        emailVerified: true,
      };
    else if (path === "/customer/auth/me" || path === "/customer/session")
      data = { role: "CUSTOMER", authKind: "ANONYMOUS" };
    else if (path === "/admin/payroll/staff") data = employees;
    else if (path === "/admin/reports/business") {
      data = {
        year,
        month,
        rows: month
          ? Array.from({ length: 17 }, (_, index) => ({
              ...(index === 16 ? long : row),
              period: `${month}-${String(index + 1).padStart(2, "0")}`,
            }))
          : Array.from({ length: 11 }, (_, index) => ({
              ...row,
              period: `${year}-${String(index + 1).padStart(2, "0")}`,
            })),
        cumulativeBalanceCents: 2147483647,
        legacyArchiveCount: 1,
        paperUnitCostCents: 10,
        heatmap: Array.from({ length: 7 }, () => [1, 2, 3, 4]),
      };
    } else if (path === "/admin/reports/payroll") {
      const employee = url.searchParams.get("staffId");
      const mode = url.searchParams.get("detail");
      const range = url.searchParams.get("range") === "all" ? "all" : "period";
      const values =
        range === "all"
          ? { dueCents: 240000, paidCents: 220000, unpaidCents: 20000 }
          : small;
      const rows =
        range === "all"
          ? [
              { period: "2025", ...noData },
              { period: "2026", ...values },
            ]
          : [{ period: month ? `${month}-08` : `${year}-11`, ...values }];
      data = {
        year,
        month,
        range,
        employees,
        rows,
        totals: { ...values, lifetimePaidCents: 220000 },
        staff: employees
          .filter(({ id }) => !employee || id === employee)
          .map((person) => ({
            ...person,
            ...values,
            lifetimePaidCents: 220000,
          })),
        needsConfigurationCount: 0,
        detail: {
          page: 1,
          pageSize: 20,
          total: employee ? 1 : 0,
          items: employee
            ? [
                {
                  id: "wage-1",
                  period: "2026-11",
                  kind: mode === "payments" ? "SETTLEMENT" : "DELIVERY",
                  amountCents: 12000,
                  occurredAt: "2026-12-01T01:00:00Z",
                  settledAt: "2026-12-01T01:00:00Z",
                },
              ]
            : [],
        },
      };
    } else if (path === "/admin/notifications/unread")
      data = { unreadCount: 0 };
    await request.fulfill({ json: { data, requestId: "reports-e2e" } });
  });
  return requested;
}

async function verifySurface(
  page: Page,
  pageName: string,
  outputPath: (...segments: string[]) => string,
) {
  for (const width of widths) {
    await page.setViewportSize({ width, height: 940 });
    const metrics = await page.locator(".admin-reports").evaluate((root) => {
      const inViewport = (node: Element) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        misaligned: [
          ...root.querySelectorAll(".report-filters .field"),
        ].flatMap((node) => {
          const control = node.querySelector("select");
          if (!control || !inViewport(control)) return [];
          const box = node.getBoundingClientRect();
          const target = control.getBoundingClientRect();
          return target.left < box.left - 1 ||
            target.right > box.right + 1 ||
            target.height < 44 ||
            (innerWidth < 768 &&
              parseFloat(getComputedStyle(control).fontSize) < 16)
            ? [node.textContent?.slice(0, 20)]
            : [];
        }),
        short: [
          ...root.querySelectorAll(
            ".report-chart-choices label, .report-tabs button",
          ),
        ]
          .filter(
            (node) =>
              inViewport(node) && node.getBoundingClientRect().height < 44,
          )
          .map((node) => node.textContent),
        cards: [...root.querySelectorAll(".report-stat dd")]
          .filter((node) => node.scrollWidth > node.clientWidth + 1)
          .map((node) => node.textContent),
        clippedTicks: [
          ...root.querySelectorAll<SVGTextElement>(
            ".report-chart-plot svg text",
          ),
        ]
          .filter((node) => {
            const { x, width } = node.getBBox();
            return (
              x < -0.5 ||
              x + width > node.ownerSVGElement!.viewBox.baseVal.width + 0.5
            );
          })
          .map((node) => node.textContent),
      };
    });
    expect(metrics.overflow, `${pageName} ${width}px`).toBeLessThanOrEqual(1);
    expect(metrics.misaligned, `${pageName} ${width}px`).toEqual([]);
    expect(metrics.short, `${pageName} ${width}px`).toEqual([]);
    expect(metrics.cards, `${pageName} ${width}px`).toEqual([]);
    expect(metrics.clippedTicks, `${pageName} ${width}px`).toEqual([]);
    if (width === 390 || width === 1440)
      await page.screenshot({
        path: outputPath(`${pageName}-${width}.png`),
        fullPage: true,
      });
  }
}

test("operating reports filter and drill with independently toggleable chart shapes", async ({
  page,
  browserName,
}, info) => {
  await setup(page, ["finance.manage", "payroll.manage"]);
  await page.goto(origin + "/manage/reports");
  await expect(
    page.getByRole("heading", { name: "经营分析", exact: true }),
  ).toBeVisible();
  const tabs = page.getByRole("group", { name: "经营分析页签" });
  await expect(tabs.getByRole("button")).toHaveCount(4);
  await verifySurface(page, "business", info.outputPath.bind(info));
  await page.setViewportSize({ width: 390, height: 940 });
  const bars = page.getByRole("checkbox", { name: "柱形图" });
  const line = page.getByRole("checkbox", { name: "折线图" });
  await expect(bars).toBeChecked();
  await expect(line).toBeChecked();
  await expect(page.locator("[data-report-line]")).toHaveAttribute(
    "opacity",
    "0.5",
  );
  await bars.uncheck();
  await expect(page.locator("[data-report-bars]")).toHaveCount(0);
  await expect(page.locator("[data-report-line]")).toHaveAttribute(
    "opacity",
    "1",
  );
  await line.uncheck();
  await expect(page.locator("[data-report-line]")).toHaveCount(0);
  await bars.check();
  await expect(page.locator("[data-report-bars]")).toBeVisible();
  await line.check();
  await page.getByLabel("统计周期").selectOption("year");
  const point = page.locator('[data-report-point="2026-10"]');
  if (browserName === "webkit") await point.tap();
  else await point.click();
  await page.getByRole("button", { name: "查看所选月份" }).click();
  await expect(tabs.getByRole("button", { name: "收支分析" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByLabel("月份")).toHaveValue("2026-10");
  await page
    .getByRole("rowheader", { name: "3 日", exact: true })
    .getByRole("button")
    .click();
  const daily = page.getByRole("dialog", { name: /10 月 3 日收支/ });
  await expect(daily.getByText("已发工资")).toBeVisible();
  await expect(daily.getByText("¥46.00")).toBeVisible();
  await daily.getByRole("button", { name: "关闭", exact: true }).click();
  await verifySurface(page, "cash", info.outputPath.bind(info));
  await tabs.getByRole("button", { name: "打印分析" }).click();
  await page.getByLabel("黑白墨耗（元／面）").fill("0.015");
  await page.getByLabel("彩色墨耗（元／面）").fill("0.120");
  await expect(
    page.getByRole("region", { name: "估算打印毛利" }),
  ).toBeVisible();
  await page.getByLabel("月份").selectOption("2026-09");
  await expect(page.getByLabel("黑白墨耗（元／面）")).toHaveValue("0.015");
  await expect(page.getByLabel("彩色墨耗（元／面）")).toHaveValue("0.120");
  await verifySurface(page, "printing", info.outputPath.bind(info));
  await tabs.getByRole("button", { name: "订单与履约" }).click();
  await expect(page.getByRole("region", { name: "下单趋势" })).toBeVisible();
  await verifySurface(page, "orders", info.outputPath.bind(info));
});

test("payroll has personal accrual and payment records with independent range filters", async ({
  page,
}, info) => {
  await setup(page, ["finance.manage", "payroll.manage"]);
  await page.goto(origin + "/manage/reports/payroll");
  await expect(
    page.getByRole("heading", { name: "员工工资分析", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("table", { name: "员工工资汇总" })
      .getByRole("button", { name: "小林" }),
  ).toBeVisible();
  await verifySurface(page, "payroll", info.outputPath.bind(info));
  await page.setViewportSize({ width: 390, height: 940 });
  await page.getByRole("button", { name: "小林", exact: true }).click();
  await expect(page.getByLabel("员工", { exact: true })).toHaveValue(
    "sample-lin",
  );
  await expect(page.getByRole("table", { name: "计薪明细" })).toContainText(
    "交付计件",
  );
  await page.getByRole("button", { name: "发放记录", exact: true }).click();
  await expect(page.getByRole("table", { name: "发放记录" })).toContainText(
    "2026-11",
  );
  await expect(page.getByRole("table", { name: "发放记录" })).toContainText(
    "2026/12/01",
  );
  await page.getByLabel("统计周期").selectOption("all");
  await expect(page.getByLabel("年份")).toHaveCount(0);
  await expect(page.locator("[data-report-point]")).toHaveCount(2);
  await expect(page.getByRole("table", { name: "员工工资汇总" })).toContainText(
    "2,200.00",
  );
});

test("finance-only staff never fetch employee payroll reports", async ({
  page,
}) => {
  const requested = await setup(page, ["finance.manage"]);
  await page.goto(origin + "/manage/reports/payroll");
  await expect(
    page.getByRole("heading", { name: "经营分析", exact: true }),
  ).toBeVisible();
  expect(requested).not.toContain("/admin/reports/payroll");
  expect(requested).not.toContain("/admin/payroll/staff");
  if ((page.viewportSize()?.width ?? 900) < 768)
    await page.getByRole("button", { name: "展开导航" }).click();
  await expect(page.getByRole("button", { name: "报表统计" })).toBeVisible();
  await expect(
    page.getByRole("link", { name: "员工工资分析", exact: true }),
  ).toHaveCount(0);
});

test("the mobile drawer is the only navigation between report sections", async ({
  page,
}) => {
  await setup(page, ["finance.manage", "payroll.manage"]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/manage/reports/business");
  await expect(
    page.getByRole("heading", { name: "经营分析", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator("main")
      .getByRole("link", { name: "员工工资分析", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("group", { name: "经营分析页签" }).getByRole("button"),
  ).toHaveCount(4);
  await page.getByRole("button", { name: "展开导航" }).click();
  const group = page.locator("#admin-nav-reports");
  await expect(group.getByRole("link")).toHaveCount(2);
  await group.getByRole("link", { name: "员工工资分析", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "员工工资分析", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator("main").getByRole("link", { name: "经营分析", exact: true }),
  ).toHaveCount(0);
});
