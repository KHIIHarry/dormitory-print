import { expect, test } from "@playwright/test";

test("the home page keeps the print action prominent after removing the annotated copy", async ({
  page,
}, info) => {
  await page.goto("/u/");
  const home = page.locator(".home-page");
  const start = home.getByRole("link", { name: "开始我的打印", exact: true });
  await expect(start).toHaveAttribute("href", "/u/new");
  await expect(
    home.getByRole("heading", { name: "你需要打印什么？" }),
  ).toBeVisible();
  for (const text of [
    "从课堂笔记到期末复习",
    "清晰打印",
    "按需装订",
    "校园直达",
    "选择一种服务，剩下的交给我们",
    "不用排队，把时间留给更重要的事",
    "选择文件，PDF 排版更稳定",
    "按需设置，逐份核对最终效果",
    "提交订单，联系管理员付款",
    "查看安排，等待资料送达",
    "你的每一页，都值得认真对待",
    "打印前确认最终 PDF",
    "文件仅用于本次打印",
    "按需打印，减少浪费",
    "配送到校内楼栋",
  ]) {
    await expect(home.getByText(text, { exact: false })).toHaveCount(0);
  }
  await expect(home.locator(".workflow-step h3")).toHaveText([
    "上传文件",
    "设置与预览",
    "微信确认",
    "安心收取",
  ]);
  await expect(home.locator(".service-card")).toHaveCount(2);
  await expect(
    home.getByRole("link", { name: "了解打印服务" }),
  ).toHaveAttribute("href", "/u/help");
  await expect(home.getByRole("link", { name: "查看使用指南" })).toBeVisible();

  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const geometry = await start.evaluate((cta) => {
      const box = cta.getBoundingClientRect();
      const image = cta.querySelector("img")!;
      const heading = document
        .querySelector(".hero h1")!
        .getBoundingClientRect();
      const hero = document.querySelector(".hero")!.getBoundingClientRect();
      const status = document
        .querySelector(".hero > .open-status")!
        .getBoundingClientRect();
      return {
        width: box.width,
        height: box.height,
        ratio: box.width / box.height,
        left: box.left,
        headingLeft: heading.left,
        gap: box.top - heading.bottom,
        top: box.top,
        bottom: box.bottom,
        boxRight: box.right,
        heroTop: hero.top,
        heroHeight: hero.height,
        heroBottom: hero.bottom,
        heroRight: hero.right,
        bottomInset: hero.bottom - box.bottom,
        statusTop: status.top - hero.top,
        statusLeft: status.left - hero.left,
        statusAboveHeading: status.bottom <= heading.top,
        naturalWidth: (image as HTMLImageElement).naturalWidth,
        pageWidth: document.documentElement.scrollWidth,
      };
    });
    const mobile = width <= 767;
    if (mobile) {
      expect(geometry.width).toBeGreaterThanOrEqual(175);
      expect(geometry.width).toBeLessThanOrEqual(215);
      expect(geometry.height).toBeGreaterThanOrEqual(60);
      expect(geometry.height).toBeLessThanOrEqual(80);
      expect(geometry.bottomInset).toBeGreaterThanOrEqual(64);
      expect(geometry.bottomInset).toBeLessThanOrEqual(80);
      expect(geometry.top).toBeGreaterThan(
        geometry.heroTop + geometry.heroHeight * 0.55,
      );
      expect(geometry.gap).toBeGreaterThanOrEqual(28);
      expect(geometry.headingLeft - geometry.left).toBeGreaterThanOrEqual(4);
      expect(geometry.headingLeft - geometry.left).toBeLessThanOrEqual(14);
    } else {
      expect(geometry.width).toBeGreaterThanOrEqual(230);
      expect(geometry.width).toBeLessThanOrEqual(250);
      expect(geometry.height).toBeGreaterThanOrEqual(80);
      expect(geometry.height).toBeLessThanOrEqual(100);
      expect(geometry.gap).toBeGreaterThanOrEqual(16);
      expect(geometry.gap).toBeLessThanOrEqual(32);
    }
    expect(geometry.ratio).toBeCloseTo(1214 / 437, 1);
    if (!mobile) {
      expect(geometry.left).toBeCloseTo(geometry.headingLeft, 1);
    }
    expect(geometry.boxRight).toBeLessThanOrEqual(geometry.heroRight);
    expect(geometry.top).toBeLessThan(geometry.heroBottom);
    expect(geometry.statusTop).toBeLessThanOrEqual(24);
    expect(geometry.statusLeft).toBeLessThanOrEqual(70);
    expect(geometry.statusAboveHeading).toBe(true);
    expect(geometry.naturalWidth).toBe(1214);
    expect(geometry.pageWidth).toBeLessThanOrEqual(width + 1);

    const steps = await home.locator(".workflow-step").evaluateAll((items) =>
      items.map((item) => {
        const icon = item
          .querySelector(".workflow-icon")!
          .getBoundingClientRect();
        const title = item.querySelector("h3")!.getBoundingClientRect();
        return { iconRight: icon.right, titleLeft: title.left };
      }),
    );
    expect(steps).toHaveLength(4);
    for (const step of steps) {
      expect(step.titleLeft).toBeGreaterThan(step.iconRight);
    }

    await page.screenshot({
      path: info.outputPath(`home-${width}.png`),
      fullPage: true,
    });
  }
});

test("upload and print settings have compact headings and aligned steps", async ({
  page,
}, info) => {
  await page.goto("/u/new");
  const upload = page.getByRole("heading", { name: "新建打印订单" });
  await expect(upload).toBeVisible();
  expect(
    await page.locator(".flow-bottom .muted").innerText(),
  ).toBe("文件将分别设置，\n合并为一个订单");
  await expect(page.getByText("从上传第一份资料开始。")).toHaveCount(0);
  await expect(page.getByText("你的资料，妥善对待")).toHaveCount(0);
  await expect(
    page.getByText("文件仅用于打印，私有资料不进入离线缓存。"),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "上传前，请留意" }),
  ).toBeVisible();

  const verifyLayout = async (view: "upload" | "settings") => {
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const state = await page.locator(".flow-page").evaluate((flow) => {
        const stepBar = flow.querySelector(".steps")!;
        const title = flow.querySelector("h1")!.getBoundingClientRect();
        const stepBounds = stepBar.getBoundingClientRect();
        const back = flow.querySelector(".back-link")!.getBoundingClientRect();
        return {
          pageWidth: document.documentElement.scrollWidth,
          gap: stepBounds.top - title.bottom,
          backHeight: back.height,
          stepFont: parseFloat(
            getComputedStyle(stepBar.querySelector("b")!).fontSize,
          ),
          stepsAligned: Array.from(stepBar.children).every((step) => {
            const marker = step.querySelector("span")!.getBoundingClientRect();
            const label = step.querySelector("b")!.getBoundingClientRect();
            return (
              Math.abs(
                marker.left + marker.width / 2 - (label.left + label.width / 2),
              ) <= 1
            );
          }),
        };
      });
      expect(state.pageWidth).toBeLessThanOrEqual(width + 1);
      expect(state.gap).toBeGreaterThanOrEqual(14);
      expect(state.gap).toBeLessThanOrEqual(32);
      expect(state.backHeight).toBeGreaterThanOrEqual(44);
      expect(state.stepFont).toBeGreaterThanOrEqual(11);
      expect(state.stepsAligned).toBe(true);
      if (width === 390 || width === 1440) {
        await page.screenshot({
          path: info.outputPath(`${view}-${width}.png`),
        });
      }
    }
  };
  await verifyLayout("upload");
  await page.getByRole("button", { name: "使用示例文件", exact: true }).click();
  await page.getByRole("button", { name: "使用演示 PDF（12 页）" }).click();
  await page.getByRole("button", { name: "下一步", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "设置你的打印方式" }),
  ).toBeVisible();
  await expect(
    page.getByText("每份文件独立设置，让每一页都恰到好处。"),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "文档打印设置" }),
  ).toBeVisible();
  await verifyLayout("settings");
});
