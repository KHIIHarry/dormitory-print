import { chromium, webkit, expect } from "@playwright/test";
import { PDFDocument } from "pdf-lib";
import { readFileSync, mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";

const base = process.env.DORMPRINT_PUBLIC_ORIGIN;
if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(base))
  throw Error("Local isolated server required");
const admin = base + process.env.VITE_ADMIN_BASE_PATH;
const engine = process.env.DORMPRINT_BROWSER_ENGINE;
const qa = process.env.DORMPRINT_SETUP_QA || "output/setup-qa";
const dest = qa + "/" + engine;
mkdirSync(dest, { recursive: true });
const browser = await { chromium, webkit }[engine].launch();
const opts = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  reducedMotion: "reduce",
  locale: "zh-CN",
};
const code = readFileSync(0, "utf8").trim();
const password = randomBytes(18).toString("hex");
const email = "qa-owner@example.test";
const page = await browser.newPage(opts);
page.setDefaultTimeout(12000);
const button = (p, name) => p.getByRole("button", { name, exact: true });
const heading = (name) => page.getByRole("heading", { name, exact: true });
const save = () => button(page, "保存并继续").click();
let current = page,
  stage = "welcome";
async function inspect(name) {
  stage = name;
  await page.locator(".feedback-toast").waitFor({ state: "hidden" });
  await page.evaluate(() => document.fonts.ready);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 900 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const control = page
      .locator(
        ".setup-card input:visible:not([type=checkbox]):not([type=file]),.setup-card textarea:visible",
      )
      .first();
    if (await control.count()) await control.focus();
    const issues = await page.evaluate(() => {
      const problems = [];
      const card = document.querySelector(".setup-card");
      const box = card.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(card).paddingLeft);
      if (
        document.documentElement.scrollWidth > innerWidth + 1 ||
        scrollX !== 0 ||
        card.scrollWidth > card.clientWidth + 1
      )
        problems.push("overflow");
      for (const el of card.querySelectorAll(
        "input,textarea,select,button,a,summary,.setup-toggle",
      )) {
        if (!el.getClientRects().length || el.type === "checkbox") continue;
        const r = el.getBoundingClientRect();
        if (
          r.left < box.left + pad - 1 ||
          r.right > box.right - pad + 1 ||
          r.height < 43.9 ||
          (["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName) &&
            parseFloat(getComputedStyle(el).fontSize) < 16)
        )
          problems.push(
            el.tagName +
              ":" +
              el.type +
              " " +
              [r.x, r.width, r.height].join(","),
          );
        const field = el.closest(".field");
        if (
          field &&
          (r.left < field.getBoundingClientRect().left - 1 ||
            r.right > field.getBoundingClientRect().right + 1)
        )
          problems.push("field");
      }
      return problems;
    });
    expect(issues, name + " " + width).toEqual([]);
    if ([320, 390, 1440].includes(width))
      await page.screenshot({
        path: dest + "/" + name + "-" + width + ".png",
        fullPage: true,
        animations: "disabled",
      });
  }
  await page.setViewportSize(opts.viewport);
}
async function login(p) {
  await p.getByLabel("邮箱", { exact: true }).fill(email);
  await p.getByLabel("密码", { exact: true }).fill(password);
  await button(p, "登录").click();
}
const watch = (p) => {
  p.on("response", async (r) => {
    if (r.status() >= 400 && r.url().includes("/api/v1/"))
      console.log(
        "HTTP",
        new URL(r.url()).pathname,
        r.status(),
        (await r.json().catch(() => null))?.error?.code,
      );
  });
  p.on("pageerror", (e) => console.log("page error", e.name));
};
watch(page);
try {
  await page.goto(admin + "/setup");
  await heading("欢迎使用 DormPrint").waitFor();
  await inspect("welcome");
  await button(page, "开始设置").click();
  await page.locator("input[name=code]").waitFor();
  await inspect("account");
  await page.locator("input[name=code]").focus();
  await page.keyboard.press("Tab");
  await expect(page.locator("input[name=username]")).toBeFocused();
  stage = "claim";
  for (const [key, value] of Object.entries({
    code,
    username: "operator",
    email,
    password,
    confirmPassword: password,
  }))
    await page.locator("input[name=" + key + "]").fill(value);
  await button(page, "创建超级管理员").click();
  await page.getByRole("link", { name: "统一账号登录" }).click();
  stage = "login";
  await login(page);
  await heading("营业信息").waitFor();
  expect(
    await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])),
  ).not.toContain(code);
  await page.getByRole("link", { name: "营业检查" }).click();
  await heading("检查与完成").waitFor();
  await expect(button(page, "开启营业")).toBeDisabled();
  await inspect("missing");
  await page.goBack();
  await heading("营业信息").waitFor();
  await inspect("contact");
  await page.getByLabel("微信号", { exact: true }).fill("QA_print");
  await page.context().setOffline(true);
  await save();
  await expect(page.getByText("保存未确认")).toBeVisible();
  await page.context().setOffline(false);
  await save();
  await heading("服务与价格").waitFor();
  await page.reload();
  await page.getByLabel("A4 黑白单面", { exact: true }).check();
  await page.getByLabel(/A4 黑白单面（元/).fill("0.10");
  await inspect("prices");
  await save();
  await heading("订单规则").waitFor();
  await page.getByLabel(/待付款自动关闭时间/).fill("30");
  await page.getByText(/高级设置 ·/).click();
  await inspect("rules");
  await save();
  await heading("领取方式").waitFor();
  await page.getByLabel("配送到楼栋").uncheck();
  await page.getByLabel(/详细自取地址/).fill("测试楼一层自取台");
  await inspect("pickup");
  await save();
  await heading("邮件服务").waitFor();
  await page.getByText("配置 SMTP 与测试邮件").click();
  await page.locator(".setup-card select").first().waitFor();
  await inspect("mail");
  await button(page, "跳过或前往检查").click();
  await heading("检查与完成").waitFor();
  await inspect("review");
  await button(page, "开启营业").click();
  await expect(page).toHaveURL(admin + "/");
  const pdf = await PDFDocument.create();
  for (let i = 1; i <= 3; i++)
    pdf
      .addPage()
      .drawText("DormPrint QA page " + i, { x: 72, y: 620, size: 30 });
  const buffer = Buffer.from(await pdf.save());
  for (const duplex of [false, true]) {
    stage = duplex ? "duplex" : "guest";
    if (duplex) {
      await page.goto(admin + "/setup/prices?review=1");
      await page.getByLabel("A4 黑白双面", { exact: true }).check();
      await page.getByLabel(/A4 黑白双面（元/).fill("0.15");
      await button(page, "保存并返回检查").click();
      await heading("检查与完成").waitFor();
    }
    const guest = await browser.newPage(opts);
    watch(guest);
    current = guest;
    await guest.goto(base + "/u/new");
    const choose = guest.waitForEvent("filechooser");
    await guest.getByLabel("选择文件", { exact: true }).click();
    await (
      await choose
    ).setFiles({
      name: "DormPrint-QA.pdf",
      mimeType: "application/pdf",
      buffer,
    });
    await guest
      .getByText("已就绪", { exact: true })
      .first()
      .waitFor({ timeout: 60000 });
    await button(guest, "下一步").click();
    await expect(button(guest, "彩色")).toBeDisabled();
    if (!duplex) await expect(button(guest, "双面")).toBeDisabled();
    await button(guest, "增加份数").click();
    const ready = guest.waitForResponse(
      async (r) => {
        if (!r.url().includes("/api/v1/preparations/") || r.status() !== 200)
          return false;
        return (await r.json().catch(() => null))?.data?.status === "READY";
      },
      { timeout: 60000 },
    );
    await button(guest, "生成最终预览").click();
    const result = (await (await ready).json()).data;
    const art = result.artifacts[0];
    expect([art.sheets, art.pages, art.blankBacks, art.copies]).toEqual(
      duplex ? [4, 8, 2, 2] : [6, 6, 0, 2],
    );
    const download = await guest.request.get(base + art.url);
    expect((await PDFDocument.load(await download.body())).getPageCount()).toBe(
      art.pages,
    );
    const ack = guest.getByRole("checkbox", {
      name: "我已检查这份最终 PDF，确认打印设置",
      exact: true,
    });
    await ack.click();
    await button(guest, "我已确认最终打印格式").click();
    await expect(ack).toBeChecked();
    await guest.screenshot({
      path: dest + "/" + stage + "-preview.png",
      fullPage: true,
    });
    if (duplex) break;
    await guest.getByLabel("微信昵称 *", { exact: true }).fill("验收同学");
    await guest.getByLabel("手机号码 *", { exact: true }).fill("13800000000");
    await guest.getByRole("checkbox", { name: /我确认本次应付/ }).check();
    const submitted = guest.waitForResponse(
      (r) =>
        r.url().endsWith("/api/v1/orders") && r.request().method() === "POST",
    );
    await button(guest, "确认并提交订单").click();
    const order = (await (await submitted).json()).data.order;
    expect([
      order.totalCents,
      order.fulfillmentMethod,
      order.accessKind,
    ]).toEqual([60, "PICKUP", "GUEST_OWNER"]);
    await expect(guest.locator(".pickup-code")).toContainText(order.pickupCode);
    await expect(guest.locator(".contact-amount")).toContainText("0.60");
    await guest.screenshot({
      path: dest + "/guest-order.png",
      fullPage: true,
      mask: [guest.locator(".guest-link,.guest-link-panel")],
    });
    current = page;
    stage = "admin";
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(admin + "/orders");
    await expect(page.locator(".admin-content")).toContainText(
      order.pickupCode,
    );
    await expect(page.locator(".admin-content")).toContainText("0.60");
    await page.screenshot({
      path: dest + "/admin-order.png",
      fullPage: true,
      maskColor: "#edd6c8",
      mask: [
        page.locator(".user-name,.avatar"),
        page.getByText(/1380+|138\*|@example/).last(),
      ],
    });
    console.log("guest/admin", order.pickupCode, order.totalCents, "cents");
  }
  console.log("SETUP_PASS", engine, "single 6/6 duplex 4/8 +2 blank backs");
} catch (error) {
  console.log(
    stage,
    (
      await current
        .locator("body")
        .innerText()
        .catch(() => "")
    )
      .slice(0, 550)
      .replaceAll(code, "[redacted]")
      .replaceAll(password, "[redacted]"),
  );
  console.error(
    error.message
      .replaceAll(code, "[redacted]")
      .replaceAll(password, "[redacted]")
      .slice(0, 800),
  );
  process.exitCode = 1;
} finally {
  await browser.close();
}
