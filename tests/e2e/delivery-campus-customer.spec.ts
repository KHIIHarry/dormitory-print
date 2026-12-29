import { PDFDocument } from "pdf-lib";
import { openFilePicker, requireDirectFilePicker } from "./native-file-picker";
import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";

async function installCheckout(page: Page, options: { pickupOnly?: boolean; revisePickup?: boolean; revision?: "cutoff" | "closed" } = {}) {
  const transformed = await (
    await page.request.get("/src/customer/review.tsx")
  ).text();
  const reactUrl = transformed.match(/from "([^"]*\/react\.js\?[^"]*)"/)![1];
  await page.route("**/src/lib/store.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      // A Vite timestamp can cause the same store to be imported under two URLs.
      // Keep one fixture and one draft, including when a page is lazy loaded.
      body: new URL(route.request().url()).searchParams.has("t")
        ? 'export * from "/src/lib/store.tsx";'
        : `
    import React from '${reactUrl}'; const {useSyncExternalStore}=React;
    import {createDemo} from '/src/lib/demo.ts';
    const data=createDemo();
    const pickup={locationId:'building-1',address:'知行苑一栋一楼大厅靠近楼梯的资料架',hours:'每天 10:00–21:00',photoUrl:'/fixture-photo.svg',photoAssetId:'photo-1'};
    if (${!!options.pickupOnly}) data.config.fulfillment={acceptingOrders:true,deliveryEnabled:false,pickupEnabled:true,pickupAvailable:true,pickup};
    data.config.unpaidTimeoutMinutes=30;
    data.orders[0]={...data.orders[0],locationId:'missing-building',locationSnapshot:{name:'旧楼快照',campusId:'campus-east'},allowedActions:['ORDER_CHANGE_LOCATION_PRE_DELIVERY']};
    data.slots=[
      {id:'east-slot',campusId:'campus-east',name:'东校区时段',date:'2099-01-01',weekday:'周四',start:'12:00',end:'13:00',cutoffAt:'2098-12-31T14:00:00Z',enabled:true,selectable:true,capacity:10},
      {id:'west-slot',campusId:'campus-west',name:'西校区时段',date:'2099-01-01',weekday:'周四',start:'12:00',end:'13:00',enabled:true,selectable:true,capacity:10},
      {id:'legacy',name:'未归属时段',date:'2099-01-01',weekday:'周四',start:'12:00',end:'13:00',enabled:true,selectable:true,capacity:10}]; const file=data.orders.flatMap(o=>o.files).find(f=>f.kind==='DOCUMENT');
    const editingOrderId=${!!options.revisePickup || !!options.revision} ? data.orders[0].id : null;
    if (${!!options.revision}) {
      data.orders[0]={...data.orders[0],status:'PENDING_CONFIRMATION',fulfillmentMethod:'DELIVERY',
        locationId:'building-1',slotId:'east-slot',closeAt:new Date(Date.now()+900000).toISOString()};
      const current={...data.slots[0],cutoffAt:new Date(Date.now()-60000).toISOString(),endsAt:new Date(Date.now()+3600000).toISOString()};
      window.revisionSlot=${options.revision === "cutoff"} ? current : null;
      data.slots=[];
      data.config.serviceEnabled=false;
      data.config.serviceState='NO_SLOTS';
      data.config.fulfillment={acceptingOrders:false,deliveryEnabled:false,pickupEnabled:false};
    } else if (editingOrderId) {
      data.orders[0]={...data.orders[0],status:'PENDING_CONFIRMATION',fulfillmentMethod:'PICKUP',pickupSnapshot:{...pickup,address:'原订单自取地点'},locationId:null,slotId:null};
      data.config.fulfillment={acceptingOrders:true,deliveryEnabled:true,pickupEnabled:false,pickupAvailable:false,pickup:{...pickup,address:'现行自取地址'}};
    }
    const listeners=new Set();
    let store={data,draft:[file],editingOrderId,checkoutMemory:{},savedAccessLinks:{},resources:{config:{hasData:true,loading:false,error:''},slots:{hasData:true},buildings:{hasData:true},orders:{hasData:true}},pendingActions:{},actionIssues:{},loading:false,refreshing:false,refreshError:'',error:'',authReady:true,role:null};
    const apply=(value,previous)=>typeof value==='function'?value(previous):value;
    Object.assign(store,{toast:()=>{},updateOrder:async()=>{window.reviewFixture.updated=true;return true},clearActionIssues:()=>{},refresh:async()=>{},setDraft:()=>{},setEditingOrderId:()=>{},setSavedAccessLinks:v=>{store.savedAccessLinks=apply(v,store.savedAccessLinks)},setData:v=>{store.data=apply(v,store.data)},setCheckoutMemory:v=>{store.checkoutMemory=apply(v,store.checkoutMemory)}});
    window.reviewFixture={get store(){return store},calls:[],quotes:[],removeBuilding(id){store={...store,data:{...store.data,buildings:store.data.buildings.filter(b=>b.id!==id)}};listeners.forEach(f=>f())}, setBuildingCatalogReady(ready){store={...store,resources:{...store.resources,buildings:{hasData:ready}}};listeners.forEach(f=>f())},setReady(ready){store={...store,resources:{config:{hasData:ready,loading:!ready,error:''}}};listeners.forEach(f=>f())}};
    window.reviewFixture.openNewSlot=()=>{
      const slot={id:'later',campusId:'campus-east',name:'晚间配送',date:'2099-01-01',start:'18:00',end:'19:00',enabled:true,selectable:true};
      store={...store,data:{...store.data,slots:[slot],config:{...store.data.config,serviceState:'OPEN',serviceEnabled:true,fulfillment:{acceptingOrders:true,deliveryEnabled:true}}}};
      listeners.forEach(f=>f());
    };
    window.reviewFixture.updateSlotWindow=(id,start,end)=>{
      store={...store,data:{...store.data,slots:store.data.slots.map(slot=>slot.id===id?{...slot,start,end}:slot)}};
      listeners.forEach(f=>f());
    };
    window.reviewFixture.enablePickup=()=>{
      const campuses=store.data.campuses.map(campus=>campus.id==='campus-east'?{...campus,mapUrl:'/fixture-map.svg'}:campus);
      store={...store,data:{...store.data,campuses,config:{...store.data.config,fulfillment:{acceptingOrders:true,deliveryEnabled:true,pickupEnabled:true,pickupAvailable:true,pickup}}}};
      listeners.forEach(f=>f());
    };
    window.reviewFixture.markPickupStatus=(status)=>{
      store={...store,data:{...store.data,orders:store.data.orders.map(order=>order.id==='pickup-order'?{...order,status}:order)}};
      listeners.forEach(f=>f());
    };
    export const DEMO=false,ADMIN='/manage'; export const Provider=({children})=>children;
    export const useStore=()=>useSyncExternalStore(fn=>{listeners.add(fn);return()=>listeners.delete(fn)},()=>store);
  `,
    }),
  );
  await page.route("**/src/growth/identity.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
    const identity={generation:0,customer:{authKind:'ANONYMOUS',capabilities:[]},staff:null,orderAccess:null,staffReady:true,customerReady:true};
    export const IdentityProvider=({children})=>children; export const useIdentity=()=>identity;
  `,
    }),
  );
  await page.route("**/src/growth/client.ts*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
    import {buildQuote} from '/src/growth/pricing.ts'; import {demoPriceLines} from '/src/customer/checkout.ts';
    export const getIdentityGeneration=()=>0,advanceIdentity=()=>0;
    export const useGrowthResource=(path)=>({data:path?.endsWith("/revision-slot")?window.revisionSlot:null,loading:false,error:'',reload:async()=>{},refreshing:false,hasData:false});
    let method='DELIVERY';
    export async function growthRequest(path,options={}){
      const fixture=window.reviewFixture;fixture.calls.push(path);
      const file=fixture.store.draft[0],config=fixture.store.data.config;
      if (path==='/preparations' || path.endsWith('/requote')) {
        fixture.quotes.push({path,method:options.body?.fulfillmentMethod});
        fixture.latestPreparation=options.body;
        method=options.body?.fulfillmentMethod || 'DELIVERY';
      }
      const quote={...buildQuote(demoPriceLines([file],config),config.volumeDiscounts||{enabled:false,id:'volume',version:1,tiers:[]},[],{selectionMode:'AUTO'},null,undefined,method==='PICKUP'?0:300),fulfillmentMethod:method};
      if(path.endsWith('/revisions')){
        fixture.posted=options.body;
        return {order:{...fixture.store.data.orders[0],quote,totalCents:quote.totalCents}};
      }
      if(path==='/orders'){
        fixture.posted=options.body;
        return {order:{...fixture.store.data.orders[0],id:'pickup-order',status:'PENDING_CONFIRMATION',locationId:null,slotId:null,fulfillmentMethod:method,pickupSnapshot:config.fulfillment.pickup,quote,totalCents:quote.totalCents,accessKind:'GUEST_OWNER',proof:{photoUrl:'/fixture-photo.svg'}},accessToken:'g'.repeat(64)};
      }
      if(path.endsWith('/guest-access')) return {status:'ACTIVE',version:1,serverNow:new Date().toISOString(),expiresAt:new Date(Date.now()+3600000).toISOString()};
      return {id:'prep-config',version:1,status:'READY',quote,artifacts:[{id:'pdf-config',fileId:file.id,segmentId:'s',sha256:'a'.repeat(64),url:'/fixture.pdf',pages:1,sheets:1,blankBacks:0,range:'1',copies:1,color:'BW',sides:'SINGLE',flip:'NONE'}]};
    }
  `,
    }),
  );
  page.on("pageerror", (error) =>
    console.log("HARNESS PAGE ERROR", error.message),
  );
  const pdf = await PDFDocument.create();
  pdf.addPage([595.28, 841.89]);
  const pdfBytes = Buffer.from(await pdf.save());
  await page.route("**/fixture.pdf", (route) =>
    route.fulfill({ contentType: "application/pdf", body: pdfBytes }),
  );
  await page.route("**/fixture-photo.svg", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 160"><rect width="320" height="160" fill="#EDD6C8"/></svg>',
  }));
  await page.route("**/fixture-map.svg", (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 320"><rect width="640" height="320" fill="#eceee7"/><path d="M0 128h640M245 0v320M500 0v320" stroke="#fff" stroke-width="24"/><path d="M42 48h100v52H42zm115 0h104v52H157zm203 139h96v55h-96z" fill="#dad5ca"/></svg>',
  }));
  await page.route("**/api/v1/orders/*/after-sales", (route) => route.fulfill({ json: { items: [] } }));
}

async function checkPickupLayout(page: Page, info: TestInfo, screenshots: Record<string, Locator>) {
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => scrollX === 0 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    if (width === 390 || width === 1440) {
      for (const [name, part] of Object.entries(screenshots)) {
        await part.evaluate((element) => element.scrollIntoView({ block: "center" }));
        await part.screenshot({ path: info.outputPath(`${name}-${width}.png`), scale: "css" });
      }
    }
  }
}

test("switching campuses replaces the available slots and keeps checkout progress", async ({ page }, info) => {
  await installCheckout(page);
  await page.goto("/u/review");
  await expect(page.getByLabel("微信昵称 *", { exact: true })).toBeVisible();
  const fees = page.locator(".checkout-summary");
  await expect(fees.getByText(/有效期至/)).toBeVisible();
  await expect(fees.getByText(/报价版本|价格版本|后台配置/)).toHaveCount(0);
  await expect(fees.getByText("合计应付")).toBeVisible();
  await expect(fees.getByText(/照片与装订不计入满量折扣|订单提交后锁定报价/)).toHaveCount(0);
  await expect(fees.getByRole("checkbox", { name: /我确认本次应付/ })).toBeVisible();
  await expect(fees.locator(".notice")).toHaveCount(0);
  await page.getByLabel("微信昵称 *", { exact: true }).fill("保留的昵称");
  await page.getByRole("button", { name: /东校区/ }).first().click();
  const east = page.getByRole("button", { name: /东校区时段/ });
  await expect(east).toContainText("12:00 – 13:00");
  await east.click();
  await page.evaluate(() =>
    (window as any).reviewFixture.updateSlotWindow("east-slot", "09:30", "09:45"),
  );
  await expect(east).toContainText("09:30 – 09:45");
  await expect(east).toContainText(/截单.*22:00/);
  await expect(east).toHaveClass(/selected/);
  const slotPanel = page.locator("section").filter({
    has: page.getByRole("heading", { name: "选择预约配送时段" }),
  });
  const slotHint = slotPanel.getByText("确认收款后才会保留配送名额。");
  const deadlineHint = slotPanel.getByText(
    "提交后 30 分钟内未确认收款，订单将自动关闭。",
    { exact: true },
  );
  await expect(deadlineHint).toBeVisible();
  const typography = (hint: typeof slotHint) =>
    hint.evaluate((element) => {
      const { color, fontSize, fontWeight, lineHeight } = getComputedStyle(element);
      return { color, fontSize, fontWeight, lineHeight };
    });
  const contactPanel = page.locator("section").filter({
    has: page.getByRole("heading", { name: "联系方式", exact: true }),
  });
  const contactFields = [
    { control: contactPanel.getByLabel("微信昵称 *", { exact: true }), guide: "便于管理员核对付款" },
    { control: contactPanel.getByLabel("手机号码 *", { exact: true }), guide: "配送时用于联系" },
    {
      control: contactPanel.getByLabel("订单备注（选填）", { exact: true }),
      guide: "例如：请把两份资料分开整理。打印参数可在上一步修改。",
    },
  ];
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const { control, guide } of contactFields) {
      const layout = await control.evaluate((element: HTMLInputElement | HTMLTextAreaElement) => {
        const style = getComputedStyle(element);
        const context = document.createElement("canvas").getContext("2d")!;
        context.font = `${style.fontSize} ${style.fontFamily}`;
        const input = element.getBoundingClientRect();
        const panel = element.closest(".panel")!;
        const bounds = panel.getBoundingClientRect();
        const padding = getComputedStyle(panel);
        return {
          inputHeight: input.height, fontSize: parseFloat(style.fontSize),
          placeholderWidth: context.measureText(element.placeholder).width,
          textSpace: element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
          insidePanel: input.left >= bounds.left + parseFloat(padding.paddingLeft) - 1 &&
            input.right <= bounds.right - parseFloat(padding.paddingRight) + 1,
        };
      });
      expect(layout.textSpace, `space for contact text at ${width}px`).toBeGreaterThanOrEqual(layout.placeholderWidth);
      expect(layout.inputHeight).toBeGreaterThanOrEqual(44);
      expect(layout.insidePanel).toBe(true);
      if (width < 768) expect(layout.fontSize).toBeGreaterThanOrEqual(16);
      await expect(control).toHaveAccessibleDescription(guide);
      const hint = contactPanel.getByText(guide, { exact: true });
      await expect(hint).toBeVisible();
      expect(await hint.evaluate((element) => {
        const text = document.createRange();
        text.selectNodeContents(element);
        const bounds = element.getBoundingClientRect();
        return Array.from(text.getClientRects()).every((line) =>
          line.left >= bounds.left - 1 && line.right <= bounds.right + 1 &&
          line.bottom <= bounds.bottom + 1);
      })).toBe(true);
      const hintStyle = await typography(hint);
      expect(parseFloat(hintStyle.fontSize)).toBe(12);
      expect(parseFloat(hintStyle.lineHeight)).toBeGreaterThanOrEqual(18);
    }
    await expect(east).toBeVisible();
    expect(await typography(deadlineHint)).toEqual(await typography(slotHint));
    const [slotBounds, deadlineBounds] = await Promise.all([
      slotHint.boundingBox(),
      deadlineHint.boundingBox(),
    ]);
    expect(deadlineBounds?.x).toBe(slotBounds?.x);
    expect(deadlineBounds?.width).toBe(slotBounds?.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await fees.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await fees.screenshot({ path: info.outputPath(`checkout-fees-${width}.png`), scale: "css" });
    if (width === 390 || width === 1440) {
      await contactPanel.screenshot({
        path: info.outputPath(`checkout-contact-${width}.png`), scale: "css",
      });
      await slotPanel.screenshot({
        path: info.outputPath(`checkout-slot-hints-${width}.png`),
      });
      await east.screenshot({ path: info.outputPath(`checkout-window-${width}.png`) });
    }
  }
  await expect(page.getByRole("button", { name: /西校区时段/ })).toHaveCount(0);
  const firstBuilding = page.locator(".building-choices button").first();
  await firstBuilding.click();
  await expect(firstBuilding).toHaveClass(/selected/);
  const selectedBuilding = await page.evaluate(() => (Object.values((window as any).reviewFixture.store.checkoutMemory)[0] as any).building);
  await page.evaluate(() => (window as any).reviewFixture.setBuildingCatalogReady(false));
  await page.evaluate((id) => (window as any).reviewFixture.removeBuilding(id), selectedBuilding);
  await expect.poll(() => page.evaluate(() => (Object.values((window as any).reviewFixture.store.checkoutMemory)[0] as any).building)).toBe(selectedBuilding);
  await page.evaluate(() => (window as any).reviewFixture.setBuildingCatalogReady(true));
  await expect.poll(() => page.evaluate(() => (Object.values((window as any).reviewFixture.store.checkoutMemory)[0] as any).building)).toBe("");
  await page.getByRole("button", { name: /东校区时段/ }).click();
  await page.getByRole("button", { name: /西校区/ }).first().click();
  await expect(page.getByRole("button", { name: /东校区时段/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /西校区时段/ })).toBeVisible();
  await expect(page.getByLabel("微信昵称 *", { exact: true })).toHaveValue("保留的昵称");
  await expect(page.locator(".slot-choices button.selected")).toHaveCount(0);
  await page.goto("/u/orders/order-1");
  await expect(page.getByText("旧楼快照")).toBeVisible();
  await page.getByRole("button", { name: "修改楼栋" }).click();
  const locationSelect = page.getByLabel("选择同校区的新楼栋");
  await expect(locationSelect.locator("option")).not.toHaveCount(1);
  await locationSelect.selectOption("building-1");
  await expect(page.getByRole("button", { name: "保存楼栋" })).toBeEnabled();
  await page.evaluate(() => (window as any).reviewFixture.removeBuilding("building-1"));
  await expect(locationSelect).toHaveValue("");
  await expect(page.getByRole("button", { name: "保存楼栋" })).toBeDisabled();
});

test("guest switches to pickup without resetting PDF approval and sees pickup progress", async ({ page }, info) => {
  await installCheckout(page);
  await page.goto("/u/review");
  await page.getByLabel("微信昵称 *", { exact: true }).fill("保留的昵称");
  const fees = page.locator(".checkout-summary");
  await expect(fees.getByText("校园配送 · 1次")).toBeVisible();
  await page.evaluate(() => (window as any).reviewFixture.enablePickup());
  const pickup = page.getByRole("button", { name: /^自取/ });
  await expect(pickup).toBeVisible();
  const ack = page.getByRole("checkbox", { name: "我已检查这份最终 PDF，确认打印设置" });
  await ack.click();
  await page.getByRole("button", { name: "我已确认最终打印格式" }).click();
  const amount = fees.getByRole("checkbox", { name: /我确认本次应付/ });
  await amount.check();
  const initialQuoteRequests = await page.evaluate(() => (window as any).reviewFixture.quotes.length);
  await pickup.click();
  await expect(fees.getByText("到点自取", { exact: true })).toBeVisible();
  await expect(fees.getByText("免费", { exact: true })).toBeVisible();
  await expect(amount).not.toBeChecked();
  await expect(ack).toBeChecked();
  expect(await page.evaluate((initial) => (window as any).reviewFixture.quotes.slice(initial), initialQuoteRequests)).toEqual([
    { path: "/preparations/prep-config/requote", method: "PICKUP" },
  ]);
  await expect(page.getByRole("heading", { name: "选择预约配送时段" })).toHaveCount(0);
  await expect(page.getByText("知行苑一栋一楼大厅靠近楼梯的资料架")).toBeVisible();
  await expect(page.getByText("每天 10:00–21:00")).toBeVisible();
  await expect(page.getByRole("img", { name: "自取地点现场照片" })).toBeVisible();
  await expect(page.getByRole("img", { name: "校园地图底图" })).toBeVisible();
  await expect(page.locator(".pickup-location .map-hotspot")).toHaveCount(1);
  await expect(page.locator(".pickup-location button.map-hotspot")).toHaveCount(0);
  await page.getByLabel("手机号码 *", { exact: true }).fill("13800138000");
  const pickupPanel = page.locator("section").filter({ has: page.getByRole("heading", { name: "领取方式" }) });
  const locationPanel = page.locator("section").filter({ has: page.getByRole("heading", { name: "自取地点" }) });
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await pickupPanel.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return [...element.querySelectorAll("button")].every((button) => {
        const control = button.getBoundingClientRect();
        return control.width >= 44 && control.height >= 44 &&
          control.left >= bounds.left + parseFloat(style.paddingLeft) - 1 &&
          control.right <= bounds.right - parseFloat(style.paddingRight) + 1;
      });
    })).toBe(true);
    expect(await page.evaluate(() => scrollX === 0 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    if (width === 390 || width === 1440) {
      await pickupPanel.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await pickupPanel.screenshot({ path: info.outputPath(`checkout-pickup-choice-${width}.png`), scale: "css" });
      await locationPanel.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await locationPanel.screenshot({ path: info.outputPath(`checkout-pickup-location-${width}.png`), scale: "css" });
    }
  }
  await amount.check();
  await page.getByRole("button", { name: "确认并提交订单" }).click();
  const posted = await page.evaluate(() => (window as any).reviewFixture.posted);
  expect(posted).toMatchObject({ fulfillmentMethod: "PICKUP", contact: { wechatNickname: "保留的昵称" } });
  expect(posted).not.toHaveProperty("locationId");
  expect(posted).not.toHaveProperty("slotId");
  await expect(page.getByRole("heading", { name: "订单提交成功！" })).toBeVisible();
  await expect(page.getByRole("button", { name: "复制联系文案" })).toBeVisible();
  await expect(page.getByRole("button", { name: /复制专属链接|订单二维码|保存或分享/ })).toHaveCount(0);
  const instruction = "到达自取点后，请自行核对资料袋上的提取码，确认无误后取走。";
  await expect(page.getByText(instruction, { exact: true })).toBeVisible();
  await expect(page.getByText("请在订单显示「待自取」后前往。", { exact: true })).toBeVisible();
  await checkPickupLayout(page, info, { "success-pickup-location": page.locator(".pickup-location") });
  await page.getByRole("link", { name: "查看订单详情" }).click();
  await page.evaluate(() => (window as any).reviewFixture.markPickupStatus("READY_FOR_PICKUP"));
  await expect(page.getByRole("heading", { name: "资料已装袋，可以自取" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "交付凭证" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "配送时段" })).toHaveCount(0);
  await checkPickupLayout(page, info, { "detail-pickup-status": page.locator(".detail-status") });
  await page.evaluate(() => (window as any).reviewFixture.markPickupStatus("PICKED_UP"));
  await expect(page.getByRole("heading", { name: "资料已领取" })).toBeVisible();
  await page.getByRole("link", { name: "返回我的订单" }).click();
  await page.getByRole("button", { name: "已领取", exact: true }).click();
  await expect(page).toHaveURL(/status=PICKED_UP/);
  const orderCard = page.locator(".customer-order-card");
  await expect(orderCard).toHaveCount(1);
  await expect(orderCard).toContainText("自取");
  await checkPickupLayout(page, info, { "list-pickup-order": orderCard });
});

test("pickup-only checkout starts with a pickup quote and no delivery fields", async ({ page }) => {
  await installCheckout(page, { pickupOnly: true });
  await page.goto("/u/review");
  await expect(page.locator(".checkout-summary").getByText("到点自取", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "自取地点" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "选择预约配送时段" })).toHaveCount(0);
  await expect(page.locator(".pickup-location .campus-map")).toHaveCount(0);
  const quoteRequests = await page.evaluate(() => (window as any).reviewFixture.quotes);
  expect(quoteRequests).toContainEqual(
    { path: "/preparations", method: "PICKUP" },
  );
  expect(quoteRequests.every((request: { method: string }) => request.method === "PICKUP")).toBe(true);
});

test("a pickup revision retains the original method and address after pickup closes", async ({ page }) => {
  await installCheckout(page, { revisePickup: true });
  await page.goto("/u/review");
  await expect(page.locator(".checkout-summary").getByText("到点自取", { exact: true })).toBeVisible();
  await expect(page.getByText("原订单自取地点", { exact: true })).toBeVisible();
  await expect(page.getByText("现行自取地址", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^配送/ })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).reviewFixture.latestPreparation)).toMatchObject({
    fulfillmentMethod: "PICKUP",
    replacesOrderId: "order-1",
  });
});

for (const revision of ["cutoff", "closed"] as const) {
  test(`未付款改文件时核验原配送时段 ${revision}`, async ({ page }, info) => {
    await installCheckout(page, { revision });
    await page.goto("/u/review");
    const panel = page.locator("section").filter({ has: page.getByRole("heading", { name: "选择预约配送时段" }) });
    const submit = page.getByRole("button", { name: "确认并保存修改" });
    const retained = panel.getByRole("button", { name: /东校区时段/ });
    if (revision === "cutoff") {
      await expect(retained).toHaveClass(/selected/);
      await expect(retained).toContainText("原申请时段");
      await expect(panel).not.toContainText("暂无可预约");
    } else {
      await expect(retained).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "刷新时段" })).toBeVisible();
      await expect(panel.getByRole("link", { name: "返回原订单" })).toHaveAttribute("href", "/u/orders/order-1");
    }
    await expect(panel).not.toContainText("请重新选择");
    await expect(panel).not.toContainText("提交后 30 分钟");
    await page.getByRole("checkbox", { name: "我已检查这份最终 PDF，确认打印设置" }).click();
    await page.getByRole("button", { name: "我已确认最终打印格式" }).click();
    await page.getByRole("checkbox", { name: /我确认本次应付/ }).check();
    for (const width of [320, 375, 390, 430, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => scrollX === 0 && document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      expect(await panel.evaluate((element) => {
        const box = element.getBoundingClientRect(), style = getComputedStyle(element);
        return [...element.querySelectorAll("button,a")].every((control) => {
          const rect = control.getBoundingClientRect();
          return rect.height >= 44 && rect.left >= box.left + parseFloat(style.paddingLeft) - 1 &&
            rect.right <= box.right - parseFloat(style.paddingRight) + 1;
        });
      })).toBe(true);
      await panel.screenshot({path:info.outputPath(`revision-${revision}-${width}.png`),scale:"css"});
    }
    if (revision === "closed") {
      await expect(submit).toBeDisabled();
      await page.evaluate(() => (window as any).reviewFixture.openNewSlot());
      const later = panel.getByRole("button", { name: /晚间配送/ });
      await expect(later).toHaveAttribute("aria-pressed", "false");
      await later.click();
    }
    await submit.click();
    await expect.poll(() => page.evaluate(() => (window as any).reviewFixture.posted)).toMatchObject({
      slotId: revision === "cutoff" ? "east-slot" : "later", locationId: "building-1", expectedVersion: 1,
    });
    expect(await page.evaluate(() => (window as any).reviewFixture.calls)).toContain("/orders/order-1/revisions");
  });
}

test("最后一个时段截单后原订单仍可选择替换文件", async ({ page }) => {
  await installCheckout(page, { revision: "cutoff" });
  await requireDirectFilePicker(page);
  await page.route("**/api/v1/customer/session", (route) => route.fulfill({ json: { data: {} } }));
  await page.route("**/api/v1/upload-sessions**", (route) => {
    const path = route.request().url();
    const data = path.endsWith("/complete")
      ? { assetId: "replacement", status: "READY", pages: 1 }
      : { id: "upload-1", status: "UPLOADING", receivedBytes: 0, chunkSize: 65536,
          nextOffset: path.includes("/chunks") ? 65536 : 0 };
    return route.fulfill({ json: { data } });
  });
  await page.goto("/u/new?revise=order-1");
  const picker = page.locator('input[type="file"]').first();
  await expect(picker).toBeEnabled();
  const chooser = await openFilePicker(page, picker);
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const request = page.waitForRequest("**/api/v1/upload-sessions", { timeout: 6000 });
  await chooser.setFiles({ name: "changed.pdf", mimeType: "application/pdf", buffer: Buffer.from(await pdf.save()) });
  expect((await request).postDataJSON()).toMatchObject({ revisionOrderId: "order-1", name: "changed.pdf" });
});
