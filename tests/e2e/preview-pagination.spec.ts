import { expect, test, type Page } from "@playwright/test";
import { PDFDocument } from "pdf-lib";

async function openPreview(page: Page) {
  const source = await (await page.request.get("/src/main.tsx")).text();
  const react = source.match(/from "([^"]*\/react\.js\?[^"]*)"/)![1];
  const dom = source.match(/from "([^"]*\/react-dom_client\.js\?[^"]*)"/)![1];
  const pdf = await PDFDocument.create();
  pdf.addPage([841.89, 595.276]).drawText("Landscape A4", { x: 48, y: 525, size: 36 });
  for (let number = 2; number <= 5; number++)
    pdf.addPage([595.276, 841.89]).drawText(`Portrait A4 - Page ${number}`, { x: 48, y: 770, size: 24 });
  const bytes = Buffer.from(await pdf.save());
  await page.route("**/preview-test.pdf", (route) => route.fulfill({ contentType: "application/pdf", body: bytes }));
  await page.route("**/preview-pagination-fixture", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html lang="zh-CN"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>
    <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>
    <script type="module">import React from '${react}';import ReactDOM from '${dom}';import {DocPreview} from '/src/components/doc-preview.tsx';import '/src/styles.css';
    const file={id:'test-pdf',name:'课堂资料.pdf',pages:5,kind:'DOCUMENT',url:'',segments:[]};
    ReactDOM.createRoot(document.getElementById('root')).render(React.createElement('main',{style:{maxWidth:640,margin:'16px auto',padding:16}},React.createElement(DocPreview,{file,pdfUrl:'/preview-test.pdf'})));
    </script></html>`,
  }));
  await page.goto("/preview-pagination-fixture");
}

test("PDF preview renders and turns pages without native Promise.withResolvers", async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(Promise, "withResolvers");
  });
  // Workers have their own globals and do not inherit the page init script.
  let workerRequested = false;
  await page.route("**/pdf.worker.min.mjs", async (route) => {
    workerRequested = true;
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: 'Reflect.deleteProperty(Promise, "withResolvers");\n' + (await response.text()),
    });
  });
  await openPreview(page);
  const preview = page.locator(".document-preview");
  const pager = preview.locator(".preview-pager");
  await expect(pager).toHaveText("1 / 5");
  expect(workerRequested).toBe(true);
  await preview.getByRole("button", { name: "下一页" }).click();
  await expect(pager).toHaveText("2 / 5");
  await expect(preview.locator(".field-error")).toHaveCount(0);
});

test("PDF preview retains landscape and portrait pages at mobile and desktop widths", async ({ page }, info) => {
  await openPreview(page);
  const preview = page.locator(".document-preview").first();
  const canvas = preview.locator("canvas");
  const first = preview.getByRole("button", { name: "第一页", exact: true });
  const last = preview.getByRole("button", { name: "最后一页", exact: true });
  await expect(first).toBeVisible();
  await expect(preview.locator(".preview-pager")).toContainText("1 / 5");
  await expect(first).toBeDisabled();
  await last.click();
  await expect(preview.locator(".preview-pager")).toContainText("5 / 5");
  expect(await canvas.evaluate((element: HTMLCanvasElement) => element.width / element.height)).toBeCloseTo(210 / 297, 2);
  await expect(last).toBeDisabled();
  await preview.getByRole("button", { name: "上一页", exact: true }).click();
  await expect(preview.locator(".preview-pager")).toContainText("4 / 5");
  await first.click();
  await expect(preview.locator(".preview-pager")).toContainText("1 / 5");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    const sheet = (await canvas.boundingBox())!;
    const content = await canvas.locator("..").evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        left: bounds.left + parseFloat(style.paddingLeft),
        right: bounds.right - parseFloat(style.paddingRight),
      };
    });
    expect(sheet.width / sheet.height).toBeCloseTo(297 / 210, 2);
    expect(sheet.x).toBeGreaterThanOrEqual(content.left - 1);
    expect(sheet.x + sheet.width).toBeLessThanOrEqual(content.right + 1);
    const pager = preview.locator(".preview-pager");
    const bounds = (await pager.boundingBox())!;
    for (const button of await pager.getByRole("button").all()) {
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x).toBeGreaterThanOrEqual(bounds.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1);
    }
    if (width === 390 || width === 1440)
      await preview.screenshot({ path: info.outputPath(`landscape-preview-${width}.png`) });
  }
});
