import { expect, type Locator } from "@playwright/test";

export async function expectNoticeAligned(notice: Locator, selector: string) {
  await expect(notice).toBeVisible();
  const metrics = await notice.evaluate((element, selector) => {
    const icon = element.querySelector(":scope > svg")!.getBoundingClientRect();
    const text = element.querySelector(selector)!;
    const rect = text.getBoundingClientRect();
    const firstLine = rect.top + parseFloat(getComputedStyle(text).lineHeight) / 2;
    return {
      offset: Math.abs(icon.top + icon.height / 2 - firstLine),
      gap: rect.left - icon.right,
      overflow: element.scrollWidth - element.clientWidth,
    };
  }, selector);
  expect(metrics.offset).toBeLessThanOrEqual(0.75);
  expect(metrics.gap).toBeGreaterThanOrEqual(8);
  expect(metrics.overflow).toBeLessThanOrEqual(1);
}
