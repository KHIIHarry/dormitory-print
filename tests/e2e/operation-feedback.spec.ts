import { expect, test, type Page } from "@playwright/test";
import { expectNoticeAligned } from "./notice-alignment";

async function mount(page: Page) {
  const main = await (await page.request.get("/src/main.tsx")).text();
  const react = main.match(/from "([^"]*\/react\.js\?[^"]*)"/)![1];
  const dom = main.match(/from "([^"]*\/react-dom_client\.js\?[^"]*)"/)![1];
  await page.route("**/feedback-fixture", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>
      <script type="module">
        import RefreshRuntime from '/@react-refresh';
        RefreshRuntime.injectIntoGlobalHook(window);
        window.$RefreshReg$ = () => {};
        window.$RefreshSig$ = () => type => type;
        window.__vite_plugin_react_preamble_installed__ = true;
      </script>
      <script type="module">
        import React from '${react}';
        import ReactDOM from '${dom}';
        import { OperationFeedback } from '/src/components/operation-feedback.tsx';
        import { RefreshStatus } from '/src/components/feedback.tsx';
        import '/src/styles.css';
        import '/src/components/motion.css';
        const root = ReactDOM.createRoot(document.getElementById('root'));
        window.showToast = message => root.render(React.createElement(OperationFeedback, {toast:{message,tone:'success'},dismiss:()=>{}}));
        window.showAlert = () => root.render(React.createElement(OperationFeedback, {
          issue: {message:'提交失败，请刷新后重试',tone:'error',layer:null}, dismiss:()=>root.render(null),
        }));
        window.showRetry = error => root.render(React.createElement(RefreshStatus, {
          loading:false, error, retry:()=>root.render(null),
        }));
      </script></html>`,
    }),
  );
  await page.goto("/feedback-fixture");
}

test("顶部操作和刷新失败提示与首行对齐，支持关闭和重试", async ({ page }, info) => {
  await mount(page);
  const alert = page.getByRole("alert");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => (window as any).showAlert());
    await expectNoticeAligned(page.locator(".operation-feedback .notice"), "strong");
    await page.getByRole("button", { name: "关闭提示" }).click();
    await expect(alert).toHaveCount(0);
    for (const error of ["网络超时", "网络连接中断，请稍后刷新并核对订单状态。"]) {
      await page.evaluate((message) => (window as any).showRetry(message), error);
      await expectNoticeAligned(alert, ":scope > div > span");
      const retry = alert.getByRole("button", { name: "重试" });
      expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await alert.screenshot({ path: info.outputPath(`retry-${error.length}-${width}.png`), scale: "css" });
      await retry.click();
      await expect(alert).toHaveCount(0);
    }
  }
});

test("shared toasts fit short copy and wrap long copy within the screen gutters", async ({
  page,
}, info) => {
  await mount(page);
  const toast = page.getByRole("status");
  const short = "校区设置已保存";
  const long =
    "校区设置已保存。请核对各校区的地图和楼栋标记，再发布最新的配送地图。订单编号 " +
    "ABCDE12345".repeat(12);

  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const gutter = width < 768 ? 12 : 24;
    await page.evaluate((message) => (window as any).showToast(message), short);
    await expect(toast).toHaveText(short);
    const shortBox = (await toast.boundingBox())!;
    const lineHeight = await toast.evaluate((element) =>
      parseFloat(getComputedStyle(element).lineHeight),
    );
    expect(shortBox.height).toBeLessThanOrEqual(lineHeight + 22);
    expect(shortBox.width).toBeLessThan(width - 2 * gutter);
    if (width < 768)
      expect(
        Math.abs(shortBox.x + shortBox.width / 2 - width / 2),
      ).toBeLessThanOrEqual(1);
    if (width === 390 || width === 1440)
      await page.screenshot({
        path: info.outputPath(`feedback-short-${width}.png`),
      });

    await page.evaluate((message) => (window as any).showToast(message), long);
    await expect(toast).toHaveText(long);
    const longBox = (await toast.boundingBox())!;
    expect(longBox.x).toBeGreaterThanOrEqual(gutter - 1);
    expect(longBox.x + longBox.width).toBeLessThanOrEqual(width - gutter + 1);
    if (width < 768)
      expect(longBox.width).toBeGreaterThanOrEqual(width - 2 * gutter - 1);
    else expect(longBox.width).toBeGreaterThan(460);
    expect(
      await toast.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(1);
    if (width === 390 || width === 1440)
      await page.screenshot({ path: info.outputPath(`feedback-${width}.png`) });
  }
});
