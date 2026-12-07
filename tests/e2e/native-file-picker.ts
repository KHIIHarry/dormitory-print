import type { Locator, Page } from "@playwright/test";

export async function requireDirectFilePicker(page: Page) {
  await page.addInitScript(() => {
    const click = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (this.type !== "file") click.call(this);
    };
    const showPicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function () {
      if (this.type !== "file") showPicker?.call(this);
    };
  });
}

export async function openFilePicker(page: Page, target: Locator) {
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: 5000 }),
    touch ? target.tap() : target.click(),
  ]);
  return chooser;
}
