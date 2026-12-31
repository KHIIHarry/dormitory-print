import { expect, test } from "@playwright/test";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { createServer, type ViteDevServer } from "vite";
import { createDemo } from "../../src/lib/demo";
import { expectNoticeAligned } from "./notice-alignment";

test.use({ serviceWorkers: "block", hasTouch: false, isMobile: false });

let server: ViteDevServer;
let baseURL: string;

test.beforeAll(async () => {
  process.env.VITE_DEMO_MODE = "false";
  const { parallelIndex, project } = test.info();
  server = await createServer({
    cacheDir: `node_modules/.vite-print-task-${project.name}`,
    server: {
      host: "127.0.0.1",
      port: 5235 + parallelIndex,
      hmr: false,
      watch: null,
    },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") {
    throw new Error("Real-mode Vite server did not start");
  }
  baseURL = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await server?.close();
  delete process.env.VITE_DEMO_MODE;
});

test("管理端加载失败区分登录和重试，提示与操作在窄屏对齐", async ({
  page,
}, info) => {
  const { config } = createDemo();
  const target = "/manage/print/test-task?order=test-order";
  let expired = false;
  const failure =
    "打印任务暂时无法加载，请稍后重试。若问题持续，请检查网络连接。";
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/v1/admin/print-tasks/test-task") {
      return route.fulfill(
        !expired
          ? {
              status: 503,
              json: {
                error: { code: "SERVICE_UNAVAILABLE", message: failure },
              },
            }
          : {
              status: 401,
              json: {
                error: { code: "AUTH_REQUIRED", message: "请先登录员工账号" },
              },
            },
      );
    }
    const data =
      path === "/api/v1/auth/me"
        ? {
            id: "admin",
            role: "ADMIN",
            capabilities: ["*"],
            emailVerified: true,
          }
        : path.endsWith("/config")
          ? config
          : { items: [] };
    return route.fulfill({ json: { data } });
  });
  await page.goto(baseURL + target);
  const content = page.locator(".admin-content");
  const alert = content.getByRole("alert");
  await expect(alert).toContainText(failure);
  for (const kind of ["retry", "login"]) {
    const action =
      kind === "retry"
        ? content.getByRole("button", { name: "重新加载" })
        : content.getByRole("link", { name: "去登录" });
    await expect(action).toBeVisible();
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await expectNoticeAligned(content.locator(".notice"), "span");
      const box = await action.boundingBox();
      const message = await alert.boundingBox();
      expect(box!.height).toBeGreaterThanOrEqual(44);
      if (kind === "login")
        expect(box!.y).toBeLessThan(message!.y + message!.height);
      if (box!.y < message!.y + message!.height) {
        expect(box!.x - message!.x - message!.width).toBeGreaterThanOrEqual(12);
        expect(
          Math.abs(box!.y + box!.height / 2 - message!.y - message!.height / 2),
        ).toBeLessThan(1);
      } else {
        expect(box!.y - message!.y - message!.height).toBeGreaterThanOrEqual(6);
      }
      const area = content.locator(".resource-error");
      const edges = await area.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return {
          left: rect.left + parseFloat(style.paddingLeft),
          right: rect.right - parseFloat(style.paddingRight),
        };
      });
      expect(message!.x).toBeGreaterThanOrEqual(edges.left - 1);
      expect(box!.x + box!.width).toBeLessThanOrEqual(edges.right + 1);
      expect(
        await area.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - innerWidth,
        ),
      ).toBeLessThanOrEqual(1);
      await area.screenshot({
        path: info.outputPath(`resource-${kind}-${width}.png`),
        scale: "css",
      });
    }
    if (kind === "login") {
      await expect(
        content.getByRole("button", { name: "重新加载" }),
      ).toHaveCount(0);
      await expect(action).toHaveAttribute(
        "href",
        "/u/account/login?returnTo=" + encodeURIComponent(target),
      );
    }
    expired = true;
    await action.click();
  }
  await expect(page).toHaveURL(
    baseURL + "/u/account/login?returnTo=" + encodeURIComponent(target),
  );
});

const cases = [
  { id: "long", sides: "DUPLEX", flip: "LONG_EDGE", label: "双面（长边翻转）" },
  {
    id: "short",
    sides: "DUPLEX",
    flip: "SHORT_EDGE",
    label: "双面（短边翻转）",
  },
  {
    id: "legacy",
    sides: "DUPLEX",
    flip: "NONE",
    label: "双面（翻转方向未记录）",
  },
  { id: "single", sides: "SINGLE", flip: "NONE", label: "单面" },
] as const;

const fileNames: Record<(typeof cases)[number]["id"], string> = {
  long: `${"LectureNotes".repeat(12)}.pdf`,
  short: "课堂练习.pdf",
  legacy: "历史上传资料.pdf",
  single: "",
};

test("打印中心和任务详情显示每项任务的双面翻转方向", async ({ page }, info) => {
  const tasks = cases.map(({ label, ...task }) => ({
    ...task,
    orderId: "order-1",
    pickupCode: "T8DUW",
    fileId: `file-${task.id}`,
    fileName: fileNames[task.id],
    kind: "DOCUMENT",
    bindingType: "NONE",
    status: "COMPLETED",
    active: true,
    artifactId: `artifact-${task.id}`,
    artifactSha256: "a".repeat(64),
    pages: 20,
    sheetCount: task.sides === "DUPLEX" ? 10 : 20,
    copies: 1,
    colorMode: "BW",
    pageRange: "1-20",
    openAttemptId: null,
    lastAttempt: null,
    reprints: [],
    orderStatus: "PENDING_PRINT",
    orderVersion: 15,
    sheetCatalog: [],
  }));
  const identification = {
    ...tasks[0], id: "identification", fileId: "", kind: "IDENTIFICATION",
    fileName: "订单识别页.pdf", sides: "SINGLE", flip: "NONE", pages: 2,
    sheetCount: 2, pageRange: "", artifactId: "artifact-identification",
    generatedAt: "2026-11-12T01:00:00+00:00", status: "PENDING",
    identificationRefreshStatus: null as string | null,
  };
  const inProgress = {
    ...tasks[1], id: "another-order", orderId: "order-2", pickupCode: "R9KPF",
    fileName: "另一单.pdf", status: "ATTEMPTED", openAttemptId: "existing-attempt" as string | null,
    actualStartedAt: "2026-11-12T01:00:00+00:00",
  };
  const companion = {
    ...inProgress,
    id: "another-pending",
    fileName: "同单待打印文件.pdf",
    status: "PENDING",
    openAttemptId: null as string | null,
    actualStartedAt: null as string | null,
    refundLocked: false,
  };
  const otherComplete = {
    ...tasks[0], id: "other-complete", orderId: "order-3", pickupCode: "B7XFM",
    fileName: "已打完的文件.pdf",
  };
  const otherPending = {
    ...companion, id: "other-pending", orderId: "order-4", pickupCode: "V2RQJ",
    fileName: "待打印文件.pdf",
  };
  const queue = [...tasks, identification, inProgress, companion, otherComplete, otherPending];
  const { config } = createDemo();
  const pdf = await PDFDocument.create();
  const sample = pdf.addPage([595, 842]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  sample.drawText("Sample print document", {
    x: 56, y: 760, size: 24, font, color: rgb(0.12, 0.12, 0.12),
  });
  for (let index = 0; index < 12; index++) {
    sample.drawText("Print settings and page order verification", {
      x: 56, y: 700 - index * 24, size: 13, font,
    });
  }
  const pdfBytes = Buffer.from(await pdf.save());
  const starts: unknown[] = [];
  await page.addInitScript(() => { window.open = () => null; });
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/api/v1/assets/"))
      return route.fulfill({ contentType: "application/pdf", body: pdfBytes });
    let data: unknown = {};
    if (path === "/api/v1/auth/me") {
      data = {
        id: "admin",
        role: "ADMIN",
        capabilities: ["*"],
        emailVerified: true,
      };
    } else if (
      path === "/api/v1/admin/config" ||
      path === "/api/v1/public/config"
    ) {
      data = config;
    } else if (path === "/api/v1/admin/print-tasks") {
      data = { tasks: queue, counts: {}, nextTaskId: inProgress.id, identificationJobs: {"order-2":"PROCESSING"} };
    } else if (path.endsWith("/another-pending/attempts")) {
      companion.openAttemptId = "new-attempt";
      companion.status = "ATTEMPTED";
      companion.orderVersion++;
      data = { attemptId: companion.openAttemptId };
    } else if (path.endsWith("/order-2/start-production")) {
      starts.push(route.request().postDataJSON());
      companion.actualStartedAt = "2026-11-12T02:00:00+00:00";
      companion.orderVersion++;
      data = { actualStartedAt: companion.actualStartedAt, version: companion.orderVersion };
    } else if (path.endsWith("/print-attempts/new-attempt/result")) {
      companion.status = "COMPLETED";
      companion.openAttemptId = null;
      companion.orderVersion++;
    } else if (path.startsWith("/api/v1/admin/print-tasks/")) {
      data = queue.find((task) => path.endsWith(`/${task.id}`));
    }
    return route.fulfill({ json: { data } });
  });

  await page.goto(`${baseURL}/manage/print`);
  const order = page.getByRole("button", { name: /T8DUW/ });
  await expect(order).toHaveAttribute("aria-expanded", "false");
  await expect(order).toContainText("打印已完成");
  await expect(order).toContainText("4/4 项完成");
  await expect(order.locator(".identification-progress")).toHaveText("识别页 0/2");
  const progressLabels = await order.locator(".print-order-progress > span").allTextContents();
  expect(progressLabels[0]).toBe("识别页 0/2");
  const second = page.getByRole("button", { name: /R9KPF/ });
  await expect(second).toContainText("已开印，待完成");
  await expect(second).toContainText("待结果确认");
  await expect(second.locator(".identification-progress")).toHaveText("识别页 0/0");
  const toggles = page.locator(".print-order-toggle");
  const expectQueue = async (codes: string[]) => {
    await expect(toggles).toHaveCount(codes.length);
    for (const [index, code] of codes.entries()) {
      await expect(toggles.nth(index)).toHaveAccessibleName(new RegExp(`^${code} `));
    }
  };
  await expect(page.getByRole("link", { name: /下一项/ })).toHaveCount(0);
  await expectQueue(["R9KPF", "V2RQJ", "T8DUW", "B7XFM"]);
  const status = page.getByLabel("订单打印状态");
  const done = page.getByRole("button", { name: "筛选打印已完成" });
  await expect(done).toBeVisible({ timeout: 2500 });
  await done.click();
  await expect(done).toHaveAttribute("aria-pressed", "true");
  await expect(status).toHaveValue("COMPLETED");
  await expectQueue(["T8DUW", "B7XFM"]);
  await done.click();
  await expect(status).toHaveValue("");
  await status.selectOption("COMPLETED");
  await expectQueue(["T8DUW", "B7XFM"]);
  await status.selectOption("");
  await expect(page.locator(".print-task-card")).toHaveCount(0);
  await order.click();
  const firstCard = page.locator(".print-task-card").first();
  await expect(firstCard).toContainText("订单识别页.pdf");
  await expect(firstCard).toContainText("可选打印");
  await expect(firstCard).not.toContainText("待打印");
  await expect(page.getByText("另一单.pdf")).toBeHidden();
  await firstCard.getByRole("link", { name: "打开任务" }).click();
  await expect(page.getByRole("heading", { name: "识别页记录" })).toBeVisible();
  await expect(page.getByRole("button", { name: "确认已开印", exact: true })).toHaveCount(0);
  await expect(page.locator(".print-order-progress")).toContainText("可选打印");
  const checkPdfLayout = async (kind: "identification" | "document") => {
    const pdfPanel = page.locator(".panel").filter({
      has: page.getByRole("link", { name: "打开最终 PDF", exact: true }),
    });
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const layout = await pdfPanel.evaluate((panel) => {
        const actions = panel.querySelector(".button-row")!;
        const hint = panel.querySelector("p.muted")!;
        const frame = panel.getBoundingClientRect();
        const padding = getComputedStyle(panel);
        const left = frame.left + parseFloat(padding.paddingLeft);
        const right = frame.right - parseFloat(padding.paddingRight);
        const hintBox = hint.getBoundingClientRect();
        return {
          overflow: document.documentElement.scrollWidth - innerWidth,
          hintGap: hintBox.top - actions.getBoundingClientRect().bottom,
          hintLineHeight: parseFloat(getComputedStyle(hint).lineHeight),
          hintFits: hintBox.left >= left - 1 && hintBox.right <= right + 1,
          buttons: [...actions.querySelectorAll(".btn")].map((button) => {
            const box = button.getBoundingClientRect();
            const style = getComputedStyle(button);
            return {
              height: box.height,
              fontSize: parseFloat(style.fontSize),
              letterSpacing: style.letterSpacing,
              fits: box.left >= left - 1 && box.right <= right + 1,
            };
          }),
        };
      });
      expect(layout.overflow, `${width}px task page overflow`).toBeLessThanOrEqual(1);
      expect(layout.hintGap, `${width}px gap below PDF actions`).toBeGreaterThanOrEqual(8);
      expect(layout.hintLineHeight, `${width}px hint line height`).toBeGreaterThanOrEqual(20);
      expect(layout.hintFits).toBe(true);
      expect(layout.buttons).toHaveLength(kind === "document" ? 3 : 2);
      for (const button of layout.buttons) {
        expect(button.height, `${width}px PDF action target`).toBeGreaterThanOrEqual(44);
        expect(button.fontSize).toBeGreaterThanOrEqual(14);
        expect(button.letterSpacing).toBe("normal");
        expect(button.fits).toBe(true);
      }
      if (width === 390 || width === 1440) {
        await pdfPanel.locator(".print-pdf-tools").screenshot({
          path: info.outputPath(`pdf-actions-${kind}-${width}.png`),
        });
      }
    }
    await expect(pdfPanel.getByText("打印结束后回到本页确认结果。", { exact: false })).toBeVisible();
  };
  await checkPdfLayout("identification");

  identification.identificationRefreshStatus = "QUEUED";
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const refreshing = page.getByText("正在更新识别页，生成后会自动刷新预览。");
  await expect(refreshing).toBeVisible();
  const finalPdf = page.getByRole("link", { name: "打开最终 PDF", exact: true });
  const backToPrintCenter = page.getByRole("link", { name: "返回打印中心" });
  await expect(finalPdf).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await refreshing.evaluate((element) => {
      const notice = element.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        noticeFits: notice.left >= 0 && notice.right <= innerWidth,
        letterSpacing: getComputedStyle(element).letterSpacing,
      };
    });
    expect(bounds.overflow, `${width}px update notice overflow`).toBeLessThanOrEqual(1);
    expect(bounds.noticeFits).toBe(true);
    expect(bounds.letterSpacing).toBe("normal");
    expect((await backToPrintCenter.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    if (width === 390 || width === 1440) {
      await page.locator(".notice").filter({ has: refreshing }).screenshot({
        path: info.outputPath(`identification-refresh-${width}.png`),
      });
    }
  }
  const currentArtifactPath = "/api/v1/assets/artifact-identification-updated/content";
  const newPdf = page.waitForResponse((response) => new URL(response.url()).pathname === currentArtifactPath);
  identification.artifactId = "artifact-identification-updated";
  identification.identificationRefreshStatus = null;
  await expect(finalPdf).toHaveAttribute("href", currentArtifactPath);
  expect((await newPdf).ok()).toBe(true);

  await page.getByRole("link", { name: "返回打印中心" }).click();
  for (const { id, label } of cases) {
    const fileName = fileNames[id] || "文件名未记录";
    const card = page.locator(".print-task-card").filter({ hasText: fileName });
    await expect(card.getByText(fileName, { exact: true })).toBeVisible();
    await expect(card).not.toContainText(`任务 ${id}`);
    await expect(card).not.toContainText("SHA");
    await expect(card.locator(".print-task-details > p")).toContainText(
      `· ${label} ·`,
    );
    await card.getByRole("link", { name: "打开任务" }).click();
    await expect(
      page.locator(".page-heading").getByText(fileName, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByLabel("打印设置").getByText(label, { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("SHA-256", { exact: true })).toBeHidden();
    await page.getByText("任务技术信息", { exact: true }).click();
    await expect(page.getByText("SHA-256", { exact: true })).toBeVisible();
    await expect(page.getByText("订单版本", { exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "返回打印中心" }).click();
    await expect(order).toHaveAttribute("aria-expanded", "true");
  }

  const summary = page.locator(".print-task-card")
    .filter({ hasText: fileNames.long }).locator(".print-task-details > p");
  await expect(summary).toBeVisible();
  await second.click();
  const secondCard = page.locator(".print-order-card").filter({ has: second });
  await expect(secondCard.getByText("请先核实本次打印结果")).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const name = page.getByText(fileNames.long, { exact: true });
    const nameFits = await name.evaluate((element) => {
      const heading = element
        .closest(".print-task-top")!
        .getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element);
      return Array.from(range.getClientRects()).every(
        (rect) => rect.right <= heading.right + 1,
      );
    });
    expect(nameFits, `${width}px filename`).toBe(true);
    const overflow = await summary.evaluate((element) => {
      const parent = element.parentElement!;
      return Math.max(
        element.scrollWidth - element.clientWidth,
        parent.scrollWidth - parent.clientWidth,
        document.documentElement.scrollWidth - window.innerWidth,
      );
    });
    expect(overflow, `${width}px viewport`).toBeLessThanOrEqual(1);
    const quickFilters = await page.locator(".print-status-filters button").evaluateAll((buttons) =>
      buttons.map((button) => button.getBoundingClientRect().height));
    expect(quickFilters).toHaveLength(4);
    expect(Math.min(...quickFilters)).toBeGreaterThanOrEqual(44);
    const targetHeight = await order.evaluate((element) => element.getBoundingClientRect().height);
    expect(targetHeight, `${width}px order toggle`).toBeGreaterThanOrEqual(44);
    const actions = await secondCard.locator(".print-task-card").evaluateAll((rows) =>
      rows.map((row) => {
        const button = row.querySelector(".task-card-actions .btn")!.getBoundingClientRect();
        const badge = row.querySelector(".badge")!.getBoundingClientRect();
        return {
          buttonRight: button.right,
          buttonHeight: button.height,
          badgeRight: badge.right,
          centerOffset: Math.abs((button.top + button.bottom - badge.top - badge.bottom) / 2),
        };
      }),
    );
    expect(actions).toHaveLength(2);
    expect(Math.abs(actions[0].buttonRight - actions[1].buttonRight), `${width}px button column`).toBeLessThanOrEqual(1);
    expect(Math.abs(actions[0].badgeRight - actions[1].badgeRight), `${width}px status column`).toBeLessThanOrEqual(1);
    for (const action of actions) {
      expect(action.centerOffset, `${width}px status and action centered`).toBeLessThanOrEqual(1);
      expect(action.buttonHeight).toBeGreaterThanOrEqual(44);
    }
    if (width === 320 || width === 1440) {
      await page
        .locator(".print-order-card")
        .filter({ has: order })
        .screenshot({
          path: info.outputPath(`print-task-${width}.png`),
        });
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: info.outputPath(`print-queue-${width}.png`), scale: "css" });
  }
  await secondCard.locator(".print-task-card").filter({ hasText: companion.fileName })
    .getByRole("link", { name: "打开任务" }).click();
  await expect(page.getByRole("heading", { name: "实际开印", exact: true })).toHaveCount(0);
  const confirm = page.getByRole("button", { name: "确认已开印", exact: true });
  await expect(confirm).toHaveCount(0);
  await checkPdfLayout("document");
  await page.getByRole("button", { name: "记录打印尝试并打开 PDF" }).click();
  await expect(confirm).toBeVisible();
  await expect(page.getByText("打印窗口被拦截", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "关闭提示" }).click();
  await expect(page.getByText("打印窗口被拦截", { exact: false })).toBeHidden();
  expect(starts).toHaveLength(0);
  await expect(page.getByRole("button", { name: "确认记录当前尝试" })).toBeDisabled();
  await expect(page.locator(".preview-canvas canvas")).toHaveAttribute("width", /\d{4}/);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const preview = page.locator(".print-task-full-width");
    const gap = await preview.evaluate((layout) =>
      layout.getBoundingClientRect().right - layout.firstElementChild!.getBoundingClientRect().right,
    );
    expect(gap, `${width}px preview right edge`).toBeLessThanOrEqual(1);
    const confirmBox = await confirm.boundingBox();
    expect(confirmBox!.height).toBeGreaterThanOrEqual(44);
    expect(confirmBox!.x + confirmBox!.width).toBeLessThanOrEqual(width);
    if (width === 390 || width === 1440) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`print-task-confirm-${width}.png`), fullPage: true, scale: "css" });
    }
    const canvasRatioError = await page.locator(".preview-canvas canvas").evaluate((canvas: HTMLCanvasElement) => {
      const box = canvas.getBoundingClientRect();
      return Math.abs(box.width / box.height - canvas.width / canvas.height);
    });
    expect(canvasRatioError).toBeLessThan(0.01);
    await confirm.click();
    const dialog = page.getByRole("dialog", { name: "确认已开印" });
    const modalLayout = await dialog.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const field = element.querySelector("input")!;
      return {
        fits: box.left >= 0 && box.right <= innerWidth,
        scrollOverflow: element.scrollWidth - element.clientWidth,
        inputFont: parseFloat(getComputedStyle(field).fontSize),
        targets: [...element.querySelectorAll("button")].map((button) => button.getBoundingClientRect().height),
      };
    });
    expect(modalLayout.fits).toBe(true);
    expect(modalLayout.scrollOverflow).toBeLessThanOrEqual(1);
    expect(modalLayout.inputFont).toBeGreaterThanOrEqual(16);
    for (const height of modalLayout.targets) expect(height).toBeGreaterThanOrEqual(44);
    if (width === 390 || width === 1440)
      await page.screenshot({ path: info.outputPath(`print-start-dialog-${width}.png`), scale: "css" });
    await dialog.getByRole("button", { name: "返回", exact: true }).click();
    await expect(dialog).toBeHidden();
  }
  await confirm.click();
  const dialog = page.getByRole("dialog", { name: "确认已开印" });
  await expect(dialog).toContainText("打印中");
  await dialog.getByRole("button", { name: "返回", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(starts).toHaveLength(0);
  await confirm.click();
  companion.refundLocked = true;
  companion.orderVersion++;
  await dialog.getByRole("button", { name: "确认开印", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(starts).toEqual([{ expectedVersion: 17, attemptId: "new-attempt", reason: "" }]);
  await expect(page.locator(".print-pdf-tools").getByText("已开印", { exact: true })).toBeVisible();
  await expect(page.getByText("退款审核期间暂停新的打印和补打。", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "建立补打并记录尝试" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "确认记录当前尝试" })).toBeEnabled();
  inProgress.status = "COMPLETED";
  inProgress.openAttemptId = null;
  await page.getByRole("button", { name: "确认记录当前尝试" }).click();
  await expect(page.getByText("实际打印结果已记录", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "返回打印中心" }).click();
  await expectQueue(["V2RQJ", "T8DUW", "R9KPF", "B7XFM"]);
  await expect(second).toHaveAttribute("aria-expanded", "true");
});

test.describe("触屏打开打印 PDF", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });

  for (const reprint of [false, true]) {
    test(
      reprint
        ? "补打登记后打开补打 PDF，返回可确认结果"
        : "尝试记录成功后打开最终 PDF，失败时留在任务页",
      async ({ page }) => {
        const { config } = createDemo();
        const taskPath = "/api/v1/admin/print-tasks/mobile-task";
        const actionPath = taskPath + (reprint ? "/reprints" : "/attempts");
        const pdfPath =
          "/api/v1/assets/" +
          (reprint ? "reprint-mobile" : "final-mobile") +
          "/content";
        const task = {
          id: "mobile-task",
          orderId: "order-mobile",
          pickupCode: "M8PDF",
          fileId: "file-mobile",
          fileName: "手机打印.pdf",
          kind: "DOCUMENT",
          bindingType: "NONE",
          status: reprint ? "COMPLETED" : "PENDING",
          active: true,
          artifactId: "final-mobile",
          artifactSha256: "b".repeat(64),
          pages: 1,
          sheetCount: 1,
          copies: 1,
          sides: "SINGLE",
          colorMode: "BW",
          pageRange: "1",
          flip: "NONE",
          openAttemptId: null as string | null,
          lastAttempt: null,
          reprints: [] as { attemptId: string; artifactId: string }[],
          orderStatus: "PENDING_PRINT",
          orderVersion: 12,
          actualStartedAt: "2026-11-12T01:00:00+00:00",
          sheetCatalog: [],
        };
        const fixture = await PDFDocument.create();
        fixture.addPage();
        const bytes = Buffer.from(await fixture.save());
        let writes = 0;
        let allowRecord!: () => void;
        const recordGate = new Promise<void>((resolve) => {
          allowRecord = resolve;
        });
        await page.context().route("**/api/v1/**", async (route) => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          if (path.startsWith("/api/v1/assets/")) {
            // Assert browser navigation independently of native PDF viewer availability.
            if (request.isNavigationRequest())
              return route.fulfill({
                contentType: "text/html",
                body: "<h1>PDF navigation fixture</h1>",
              });
            return route.fulfill({
              contentType: "application/pdf",
              body: bytes,
            });
          }
          if (path === actionPath) {
            writes++;
            if (!reprint && writes === 1)
              return route.fulfill({
                status: 422,
                json: {
                  error: { code: "PRINT_PAUSED", message: "测试暂停打印" },
                },
              });
            await recordGate;
            task.openAttemptId = "mobile-attempt";
            task.status = "ATTEMPTED";
            task.orderVersion++;
            if (reprint)
              task.reprints = [
                { attemptId: task.openAttemptId, artifactId: "reprint-mobile" },
              ];
            return route.fulfill({
              json: {
                data: {
                  attemptId: task.openAttemptId,
                  artifactId: reprint ? "reprint-mobile" : "final-mobile",
                },
              },
            });
          }
          const data =
            path === taskPath
              ? task
              : path === "/api/v1/auth/me"
                ? {
                    id: "admin",
                    role: "ADMIN",
                    capabilities: ["*"],
                    emailVerified: true,
                  }
                : path === "/api/v1/admin/config" ||
                    path === "/api/v1/public/config"
                  ? config
                  : { items: [] };
          return route.fulfill({ json: { data } });
        });

        await page.goto(`${baseURL}/manage/print/mobile-task`);
        const button = page.getByRole("button", {
          name: reprint ? "建立补打并记录尝试" : "记录打印尝试并打开 PDF",
        });
        if (reprint) {
          await page.getByLabel("补打原因（必填）").fill("原纸张损坏");
        } else {
          const direct = page.getByRole("link", {
            name: "打开最终 PDF",
            exact: true,
          });
          const opened = page.waitForEvent("popup");
          await direct.click();
          const popup = await opened;
          await expect(popup).toHaveURL(baseURL + pdfPath);
          await popup.close();
          expect(writes).toBe(0);

          await button.click();
          await expect(
            page.getByRole("alert").filter({ hasText: "测试暂停打印" }),
          ).toBeVisible();
          await expect(page).toHaveURL(/\/manage\/print\/mobile-task$/);
        }

        const requested = page.waitForRequest(
          (request) => new URL(request.url()).pathname === actionPath,
        );
        await button.tap();
        const request = await requested;
        try {
          expect(request.postDataJSON()).toMatchObject(
            reprint
              ? { expectedVersion: 12, mode: "WHOLE", reason: "原纸张损坏" }
              : { expectedVersion: 12, artifactId: "final-mobile" },
          );
          await expect(page).toHaveURL(/\/manage\/print\/mobile-task$/);
          expect(page.context().pages()).toHaveLength(1);
        } finally {
          allowRecord();
        }
        await expect(page).toHaveURL(baseURL + pdfPath);
        await expect(
          page.getByRole("heading", { name: "PDF navigation fixture" }),
        ).toBeVisible();
        await page.goBack();
        await expect(
          page.getByRole("button", { name: "确认记录当前尝试" }),
        ).toBeEnabled();
        await expect(
          page.getByRole("link", {
            name: reprint ? "打开补打 PDF" : "打开最终 PDF",
          }),
        ).toHaveAttribute("href", pdfPath);
        expect(writes).toBe(reprint ? 1 : 2);
      },
    );
  }
});

test("我的订单空状态在整个列表内居中", async ({ page }, info) => {
  const { config, orders } = createDemo();
  let items: typeof orders = [];
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const data = path === "/api/v1/public/config" ? config : { items };
    return route.fulfill({ json: { data } });
  });

  await page.goto(`${baseURL}/u/orders`);
  const list = page.locator(".customer-orders");
  const emptyTitle = list.getByRole("heading", { name: "还没有这样的订单" });
  const expectCentered = async () => {
    await expect(emptyTitle).toBeVisible();
    const listBox = (await list.boundingBox())!;
    const titleBox = (await emptyTitle.boundingBox())!;
    const centerOffset = titleBox.x + titleBox.width / 2 - (listBox.x + listBox.width / 2);
    expect(Math.abs(centerOffset)).toBeLessThanOrEqual(1);
  };

  for (const width of [1440, 768, 430, 390, 375, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expectCentered();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440) {
      await page.screenshot({ path: info.outputPath(`customer-orders-empty-${width}.png`), scale: "css" });
    }
  }

  items = [orders[1]];
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await expect(list.locator(".customer-order-card")).toHaveCount(1);
  await page.getByPlaceholder("搜索提取码或文件名").fill("no-matching-order");
  await expectCentered();
});

test("用户订单在实际开印后自动显示打印中并可筛选", async ({ page }, info) => {
  const { config, buildings, slots, orders } = createDemo();
  const order = { ...orders[1], actualStartedAt: null as string | null };
  order.files[0].printStatus = "ATTEMPTED";
  await page.clock.install();
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = {};
    if (path === "/api/v1/public/config") data = config;
    else if (path === "/api/v1/public/map") data = { items: buildings, campuses: [] };
    else if (path === "/api/v1/public/slots") data = { items: slots };
    else if (path === "/api/v1/customer/orders") data = { items: [order] };
    else if (path === `/api/v1/orders/${order.id}`) data = order;
    else if (path.endsWith("/after-sales")) data = { items: [] };
    return route.fulfill({ json: { data } });
  });

  await page.goto(`${baseURL}/u/orders`);
  const card = page.locator(".customer-order-card");
  await expect(card.getByText("待打印", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "打印中", exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole("button", { name: "待打印", exact: true }).click();
  await card.click();
  const status = page.locator(".detail-status");
  await expect(status.getByText("待打印", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "展开打印文件", exact: true }).click();
  await expect(page.getByText("等待打印结果确认", { exact: true })).toHaveCount(0);
  order.actualStartedAt = "2026-11-12T02:00:00+00:00";
  await page.clock.fastForward(10_000);
  await expect(status.getByText("打印中", { exact: true })).toBeVisible();
  await expect(page.getByText("等待打印结果确认", { exact: true })).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440)
      await status.screenshot({ path: info.outputPath(`customer-printing-${width}.png`), scale: "css" });
  }
  await page.getByRole("link", { name: "返回我的订单" }).click();
  await page.getByRole("button", { name: "待打印", exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole("button", { name: "打印中", exact: true }).click();
  await expect(card.getByText("打印中", { exact: true })).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    const tab = await page.getByRole("button", { name: "打印中", exact: true }).boundingBox();
    expect(tab!.height).toBeGreaterThanOrEqual(44);
  }
  order.files[0].printStatus = "COMPLETED";
  order.files[0].bindingStatus = "COMPLETED";
  order.packingStatus = "READY";
  order.identificationProgress = { enabled: true, status: "PENDING", completed: 0, total: 1 };
  await page.clock.fastForward(10_000);
  await expect(card.getByText("待装袋", { exact: true })).toBeVisible();
  await card.click();
  await expect(status).toContainText("资料已打印，等待装袋");
  await page.getByRole("link", { name: "返回我的订单" }).click();
  await page.getByRole("button", { name: "打印中", exact: true }).click();
  order.status = "READY_FOR_DELIVERY";
  await page.clock.fastForward(10_000);
  await expect(card).toHaveCount(0);
  await page.getByRole("button", { name: "待配送", exact: true }).click();
  await expect(card.getByText("待配送", { exact: true })).toBeVisible();
  order.status = "PENDING_PRINT";
  order.packingStatus = "BLOCKED";
  order.files[0].printStatus = "ATTEMPTED";
  await page.goto(`${baseURL}/u/orders/${order.id}/contact`);
  await expect(page.locator(".contact-order").getByText("打印中", { exact: true })).toBeVisible();
  await expect(page.getByText(/识别页/)).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
  }
});

test("客户详情的文件说明对齐，长配送名称可换行且时间完整", async ({ page }, info) => {
  const { config, buildings, slots, orders } = createDemo();
  const name = "12.1周二午间配送（崇明校区图书馆和各宿舍楼集中配送）";
  const order = {
    ...orders[1],
    status: "PENDING_PRINT",
    packingStatus: "PACKED",
    arrangement: {
      effective: {
        id: "current-slot",
        campusName: "崇明校区",
        name,
        startsAt: "2026-12-01T04:15:00Z",
        endsAt: "2026-12-01T04:40:00Z",
      },
    },
    files: [0, 1].map((index) => ({
      ...orders[1].files[0],
      id: `file-${index}`,
      name: `打印资料-${index}.pdf`,
      pdfUrl: "/final.pdf",
      printStatus: "COMPLETED",
      bindingType: "NONE",
      bindingStatus: "NOT_REQUIRED",
    })),
  };
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = {};
    if (path === "/api/v1/public/config") data = config;
    else if (path === "/api/v1/public/map") data = { items: buildings, campuses: [] };
    else if (path === "/api/v1/public/slots") data = { items: slots };
    else if (path === "/api/v1/customer/orders") data = { items: [order] };
    else if (path === `/api/v1/orders/${order.id}`) data = order;
    else if (path.endsWith("/after-sales")) data = { items: [] };
    return route.fulfill({ json: { data } });
  });
  await page.goto(`${baseURL}/u/orders/${order.id}`);
  await page.getByRole("button", { name: "展开打印文件", exact: true }).click();
  const rows = page.locator(".detail-file");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toBeVisible();
  const delivery = page.locator("section.panel").filter({
    has: page.getByRole("heading", { name: "配送时段", exact: true }),
  });
  await expect(delivery.getByText(name, { exact: true })).toBeVisible();
  await expect(delivery.getByText("12:15–12:40", { exact: true })).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const row of await rows.all()) {
      const boxes = await row.evaluate((element) =>
        [".file-info strong", "button", ".detail-file-settings", ".production-chips"].map(
          (selector) => {
            const { left, height } = element.querySelector(selector)!.getBoundingClientRect();
            return { left, height };
          },
        ),
      );
      for (const box of boxes.slice(1)) expect(Math.abs(box.left - boxes[0].left)).toBeLessThanOrEqual(1);
      expect(boxes[1].height).toBeGreaterThanOrEqual(44);
    }
    const time = delivery.getByText("12:15–12:40", { exact: true });
    const rangeRects = await time.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return Array.from(range.getClientRects()).map(({ top }) => top);
    });
    expect(new Set(rangeRects).size).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    if (width === 390 || width === 1440) {
      const files = rows.first().locator("..");
      await files.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await files.screenshot({ path: info.outputPath(`customer-pdf-details-${width}.png`), scale: "css" });
      await delivery.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await delivery.screenshot({ path: info.outputPath(`customer-delivery-window-${width}.png`), scale: "css" });
    }
  }
});

test("订单详情打开打印中心及分段任务，旧链接保留分段选择", async ({ page }, info) => {
  const { config, orders, buildings } = createDemo();
  const order = { ...orders[1], priority: false };
  const file = order.files[0];
  file.segments = ["1-7", "8-14"].map((range, index) => ({
    ...file.segments[0], range, id: "segment-" + index,
  }));
  const tasks = file.segments.map((segment) => ({
    ...segment, orderId: order.id, orderStatus: order.status, orderVersion: 1,
    pickupCode: order.pickupCode, fileId: file.id, fileName: file.name,
    kind: "DOCUMENT", status: "PENDING", active: true, pages: 7, sheetCount: 4,
    pageRange: segment.range, sheetCatalog: [], reprints: [], artifactId: "pdf",
  }));
  const queue = [...Array.from({ length: 10 }, (_, n) => ({
    ...tasks[0], id: "task-" + n, orderId: "other-" + n, pickupCode: "OTH" + n,
  })), ...tasks];
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("Segment preview");
  const bytes = Buffer.from(await pdf.save());
  const conflict = "该文件包含多个打印任务，请指定任务编号";
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    if (path.startsWith("/assets/"))
      return route.fulfill({ contentType: "application/pdf", body: bytes });
    if (path === "/admin/print-tasks/" + file.id)
      return route.fulfill({ status: 409, json: { error: { code: "AMBIGUOUS_PRINT_TASK", message: conflict } } });
    const data = path === "/auth/me" ? { id: "admin", role: "ADMIN", capabilities: ["*"], emailVerified: true }
      : path.endsWith("/config") ? config
      : path === "/public/map" ? { items: buildings }
      : path === "/admin/orders" ? { items: [order] }
      : path === "/admin/orders/" + order.id ? order
      : path === "/admin/print-tasks" ? { tasks: queue, counts: {} }
      : tasks.find((task) => path === "/admin/print-tasks/" + task.id) ?? { items: [] };
    return route.fulfill({ json: { data } });
  });
  const detail = baseURL + "/manage/orders/" + order.id;
  await page.goto(detail);
  await page.getByRole("link", { name: "去打印中心" }).click();
  await expect(page.locator(".print-task-card")).toHaveCount(2);
  await expect(page.locator(".print-order-toggle[aria-expanded=true]")).toBeInViewport();
  await page.goto(detail);
  await page.getByRole("button", { name: "展开打印文件与任务" }).click();
  await page.getByRole("link", { name: "查看任务" }).nth(1).click();
  const back = page.getByRole("link", { name: "返回打印中心" });
  await expect(back).toBeVisible();
  await expect(page.locator(".admin-content")).toContainText("segment-1");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: info.outputPath("print-segment-" + width + ".png") });
  }
  const legacy = baseURL + "/manage/print/" + file.id;
  await page.goto(legacy + "?segment=segment-0");
  await expect(back).toBeVisible();
  await expect(page.locator(".admin-content")).toContainText("segment-0");
  await page.goto(legacy);
  await expect(page.getByRole("alert")).toContainText(conflict);
  await back.click();
  await expect(page.locator(".print-order-toggle")).toHaveCount(queue.length - 1);
});

test("跳过可选识别页后从订单详情直接核对装袋", async ({ page }, info) => {
  const { config, orders, buildings } = createDemo();
  const file = { ...orders[0].files[0], printStatus: "COMPLETED" };
  const order = {
    ...orders[0], files: [file], status: "PENDING_PRINT", packingStatus: "READY",
    actualStartedAt: "2026-11-12T02:00:00Z",
    identificationProgress: { enabled: true, completed: 0, total: 1, status: "PENDING" },
  };
  let packed: unknown;
  let selectedOrder: string | null = null;
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice("/api/v1".length);
    if (path === "/admin/packing-tasks") {
      selectedOrder = url.searchParams.get("orderId");
      return route.fulfill({ json: { data: { tasks: [{
        id: "bag", orderId: order.id, pickupCode: order.pickupCode, checklistVersion: 1,
        status: order.packingStatus, checklist: { blockers: [], packingStatus: order.packingStatus,
          items: [{ fileId: file.id, name: file.name, printStatus: "COMPLETED",
            bindingStatus: "NOT_REQUIRED", complete: true, openAttemptIds: [] }] },
      }] } } });
    }
    if (path === "/admin/orders/" + order.id + "/pack") {
      packed = route.request().postDataJSON();
      order.packingStatus = "PACKED";
      order.status = "READY_FOR_DELIVERY";
    }
    const data = path === "/auth/me" ? { id: "admin", role: "ADMIN", capabilities: ["*"], emailVerified: true }
      : path.endsWith("/config") ? config
      : path === "/public/map" ? { items: buildings }
      : path === "/admin/orders" || path === "/customer/orders" ? { items: [order] }
      : path.endsWith("/" + order.id) || path.endsWith("/pack") ? order : { items: [] };
    return route.fulfill({ json: { data } });
  });
  const detail = baseURL + "/manage/orders/" + order.id;
  await page.goto(detail);
  const banner = page.locator(".admin-detail-banner");
  await expect(banner).toContainText("待装袋");
  await expect(banner).not.toContainText(/待打印|识别页/);
  const link = page.getByRole("link", { name: "去装袋", exact: true });
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(link).toBeVisible();
    const bounds = await link.evaluate((element) => {
      const parent = element.parentElement!.getBoundingClientRect();
      const rect = element.getBoundingClientRect();
      return { height: rect.height, left: rect.left - parent.left, right: parent.right - rect.right };
    });
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(Math.min(bounds.left, bounds.right)).toBeGreaterThanOrEqual(-1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    await page.screenshot({ path: info.outputPath("skip-sheet-" + width + ".png"), scale: "css" });
  }
  await link.click();
  const allBags = page.getByRole("link", { name: "查看全部装袋任务" });
  const bag = page.locator(".packing-card");
  await expect(bag.getByRole("checkbox")).toHaveCount(1);
  expect(selectedOrder).toBe(order.id);
  const confirm = bag.getByRole("button", { name: "确认资料齐全并已装袋" });
  await expect(confirm).toBeDisabled();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    expect((await allBags.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.locator("main.admin-content").screenshot({ path: info.outputPath("pack-single-" + width + ".png"), scale: "css" });
  }
  await bag.getByRole("checkbox").check();
  await confirm.click();
  await expect(bag.locator(".packing-code .badge")).toHaveText("已装袋");
  expect(packed).toEqual({ expectedVersion: order.version, checklistVersion: 1,
    checks: [{ fileId: file.id, confirmed: true }] });
  await page.goto(detail);
  await expect(banner).toContainText("待配送");
  await expect(link).toHaveCount(0);
});

test("取消整份打印后单独确认不交付，全选只勾选实际装袋资料", async ({ page }, info) => {
  const { config, orders, buildings } = createDemo();
  const order = { ...orders[0], status: "PENDING_PRINT", packingStatus: "READY" };
  const kept = order.files[0];
  const name = "2 Chapter2 Business negotiation and conclusion of contract.pdf";
  let packed: unknown;
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    if (path === "/admin/packing-tasks") {
      return route.fulfill({ json: { data: { tasks: [{
        id: "bag", orderId: order.id, pickupCode: order.pickupCode, checklistVersion: 1,
        status: order.packingStatus, checklist: { blockers: [], items: [
          { fileId: kept.id, name: kept.name, printStatus: "COMPLETED", bindingStatus: "COMPLETED", complete: true },
          { fileId: "omit", name, printStatus: "PENDING", bindingStatus: "WAITING_PRINT",
            complete: false, cancelledAttemptIds: ["cancel-1"] },
        ] },
      }] } } });
    }
    if (path === "/admin/orders/" + order.id + "/pack") {
      packed = route.request().postDataJSON();
      order.packingStatus = "PACKED";
      order.status = "READY_FOR_DELIVERY";
      order.files = [
        { ...kept, printStatus: "COMPLETED" },
        { ...kept, id: "omit", name, printStatus: "CANCELLED" },
      ];
    }
    const data = path === "/auth/me" ? { id: "admin", role: "ADMIN", capabilities: ["*"], emailVerified: true }
      : path.endsWith("/config") ? config
      : path === "/public/map" ? { items: buildings }
      : path === "/admin/orders" || path === "/customer/orders" ? { items: [order] }
      : path.endsWith("/" + order.id) || path.endsWith("/pack") ? order : { items: [] };
    return route.fulfill({ json: { data } });
  });
  await page.goto(baseURL + "/manage/packing?order=" + order.id);
  const bag = page.locator(".packing-card");
  const omit = bag.getByRole("checkbox", { name: /确认不交付/ });
  const confirm = bag.getByRole("button", { name: "确认资料齐全并已装袋" });
  await bag.getByRole("button", { name: "全选" }).click();
  await expect(omit).toBeVisible({ timeout: 2500 });
  await expect(omit).not.toBeChecked();
  await expect(confirm).toBeDisabled();
  await omit.check();
  await expect(confirm).toBeEnabled();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    expect(await bag.locator(".packing-check").evaluateAll((labels) => labels.every((label) =>
      label.clientHeight >= 44 && label.scrollWidth <= label.clientWidth + 1))).toBe(true);
    await bag.screenshot({ path: info.outputPath("cancel-pack-" + width + ".png"), scale: "css" });
  }
  await omit.uncheck();
  await expect(confirm).toBeDisabled();
  await omit.check();
  await confirm.click();
  await expect(bag.locator(".packing-code .badge")).toHaveText("已装袋");
  await expect(bag).toContainText("已取消打印 · 不交付");
  expect(packed).toEqual({ expectedVersion: order.version, checklistVersion: 1,
    checks: [{ fileId: kept.id, confirmed: true }], cancelledAttempts: { omit: ["cancel-1"] } });
  for (const scope of ["manage", "u"]) {
    await page.goto(baseURL + "/" + scope + "/orders/" + order.id);
    const files = page.locator(".order-files-panel");
    await files.getByRole("button", { name: /展开打印文件/ }).click();
    await expect(files.getByText("已取消打印 · 不交付")).toBeVisible({ timeout: 3000 });
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
      await files.evaluate((element) => element.scrollIntoView({ block: "center", behavior: "instant" }));
      const status = files.getByText("已取消打印 · 不交付");
      await expect(status).toBeInViewport({ ratio: 1 });
      expect(await status.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
      await files.screenshot({ path: info.outputPath("cancel-" + scope + "-" + width + ".png"), scale: "css" });
    }
  }
});

test("待打印文件可直接取消和恢复，误装订不阻止其余文件装袋", async ({ page }, info) => {
  const { config, orders, buildings } = createDemo();
  const order = { ...orders[0], status: "PENDING_PRINT", version: 10 };
  const kept = order.files[0];
  const name = "客户取消的文件-" + "long".repeat(14) + ".pdf";
  let cancelled = false;
  let packed: unknown;
  const actions: unknown[] = [];
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    if (path === "/admin/packing-tasks") {
      const status = packed ? "PACKED" : cancelled ? "READY" : "BLOCKED";
      return route.fulfill({ json: { data: { tasks: [{
        id: "bag", orderId: order.id, pickupCode: order.pickupCode, orderStatus: order.status,
        checklistVersion: 1, orderVersion: order.version, status,
        checklist: { blockers: cancelled ? [] : [{ code: "PRINT_INCOMPLETE", fileId: "omit", message: "等待打印" }],
          items: [
            { fileId: kept.id, name: kept.name, printStatus: "COMPLETED", bindingStatus: "COMPLETED", complete: true },
            { fileId: "omit", name, printStatus: cancelled ? "CANCELLED" : "PENDING", bindingStatus: "WAITING_PRINT",
              complete: false, canCancelPrint: !cancelled, fileCancellationId: cancelled ? "decision-" + order.version : null },
          ] },
      }] } } });
    }
    if (path.endsWith("/files/omit/print-decision")) {
      const body = route.request().postDataJSON();
      actions.push(body);
      cancelled = body.action === "CANCEL";
      order.version++;
      return route.fulfill({ json: { data: { orderVersion: order.version } } });
    }
    if (path.endsWith("/pack")) {
      packed = route.request().postDataJSON();
      order.status = "READY_FOR_DELIVERY";
    }
    const data = path === "/auth/me" ? { id: "admin", role: "ADMIN", capabilities: ["*"], emailVerified: true }
      : path.endsWith("/config") ? config
      : path === "/public/map" ? { items: buildings }
      : path === "/admin/orders" ? { items: [order] }
      : path.endsWith("/" + order.id) || path.endsWith("/pack") ? order : { items: [] };
    return route.fulfill({ json: { data } });
  });
  await page.goto(baseURL + "/manage/packing?order=" + order.id);
  const bag = page.locator(".packing-card");
  const cancel = bag.getByRole("button", { name: "取消打印", exact: true });
  const restore = bag.getByRole("button", { name: "恢复打印" });
  const modal = page.getByRole("dialog");
  await expect(cancel).toBeVisible({ timeout: 3000 });
  await cancel.click();
  await expect(modal).toContainText(name);
  const commit = modal.getByRole("button", { name: "确认取消打印" });
  await expect(commit).toBeDisabled();
  await modal.getByRole("textbox").fill("客户已确认不交付");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    expect((await cancel.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await commit.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await modal.screenshot({ path: info.outputPath("decision-" + width + ".png"), scale: "css" });
  }
  await commit.click();
  await expect(restore).toBeVisible();
  const omit = bag.getByRole("checkbox", { name: /确认不交付/ });
  await omit.check();
  await restore.click();
  await modal.getByRole("textbox").fill("恢复打印");
  await modal.getByRole("button", { name: "确认恢复打印" }).click();
  await expect(cancel).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await bag.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await bag.screenshot({ path: info.outputPath("pending-" + width + ".png"), scale: "css" });
  }
  await cancel.click();
  await modal.getByRole("textbox").fill("核实取消");
  await commit.click();
  await expect(restore).toBeVisible();
  await bag.getByRole("button", { name: "全选" }).click();
  await expect(omit).not.toBeChecked();
  await omit.check();
  await bag.getByRole("button", { name: "确认资料齐全并已装袋" }).click();
  await expect(bag).toContainText("已取消打印 · 不交付");
  expect(actions).toEqual(["CANCEL", "RESTORE", "CANCEL"].map((action, i) =>
    expect.objectContaining({ action, expectedVersion: 10 + i })));
  expect(packed).toEqual({ expectedVersion: 13, checklistVersion: 1,
    checks: [{ fileId: kept.id, confirmed: true }], cancelledFiles: { omit: "decision-13" } });
});

test("打印详情取消整份文件并撤销，不创建打印尝试", async ({ page }, info) => {
  const { config, orders, buildings } = createDemo();
  const order = { ...orders[1], status: "PENDING_PRINT", version: 12 };
  const file = order.files[0];
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("File cancellation");
  const bytes = Buffer.from(await pdf.save());
  let cancelled = false;
  let restriction = "该文件有已打印的分段，不能取消整份文件。";
  const writes: string[] = [];
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    if (path.startsWith("/assets/")) return route.fulfill({ contentType: "application/pdf", body: bytes });
    if (path.endsWith("/attempts")) writes.push("attempt");
    if (path === "/admin/orders/" + order.id + "/files/" + file.id + "/print-decision") {
      const { action } = route.request().postDataJSON();
      writes.push(action);
      cancelled = action === "CANCEL";
      order.version++;
      return route.fulfill({ json: { data: { orderVersion: order.version } } });
    }
    const task = {
      id: "task-1", fileId: file.id, orderId: order.id, orderStatus: order.status, orderVersion: order.version,
      pickupCode: order.pickupCode, fileName: file.name, pageRange: "1–57", bindingType: "CORNER",
      kind: "DOCUMENT", active: true, status: cancelled ? "CANCELLED" : "PENDING", copies: 1,
      sides: "DUPLEX", flip: "LONG_EDGE", colorMode: "BW", sheetCount: 29, pages: 58, sheetCatalog: [],
      actualStartedAt: "2026-12-30T23:59:17Z", reprints: [{ attemptId: "stopped" }], artifactId: "pdf",
      canCancelPrint: !cancelled && !restriction, cancelPrintBlockedReason: restriction || null,
      fileCancellationId: cancelled ? "decision" : null,
    };
    const data = path === "/auth/me" ? { id: "admin", role: "ADMIN", capabilities: ["*"], emailVerified: true }
      : path.endsWith("/config") ? config
      : path === "/public/map" ? { items: buildings }
      : path === "/admin/orders" ? { items: [order] }
      : path === "/admin/print-tasks/task-1" ? task
      : path.endsWith("/" + order.id) ? order : { items: [] };
    return route.fulfill({ json: { data } });
  });
  await page.goto(baseURL + "/manage/print/task-1");
  const cancel = page.getByRole("button", { name: "取消该文件打印", exact: true });
  const restore = page.getByRole("button", { name: "恢复打印", exact: true });
  const start = page.getByRole("button", { name: "记录打印尝试并打开 PDF" });
  const modal = page.getByRole("dialog");
  await expect(cancel).toBeVisible({ timeout: 2500 });
  await expect(cancel).toBeDisabled();
  await expect(page.locator(".print-pdf-tools")).toContainText(restriction);
  await expect(page.locator(".print-pdf-tools")).toContainText("整单已开印");
  await page.locator(".print-pdf-tools").screenshot({ path: info.outputPath("blocked-cancel.png"), scale: "css" });
  restriction = "";
  await page.reload();
  await expect(cancel).toBeEnabled();
  for (const phase of ["cancel", "restore"]) {
    const action = phase === "cancel" ? cancel : restore;
    await expect(action).toBeVisible({ timeout: 4500 });
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const tools = page.locator(".print-pdf-tools");
      expect(await tools.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      if (phase === "restore") await expect(tools.getByRole("link", { name: "打开最终 PDF" })).toHaveCount(0);
      expect(await tools.evaluate((el) => {
        const frame = el.getBoundingClientRect();
        return Array.from(el.querySelectorAll(".btn")).every((button) => {
          const box = button.getBoundingClientRect();
          return box.height >= 44 && box.left >= frame.left - 1 && box.right <= frame.right + 1;
        });
      })).toBe(true);
      await tools.screenshot({ path: info.outputPath("print-" + phase + "-" + width + ".png"), scale: "css" });
    }
    if (phase === "restore") {
      await expect(page.getByText("已取消", { exact: true })).toBeVisible();
      await expect(start).toHaveCount(0);
      await expect(page.getByText("建立补打并记录尝试")).toHaveCount(0);
    }
    await action.click();
    await modal.getByRole("textbox").fill("根据客户要求");
    await modal.getByRole("button", { name: phase === "cancel" ? "确认取消打印" : "确认恢复打印" }).click();
  }
  await expect(start).toBeEnabled();
  expect(writes).toEqual(["CANCEL", "RESTORE"]);
});

test("全部取消打印时两端显示文件状态，保留原订单", async ({ page }, info) => {
  const { config, orders, buildings } = createDemo();
  const order = { ...orders[0], status: "PENDING_PRINT", packingStatus: "BLOCKED",
    files: orders[0].files.map((file) => ({ ...file, printStatus: "CANCELLED", bindingStatus: "NOT_REQUIRED" })) };
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    const data = path === "/auth/me" ? { id: "admin", role: "ADMIN", capabilities: ["*"], emailVerified: true }
      : path.endsWith("/config") ? config
      : path === "/public/map" ? { items: buildings }
      : path === "/admin/orders" || path === "/customer/orders" ? { items: [order] }
      : path.endsWith("/" + order.id) ? order : { items: [] };
    return route.fulfill({ json: { data } });
  });
  for (const scope of ["manage", "u"]) {
    await page.goto(baseURL + "/" + scope + "/orders/" + order.id);
    const banner = page.locator(scope === "manage" ? ".admin-detail-banner" : ".detail-status");
    await expect(banner).toContainText("打印已取消");
    await expect(banner).not.toContainText(/打印 0\/0|订单已撤销|待打印|打印中/);
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await banner.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await banner.screenshot({ path: info.outputPath("all-cancel-" + scope + "-" + width + ".png"), scale: "css" });
    }
  }
});

test("打印设置区分单双面和颜色，份数与标签文字左对齐", async ({ page }, info) => {
  const { config, orders } = createDemo();
  const order = orders[0];
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname.slice("/api/v1".length);
    if (path.startsWith("/assets/")) return route.fulfill({ contentType: "application/pdf", body: bytes });
    const id = path.split("/").pop()!;
    const [sides, colorMode] = id.split("-");
    const data = path === "/auth/me" ? { id: "admin", role: "ADMIN", capabilities: ["*"], emailVerified: true }
      : path.endsWith("/config") ? config
      : path === "/admin/orders" ? { items: [order] }
      : path.startsWith("/admin/print-tasks/") ? {
        id, orderId: order.id, fileId: order.files[0].id, pickupCode: order.pickupCode, fileName: "讲义.pdf",
        orderVersion: order.version, orderStatus: "PENDING_PRINT", active: true, kind: "DOCUMENT",
        status: "PENDING", artifactId: "pdf", pageRange: "1–57", copies: 1, canCancelPrint: true,
        sides, colorMode, flip: "LONG_EDGE", sheetCount: sides === "DUPLEX" ? 29 : 57, sheetCatalog: [],
      } : { items: [] };
    return route.fulfill({ json: { data } });
  });
  const backgrounds = new Map<string, string>();
  for (const sides of ["SINGLE", "DUPLEX"]) {
    for (const mode of ["BW", "COLOR"]) {
      const id = sides + "-" + mode;
      await page.goto(baseURL + "/manage/print/" + id);
      const settings = page.getByLabel("打印设置");
      const [paper, ink] = [settings.locator("strong").first(), settings.locator("strong").last()];
      await expect(paper).toHaveText(sides === "SINGLE" ? "单面" : "双面（长边翻转）");
      await expect(ink).toHaveText(mode === "BW" ? "黑白" : "彩色");
      const bg = await paper.evaluate((el) => getComputedStyle(el).backgroundColor);
      if (backgrounds.has(sides)) expect(bg).toBe(backgrounds.get(sides));
      backgrounds.set(sides, bg);
      await expect(ink).toHaveCSS("color", "rgb(0, 0, 0)", { timeout: 1000 });
      if (mode === "BW") {
        await expect(ink).toHaveCSS("background-color", "rgb(255, 255, 255)");
        await expect(ink).toHaveCSS("background-image", "none");
      } else {
        await expect(ink).toHaveCSS("background-image", /gradient/);
      }
      for (const width of [320, 375, 390, 430, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const layout = await settings.evaluate((el) => {
          const textBox = (selector: string) => {
            const range = document.createRange();
            range.selectNodeContents(el.querySelector(selector)!);
            return range.getBoundingClientRect();
          };
          const label = textBox("strong");
          const count = textBox("span");
          return {
            offset: Math.abs(label.left - count.left),
            below: count.top > label.bottom,
            fits: el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1,
          };
        });
        expect(layout.offset).toBeLessThanOrEqual(1);
        expect(layout.below && layout.fits).toBe(true);
        await settings.screenshot({ path: info.outputPath(`settings-${id}-${width}.png`), scale: "css" });
      }
    }
  }
  expect(backgrounds.get("SINGLE")).not.toBe(backgrounds.get("DUPLEX"));
});
