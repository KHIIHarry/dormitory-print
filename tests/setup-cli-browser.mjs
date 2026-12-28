import { chromium, expect } from "@playwright/test";
import { readFileSync } from "node:fs";

const origin = process.env.DORMPRINT_PUBLIC_ORIGIN;
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
  throw Error("Local server required");
const admin = origin + process.env.VITE_ADMIN_BASE_PATH;
const password = readFileSync(0, "utf8").trim();
const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const heading = (name) =>
    page.getByRole("heading", { name, exact: true }).waitFor();
  await page.goto(admin + "/setup");
  await page.getByText(/网页创建已关闭/).waitFor();
  await page.getByRole("link", { name: "统一账号登录" }).click();
  await page.getByLabel("邮箱", { exact: true }).fill("cli@example.test");
  await page.getByLabel("密码", { exact: true }).fill(password);
  await click("登录");
  if (process.argv[2] === "first") {
    await heading("营业信息");
    const stale = await page.context().newPage();
    await stale.goto(admin + "/setup/contact");
    await stale.getByLabel("微信号", { exact: true }).fill("stale");
    await page.getByLabel("微信号", { exact: true }).fill("QA_operator");
    await click("保存并继续");
    await heading("服务与价格");
    await stale.getByRole("button", { name: "保存并继续" }).click();
    await expect(stale.getByText("保存未确认")).toBeVisible();
    await stale.getByRole("button", { name: "重新读取" }).click();
    await expect(stale.getByLabel("微信号", { exact: true })).toHaveValue(
      "QA_operator",
    );
    await click("退出登录");
    await expect(page).toHaveURL(origin + "/u/");
  } else {
    await heading("服务与价格");
    await page.goto(admin + "/setup/pickup");
    await page.getByLabel(/详细自取地址/).fill("测试区一层");
    for (const name of ["保存并设置校区", "保存并安排时段"]) {
      await click(name);
      await page.getByRole("link", { name: "返回领取方式" }).click();
      await expect(page.getByLabel(/详细自取地址/)).toHaveValue("测试区一层");
    }
    await click("稍后继续，进入后台");
    await expect(page).toHaveURL(admin + "/");
    await page.reload();
    await expect(page.locator(".admin-content")).toBeVisible();
    await expect(page).toHaveURL(admin + "/");
  }
  console.log("CLI_PASS", process.argv[2]);
} finally {
  await browser.close();
}
