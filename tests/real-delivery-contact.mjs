import { chromium, webkit, expect } from "@playwright/test";

const { DORMPRINT_BROWSER_ORIGIN: base, TEST_ORDER, TEST_BATCH } = process.env;
const browser = await (process.env.DORMPRINT_BROWSER_ENGINE === "webkit"
  ? webkit.launch()
  : chromium.launch({ channel: "chrome" }));

async function pageFor(name, value) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    serviceWorkers: "block",
  });
  await context.addCookies([{ name, value, url: base, httpOnly: true }]);
  return context.newPage();
}

try {
  const guest = await pageFor(
    "dormprint_guest_session",
    process.env.TEST_GUEST,
  );
  // Capture the output without writing a private URL to the host clipboard.
  await guest.addInitScript(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          window.messageText = text;
        },
      },
    }),
  );
  await guest.goto(base + "/u/orders/" + TEST_ORDER);
  await guest.getByRole("button", { name: "复制联系文案" }).click();
  await expect
    .poll(() => guest.evaluate(() => !!window.messageText?.includes("#token=")))
    .toBe(true);
  const link = await guest.evaluate(
    () => window.messageText.match(/订单访问链接：(\S+)/)?.[1],
  );
  const forwarded = await browser.newPage();
  await forwarded.goto(link);
  await expect(forwarded).toHaveURL(base + "/u/orders/" + TEST_ORDER);
  await expect(
    forwarded.getByRole("heading", { name: "订单详情", exact: true }),
  ).toBeVisible();

  const courier = await pageFor(
    "dormprint_account_session",
    process.env.TEST_COURIER,
  );
  // Generate the test fix on the page clock, not WebKit automation's host clock.
  await courier.addInitScript(() =>
    Object.defineProperty(navigator, "geolocation", {
      value: {
        getCurrentPosition: (success) =>
          success({
            coords: { latitude: 31.2304, longitude: 121.4737, accuracy: 10 },
            timestamp: Date.now(),
          }),
      },
    }),
  );
  await courier.goto(base + "/courier/batches/" + TEST_BATCH);
  await courier.getByRole("button", { name: "批量送达本楼栋" }).click();
  await courier.getByText("本次无法拍照，填写免拍照原因").click();
  await courier.getByLabel("免拍照原因（必填，客户可见）").fill("已当面交付");
  await courier.getByRole("button", { name: "获取当前位置" }).click();
  await expect(courier.locator(".location-result")).toBeVisible();
  await courier.getByRole("button", { name: "确认批量送达（2 单）" }).click();
  await expect(courier.locator(".courier-order").filter({ hasText: "已送达" }))
    .toHaveCount(2)
    .catch(async (error) => {
      throw new Error(
        error.message +
          " " +
          (await courier.locator(".batch-proof").innerText()),
      );
    });
  await expect(courier.locator(".batch-proof")).toHaveCount(0);
  console.log("DELIVERY_CONTACT_PASS");
} finally {
  await browser.close();
}
