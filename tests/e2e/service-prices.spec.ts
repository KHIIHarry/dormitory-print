import { expect, test, type Page } from "@playwright/test";
import { openFilePicker, requireDirectFilePicker } from "./native-file-picker";

async function mount(
  page: Page,
  surface: "help" | "settings",
  free: boolean | "blank" = false,
) {
  const main = await (await page.request.get("/src/main.tsx")).text();
  const react = main.match(/from "([^"]*\/react\.js\?[^"]*)"/)![1];
  const dom = main.match(/from "([^"]*\/react-dom_client\.js\?[^"]*)"/)![1];
  const query = main.match(/from "([^"]*\/@tanstack_react-query\.js\?[^"]*)"/)![1];
  const source = await (await page.request.get("/src/admin/orders.tsx")).text();
  const router = source.match(
    /from "([^"]*\/react-router-dom\.js\?[^"]*)"/,
  )![1];
  await page.route("**/src/lib/store.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `export const ADMIN='/manage',DEMO=false;export const useStore=()=>window.priceFixture.store;`,
    }),
  );
  await page.route("**/src/growth/identity.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `export const useIdentity=()=>({generation:0,staff:{id:'admin',role:'ADMIN',capabilities:['*']}});`,
    }),
  );
  await page.route("**/src/growth/client.ts*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `export const getIdentityGeneration=()=>0,advanceIdentity=()=>0;
      export const growthRequest=async(path,options)=>{window.priceFixture.writes.push({path,body:options.body});return {version:2,...options.body}};
      export const useGrowthResource=()=>({data:{items:[]},loading:false,reload:async()=>{}});`,
    }),
  );
  await page.route("**/service-prices-fixture", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><div id="root"></div>
    <script type="module">import R from '/@react-refresh';R.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>
    <script type="module">
      import React from '${react}';import ReactDOM from '${dom}';import {MemoryRouter} from '${router}';import {QueryClient,QueryClientProvider} from '${query}';
      import {Help} from '/src/customer/help.tsx';import {Settings} from '/src/admin/operations.tsx';
      import {PriceRows} from '/src/components/ui.tsx';import {buildQuote} from '/src/growth/pricing.ts';
      import {createDemo} from '/src/lib/demo.ts';import '/src/styles.css';
      const data=createDemo();data.config.prices={bwSingle:40,bwDuplex:60,colorSingle:70,colorDuplex:95,photo:200,corner:5,side:10,paperclip:12,delivery:250};
      if(${free === true})Object.keys(data.config.prices).forEach(k=>data.config.prices[k]=0);
      if(${free === "blank"}){data.config.prices.corner=null;data.config.prices.delivery=null;data.config.prices.bwSingle=0;}
      Object.assign(data.config,{locationMaxAgeSeconds:300,locationMaxAccuracyMeters:100});
      data.config.sections={prices:{version:1},workflow:{version:1,shortCodeLength:7,orderIdentificationDefaultWebsiteUrl:"https://print.example.test/u/"}};
      window.priceFixture={writes:[],store:{data,resources:{config:{hasData:true,loading:false}},refresh:async()=>{},toast:()=>{},act:async()=>true}};
      const policy={id:'p',version:1,enabled:false,effectiveAt:null,description:'',tiers:[]};
      const quote=buildQuote([
        {key:'binding',relatedId:'file',unit:'BOOKLET',quantity:3,unitPriceCents:5,amountCents:15,service:'BINDING'},
        {key:'clips',relatedId:'second',unit:'PIECE',quantity:3,unitPriceCents:12,amountCents:36,service:'BINDING'},
      ],policy,[],{},null,undefined,${free === true ? 0 : 250});
      ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(QueryClientProvider,{client:new QueryClient()},React.createElement(MemoryRouter,null,
        ${surface === "help" ? "React.createElement(Help)" : "React.createElement('main',{className:'admin-content'},React.createElement(Settings))"},
        React.createElement('section',{'aria-label':'报价验证',className:'panel'},React.createElement(PriceRows,{quote,total:quote.totalCents})))));
    </script></html>`,
    }),
  );
  await page.goto("/service-prices-fixture");
  await expect(
    page.getByRole("heading", {
      name: surface === "help" ? "有什么可以帮到你？" : "系统配置",
    }),
  ).toBeVisible();
}

async function contained(page: Page) {
  const metrics = await page.evaluate(() => ({
    width: innerWidth,
    scroll: document.documentElement.scrollWidth,
    controls: [
      ...document.querySelectorAll<HTMLInputElement>(".price-config input"),
    ].map((el) => {
      const rect = el.getBoundingClientRect(),
        panel = el.closest(".panel")!;
      const p = panel.getBoundingClientRect(),
        style = getComputedStyle(panel);
      return {
        left: rect.left,
        right: rect.right,
        height: rect.height,
        font: parseFloat(getComputedStyle(el).fontSize),
        min: p.left + parseFloat(style.paddingLeft),
        max: p.right - parseFloat(style.paddingRight),
      };
    }),
    prices: [...document.querySelectorAll(".price-rows b")].map((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    }),
  }));
  expect(metrics.scroll).toBeLessThanOrEqual(metrics.width + 1);
  for (const c of metrics.controls) {
    expect(c.left).toBeGreaterThanOrEqual(c.min - 1);
    expect(c.right).toBeLessThanOrEqual(c.max + 1);
    expect(c.height).toBeGreaterThanOrEqual(44);
    if (metrics.width <= 540) expect(c.font).toBeGreaterThanOrEqual(16);
  }
  for (const lines of metrics.prices) expect(lines).toBeLessThanOrEqual(1);
}

test("help lists configured binding and delivery fees with correct units", async ({
  page,
}, info) => {
  await mount(page, "help");
  const rows = page.locator("aside .price-rows > div");
  await expect(rows).toHaveCount(9);
  await expect(rows.filter({ hasText: "左上角单钉" })).toContainText(
    "¥0.05 / 份",
  );
  await expect(rows.filter({ hasText: "左侧双钉" })).toContainText(
    "¥0.10 / 份",
  );
  await expect(rows.filter({ hasText: "回形针" })).toContainText("¥0.12 / 枚");
  await expect(rows.filter({ hasText: "配送费" })).toContainText("¥2.50 / 次");
  await expect(
    page.getByText(
      "按实际纸张计价，配送费为 0。装订收费规则尚未配置时暂不开放。",
    ),
  ).toHaveCount(0);
  const quote = page.getByRole("region", { name: "报价验证" });
  await expect(quote).toContainText("3份");
  await expect(quote).toContainText("回形针 · 3枚");
  await expect(quote.locator(".price-total")).toContainText("¥3.01");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await contained(page);
    if ([390, 1440].includes(width))
      await page.screenshot({
        path: info.outputPath(`help-${width}.png`),
        fullPage: true,
      });
  }
});

test("all zero prices display red free labels", async ({ page }) => {
  await mount(page, "help", true);
  const prices = page.locator("aside .price-rows b");
  await expect(prices).toHaveCount(9);
  for (const price of await prices.all()) {
    await expect(price).toHaveText("免费");
    await expect(price).toHaveCSS("color", "rgb(187, 81, 72)");
  }
});

test("blank prices stay unconfigured while an individual zero is free", async ({
  page,
}) => {
  await mount(page, "help", "blank");
  const rows = page.locator("aside .price-rows > div");
  for (const label of ["左上角单钉", "配送费"]) {
    await expect(rows.filter({ hasText: label })).toContainText("暂未配置");
  }
  await expect(rows.filter({ hasText: "A4 黑白单面" }).locator("b")).toHaveText(
    "免费",
  );
  await expect(rows.filter({ hasText: "左侧双钉" })).toContainText(
    "¥0.10 / 份",
  );
});

test("settings edits and saves delivery in cents with binding per copy", async ({
  page,
}, info) => {
  await mount(page, "settings");
  await expect(
    page.getByLabel("左上角单钉（元 / 份）", { exact: true }),
  ).toHaveValue("0.05");
  await expect(
    page.getByLabel("左侧双钉（元 / 份）", { exact: true }),
  ).toHaveValue("0.1");
  const delivery = page.getByLabel("配送费（元 / 次）", { exact: true });
  await expect(delivery).toHaveAttribute("inputmode", "decimal");
  await expect(delivery).toHaveValue("2.5");
  const paperclip = page.getByLabel("回形针（元 / 枚）", { exact: true });
  await expect(paperclip).toHaveValue("0.12");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    await contained(page);
    if ([390, 1440].includes(width))
      await page.screenshot({
        path: info.outputPath(`settings-${width}.png`),
        fullPage: true,
      });
  }
  for (const [input, expected] of [
    ["3.25", 325],
    ["0", 0],
    ["", null],
  ] as const) {
    await paperclip.fill("0.17");
    await delivery.fill(input);
    await page.getByRole("button", { name: "预览并保存", exact: true }).click();
    await page
      .getByRole("button", { name: "确认保存当前分区", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // The aria-hidden exit snapshot retains the background's inert lock until
    // its animation completes. Wait for removal before editing the next price.
    await expect(page.locator(".modal-backdrop")).toHaveCount(0);
    expect(
      await page.evaluate(() => (window as any).priceFixture.writes.at(-1)),
    ).toMatchObject({
      path: "/admin/config/prices",
      body: { delivery: expected, paperclip: 17 },
    });
  }
});


test("workflow opts in to identification sheets for new orders", async ({ page }, info) => {
  await mount(page, "settings");
  await page.getByRole("button", { name: "工作流与暂停", exact: true }).click();
  const toggle = page.getByRole("checkbox", { name: /自动生成订单识别页/ });
  const row = page.locator(".identification-config");
  await expect(toggle).not.toBeChecked();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await row.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const panel = element.closest(".panel")!;
      const parent = panel.getBoundingClientRect();
      const padding = getComputedStyle(panel);
      return {
        height: box.height,
        left: box.left - (parent.left + parseFloat(padding.paddingLeft)),
        right: parent.right - parseFloat(padding.paddingRight) - box.right,
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.left).toBeGreaterThanOrEqual(-1);
    expect(bounds.right).toBeGreaterThanOrEqual(-1);
    expect(bounds.overflow).toBeLessThanOrEqual(1);
    if (width === 320 || width === 1440) {
      await row.screenshot({ path: info.outputPath(`identification-setting-${width}.png`) });
    }
  }
  await toggle.check();
  await page.getByRole("button", { name: "预览并保存", exact: true }).click();
  await page.getByRole("button", { name: "确认保存当前分区", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).priceFixture.writes.at(-1))).toMatchObject({
    path: "/admin/config/workflow", body: { orderIdentificationEnabled: true },
  });
});


test("generates a framed website QR from a workflow link", async ({ page }, info) => {
  await mount(page, "settings");
  await page.getByRole("button", { name: "工作流与暂停", exact: true }).click();
  const link = page.getByRole("textbox", { name: "网站链接", exact: true });
  const preview = page.getByRole("img", { name: "网站二维码预览" });
  const save = page.getByRole("button", { name: "预览并保存", exact: true });
  await expect(preview).toHaveAttribute("src", /^data:image\/png;base64,/);
  const defaultQr = await preview.getAttribute("src");

  await link.fill("javascript:alert(1)");
  await expect(link).toHaveAttribute("aria-invalid", "true");
  await expect(preview).toHaveCount(0);
  await expect(save).toBeDisabled();

  const httpUrl = "http://print.example.test/campus?from=order%2Fsheet#upload";
  await link.fill(httpUrl);
  await expect(link).not.toHaveAttribute("aria-invalid", "true");
  await expect(preview).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(preview).not.toHaveAttribute("src", defaultQr!);
  await expect(save).toBeEnabled();

  const url = "https://print.example.test/campus?from=order%2Fsheet#upload";
  await link.fill(url);
  await expect(preview).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(preview).not.toHaveAttribute("src", defaultQr!);
  await link.blur();
  const panel = page.locator(".identification-qr");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await panel.evaluate((element) => {
      const parent = element.closest(".panel")!;
      const parentRect = parent.getBoundingClientRect();
      const padding = getComputedStyle(parent);
      const left = parentRect.left + parseFloat(padding.paddingLeft);
      const right = parentRect.right - parseFloat(padding.paddingRight);
      const input = element.querySelector("input")!;
      const frame = element.querySelector(".identification-qr-frame")!;
      const bounds = [input, frame].map((item) => item.getBoundingClientRect());
      return {
        fits: bounds.every((box) => box.left >= left - 1 && box.right <= right + 1),
        overflow: document.documentElement.scrollWidth - innerWidth,
        height: bounds[0].height,
        font: parseFloat(getComputedStyle(input).fontSize),
        decoration: getComputedStyle(frame).backgroundImage,
        framePadding: parseFloat(getComputedStyle(frame).paddingLeft),
      };
    });
    expect(layout.fits).toBe(true);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    expect(layout.height).toBeGreaterThanOrEqual(44);
    expect(layout.font).toBeGreaterThanOrEqual(16);
    expect(layout.decoration).toContain("linear-gradient");
    expect(layout.framePadding).toBeLessThanOrEqual(1);
    if (width === 390 || width === 1440) {
      await panel.screenshot({ path: info.outputPath(`website-qr-${width}.png`), scale: "css" });
    }
  }
  const confirm = page.getByRole("button", { name: "确认保存当前分区", exact: true });
  await save.click();
  await confirm.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).priceFixture.writes.at(-1))).toMatchObject({
    path: "/admin/config/workflow", body: { orderIdentificationWebsiteUrl: url },
  });
  await expect(page.locator(".modal-backdrop")).toHaveCount(0);
  await link.fill("");
  await expect(preview).toHaveAttribute("src", defaultQr!);
  await save.click();
  await confirm.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).priceFixture.writes.at(-1))).toMatchObject({
    path: "/admin/config/workflow", body: { orderIdentificationWebsiteUrl: "" },
  });
});

test("workflow restores the saved pickup code length and saves it with other fields", async ({ page }) => {
  await mount(page, "settings");
  await page.getByRole("button", { name: "工作流与暂停", exact: true }).click();
  await expect(page.getByLabel("提取码长度")).toHaveValue("7");
  await page.getByLabel("定位最大误差（米）").fill("150");
  await page.getByRole("button", { name: "预览并保存", exact: true }).click();
  await page.getByRole("button", { name: "确认保存当前分区", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).priceFixture.writes.at(-1).body)).toMatchObject({
    shortCodeLength: 7, locationMaxAccuracyMeters: 150,
  });
});

test("workflow crops a rectangular QR image and saves just the selected source", async ({ page }, info) => {
  await requireDirectFilePicker(page);
  await mount(page, "settings");
  const original = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 480;
    canvas.height = 300;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 480, 300);
    ctx.fillStyle = "black";
    for (let row = 0; row < 12; row++)
      for (let col = 0; col < 12; col++)
        if ((row * 7 + col * 3) % 5 < 3) ctx.fillRect(236 + col * 12, 70 + row * 12, 12, 12);
    return canvas.toDataURL().split(",")[1];
  });
  const image = Buffer.from(original, "base64");
  const assetId = "qr-test-asset";
  let uploaded = Buffer.alloc(0);
  await page.evaluate(() => {
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function (body) {
      if (body instanceof FormData && body.get("purpose") === "PUBLIC_IDENTIFICATION_QR") {
        const file = body.get("file") as File;
        (window as any).croppedQrBytes = file.arrayBuffer().then((buffer) =>
          Array.from(new Uint8Array(buffer)),
        );
      }
      send.call(this, body);
    };
  });
  await page.route("**/api/v1/assets", async (route) => {
    const bytes = await page.evaluate(() => (window as any).croppedQrBytes);
    uploaded = Buffer.from(bytes);
    await route.fulfill({ json: { data: { assetId, status: "READY" } } });
  });
  await page.route(`**/api/v1/assets/${assetId}/content`, (route) =>
    route.fulfill({ contentType: "image/png", body: uploaded })
  );
  await page.getByRole("button", { name: "工作流与暂停", exact: true }).click();
  const link = page.getByRole("textbox", { name: "网站链接", exact: true });
  await link.fill("https://example.test/before");
  await page.getByRole("button", { name: "上传图片", exact: true }).click();
  await expect(link).toHaveCount(0);
  await expect(page.getByRole("img", { name: "网站二维码预览" })).toHaveCount(0);
  const save = page.getByRole("button", { name: "预览并保存", exact: true });
  await expect(save).toBeDisabled();
  const chooser = await openFilePicker(page, page.locator(".identification-qr input[type=file]"));
  await chooser.setFiles({ name: "qr.png", mimeType: "image/png", buffer: image });
  const dialog = page.getByRole("dialog", { name: "裁剪二维码" });
  await expect(dialog).toBeVisible();
  const crop = dialog.getByLabel("二维码裁剪框");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    const frame = (await crop.boundingBox())!;
    const img = (await dialog.getByRole("img").boundingBox())!;
    expect(frame.height).toBeGreaterThan(44);
    expect(Math.abs(frame.width - frame.height)).toBeLessThan(1);
    expect(img.width / img.height).toBeCloseTo(480 / 300, 1);
    expect(img.x).toBeGreaterThanOrEqual(0);
    expect(img.x + img.width).toBeLessThanOrEqual(width + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440)
      await dialog.screenshot({ path: info.outputPath(`crop-${width}.png`), scale: "css" });
  }
  const before = (await crop.boundingBox())!.x;
  await crop.press("ArrowRight");
  expect((await crop.boundingBox())!.x).toBeGreaterThan(before);
  await dialog.getByRole("button", { name: "上传裁剪图片", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(uploaded.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(uploaded.readUInt32BE(16)).toBe(300);
  expect(uploaded.readUInt32BE(20)).toBe(300);
  const preview = page.getByRole("img", { name: "网站二维码预览" });
  await expect(preview).toHaveAttribute("src", `/api/v1/assets/${assetId}/content`);
  const official = page.getByRole("textbox", { name: "官网域名（选填）", exact: true });
  await expect(official).toHaveValue("");
  await official.fill("print.example.test");
  await expect(official).toHaveAttribute("aria-invalid", "true");
  await expect(save).toBeDisabled();
  await official.fill("https://print.example.test");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    const layout = await official.evaluate((input) => {
      const bounds = input.getBoundingClientRect();
      const section = input.closest(".identification-qr")!;
      const preview = section.querySelector(".identification-qr-frame")!.getBoundingClientRect();
      const parent = section.getBoundingClientRect();
      return { font: parseFloat(getComputedStyle(input).fontSize), height: bounds.height,
        belowPreview: bounds.top >= preview.bottom, fits: bounds.left >= parent.left - 1 &&
          bounds.right <= parent.right + 1 && document.documentElement.scrollWidth <= innerWidth + 1 };
    });
    expect(layout.font).toBeGreaterThanOrEqual(16);
    expect(layout.height).toBeGreaterThanOrEqual(44);
    expect(layout.belowPreview && layout.fits).toBe(true);
    if (width === 390 || width === 1440)
      await page.locator(".identification-qr").screenshot({ path: info.outputPath(`official-website-${width}.png`), scale: "css" });
  }
  await save.click();
  const confirm = page.getByRole("button", { name: "确认保存当前分区", exact: true });
  await confirm.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).priceFixture.writes.at(-1).body)).toMatchObject({
    orderIdentificationQrAssetId: assetId, orderIdentificationWebsiteUrl: "", officialWebsiteUrl: "https://print.example.test",
  });
  await page.getByRole("button", { name: "网站链接", exact: true }).click();
  await expect(official).toHaveCount(0);
  await link.fill("https://example.test/after");
  await expect(preview).toHaveAttribute("src", /^data:image\/png;base64,/);
  await save.click();
  await confirm.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const websitePayload = await page.evaluate(() => (window as any).priceFixture.writes.at(-1).body);
  expect(websitePayload).toMatchObject({
    orderIdentificationQrAssetId: null, orderIdentificationWebsiteUrl: "https://example.test/after",
  });
  expect(websitePayload).not.toHaveProperty("officialWebsiteUrl");
});
