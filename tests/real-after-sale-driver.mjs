import { chromium, webkit, expect } from "@playwright/test";
import { mkdirSync } from "node:fs";

const base = process.env.DORMPRINT_BROWSER_ORIGIN;
const engine = process.env.DORMPRINT_BROWSER_ENGINE;
const out = `output/after-sale-qa/${engine}`;
mkdirSync(out, { recursive: true });
const browser =
  engine === "webkit"
    ? await webkit.launch()
    : await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({
  reducedMotion: "reduce",
  locale: "zh-CN",
});
const errors = [];
page.on("response", (r) => {
  if (r.status() >= 500) errors.push(r.url());
});
page.on("pageerror", (e) => errors.push(e.message));
const dialog = page.getByRole("dialog");
const button = (name) => page.getByRole("button", { name, exact: true });
async function check(state, width) {
  const bad = await dialog.evaluate((el) => {
    const bounds = el.getBoundingClientRect();
    const css = getComputedStyle(el);
    const left = bounds.left + parseFloat(css.paddingLeft) - 1;
    const right = bounds.right - parseFloat(css.paddingRight) + 1;
    return [
      ...el.querySelectorAll(
        "input, select, textarea, button, .case-total, .case-summary, .case-check",
      ),
    ]
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        return (
          rect.left < left ||
          rect.right > right ||
          (node.matches(
            "button, input:not([type=checkbox]), select, textarea, .case-check",
          ) &&
            rect.height < 44) ||
          (node.matches("input:not([type=checkbox]), textarea, select") &&
            parseFloat(getComputedStyle(node).fontSize) < 16) ||
          node.scrollWidth > node.clientWidth + 1
        );
      })
      .map((n) => n.outerHTML.slice(0, 120));
  });
  expect(bad).toEqual([]);
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth + 1 && scrollX === 0,
    ),
  ).toBe(true);
  await dialog.screenshot({ path: `${out}/${state}-${width}.png` });
}
try {
  await page.goto(base + "/u/account/login");
  await page
    .getByLabel("邮箱", { exact: true })
    .fill("case-admin@example.test");
  await page
    .getByLabel("密码", { exact: true })
    .fill("Testing-only-Password-42!");
  const login = page.waitForResponse((r) =>
    r.url().includes("/customer/auth/login"),
  );
  await button("登录").click();
  expect((await login).status()).toBe(200);
  await expect(page).toHaveURL(base + "/u/account");
  await page.goto(base + "/manage/after-sales");
  await page.getByRole("combobox", { name: "搜索售后单" }).fill("7aB");
  await button("查找原订单").click();
  const search = dialog.getByRole("searchbox");
  await expect(search).toHaveValue("7aB");
  await search.fill("none");
  await expect(dialog).toContainText("未找到订单");
  await search.fill(" 7ab ");
  const match = dialog.getByRole("button", { name: /K7ABC/ });
  await expect(match).toBeVisible();
  const widths = [320, 375, 390, 430, 768, 1440];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    await check("search", width);
  }
  await match.click();
  await expect(dialog.locator(".case-total")).toContainText("¥1.50");
  await button("免费重做").click();
  await expect(dialog.locator(".case-total")).toContainText("¥0.00");
  await button("客户原因").click();
  await expect(button("免费重做")).toBeDisabled();
  await button("商家责任").click();
  await button("部分退款").click();
  await dialog.getByLabel("售后原因").fill("两张缺页，客户要求退款");
  await expect(button("提交售后")).toBeDisabled();
  await dialog.getByRole("checkbox").check();
  const number = dialog.getByRole("spinbutton");
  await number.fill("4");
  await expect(button("提交售后")).toBeDisabled();
  await number.fill("1.5");
  await expect(button("提交售后")).toBeDisabled();
  await number.fill("2");
  await expect(dialog.locator(".case-total")).toContainText("¥0.67");
  await dialog.getByLabel("售后原因").fill("两张缺页，客户要求退款");
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    await check("partial", width);
  }
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(button("提交售后")).toBeInViewport({ ratio: 1 });
  await dialog.getByLabel("售后原因").scrollIntoViewIfNeeded();
  await expect(button("提交售后")).toBeInViewport({ ratio: 1 });
  await button("提交售后").click();
  await expect(
    page.getByRole("heading", { name: /售后案件.*K7ABC/ }),
  ).toBeVisible();
  await expect(page.locator(".v1-facts").first()).toContainText("2 张");
  await expect(button("删除售后单")).toHaveCount(0);
  const caseUrl = page.url();
  await page.goto(base + "/manage/after-sales");
  await button("代建售后").click();
  await search.fill("k7a");
  await match.click();
  await expect(button("提交售后")).toHaveCount(0);
  await dialog.getByRole("link", { name: "查看进行中的售后单" }).click();
  await expect(page).toHaveURL(caseUrl);
  await button("核对退款金额").click();
  await expect(page.locator(".v1-refund-preview")).toContainText("¥0.67");
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    ).toBe(true);
    await page
      .locator(".case-detail")
      .screenshot({ path: `${out}/detail-${width}.png` });
  }
  await button("审核").click();
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    await check("review", width);
  }
  await dialog.getByLabel("批准金额（元）").fill("");
  await dialog.getByLabel(/审核原因/).fill("已核实");
  await button("确认操作").click();
  await expect(dialog.getByRole("alert")).toContainText("金额");
  await dialog.getByLabel("批准金额（元）").fill("1.51");
  await button("确认操作").click();
  await expect(dialog.getByRole("alert")).toContainText("不能超过");
  await dialog.getByLabel("批准金额（元）").fill("0.68");
  await button("确认操作").click();
  await expect(dialog.getByRole("alert")).toContainText("依据");
  await dialog.getByLabel("批准金额（元）").fill("0.67");
  await expect(dialog.getByLabel("批准金额（元）")).toHaveValue("0.67");
  await dialog.getByLabel(/审核原因/).fill("已核实");
  await button("确认操作").click();
  await expect(button("登记线下退款")).toBeVisible();
  await expect(button("删除售后单")).toHaveCount(0);
  await button("登记线下退款").click();
  await dialog.getByLabel(/线下退款说明/).fill("已线下退回");
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    await check("record", width);
  }
  await button("确认操作").click();
  await expect(page.locator(".v1-facts").first()).toContainText("已登记退款");
  await expect(button("删除售后单")).toBeEnabled();
  await page.goto(base + "/manage/after-sales");
  await page.getByRole("combobox", { name: "搜索售后单" }).fill("7aB");
  await expect(
    page.getByRole("row").filter({ hasText: "K7ABC" }),
  ).toBeVisible();
  await page.getByRole("combobox", { name: "搜索售后单" }).blur();
  for (const width of widths) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    ).toBe(true);
    const table = page.locator(".case-list .growth-table-wrap");
    expect(
      await table.evaluate((el) => el.scrollWidth - el.clientWidth),
      "table at " + width,
    ).toBeLessThanOrEqual(1);
    const controls = page
      .locator(".case-list")
      .locator("input, select, button, a");
    expect(
      await controls.evaluateAll((nodes) =>
        nodes
          .filter((n) => {
            const rect = n.getBoundingClientRect();
            return rect.width && (rect.height < 44 || rect.width < 44);
          })
          .map((n) => n.outerHTML.slice(0, 80)),
      ),
    ).toEqual([]);
    await page
      .locator(".v1-admin")
      .screenshot({ path: `${out}/list-${width}.png` });
  }
  await button("代建售后").click();
  await match.click();
  await expect(dialog.locator(".case-total")).toContainText("¥0.83");
  await button("部分退款").click();
  await dialog.getByRole("checkbox").check();
  await expect(number).toHaveAttribute("max", "1");
  await expect(dialog.locator(".case-total")).toContainText("¥0.33");
  await button("换单").click();
  await search.fill("k7abc");
  await match.click();
  await expect(dialog.getByLabel("售后原因")).toHaveValue("");
  expect(errors).toEqual([]);
  console.log("REAL_CASE_PASS");
} finally {
  await browser.close();
}
