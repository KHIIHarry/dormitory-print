import { expect, test, type Page } from "@playwright/test";

// Mount the real detail/form component with a deterministic store; API cash
// persistence, permissions and transaction behavior are covered in PostgreSQL.
async function fixture(
  page: Page,
  { legacyReceipt = false, exports = false, timedOut = false, settledCash, blockedSettlement = false }: {
    legacyReceipt?: boolean;
    exports?: boolean;
    timedOut?: boolean;
    settledCash?: number;
    blockedSettlement?: boolean;
  } = {},
) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (exports)
    await page.route("**/src/growth/client.ts*", (route) =>
      route.fulfill({
        contentType: "text/javascript",
        body: `export const getIdentityGeneration=()=>0,advanceIdentity=()=>0;
      export const useGrowthResource=()=>({data:{id:'admin',role:'ADMIN',capabilities:['export.manage']},loading:false,error:'',reload:async()=>{}});
      export async function growthRequest(path,options={}){window.fixture.calls.push({path,body:options.body});return {id:'export',status:'READY'}}`,
      }),
    );
  const main = await (await page.request.get("/src/main.tsx")).text();
  const react = main.match(/from "([^"]*\/react\.js\?[^"]*)"/)![1];
  const dom = main.match(/from "([^"]*\/react-dom_client\.js\?[^"]*)"/)![1];
  const source = await (await page.request.get("/src/admin/orders.tsx")).text();
  const router = source.match(
    /from "([^"]*\/react-router-dom\.js\?[^"]*)"/,
  )![1];
  await page.route("**/src/lib/store.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `import React from '${react}';
      export const ADMIN='/manage',DEMO=false;
      export function useStore(){const [,tick]=React.useState(0);return {
        data:window.fixture.data,actionIssues:{},refresh:async()=>{},
        updateOrder:async(id,patch)=>{window.fixture.data.orders=window.fixture.data.orders.map(order=>order.id===id?{...order,...patch}:order);tick(v=>v+1);return true},
        toast:(message)=>window.fixture.toast=message,
        act:async(path,body,update,method,onResponse,onError)=>{
          window.fixture.calls.push({path,body});
          if(${JSON.stringify(blockedSettlement)}&&path.endsWith('/confirm-payment')&&window.fixture.calls.length===1){
            window.fixture.data.orders[0].unmatchedReceipts=[{id:'original-receipt',amountCents:1000,status:'UNMATCHED',createdAt:'2026-11-05T02:00:00Z'}];
            onError?.({code:'BATCH_NOT_ACCEPTING',details:{receiptId:'original-receipt'}},'配送批次已发布');
            tick(v=>v+1);return false
          }
          if(path.endsWith('/reopen'))onResponse?.({...window.fixture.data.orders[0],status:'PENDING_CONFIRMATION',version:2,allowedActions:[]});
          window.fixture.data=update(window.fixture.data);tick(v=>v+1);return true
        }
      }}`,
    }),
  );
  await page.route("**/src/growth/identity.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `export const useIdentity=()=>({staff:{id:'admin',capabilities:['*']},customer:{authKind:'ANONYMOUS'}});`,
    }),
  );
  await page.route("**/src/growth/order-links.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: "export const AdminAccessLinks=()=>null;",
    }),
  );
  await page.route("**/src/v1/supplementary.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: "export const AdminSupplementaryPanel=()=>null;",
    }),
  );
  await page.route("**/payment-variance-fixture", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root" class="admin-content"></div>
      <script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>
      <script type="module">
        import React from '${react}';import ReactDOM from '${dom}';import {MemoryRouter,Routes,Route} from '${router}';
        import {AdminOrderDetail} from '/src/admin/orders.tsx';import {AdminDataOperationsPage} from '/src/v1/admin.tsx';import {buildQuote} from '/src/growth/pricing.ts';import '/src/styles.css';
        const quote=buildQuote([{key:'a',relatedId:'a',unit:'SHEET',quantity:10,unitPriceCents:100,amountCents:1000,service:'A4'}],{id:'p',version:1,enabled:false,tiers:[]},[]);
        const legacy=${JSON.stringify(legacyReceipt)};
        const order={id:'order',pickupCode:'P1001',version:1,contentRevision:1,status:'PENDING_CONFIRMATION',currentQuoteId:quote.id,quote,totalCents:1000,files:[],history:[],packingStatus:'WAITING_PRINT',nickname:'测试同学',phone:'13800000000',createdAt:'2026-11-05T01:00:00Z',locationId:'building',slotId:'slot',blockers:legacy?[{code:'PAYMENT_MISMATCH',message:'历史收款待核对'}]:[],unmatchedReceipts:legacy?[{id:'receipt',amountCents:980,status:'UNMATCHED',createdAt:'2026-11-05T02:00:00Z'}]:[]};
        if(${JSON.stringify(timedOut)})Object.assign(order,{status:'CANCELLED',priority:true,allowedActions:['ADMIN_REOPEN_TIMED_OUT_ORDER']});
        const cash = ${JSON.stringify(settledCash ?? null)};
        if (cash !== null) Object.assign(order,{status:'PENDING_PRINT',settlement:{settlementKind:'CASH_MANUAL',cashReceivedCents:cash,confirmedAt:'2026-11-05T02:00:00Z',note:'已核对线下款项'}});
        window.fixture={calls:[],data:{orders:[order],campuses:[],buildings:[],slots:[],batches:[],staff:[]}};
        ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(MemoryRouter,{initialEntries:['/manage/orders/order']},React.createElement(Routes,null,React.createElement(Route,{path:'/manage/orders/:id',element:React.createElement(${exports ? "AdminDataOperationsPage" : "AdminOrderDetail"})}))));
      </script>`,
    }),
  );
  await page.goto("/payment-variance-fixture");
}

test("订单页头显示已确认的实际收款，原位置费用快照默认折叠", async ({ page }, info) => {
  await fixture(page, { settledCash: 980 });
  const header = page.locator(".page-heading");
  const cash = header.locator(".order-detail-cash");
  const snapshot = page.locator("aside .panel").filter({
    has: page.getByRole("heading", { name: "费用快照", exact: true }),
  });
  const toggle = snapshot.getByRole("button", { name: /费用快照.*合计应付/ });
  const breakdown = snapshot.getByText("费用小计", { exact: true });
  await expect(cash).toHaveText(/实际收款\s*¥9\.80/);
  await expect(header.locator("p")).toHaveText(/^下单 2026\/11\/05 09:00:00$/);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toContainText("¥10.00");
  await expect(breakdown).toBeHidden();
  await expect(snapshot.getByText("收款确认时间", { exact: true })).toBeHidden();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await toggle.evaluate((button) => {
      const card = button.closest(".panel")!;
      const box = card.getBoundingClientRect();
      const control = button.getBoundingClientRect();
      const header = document.querySelector(".page-heading")!.getBoundingClientRect();
      const amount = document.querySelector(".order-detail-cash")!.getBoundingClientRect();
      const title = document.querySelector(".page-heading h1")!.getBoundingClientRect();
      const actionGroup = document.querySelector(".order-detail-actions")!;
      const actions = actionGroup.getBoundingClientRect();
      const firstAction = actionGroup.querySelector("button")!.getBoundingClientRect();
      const total = button.querySelector("strong")!.getBoundingClientRect();
      const arrow = button.querySelector("svg")!.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        offset: scrollX,
        hit: control.height,
        fitsCard: Math.abs(control.left - box.left - card.clientLeft) <= 1 &&
          Math.abs(box.right - control.right - card.clientLeft) <= 1,
        fitsHeader: amount.right <= header.right + 1 && actions.right <= header.right + 1,
        separate: amount.left >= title.right || amount.top >= title.bottom,
        actionsSeparated: actions.top >= amount.bottom || actions.left >= amount.right,
        totalBeforeArrow: total.right < arrow.left,
        firstActionOffset: Math.abs(firstAction.left - title.left),
        firstActionHeight: firstAction.height,
      };
    });
    expect(bounds.overflow).toBeLessThanOrEqual(1);
    expect(bounds.offset).toBe(0);
    expect(bounds.hit).toBeGreaterThanOrEqual(44);
    expect(bounds.firstActionHeight).toBeGreaterThanOrEqual(44);
    if (width <= 767) expect(bounds.firstActionOffset).toBeLessThanOrEqual(1);
    expect(bounds).toMatchObject({ fitsCard: true, fitsHeader: true, separate: true, actionsSeparated: true, totalBeforeArrow: true });
    if (width === 390 || width === 1440) {
      await header.screenshot({ path: info.outputPath(`order-cash-${width}.png`), scale: "css" });
      await snapshot.screenshot({ path: info.outputPath(`fee-snapshot-closed-${width}.png`), scale: "css" });
    }
  }
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(breakdown).toBeVisible();
  await expect(snapshot.getByText("收款确认时间", { exact: true })).toBeVisible();
  await expect(snapshot.getByText("已核对线下款项", { exact: true })).toBeVisible();
  await expect(snapshot.getByText("¥10.00", { exact: true }).first()).toBeVisible();
  await snapshot.screenshot({ path: info.outputPath("fee-snapshot-open-1440.png"), scale: "css" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(breakdown).toBeHidden();
  expect(await page.evaluate(() => (window as any).fixture.calls)).toEqual([]);
});

test("requires acknowledgement of each cash amount and submits actual money", async ({
  page,
}, info) => {
  await fixture(page);
  await expect(page.locator(".order-detail-cash")).toHaveCount(0);
  await page.getByRole("button", { name: "确认线下收款", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("当前内容版本", { exact: true })).toHaveCount(0);
  const cash = dialog.getByLabel("实际收到金额（元）");
  const accept = dialog.getByRole("checkbox", {
    name: "接受差额并结算",
  });
  const submit = dialog.getByRole("button", {
    name: "已核对，确认实际收款",
    exact: true,
  });
  await cash.fill("9.80");
  await expect(dialog.getByRole("status")).toHaveText("差额：-¥0.20");
  await expect(dialog.locator(".red-text")).toHaveCSS(
    "color",
    "rgb(187, 81, 72)",
  );
  await expect(dialog).not.toContainText("不挂欠款");
  await expect(submit).toBeDisabled();
  await accept.check();
  await expect(submit).toBeEnabled();
  await cash.fill("10.50");
  await expect(dialog.getByRole("status")).toHaveText("差额：+¥0.50");
  await expect(dialog.locator(".green-text")).toHaveCSS(
    "color",
    "rgb(62, 128, 95)",
  );
  await expect(accept).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await accept.check();
  await dialog.getByLabel("收款备注（选填）").fill("顾客自愿多付，已核对");
  await dialog.screenshot({ path: info.outputPath("payment-variance.png") });
  await submit.click();
  await expect(dialog).toHaveCount(0);
  const calls = await page.evaluate(() => (window as any).fixture.calls);
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toMatchObject({
    receivedCents: 1050,
    paymentDifferenceAccepted: true,
    note: "顾客自愿多付，已核对",
  });
  const snapshot = page
    .getByRole("heading", { name: "费用快照" })
    .locator("xpath=ancestor::section[1]");
  await expect(page.locator(".page-heading .order-detail-cash")).toHaveText(/实际收款\s*¥10\.50/);
  await snapshot.getByRole("button", { name: /费用快照.*合计应付/ }).click();
  await expect(snapshot.getByText("¥10.50", { exact: true })).toBeVisible();
  await expect(snapshot.getByText("+¥0.50", { exact: true })).toBeVisible();
});

test("resets acknowledgement and optional note on reopening, keeps equal cash simple", async ({
  page,
}) => {
  await fixture(page);
  await page.getByRole("button", { name: "确认线下收款", exact: true }).click();
  let dialog = page.getByRole("dialog");
  await dialog.getByLabel("实际收到金额（元）").fill("9.80");
  await dialog.getByRole("checkbox").check();
  await dialog.getByLabel("收款备注（选填）").fill("上次未提交");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "确认线下收款", exact: true }).click();
  dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("实际收到金额（元）")).toHaveValue("");
  await expect(dialog.getByLabel("收款备注（选填）")).toHaveValue("");
  await dialog.getByLabel("实际收到金额（元）").fill("9.80");
  await expect(dialog.getByRole("checkbox")).not.toBeChecked();
  await dialog.getByLabel("实际收到金额（元）").fill("10.00");
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await dialog
    .getByRole("button", { name: "已核对，确认实际收款", exact: true })
    .click();
  expect(
    await page.evaluate(() => (window as any).fixture.calls[0].body),
  ).toMatchObject({ receivedCents: 1000, note: "" });
});

test("cash amount requests a decimal keypad and refuses invalid edits", async ({
  page,
}, info) => {
  await fixture(page);
  await page.getByRole("button", { name: "确认线下收款", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const cash = dialog.getByLabel("实际收到金额（元）");
  await expect(cash).toHaveAttribute("inputmode", "decimal");
  await cash.pressSequentially(".50");
  await expect(cash).toHaveValue("0.50");
  for (const edit of ["e", "+", "-", "A", ".", "1"]) {
    await page.keyboard.insertText(edit);
    await expect(cash).toHaveValue("0.50");
  }
  for (const pasted of ["-10.00", "1e3", "¥1.25", "1.2.5", "2.345"]) {
    await cash.fill(pasted);
    await expect(cash).toHaveValue("0.50");
  }
  await cash.fill("１０．００");
  await expect(cash).toHaveValue("10.00");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const size = await cash.evaluate((input) => {
      const panel = input.closest("[role=dialog]")!;
      const style = getComputedStyle(panel);
      const box = panel.getBoundingClientRect();
      const control = input.getBoundingClientRect();
      return {
        height: control.height,
        font: parseFloat(getComputedStyle(input).fontSize),
        inside:
          control.left >= box.left + parseFloat(style.paddingLeft) - 1 &&
          control.right <= box.right - parseFloat(style.paddingRight) + 1,
        fits: document.documentElement.scrollWidth <= innerWidth + 1,
      };
    });
    expect(size).toMatchObject({ inside: true, fits: true });
    expect(size.height).toBeGreaterThanOrEqual(44);
    if (width <= 430) expect(size.font).toBeGreaterThanOrEqual(16);
    if (width === 390 || width === 1440)
      await dialog.screenshot({
        path: info.outputPath(`cash-amount-${width}.png`),
        scale: "css",
      });
  }
  await dialog
    .getByRole("button", { name: "已核对，确认实际收款", exact: true })
    .click();
  expect(
    await page.evaluate(
      () => (window as any).fixture.calls[0]?.body.receivedCents,
    ),
  ).toBe(1000);
});

test("批次阻断时保留实收，处理后可直接复用原记录", async ({ page }, info) => {
  await fixture(page, { blockedSettlement: true });
  await page.getByRole("button", { name: "确认线下收款", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("实际收到金额（元）").fill("10.00");
  const submit = dialog.getByRole("button", { name: "已核对，确认实际收款", exact: true });
  await submit.click();

  const notice = dialog.getByText("款项已登记为待核对实收。处理上方提示后，请选择原记录完成结算，无需再次付款。");
  const receipt = dialog.getByRole("combobox", { name: /复用待核对实收/ });
  await expect(notice).toBeVisible();
  await submit.click();
  expect(await page.evaluate(() => (window as any).fixture.calls.length)).toBe(1);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await receipt.evaluate((control) => {
      const panel = control.closest("[role=dialog]")!;
      const style = getComputedStyle(panel);
      const box = panel.getBoundingClientRect();
      const input = control.getBoundingClientRect();
      return {
        pageFits: document.documentElement.scrollWidth <= innerWidth + 1,
        inside: input.left >= box.left + parseFloat(style.paddingLeft) - 1 &&
          input.right <= box.right - parseFloat(style.paddingRight) + 1,
        height: input.height,
        font: parseFloat(getComputedStyle(control).fontSize),
      };
    });
    expect(bounds, `${width}px`).toMatchObject({ inside: true, pageFits: true });
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    if (width <= 430) expect(bounds.font).toBeGreaterThanOrEqual(16);
    if (width === 390 || width === 1440)
      await dialog.screenshot({ path: info.outputPath(`cash-reuse-${width}.png`), scale: "css" });
  }
  await receipt.selectOption("original-receipt");
  await submit.click();
  await expect(dialog).toBeHidden();
  const calls = await page.evaluate(() => (window as any).fixture.calls);
  expect(calls).toHaveLength(2);
  expect(calls[1].body).toMatchObject({ receiptId: "original-receipt", receivedCents: 1000 });
});

test("reconciles a historical mismatch using its existing cash receipt", async ({
  page,
}) => {
  await fixture(page, { legacyReceipt: true });
  await page.getByRole("button", { name: "确认线下收款", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox").selectOption("receipt");
  await expect(dialog.getByLabel("实际收到金额（元）")).toHaveValue("9.80");
  await dialog.getByRole("checkbox").check();
  await dialog
    .getByRole("button", { name: "已核对，确认实际收款", exact: true })
    .click();
  expect(
    await page.evaluate(() => (window as any).fixture.calls[0].body),
  ).toMatchObject({
    receivedCents: 980,
    receiptId: "receipt",
    paymentDifferenceAccepted: true,
  });
});

test("shows a distinct confirmation for a zero receipt on a positive quote", async ({
  page,
}, info) => {
  await fixture(page);
  await page.getByRole("button", { name: "确认线下收款", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("实际收到金额（元）").fill("0");
  await expect(dialog.getByRole("status")).toHaveText("差额：-¥10.00");
  const submit = dialog.getByRole("button", { name: "已核对，确认免单" });
  await expect(submit).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "确认免单并结算" }).check();
  await submit.scrollIntoViewIfNeeded();
  await dialog.screenshot({ path: info.outputPath("manual-waiver.png") });
  await submit.click();
  await expect(dialog).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as any).fixture.calls[0].body),
  ).toMatchObject({
    receivedCents: 0,
    settlementKind: "WAIVED_MANUAL",
    paymentDifferenceAccepted: true,
  });
  await expect(page.getByText("免单已确认", { exact: true })).toBeVisible();
  await expect(page.locator(".page-heading .order-detail-cash")).toHaveText(/实际收款\s*¥0\.00/);
});

test("shows a filled priority star and asks again before reopening a timed-out order", async ({
  page,
}, info) => {
  await fixture(page, { legacyReceipt: true, timedOut: true });
  const priority = page.getByRole("button", { name: "取消优先" });
  await expect(priority).toHaveAttribute("aria-pressed", "true");
  await expect(priority.locator("svg")).toHaveCSS("fill", "rgb(232, 179, 64)");
  await priority.click();
  const unmarked = page.getByRole("button", { name: "设为优先" });
  await expect(unmarked).toHaveAttribute("aria-pressed", "false");
  await expect(unmarked.locator("svg")).toHaveCSS("fill", "none");

  const reopen = page.getByRole("button", { name: "恢复订单", exact: true });
  const dialog = page.getByRole("dialog", { name: /恢复超时订单/ });
  await reopen.click();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fixture.calls)).toEqual([]);
  await reopen.click();
  await expect(dialog.getByText(/已有待核对实收/)).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    const metrics = await dialog.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        left: bounds.left,
        right: bounds.right,
        dialogOverflow: element.scrollWidth - element.clientWidth,
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
        buttons: [...element.querySelectorAll("button")].map((button) => ({
          name: button.getAttribute("aria-label") || button.textContent,
          height: button.getBoundingClientRect().height,
        })),
      };
    });
    expect(metrics.left, `${width}px viewport`).toBeGreaterThanOrEqual(0);
    expect(metrics.right, `${width}px viewport`).toBeLessThanOrEqual(width + 1);
    expect(metrics.dialogOverflow, `${width}px viewport`).toBeLessThanOrEqual(
      1,
    );
    expect(metrics.pageOverflow, `${width}px viewport`).toBeLessThanOrEqual(1);
    for (const button of metrics.buttons) {
      expect(button.height, `${width}px ${button.name}`).toBeGreaterThanOrEqual(
        44,
      );
    }
    if (width === 390 || width === 1440)
      await dialog.screenshot({ path: info.outputPath(`reopen-${width}.png`) });
  }
  await dialog.getByRole("button", { name: "确认恢复" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fixture.calls)).toEqual([
    {
      path: "/admin/orders/order/reopen",
      body: { expectedVersion: 1, confirmed: true },
    },
  ]);
  await expect(reopen).toHaveCount(0);
  await page.getByRole("button", { name: "确认线下收款", exact: true }).click();
  await expect(page.getByRole("combobox")).toContainText("¥9.80");
});

test("finance export defaults include real cash and variance without stale order-only fields", async ({
  page,
}) => {
  await fixture(page, { exports: true });
  await page.getByLabel("导出类型").selectOption("FINANCE");
  for (const field of [
    "payableCents",
    "cashReceivedCents",
    "paymentDifferenceCents",
  ]) {
    await expect(
      page.getByRole("checkbox", { name: field, exact: true }),
    ).toBeChecked();
  }
  await page.getByLabel("导出原因").fill("核对差额收款");
  await page.getByRole("button", { name: "申请导出", exact: true }).click();
  await expect(page.getByText("状态：")).toBeVisible();
  const body = await page.evaluate(() => (window as any).fixture.calls[0].body);
  expect(body.kind).toBe("FINANCE");
  expect(body.fields).toEqual(
    expect.arrayContaining([
      "payableCents",
      "cashReceivedCents",
      "paymentDifferenceCents",
    ]),
  );
  expect(body.fields).not.toContain("pickupCode");
  expect(body.fields).not.toContain("status");
});
