import { expect, test } from "@playwright/test";
import { openFilePicker, requireDirectFilePicker } from "./native-file-picker";

async function fixture(
  page: import("@playwright/test").Page,
  view:
    | "slots"
    | "batches"
    | "proposals"
    | "paid"
    | "paid-late"
    | "order-slot-lists"
    | "detail"
    | "packing"
    | "packing-select"
    | "binding",
) {
  if (view === "slots")
    await page.clock.install({ time: new Date("2030-11-01T04:00:00Z") });
  page.on("pageerror", (error) => console.log("FIXTURE ERROR", error.message));
  const main = await (await page.request.get("/src/main.tsx")).text();
  const reactUrl = main.match(/from "([^\"]*\/react\.js\?[^\"]*)"/)![1];
  const logistics = await (
    await page.request.get("/src/admin/logistics.tsx")
  ).text();
  const routerUrl = logistics.match(
    /from "([^"]*\/react-router-dom\.js\?[^"]*)"/,
  )![1];
  const domUrl = main.match(
    /from "([^\"]*\/react-dom_client\.js\?[^\"]*)"/,
  )![1];
  const queryUrl = main.match(
    /from "([^\"]*\/@tanstack_react-query\.js\?[^\"]*)"/,
  )![1];
  await page.route("**/src/lib/store.tsx*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
    import React from '${reactUrl}';
    export const ADMIN='/admin', DEMO=false;
    export function useStore(){const [,setTick]=React.useState(0);React.useEffect(()=>{window.fixture.refresh=()=>setTick(v=>v+1)},[]);return {data:window.fixture.data, pendingActions:{}, refresh:async()=>{}, toast:(message)=>window.fixture.toast=message, act:async(path,body,_update,_method,_success,onError)=>{window.fixture.calls.push({path,body});if(window.fixture.saveError){onError(new Error(window.fixture.saveError),window.fixture.saveError);return false}return true}}}
  `,
    }),
  );
  await page.route("**/src/growth/client.ts*", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `
    export const getIdentityGeneration=()=>0,advanceIdentity=()=>0;
    export const useGrowthResource=()=>({data:null,loading:false,hasData:false,reload:async()=>{}});
    export async function growthRequest(path,options={}) {
      if(path==='/admin/campuses') return {items:window.fixture.campuses};
      if(path==='/admin/slots') return {items:window.fixture.slots};
      if(path.includes('/seal/preview')) return {slot:{version:1},impact:{pendingApplications:0,batchCount:0},blockers:[]};
      if(path.endsWith('/slot-change')) {
        window.fixture.calls.push({path,body:options.body});
        if (window.fixture.changeError) throw new Error(window.fixture.changeError);
        const order = window.fixture.orders[0];
        return {...order, version: order.version + 1, requestedSlotId: options.body.slotId};
      }
      if (window.fixture.packingTasks) {
        if (path === '/admin/packing-tasks') return {tasks:window.fixture.packingTasks};
        if (path === '/admin/orders/ready-order') return {id:'ready-order',version:7};
        if (path.endsWith('/pack')) {
          window.fixture.calls.push({path,body:options.body});
          return {};
        }
      }
      if(window.fixture.orderDetails && path.startsWith('/admin/orders/')) {
        const id=path.split('/').at(-1);
        window.fixture.orderReads.push(id);
        return window.fixture.orderDetails[id];
      }
      if(path.startsWith('/admin/orders?batch=') && window.fixture.batchMemberPages) {
        const cursor=new URL(path, location.origin).searchParams.get('cursor');
        window.fixture.calls.push({path});
        return window.fixture.batchMemberPages[cursor || 'first'];
      }
      if(path.includes('/admin/orders')) return {items:window.fixture.orders || []};
      if(path==='/admin/couriers') return {items:[{id:'c1',name:'配送员甲',role:'COURIER',enabled:true,status:'ACTIVE'}]};
      if(path==='/admin/binding-tasks') return {tasks:[
        {id:'internal-binding-complete',orderId:'o1',pickupCode:'FIN01',fileId:'finished-file',fileName:'已完成装订.pdf',bindingType:'CORNER',status:'COMPLETED',printStatus:'COMPLETED'},
        {id:'internal-binding-id',orderId:'o1',pickupCode:'HV7KR',fileId:'file-1',fileName:'实验报告（终稿）.docx',bindingType:'CORNER',status:'READY',printStatus:'COMPLETED'},
        {id:'internal-binding-long',orderId:'older-order',pickupCode:'HV8KR',fileId:'file-2',fileName:'verylong'.repeat(25)+'.pdf',bindingType:'SIDE',status:'WAITING_PRINT',printStatus:'ATTEMPTED'},
        {id:'internal-binding-unnamed',orderId:'older-order',pickupCode:'HV8KR',fileId:'file-3',fileName:'',bindingType:'CORNER',status:'WAITING_PRINT',printStatus:'PENDING'}
      ]};
      if(path==='/admin/packing-tasks') return {tasks:[{id:'internal-packing-id',orderId:'o1',pickupCode:'T8DUW',status:'PACKED',checklistVersion:2,checklist:{blockers:[],items:[{fileId:'internal-file-id',name:'实验报告（终稿）.docx',printStatus:'COMPLETED',bindingStatus:'NOT_REQUIRED'},{fileId:'long-file',name:'verylong'.repeat(23)+'.pdf',printStatus:'COMPLETED',bindingStatus:'NOT_REQUIRED'},{fileId:'missing-file-name',name:'',printStatus:'COMPLETED',bindingStatus:'NOT_REQUIRED'}]}},
        {id:'packing-ready',orderId:'o2',pickupCode:'NEXT1',status:'READY',checklistVersion:1,checklist:{blockers:[],items:[]}}]};
      return {};
    }
  `,
    }),
  );
  await page.route("**/api/v1/admin/batch-operations/preview", (route) =>
    route.fulfill({ json: { data: { planId: "plan", blockers: [] } } }),
  );
  await page.route("**/campus-admin-fixture", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>
    <script type="module">
      import React from '${reactUrl}'; import ReactDOM from '${domUrl}'; import {BrowserRouter,MemoryRouter,Routes,Route} from '${routerUrl}'; import { QueryClient, QueryClientProvider } from '${queryUrl}';
      import {Slots,Batches,SlotProposals,PaidArrangementProposals,BatchDetail} from '/src/admin/logistics.tsx'; import {BindingCenter,PackingCenter} from '/src/admin/production.tsx'; import '/src/styles.css';
      const campuses=[{id:'east',name:'东校区',selectionEnabled:true},{id:'west',name:'西校区',selectionEnabled:true}];
      const slots=[{id:'e1',campusId:'east',campusName:'东校区',name:'东时段',date:'2030-11-01',start:'12:00',end:'13:00',enabled:true,capacity:30,version:1},{id:'w1',campusId:'west',campusName:'西校区',name:'西时段',date:'2030-11-01',start:'12:00',end:'13:00',enabled:true,capacity:30,version:1}];
      window.fixture={calls:[],campuses,slots,orders:[{id:'order',pickupCode:'P1',locationId:'building',status:'PENDING_CONFIRMATION',version:1}],data:{campuses:[],slots,buildings:[],orders:[],staff:[],batches:[{id:'legacy',name:'旧空批次',campusId:'old',campusName:'停用校区',status:'PLANNED',date:'2030-11-01',time:'12:00',orderIds:[],version:1}]}};
      const documentFile=(id,pages,finalArtifacts)=>({id,kind:'DOCUMENT',pages,finalArtifacts});
      const counted=(id)=>documentFile(id,9,[{pages:8,sheets:4},{pages:6,sheets:6}]);
      if ('${view}' === 'binding') {
        window.fixture.data.orders=[{id:'o1',files:[counted('file-1'),documentFile('finished-file',3,[{pages:3,sheets:3}])]}];
        window.fixture.orderReads=[];
        window.fixture.orderDetails={'older-order':{id:'older-order',files:[documentFile('file-2',12,[{pages:8,sheets:4}]),documentFile('file-3',0,[])]}};
      }
      if ('${view}' === 'packing') window.fixture.data.orders=[{id:'o1',files:[counted('internal-file-id'),documentFile('long-file',14,[{pages:14,sheets:7}]),{id:'missing-file-name',kind:'PHOTO',pages:1,finalArtifacts:[{pages:2,sheets:2}]}]}];
      if ('${view}' === 'packing-select') {
        const completed=(id,name)=>({fileId:id,name,kind:'DOCUMENT',printStatus:'COMPLETED',bindingStatus:'NOT_REQUIRED',openAttemptIds:[],complete:true});
        const items=[completed('checked-1','已打印无需装订.pdf'),
          {...completed('waiting-bind','待装订.docx'),bindingStatus:'READY',complete:false},
          {...completed('open-attempt','待核实结果.pdf'),openAttemptIds:['attempt']},
          {...completed('waiting-print','待打印.xlsx'),printStatus:'PENDING',complete:false}];
        const makeTask=(id,pickupCode,status,items,blockers)=>({id,orderId:id,pickupCode,status,checklistVersion:2,checklist:{items,blockers}});
        window.fixture.packingTasks=[
          makeTask('mixed-order','MIX01','BLOCKED',items,[{code:'BINDING_INCOMPLETE',fileId:'waiting-bind',message:'文件尚未完成装订'}]),
          makeTask('ready-order','OK001','READY',[completed('ready-1','核对文件 A.pdf'),completed('ready-2','核对文件 B.pdf')],[]),
          makeTask('waiting-order','WAIT1','BLOCKED',[items[3]],[{code:'PRINT_INCOMPLETE',fileId:'waiting-print',message:'文件尚未完成打印'}]),
        ];
        window.fixture.data.orders=window.fixture.packingTasks.map(task=>({id:task.id,files:task.checklist.items.map(item=>documentFile(item.fileId,2,[{pages:2,sheets:2}]))}));
      }
      if ('${view}'.startsWith('paid')) window.fixture.orders=[{id:'paid-order',pickupCode:'PAID1',locationId:'building',status:'PENDING_PRINT',version:1,confirmedSlotId:'e1',arrangement:{effective:{id:'e1',name:'东时段',startsAt:'2030-11-01T05:30:00Z',endsAt:'2030-11-01T06:30:00Z'}}}];
      if ('${view}' === 'paid-late') slots.push(
        {...slots[0],id:'earlier',name:'午间配送',start:'12:05',end:'12:45',selectable:false,lateRescheduleSelectable:true,adminRescheduleSelectable:true,
          rescheduleWindow:{batchId:'manual',date:'2030-11-01',weekday:'星期五',start:'12:15',end:'12:35',
            startsAt:'2030-11-01T04:15:00Z',endsAt:'2030-11-02T04:35:00Z'}},
        {...slots[0],id:'ended',name:'已经结束',selectable:false,lateRescheduleSelectable:true,adminRescheduleSelectable:false,
          rescheduleWindow:{batchId:'ended-batch',date:'2030-11-01',weekday:'星期五',start:'11:00',end:'11:15',
            startsAt:'2030-11-01T03:00:00Z',endsAt:'2030-11-01T03:15:00Z'}},
        {...slots[0],id:'started',name:'已经出发',start:'11:00',end:'12:30',selectable:false,lateRescheduleSelectable:true,adminRescheduleSelectable:true},
        {...slots[0],id:'future-unopened',name:'尚未开放下单',date:'2030-11-04',selectable:false,adminRescheduleSelectable:true,acceptanceStatus:'NOT_OPEN'},
        {...slots[1],id:'other-campus',selectable:false,adminRescheduleSelectable:true},
      );
      if ('${view}' === 'order-slot-lists') {
        const effective = {campusName:'崇明校区',name:'12.2 周三早间配送（图书馆与各宿舍楼集中交付）',startsAt:'2026-12-02T01:30:00Z',endsAt:'2026-12-02T01:50:00Z'};
        window.fixture.orders = [
          {id:'unpaid',pickupCode:'HCALU',status:'PENDING_CONFIRMATION',arrangement:{effective}},
          {id:'guest',pickupCode:'WCXDL',status:'PENDING_PRINT',confirmedSlotId:'e1',arrangement:{effective}},
          {id:'account',pickupCode:'W66AB',status:'PENDING_PRINT',confirmedSlotId:'e1',arrangement:{effective},
            adminPickup:{pickupCode:'W66AB',placedWithAccount:true,customerDetailId:'customer'}},
        ];
      }
      if ('${view}' === 'detail') {window.fixture.data.batches=[{id:'source',name:'测试批次',campusId:'east',campusName:'东校区',status:'PLANNED',date:'2030-11-01',time:'12:00 – 13:00',orderIds:['o1'],version:1,allowedActions:['ASSIGN_COURIER']}];window.fixture.data.orders=[{id:'o1',pickupCode:'P1',locationId:'building',status:'PAID',packingStatus:'PACKED'}];window.fixture.data.buildings=[{id:'building',name:'楼栋',campusId:'east'}];}
      const component=${view === "order-slot-lists" ? "React.createElement(React.Fragment,null,React.createElement(SlotProposals,{slots}),React.createElement(PaidArrangementProposals,{slots}))" : view === "slots" ? "React.createElement(Slots)" : view === "batches" ? "React.createElement(Batches)" : view.startsWith("paid") ? "React.createElement(PaidArrangementProposals,{slots,buildings:[{id:'building',campusId:'east'}]})" : view.startsWith("packing") ? "React.createElement(PackingCenter)" : view === "binding" ? "React.createElement(BindingCenter)" : view === "detail" ? "React.createElement(MemoryRouter,{initialEntries:['/admin/batches/source']},React.createElement(Routes,null,React.createElement(Route,{path:'/admin/batches/:id',element:React.createElement(BatchDetail)})))" : "React.createElement(SlotProposals,{slots:[{...slots[0],cutoffAt:new Date(Date.now()+60000).toISOString()}],buildings:[{id:'building',campusId:'east'}]})"};
      const routed='${view}'==='detail' ? component : React.createElement(BrowserRouter,null,component);
      ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(QueryClientProvider,{client:new QueryClient()},routed));
    </script>`,
    }),
  );
  await page.goto("/campus-admin-fixture");
  if (view === "detail") {
    await expect
      .poll(() => page.evaluate(() => typeof (window as any).fixture?.refresh))
      .toBe("function");
  }
}

test("current delivery time uses the effective batch window", async ({
  page,
}) => {
  await fixture(page, "paid");
  const row = page.getByRole("listitem").filter({ hasText: "PAID1" });
  await expect(row).toContainText("13:30–14:30");
  await expect(row).not.toContainText("12:00–13:00");
});

test("订单配送时段在窄屏完整显示提取码、时间和操作", async ({ page }, info) => {
  await fixture(page, "order-slot-lists");
  await page.locator("#root").evaluate((root) => root.classList.add("admin-content"));
  const panels = page.locator("section.panel");
  await expect(page.getByRole("link", { name: "查看 W66AB 的客户详情" })).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const code of ["HCALU", "WCXDL", "W66AB"]) {
      const layout = await page.getByRole("link", { name: code, exact: true }).evaluate((link) => {
        const row = link.closest("tr, li")!;
        const panel = row.closest(".panel")!;
        const content = panel.getBoundingClientRect();
        const style = getComputedStyle(panel);
        const name = link.querySelector("strong")!.getBoundingClientRect();
        const timeCell = row.children[1];
        const time = document.createRange();
        time.selectNodeContents(timeCell);
        const slot = time.getBoundingClientRect();
        const action = row.querySelector("button")!.getBoundingClientRect();
        return {
          overlap: name.right > slot.left + 1 && name.bottom > slot.top + 1 && name.top < slot.bottom - 1,
          contentLeft: content.left + parseFloat(style.paddingLeft),
          contentRight: content.right - parseFloat(style.paddingRight),
          left: Math.min(name.left, slot.left, action.left),
          right: Math.max(name.right, slot.right, action.right),
          target: action.height,
          pageWidth: document.documentElement.scrollWidth,
        };
      });
      expect(layout.overlap, `${width}px ${code} 提取码不能和时段重叠`).toBe(false);
      expect(layout.left).toBeGreaterThanOrEqual(layout.contentLeft - 1);
      expect(layout.right).toBeLessThanOrEqual(layout.contentRight + 1);
      expect(layout.target).toBeGreaterThanOrEqual(44);
      expect(layout.pageWidth).toBeLessThanOrEqual(width + 1);
    }
    for (const refresh of await page.getByRole("button", { name: /^刷新.*订单$/ }).all()) {
      expect((await refresh.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    if (width === 390 || width === 1440) {
      for (const [index, panel] of (await panels.all()).entries()) {
        await panel.evaluate((element) => element.scrollIntoView({ block: "center" }));
        await panel.screenshot({ path: info.outputPath(`order-slot-list-${index}-${width}.png`), scale: "css" });
      }
    }
  }
  await expect(panels.first()).toContainText("09:30–09:50");
  await expect(panels.last()).toContainText("09:30–09:50");
  await panels.last().getByRole("button", { name: "调整配送时段" }).last().click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("campus filter has a usable control and clear spacing above compact slot rows", async ({
  page,
}, testInfo) => {
  await fixture(page, "slots");
  await page
    .locator("#root")
    .evaluate((element) => element.classList.add("admin-content"));
  const filter = page.getByRole("combobox", { name: "校区筛选" });
  await expect(filter).toBeVisible();
  const panel = filter.locator("xpath=ancestor::section[1]");
  const geometry = await filter.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const panel = element.closest("section")!;
    const table = panel.querySelector("table")!.getBoundingClientRect();
    const buttons = [
      ...panel.querySelector("tbody tr")!.querySelectorAll("button"),
    ];
    return {
      height: bounds.height,
      gap: table.top - bounds.bottom,
      borderRadius: parseFloat(getComputedStyle(element).borderRadius),
      actionTops: buttons.map((button) => button.getBoundingClientRect().top),
      documentWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
    };
  });
  await panel.screenshot({
    path: testInfo.outputPath("campus-filter-layout.png"),
  });
  expect(geometry.height).toBeGreaterThanOrEqual(44);
  expect(geometry.gap).toBeGreaterThanOrEqual(16);
  expect(geometry.borderRadius).toBeGreaterThanOrEqual(8);
  expect(
    Math.max(...geometry.actionTops) - Math.min(...geometry.actionTops),
  ).toBeLessThan(2);
  expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth);
  await filter.selectOption("east");
  await expect(
    panel.getByRole("row").filter({ hasText: "东时段" }),
  ).toHaveCount(1);
  await expect(
    panel.getByRole("row").filter({ hasText: "西时段" }),
  ).toHaveCount(0);
  await filter.selectOption("");
  await expect(
    panel.getByRole("row").filter({ hasText: "西时段" }),
  ).toHaveCount(1);
});

test("Excel 导入校验、预览并确认新增配送时段", async ({ page, browserName }, info) => {
  await requireDirectFilePicker(page);
  await fixture(page, "slots");
  await page.locator("#root").evaluate((root) => root.classList.add("admin-content"));
  const mediaType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const filename = "配送时段-十一月.xlsx";
  const row = {
    row: 2,
    campusName: "东校区",
    name: "东校区午间配送与图书馆集中交付",
    date: "2030-11-01",
    start: "12:30",
    end: "13:30",
    openAt: "2030-10-31T23:30:00Z",
    cutoffAt: "2030-11-01T03:15:00Z",
    capacity: 40,
    enabled: true,
    autoPublish: false,
  };
  let previews = 0;
  const commitKeys: string[] = [];
  const templatePath = "/api/v1/admin/slots/import/template";
  const attachment = "attachment; filename=delivery-slots.xlsx";
  await page.route(`**${templatePath}`, (route) =>
    route.fulfill({
      contentType: mediaType,
      headers: { "content-disposition": attachment },
      body: "fixture workbook",
    }),
  );
  await page.route("**/api/v1/admin/slots/import/preview", (route) => {
    previews++;
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["content-type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(route.request().postData()).toContain('name="file"');
    return route.fulfill({
      json: {
        data: previews === 1
          ? { planId: null, rows: [], errors: [{ row: 2, message: "校区不存在，请使用模板中的校区名称" }] }
          : { planId: `slot-import-plan-${previews}`, rows: [row], errors: [] },
      },
    });
  });
  await page.route("**/api/v1/admin/slots/import/commit", async (route) => {
    const { planId } = route.request().postDataJSON();
    if (planId === "slot-import-plan-2") {
      await route.fulfill({
        status: 409,
        json: {
          error: {
            code: "SLOT_IMPORT_CHANGED",
            message: "配送时段配置已变化，请重新分析 Excel",
            details: { rows: [{ row: 2, message: "同一校区已有相同配送时段" }] },
          },
        },
      });
      return;
    }
    expect(planId).toBe("slot-import-plan-3");
    commitKeys.push(route.request().headers()["idempotency-key"]);
    if (commitKeys.length === 1) {
      await route.fulfill({
        status: 503,
        json: { error: { code: "SERVICE_UNAVAILABLE", message: "服务暂不可用，请稍后重试" } },
      });
      return;
    }
    await page.evaluate((slot) => {
      (window as any).fixture.slots = [
        ...(window as any).fixture.slots,
        { ...slot, id: "imported", campusId: "east", version: 1 },
      ];
    }, row);
    await route.fulfill({ json: { data: { createdCount: 1 } } });
  });

  const trigger = page.getByRole("button", { name: "Excel 导入" });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Excel 导入配送时段" });
  const downloadLink = dialog.getByRole("link", { name: "下载 Excel 模板" });
  await expect(downloadLink).toHaveAttribute("href", templatePath);
  if (browserName === "webkit") {
    // WebKit reports an intercepted attachment navigation as an interrupted frame load.
    const template = page.waitForResponse((response) => response.url().endsWith(templatePath));
    await downloadLink.click();
    const response = await template;
    expect(response.request().method()).toBe("GET");
    expect(response.status()).toBe(200);
    expect(await response.headerValue("content-disposition")).toBe(attachment);
  } else {
    const pendingDownload = page.waitForEvent("download");
    await downloadLink.click();
    const download = await pendingDownload;
    expect(download.suggestedFilename()).toBe("delivery-slots.xlsx");
    expect(await download.failure()).toBeNull();
  }
  const input = dialog.getByLabel("Excel 文件");
  const analyze = dialog.getByRole("button", { name: "预览导入" });
  const confirm = dialog.getByRole("button", { name: "确认导入 1 个时段" });
  await expect(input).toHaveAttribute("accept", /\.xlsx/);
  await expect(analyze).toBeDisabled();
  await input.setInputFiles({ name: "slots.xls", mimeType: "application/vnd.ms-excel", buffer: Buffer.from("old workbook") });
  await expect(dialog.getByRole("alert")).toContainText("请选择 .xlsx 文件");
  await expect(analyze).toBeDisabled();
  expect(previews).toBe(0);

  const chooser = await openFilePicker(page, dialog.locator(".file-dropzone"));
  await chooser.setFiles({ name: filename, mimeType: mediaType, buffer: Buffer.from("first workbook") });
  await analyze.click();
  await expect(dialog.getByRole("alert")).toContainText("第 2 行");
  await expect(dialog.getByRole("alert")).toContainText("校区不存在");
  await expect(confirm).toHaveCount(0);
  expect(commitKeys).toHaveLength(0);

  await dialog.locator(".file-dropzone").evaluate((target, { filename, mediaType }) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["updated workbook"], filename, { type: mediaType }));
    target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  }, { filename, mediaType });
  await analyze.click();
  await expect(dialog).toContainText(row.name);
  await expect(dialog).toContainText("07:30");
  await expect(dialog).toContainText("11:15");
  await expect(confirm).toBeEnabled();
  expect(commitKeys).toHaveLength(0);

  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const actionHeights = await Promise.all(
      [trigger, page.getByRole("button", { name: "新建时段" })].map((action) => action.evaluate((element) =>
        element.getBoundingClientRect().height,
      )),
    );
    const layout = await dialog.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const controls = [...element.querySelectorAll("button, a, input:not([hidden])")];
      const rects = controls.map((control) => control.getBoundingClientRect());
      return {
        documentWidth: document.documentElement.scrollWidth,
        documentX: window.scrollX,
        dialogOverflow: element.scrollWidth - element.clientWidth,
        left: Math.min(...rects.map((rect) => rect.left)),
        right: Math.max(...rects.map((rect) => rect.right)),
        contentLeft: bounds.left + parseFloat(style.paddingLeft),
        contentRight: bounds.right - parseFloat(style.paddingRight),
        minHeight: Math.min(...rects.map((rect) => rect.height)),
        metadataBelowSlot: [...element.querySelectorAll(".slot-preview-card")].every((card) => {
          const footer = card.querySelector("footer")!.getBoundingClientRect();
          return footer.top >= card.querySelector("small:last-of-type")!.getBoundingClientRect().bottom;
        }),
      };
    });
    expect(layout.metadataBelowSlot).toBe(true);
    expect(Math.min(...actionHeights), `${width}px 标题操作按钮`).toBeGreaterThanOrEqual(44);
    expect(layout.documentWidth).toBeLessThanOrEqual(width + 1);
    expect(layout.documentX).toBe(0);
    expect(layout.dialogOverflow).toBeLessThanOrEqual(1);
    expect(layout.left).toBeGreaterThanOrEqual(layout.contentLeft - 1);
    expect(layout.right).toBeLessThanOrEqual(layout.contentRight + 1);
    expect(layout.minHeight).toBeGreaterThanOrEqual(44);
    if (width === 390 || width === 1440) {
      await dialog.screenshot({ path: info.outputPath(`slot-excel-import-${width}.png`), scale: "css" });
    }
  }

  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("配送时段配置已变化");
  await expect(dialog.getByRole("alert")).toContainText("第 2 行 · 同一校区已有相同配送时段");
  await expect(confirm).toHaveCount(0);
  await analyze.click();
  await expect(confirm).toBeEnabled();

  await confirm.click();
  await expect(dialog.getByRole("alert")).toContainText("服务暂不可用，请稍后重试");
  await expect(dialog).toContainText(row.name);
  await confirm.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("row").filter({ hasText: row.name })).toBeVisible();
  expect(commitKeys).toHaveLength(2);
  expect(commitKeys[0]).toBeTruthy();
  expect(commitKeys[1]).toBe(commitKeys[0]);
  expect(await page.evaluate(() => (window as any).fixture.toast)).toBe("已导入 1 个配送时段");
});

test("creates a campus slot and seal identifies its locked campus", async ({
  page,
}, info) => {
  await fixture(page, "slots");
  await page.getByRole("button", { name: "新建时段" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("配送校区").selectOption("east");
  const autoPublish = dialog.getByRole("checkbox", { name: "截单后自动发布" });
  await expect(autoPublish).not.toBeChecked();
  await dialog.getByLabel("配送日期").fill("2030-11-02");
  await dialog.getByLabel("时段名称").fill("新东时段");
  await dialog.getByLabel("预计配送开始").fill("12:00");
  await dialog.getByLabel("预计配送结束").fill("13:00");
  await dialog.getByLabel("开放下单时间").fill("2030-11-01T08:00");
  await dialog.getByLabel("截单时间").fill("2030-11-02T10:00");
  await autoPublish.check();
  await dialog.screenshot({
    path: info.outputPath("slot-auto-publication.png"),
  });
  await dialog.getByRole("button", { name: "保存时段" }).click();
  await expect
    .poll(() =>
      page.evaluate(() => (window as any).fixture.calls[0]?.body.campusId),
    )
    .toBe("east");
  expect(
    await page.evaluate(
      () => (window as any).fixture.calls[0]?.body.autoPublish,
    ),
  ).toBe(true);
  await page
    .getByRole("row")
    .filter({ hasText: "东时段" })
    .getByRole("button", { name: "提前封批" })
    .click();
  await expect(page.getByRole("dialog")).toContainText("东校区");
  await expect(page.getByRole("dialog")).not.toContainText("所有校区");
});

test("blocked slot save keeps the input and shows the error next to save", async ({
  page,
}, info) => {
  await fixture(page, "slots");
  await page.evaluate(() => {
    (window as any).fixture.saveError = "该时段仍有有效预约，无法修改时间";
  });
  await page
    .getByRole("row")
    .filter({ hasText: "东时段" })
    .getByRole("button", { name: "编辑" })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("时段名称").fill("编辑内容保留");
  await dialog.getByLabel("开放下单时间").fill("2030-11-01T08:00");
  await dialog.getByLabel("截单时间").fill("2030-11-01T10:00");
  const save = dialog.getByRole("button", { name: "保存时段" });
  await save.click();
  const error = dialog.getByRole("alert");
  await expect(error).toHaveText("该时段仍有有效预约，无法修改时间");
  await expect(error).toBeInViewport();
  await expect(save).toBeInViewport();
  await expect(dialog.getByLabel("时段名称")).toHaveValue("编辑内容保留");
  await dialog.screenshot({ path: info.outputPath("slot-save-error.png") });
  await page.evaluate(() => {
    (window as any).fixture.saveError = "";
  });
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fixture.toast)).toBe(
    "配送时段已保存",
  );
});

test("slot editor locks batched fields and saves only editable changes", async ({
  page,
}, info) => {
  await fixture(page, "slots");
  await expect.poll(() =>
    page.evaluate(() => typeof (window as any).fixture?.refresh),
  ).toBe("function");
  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    Object.assign(fixture.slots[0], {
      editConstraints: { campusLocked: true, timeLock: "BATCH" },
      batchCount: 1,
      batchWindow: {
        batchId: "source", date: "2030-11-01", weekday: "星期五",
        start: "09:30", end: "09:45",
      },
      openAt: "2030-11-01T03:00:00Z",
      cutoffAt: "2030-11-01T05:00:00Z",
      occupied: 3,
    });
    fixture.data.slots = [...fixture.slots];
    fixture.refresh();
  });
  const row = page.getByRole("row").filter({ hasText: "东时段" });
  await expect(row).toContainText("09:30 – 09:45");
  await row.getByRole("button", { name: "编辑" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("预计配送开始")).toHaveValue("09:30");
  await expect(dialog.getByLabel("预计配送结束")).toHaveValue("09:45");
  await expect(dialog.getByLabel("截单时间")).toHaveValue("2030-11-01T13:00");
  for (const label of [
    "配送校区", "配送日期", "预计配送开始", "预计配送结束", "开放下单时间", "截单时间",
  ]) await expect(dialog.getByLabel(label, { exact: true })).toBeDisabled();
  await expect(dialog.getByRole("link", { name: "前往配送调度" }))
    .toHaveAttribute("href", "/admin/batches/source");
  const autoPublish = dialog.getByRole("checkbox", { name: "截单后自动发布" });
  await expect(autoPublish).toBeEnabled();
  await expect(dialog.getByRole("checkbox", { name: /人工开启接单/ })).toBeEnabled();
  const save = dialog.getByRole("button", { name: "保存时段" });
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const metrics = await dialog.evaluate((panel) => {
      const bounds = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      return {
        overflow: panel.scrollWidth - panel.clientWidth,
        documentOverflow: document.documentElement.scrollWidth - innerWidth,
        controls: [...panel.querySelectorAll(".field input,.field select")].map((control) => {
          const box = control.getBoundingClientRect();
          return {
            fits: box.left >= bounds.left + parseFloat(style.paddingLeft) - 1 &&
              box.right <= bounds.right - parseFloat(style.paddingRight) + 1,
            height: box.height,
            font: parseFloat(getComputedStyle(control).fontSize),
          };
        }),
      };
    });
    expect(metrics.overflow).toBeLessThanOrEqual(1);
    expect(metrics.documentOverflow).toBeLessThanOrEqual(1);
    for (const control of metrics.controls) {
      expect(control.fits).toBe(true);
      expect(control.height).toBeGreaterThanOrEqual(44);
      if (width <= 430) expect(control.font).toBeGreaterThanOrEqual(16);
    }
    if (width === 390 || width === 1440) {
      await dialog.evaluate((panel) => { panel.scrollTop = 0; });
      await dialog.screenshot({ path: info.outputPath(`slot-lock-${width}.png`) });
      await save.scrollIntoViewIfNeeded();
      await dialog.screenshot({ path: info.outputPath(`slot-actions-${width}.png`) });
    }
  }
  await page.clock.fastForward(3_600_001);
  await expect(autoPublish).toBeDisabled();
  await dialog.getByLabel("时段名称").fill("更新显示名称");
  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    fixture.data.slots = fixture.slots.map((slot: any) =>
      slot.id === "e1"
        ? { ...slot, batchWindow: { ...slot.batchWindow, start: "10:00", end: "10:30" } }
        : slot,
    );
    fixture.refresh();
  });
  await expect(dialog.getByLabel("预计配送开始")).toHaveValue("10:00");
  await expect(dialog.getByLabel("预计配送结束")).toHaveValue("10:30");
  await expect(dialog.getByLabel("时段名称")).toHaveValue("更新显示名称");
  const capacity = dialog.getByLabel("预约容量（单）");
  await capacity.fill("2");
  await save.click();
  await expect(dialog.getByRole("alert")).toHaveText("容量不能小于已占用数量");
  await capacity.fill("4");
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fixture.calls[0]?.body)).toEqual({
    expectedVersion: 1, name: "更新显示名称", capacity: 4, reason: "",
  });
});

test("slot editor allows only missing booking rules on legacy batched slots", async ({ page }) => {
  await fixture(page, "slots");
  await page.evaluate(() => {
    Object.assign((window as any).fixture.slots[0], {
      editConstraints: { campusLocked: true, timeLock: "BATCH" },
      batchCount: 1,
      cutoffAt: "2030-11-01T03:00:21Z",
      autoPublish: true,
    });
  });
  await page.getByRole("row").filter({ hasText: "东时段" })
    .getByRole("button", { name: "编辑" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("预计配送开始")).toBeDisabled();
  await expect(dialog.getByLabel("截单时间", { exact: true })).toBeDisabled();
  await dialog.getByLabel("开放下单时间").fill("2030-11-01T10:00");
  const autoPublish = dialog.getByRole("checkbox", { name: "截单后自动发布" });
  await autoPublish.uncheck();
  await expect(autoPublish).toBeDisabled();
  await dialog.getByRole("button", { name: "保存时段" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fixture.calls[0]?.body)).toEqual({
    expectedVersion: 1, openAt: "2030-11-01T10:00", cutoffAt: "2030-11-01T03:00:21Z",
    autoPublish: false, reason: "",
  });
});

test("slot editor updates locks when a batch is generated while open", async ({ page }) => {
  await fixture(page, "slots");
  await page.getByRole("row").filter({ hasText: "东时段" })
    .getByRole("button", { name: "编辑" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("预计配送开始").fill("12:15");
  await dialog.getByLabel("时段名称").fill("保留名称");
  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    fixture.slots = fixture.slots.map((slot: any) => slot.id === "e1" ? {
      ...slot, version: 2, occupied: 1, batchCount: 1,
      openAt: "2030-11-01T03:00:00Z", cutoffAt: "2030-11-01T05:00:00Z",
      editConstraints: { campusLocked: true, timeLock: "BATCH" },
    } : slot);
    fixture.data.slots = fixture.slots;
    fixture.refresh();
  });
  const start = dialog.getByLabel("预计配送开始");
  await expect(start).toBeDisabled();
  await expect(start).toHaveValue("12:00");
  await expect(dialog.getByLabel("时段名称")).toHaveValue("保留名称");
  await dialog.getByRole("button", { name: "保存时段" }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).fixture.calls[0]?.body)).toEqual({
    expectedVersion: 2, name: "保留名称", reason: "",
  });
});

test("dispatch hides emptied automatic batches and shows them again after new orders", async ({
  page,
}) => {
  await fixture(page, "batches");
  await expect(page.getByRole("link", { name: /旧空批次/ })).toBeVisible();
  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    const automatic = {
      ...fixture.data.batches[0],
      source: "AUTO",
      isRegular: true,
    };
    fixture.data.batches.push(
      { ...automatic, id: "source", name: "原配送批次", orderIds: ["o1"] },
      { ...automatic, id: "target", name: "目标配送批次", orderIds: ["o2"] },
    );
    fixture.refresh();
  });
  const source = page.getByRole("link", { name: /原配送批次/ });
  const target = page.getByRole("link", { name: /目标配送批次/ });
  const plannedCount = page
    .locator(".production-stats > div")
    .filter({ hasText: "规划中" });
  await page.getByRole("button", { name: "规划中", exact: true }).click();
  await expect(source).toBeVisible();
  await expect(plannedCount.locator("strong")).toHaveText("3");

  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    fixture.data.batches[1].orderIds = [];
    fixture.data.batches[2].orderIds = ["o1", "o2"];
    fixture.refresh();
  });
  await expect(source).toHaveCount(0);
  await expect(target.locator(".batch-count strong").first()).toHaveText("2");
  await expect(page.getByRole("link", { name: /旧空批次/ })).toBeVisible();
  await expect(plannedCount.locator("strong")).toHaveText("2");
  await page.getByRole("button", { name: "全部批次", exact: true }).click();
  await expect(source).toHaveCount(0);

  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    fixture.data.batches = [fixture.data.batches[1]];
    fixture.refresh();
  });
  await expect(page.getByText("还没有配送批次", { exact: true })).toBeVisible();

  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    fixture.data.batches[0].orderIds = ["o3"];
    fixture.refresh();
  });
  await expect(source.locator(".batch-count strong").first()).toHaveText("1");
});

test("dispatch uses automatic batches and keeps campus filters available", async ({
  page,
}) => {
  await fixture(page, "batches");
  await expect(page.getByRole("button", { name: "新建批次" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "管理配送时段" })).toBeVisible();
  await expect(page.getByText("停用校区", { exact: true })).toBeVisible();
  await page.getByLabel("校区筛选").selectOption("old");
  await expect(page.getByText("旧空批次")).toBeVisible();
});

async function checkDeliveryDialog(
  page: import("@playwright/test").Page,
  dialog: import("@playwright/test").Locator,
  info: import("@playwright/test").TestInfo,
  screenshotName: string,
) {
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const geometry = await dialog.evaluate((panel) => {
      const bounds = panel.getBoundingClientRect();
      const styles = getComputedStyle(panel);
      const panelLeft = bounds.left + parseFloat(styles.paddingLeft);
      const panelRight = bounds.right - parseFloat(styles.paddingRight);
      const controls = Array.from(
        panel.querySelectorAll(
          ".field :is(select, textarea, input), .checkbox-label, .btn",
        ),
      );
      return {
        documentWidth: document.documentElement.scrollWidth,
        controls: controls.map((control) => {
          const rect = control.getBoundingClientRect();
          return {
            fits: rect.left >= panelLeft - 1 && rect.right <= panelRight + 1,
            height: rect.height,
            fontSize: parseFloat(getComputedStyle(control).fontSize),
            editable: control.matches("select, textarea, input"),
          };
        }),
      };
    });
    expect(geometry.documentWidth).toBeLessThanOrEqual(width + 1);
    for (const control of geometry.controls) {
      expect(control.fits).toBe(true);
      expect(control.height).toBeGreaterThanOrEqual(44);
      if (width < 768 && control.editable)
        expect(control.fontSize).toBeGreaterThanOrEqual(16);
    }
    if (width === 390 || width === 1440) {
      await dialog.screenshot({
        path: info.outputPath(`${screenshotName}-${width}.png`),
      });
    }
  }
}

test("batch transfer can send orders directly to a future slot without an existing batch", async ({
  page,
}, info) => {
  await page.clock.install({ time: new Date("2030-11-01T03:30:00Z") });
  await fixture(page, "detail");
  const previews: unknown[] = [];
  await page.route("**/api/v1/admin/batch-operations/preview", (route) => {
    previews.push(route.request().postDataJSON());
    return route.fulfill({
      json: { data: { planId: "slot-transfer", blockers: [] } },
    });
  });
  await page.evaluate(() => {
    const { slots, data, refresh } = (window as any).fixture;
    data.batches[0].orderIds.push("o2");
    data.orders.push({ ...data.orders[0], id: "o2", pickupCode: "P2" });
    const east = slots[0];
    east.adminRescheduleSelectable = false;
    slots.push(
      {
        ...east,
        id: "unopened",
        name: "下周午间配送",
        date: "2030-11-04",
        adminRescheduleSelectable: true,
        selectable: false,
        acceptanceStatus: "NOT_OPEN",
      },
      {
        ...east,
        id: "already-started",
        date: "2030-10-31",
        adminRescheduleSelectable: true,
      },
    );
    refresh();
  });
  await page.getByRole("button", { name: "转移订单" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "全选订单" }).click();
  const destination = dialog.getByLabel("转移目标");
  await expect(destination.locator("option")).toHaveCount(2);
  await destination.selectOption("slot:unopened");
  await expect(dialog.getByText(/系统将自动生成批次/)).toBeVisible();
  await dialog.getByLabel("操作原因（必填）").fill("客户同意下周配送");
  const agreement = dialog.getByRole("checkbox", {
    name: "所选订单的客户均已同意新的配送日期",
  });
  await agreement.check();
  await checkDeliveryDialog(page, dialog, info, "automatic-transfer");
  await dialog.getByRole("button", { name: "预览操作影响" }).click();
  await expect(dialog.getByRole("heading", { name: "确认影响 · 转移订单" })).toBeVisible();
  await expect(dialog.getByText(/转入.*2030-11-04.*下周午间配送/)).toBeVisible();
  expect(previews).toHaveLength(1);
  expect(previews[0]).toMatchObject({
    action: "TRANSFER",
    orderIds: ["o1", "o2"],
    payload: { targetSlotId: "unopened", customerConfirmed: true },
  });
  expect(previews[0]).not.toHaveProperty("targetBatchId");
  await dialog.getByRole("button", { name: "确认执行转移订单" }).click();
  await expect(dialog).toBeHidden();

  await page.getByRole("button", { name: "合并批次" }).click();
  await expect(dialog.getByText(/可用的同校区、同时段批次/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "预览操作影响" })).toHaveCount(0);

  await page.evaluate(() => {
    const { slots, refresh } = (window as any).fixture;
    slots.find((row: { id: string }) => row.id === "unopened").adminRescheduleSelectable = false;
    refresh();
  });
  await dialog.getByRole("button", { name: "转移本批次订单" }).click();
  await expect(dialog.getByText("当前校区暂无可接收订单的配送时段或批次。")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "管理配送时段" })).toHaveAttribute("href", "/admin/slots");
  await checkDeliveryDialog(page, dialog, info, "no-available-transfer-target");
});

test("batch preview groups blocked orders and offers direct transfer", async ({ page }) => {
  await fixture(page, "detail");
  await page.evaluate(() => {
    const { data, refresh } = (window as any).fixture;
    data.batches[0].orderIds.push("o2");
    data.orders.push({ ...data.orders[0], id: "o2", pickupCode: "P2" });
    refresh();
  });
  await page.route("**/api/v1/admin/batch-operations/preview", (route) =>
    route.fulfill({
      json: {
        data: {
          planId: "blocked-cancel",
          blockers: ["o1", "o2"].map((relatedId) => ({
            code: "DESTINATION_REQUIRED",
            message: "已付款订单仍需配送，请先转移",
            relatedId,
          })),
        },
      },
    }),
  );
  await page.getByRole("button", { name: "取消本次配送" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("操作原因（必填）").fill("调整安排");
  await dialog.getByRole("button", { name: "预览操作影响" }).click();
  const blocker = dialog.getByText("已付款订单仍需配送，请先转移（P1、P2）", { exact: true });
  await expect(blocker).toBeVisible();
  await expect(dialog.getByRole("button", { name: "确认执行取消本次配送" })).toBeDisabled();
  await dialog.getByRole("button", { name: "转移订单", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "转移订单", exact: true })).toBeVisible();
  const selections = dialog.getByRole("checkbox");
  await expect(selections).toHaveCount(2);
  await expect(selections.nth(0)).toBeChecked();
  await expect(selections.nth(1)).toBeChecked();
});

test("batch reschedule uses native time inputs", async ({ page }, info) => {
  const previews: unknown[] = [];
  await fixture(page, "detail");
  await page.route("**/api/v1/admin/batch-operations/preview", (route) => {
    previews.push(route.request().postDataJSON());
    return route.fulfill({
      json: { data: { planId: "adjust-time", blockers: [] } },
    });
  });
  await page.getByRole("button", { name: "调整配送时间" }).click();
  const dialog = page.getByRole("dialog");
  const start = dialog.getByLabel("开始时间");
  const end = dialog.getByLabel("结束时间");
  await expect(start).toHaveAttribute("type", "time");
  await expect(end).toHaveAttribute("type", "time");
  await start.fill("13:00");
  await end.fill("13:20");
  await dialog.getByLabel("操作原因（必填）").fill("调整同日配送时间");
  await checkDeliveryDialog(page, dialog, info, "batch-native-time");
  await dialog.getByRole("button", { name: "预览操作影响" }).click();
  await expect(dialog.getByText("新安排：2030-11-01 13:00 – 13:20")).toBeVisible();
  expect(previews[0]).toMatchObject({
    action: "RESCHEDULE",
    payload: { date: "2030-11-01", time: "13:00 – 13:20" },
  });
});

test("batch transfer previews and commits the new delivery date after customer agreement", async ({
  page,
}, info) => {
  await page.clock.install({ time: new Date("2030-11-01T03:30:00Z") });
  const previews: unknown[] = [];
  await fixture(page, "detail");
  await page.route("**/api/v1/admin/batch-operations/preview", (route) => {
    previews.push(route.request().postDataJSON());
    return route.fulfill({
      json: { data: { planId: "transfer-plan", blockers: [] } },
    });
  });
  await page.evaluate(() => {
    const { data, refresh } = (window as any).fixture;
    const source = data.batches[0];
    data.batches.push(
      {
        ...source,
        id: "same-date",
        name: "当日晚间批次",
        time: "18:00 – 19:00",
        orderIds: [],
      },
      {
        ...source,
        id: "target",
        name: "次日补送批次",
        date: "2030-11-02",
        time: "14:00 – 15:00",
        orderIds: [],
      },
      {
        ...source,
        id: "ended",
        name: "已结束的批次",
        startsAt: "2030-11-01T02:00:00Z",
        endsAt: "2030-11-01T03:00:00Z",
        orderIds: [],
      },
      {
        ...source,
        id: "wrong-campus",
        campusId: "west",
        name: "西校区次日批次",
        orderIds: [],
      },
    );
    refresh();
  });
  await page.getByRole("button", { name: "转移订单" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").check();
  const target = dialog.getByLabel("转移目标");
  await expect(target.locator('option[value="wrong-campus"]')).toHaveCount(0);
  await expect(target.locator('option[value="ended"]')).toHaveCount(0);
  await target.selectOption("same-date");
  await dialog.getByLabel("操作原因（必填）").fill("客户已同意新的配送安排");
  const preview = dialog.getByRole("button", { name: "预览操作影响" });
  await expect(preview).toBeEnabled();
  await preview.click();
  await expect(dialog.getByText(/当日晚间批次.*18:00 – 19:00/)).toBeVisible();
  expect(previews[0]).toMatchObject({
    action: "TRANSFER",
    targetBatchId: "same-date",
    payload: { reason: "客户已同意新的配送安排" },
  });
  expect(previews[0]).not.toHaveProperty("payload.customerConfirmed");
  await dialog.getByRole("button", { name: "返回调整" }).click();
  await target.selectOption("target");
  await expect(target.locator('option[value="target"]')).toContainText(
    "2030-11-02",
  );
  const agreement = dialog.getByRole("checkbox", {
    name: "所选订单的客户均已同意新的配送日期",
  });
  await expect(agreement).not.toBeChecked();
  await expect(preview).toBeDisabled();
  await expect(
    dialog.getByText(/所选订单将按.*2030-11-02.*14:00 – 15:00/),
  ).toBeVisible();
  await agreement.check();
  await checkDeliveryDialog(page, dialog, info, "batch-transfer");
  await preview.click();
  await expect(
    dialog.getByText(/次日补送批次.*2030-11-02.*14:00 – 15:00/),
  ).toBeVisible();
  await checkDeliveryDialog(page, dialog, info, "batch-transfer-preview");
  expect(previews).toHaveLength(2);
  expect(previews[1]).toMatchObject({
    action: "TRANSFER",
    orderIds: ["o1"],
    targetBatchId: "target",
    payload: { customerConfirmed: true, reason: "客户已同意新的配送安排" },
  });
  await dialog.getByRole("button", { name: "确认执行转移订单" }).click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => (window as any).fixture.calls)).toEqual([
    {
      path: "/admin/batch-operations/commit",
      body: { planId: "transfer-plan" },
    },
  ]);
});

test("slot change submission rechecks an elapsed cutoff", async ({ page }) => {
  await page.clock.install();
  await fixture(page, "proposals");
  await page.getByRole("button", { name: "调整配送时段" }).click();
  await page.getByLabel("配送时段", { exact: true }).selectOption("e1");
  await page.getByLabel("调整原因").fill("调整时间");
  await page.clock.fastForward(61000);
  await page.getByRole("button", { name: "保存配送时段" }).click();
  await expect(page.getByText("请选择该订单校区可预约的时段")).toBeVisible();
});

test("已结算订单可调到同校区已截单但未出发的批次", async ({ page }, info) => {
  await page.clock.install({ time: new Date("2030-11-01T03:30:00Z") });
  await fixture(page, "paid-late");
  await page.getByRole("button", { name: "调整配送时段" }).click();
  const dialog = page.getByRole("dialog");
  const slot = dialog.getByLabel("配送时段", { exact: true });
  await expect(slot.locator("option")).toHaveCount(3);
  await expect(slot.locator('option[value="earlier"]')).toContainText(
    "2030-11-01 · 12:15–2030-11-02 12:35",
  );
  await slot.selectOption("earlier");
  await expect(dialog.getByText("已发布的批次会邮件通知配送员。", { exact: false })).toBeVisible();
  const save = dialog.getByRole("button", { name: "保存配送时段" });
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const field = await slot.evaluate((select) => {
      const bounds = select.getBoundingClientRect();
      const parent = select.parentElement!.getBoundingClientRect();
      return {
        fits: bounds.left >= parent.left && bounds.right <= parent.right + 1,
        height: bounds.height,
        fontSize: parseFloat(getComputedStyle(select).fontSize),
      };
    });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width + 1);
    expect(field.fits).toBe(true);
    expect(field.height).toBeGreaterThanOrEqual(44);
    if (width < 768) expect(field.fontSize).toBeGreaterThanOrEqual(16);
    if (width === 390 || width === 1440) {
      await dialog.screenshot({ path: info.outputPath(`late-slot-change-${width}.png`) });
    }
  }
  await dialog.getByLabel("调整原因").fill("微信确认提前配送");
  await save.click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => (window as any).fixture.calls)).toContainEqual({
    path: "/admin/orders/paid-order/slot-change",
    body: {
      expectedVersion: 1,
      slotId: "earlier",
      reason: "微信确认提前配送",
      expectedWindow: {
        startsAt: "2030-11-01T04:15:00Z",
        endsAt: "2030-11-02T04:35:00Z",
      },
    },
  });
});

test("a rejected slot change preserves the form and a successful retry closes it", async ({
  page,
}, info) => {
  await page.clock.install();
  await fixture(page, "proposals");
  await page.evaluate(() => {
    (window as any).fixture.changeError = "目标批次已发布，不能加入";
  });
  await page.getByRole("button", { name: "调整配送时段" }).click();
  const dialog = page.getByRole("dialog");
  const slot = dialog.getByLabel("配送时段", { exact: true });
  const reason = dialog.getByLabel("调整原因");
  const save = dialog.getByRole("button", { name: "保存配送时段" });
  await slot.selectOption("e1");
  await reason.fill("已在微信协调");
  await save.click();
  await expect(dialog.getByRole("alert")).toHaveText(
    "目标批次已发布，不能加入",
  );
  await expect(dialog.getByRole("alert")).toBeInViewport();
  await expect(save).toBeInViewport();
  await expect(slot).toHaveValue("e1");
  await expect(reason).toHaveValue("已在微信协调");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const geometry = await dialog.evaluate((panel) => {
      const bounds = panel.getBoundingClientRect();
      const buttons = [
        ...panel.querySelectorAll<HTMLButtonElement>(
          ".order-slot-change-actions button",
        ),
      ];
      const controls = [
        ...panel.querySelectorAll<HTMLElement>("select, textarea"),
      ];
      return {
        dialogWidth: bounds.width,
        documentWidth: document.documentElement.scrollWidth,
        actionHeights: buttons.map(
          (button) => button.getBoundingClientRect().height,
        ),
        controlsFit: controls.every((control) => {
          const rect = control.getBoundingClientRect();
          return rect.left >= bounds.left && rect.right <= bounds.right;
        }),
      };
    });
    expect(geometry.documentWidth).toBeLessThanOrEqual(width);
    expect(geometry.dialogWidth).toBeLessThanOrEqual(width);
    expect(geometry.controlsFit).toBe(true);
    expect(Math.min(...geometry.actionHeights)).toBeGreaterThanOrEqual(44);
    if ([390, 1440].includes(width)) {
      await dialog.screenshot({
        path: info.outputPath(`order-slot-change-${width}.png`),
      });
    }
  }
  await dialog.screenshot({
    path: info.outputPath("order-slot-change-error.png"),
  });
  await page.evaluate(() => {
    (window as any).fixture.changeError = "";
  });
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("listitem").filter({ hasText: "P1" })).toContainText(
    "东时段",
  );
});

test("batch membership refresh invalidates an open operation preview", async ({
  page,
}) => {
  await fixture(page, "detail");
  await page.getByRole("button", { name: "移出订单" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "预览操作影响" }).click();
  await expect(
    page.getByRole("button", { name: "确认执行移出订单" }),
  ).toBeVisible();
  await page.evaluate(() => {
    (window as any).fixture.data.batches[0] = {
      ...(window as any).fixture.data.batches[0],
      orderIds: [],
      version: 2,
    };
    (window as any).fixture.refresh();
  });
  await expect(
    page.getByRole("button", { name: "确认执行移出订单" }),
  ).toHaveCount(0);
  await expect(dialog.getByText("没有可选择的订单")).toBeVisible();
});

test("batch order codes leave space for contact and destination fields", async ({
  page,
}, info) => {
  await fixture(page, "detail");
  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    const [original] = fixture.data.orders;
    fixture.data.orders = [
      {
        ...original,
        pickupCode: "W8WMW",
        status: "READY_FOR_DELIVERY",
        nickname: "同学甲",
        phone: "13800000001",
        slotId: "e1",
      },
      {
        ...original,
        id: "o2",
        pickupCode: "7ZXVT",
        status: "READY_FOR_DELIVERY",
        nickname: "用于检查换行的较长客户昵称",
        phone: "13800000002",
        slotId: "e1",
        adminPickup: {
          pickupCode: "7ZXVT",
          placedWithAccount: true,
          customerDetailId: "customer-1",
        },
      },
    ];
    fixture.data.campuses = fixture.campuses;
    fixture.data.batches[0].orderIds = ["o1", "o2"];
    fixture.refresh();
  });
  const panel = page
    .locator(".panel")
    .filter({
      has: page.getByRole("heading", { name: "批次订单", exact: true }),
    });
  await expect(
    panel.getByRole("link", { name: "W8WMW", exact: true }),
  ).toBeVisible();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await panel.evaluate((element) => {
      const table = element.querySelector("table")!;
      const wrapper = table.parentElement!.getBoundingClientRect();
      const card = element.getBoundingClientRect();
      const padding = getComputedStyle(element);
      const heading = table.querySelector("th")!;
      const range = document.createRange();
      range.selectNodeContents(heading);
      const title = range.getBoundingClientRect();
      return {
        pageWidth: document.documentElement.scrollWidth,
        wrapperFits:
          wrapper.left >= card.left + parseFloat(padding.paddingLeft) - 2 &&
          wrapper.right <= card.right - parseFloat(padding.paddingRight) + 2,
        rows: Array.from(table.querySelectorAll("tbody tr"), (row) => {
          const [pickup, contact, destination] = row.querySelectorAll("td");
          const code = pickup.querySelector("strong")!.getBoundingClientRect();
          const link = pickup
            .querySelector(".order-pickup-value")!
            .getBoundingClientRect();
          const contentLeft = (cell: HTMLElement) =>
            cell.getBoundingClientRect().left +
            parseFloat(getComputedStyle(cell).paddingLeft);
          const phone = contact.querySelector("small")!.getBoundingClientRect();
          return {
            codeToContact: contentLeft(contact) - code.right,
            contactToDestination: contentLeft(destination) - phone.right,
            headingOffset: Math.abs(code.left - title.left),
            targetHeight: link.height,
          };
        }),
      };
    });
    expect(layout.pageWidth).toBeLessThanOrEqual(width + 1);
    expect(layout.rows).toHaveLength(2);
    for (const row of layout.rows) {
      expect(row.codeToContact).toBeGreaterThanOrEqual(24);
      expect(row.headingOffset).toBeLessThanOrEqual(1);
      expect(row.contactToDestination).toBeGreaterThanOrEqual(24);
      expect(row.targetHeight).toBeGreaterThanOrEqual(44);
    }
    expect(layout.wrapperFits).toBe(true);
    if (width === 390 || width === 1440)
      await panel.screenshot({
        path: info.outputPath(`batch-order-spacing-${width}.png`),
        scale: "css",
      });
  }
});

test("first courier assignment omits the reason unless other fields change", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, "detail");
  await page.getByRole("button", { name: "编辑批次 / 指派配送员" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("配送员", { exact: true }).selectOption("c1");
  await expect(dialog.getByLabel("修改原因")).toHaveCount(0);
  await dialog.getByLabel("批次名称").fill("同时修改名称");
  await expect(dialog.getByLabel("修改原因")).toBeVisible();
  await dialog.getByRole("button", { name: "保存批次信息" }).click();
  await expect(dialog.getByText("请填写修改原因")).toBeVisible();
  await dialog.getByLabel("批次名称").fill("测试批次");
  await expect(dialog.getByLabel("修改原因")).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await dialog.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        pageWidth: document.documentElement.scrollWidth,
        offset: scrollX,
        left: box.left + parseFloat(style.paddingLeft),
        right: box.right - parseFloat(style.paddingRight),
        controls: Array.from(
          element.querySelectorAll(".field input, .field select"),
          (control) => {
            const rect = control.getBoundingClientRect();
            const field = control.closest(".field")!.getBoundingClientRect();
            return {
              left: rect.left,
              right: rect.right,
              height: rect.height,
              fieldLeft: field.left,
              fieldRight: field.right,
              fontSize: parseFloat(getComputedStyle(control).fontSize),
            };
          },
        ),
      };
    });
    expect(layout.pageWidth).toBeLessThanOrEqual(width + 1);
    expect(layout.offset).toBe(0);
    for (const control of layout.controls) {
      expect(control.left).toBeGreaterThanOrEqual(
        Math.max(layout.left, control.fieldLeft) - 1,
      );
      expect(control.right).toBeLessThanOrEqual(
        Math.min(layout.right, control.fieldRight) + 1,
      );
      expect(control.height).toBeGreaterThanOrEqual(44);
      if (width < 768) expect(control.fontSize).toBeGreaterThanOrEqual(16);
    }
    if (width === 390 || width === 1440)
      await dialog.screenshot({
        path: info.outputPath(`first-courier-assignment-${width}.png`),
      });
  }
  await dialog.getByRole("button", { name: "指派配送员", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).fixture.calls[0]))
    .toEqual({
      path: "/admin/batches/source",
      body: { courierId: "c1", expectedVersion: 1 },
    });
});

test("装袋全选只核对可选文件，整单准备好才提交", async ({ page }, info) => {
  await fixture(page, "packing-select");
  const cards = page.locator(".packing-card");
  const mixed = cards.filter({ hasText: "MIX01" });
  const ready = cards.filter({ hasText: "OK001" });
  const waiting = cards.filter({ hasText: "WAIT1" });
  const all = mixed.getByRole("button", { name: "全选", exact: true });
  await expect(waiting.getByRole("button", { name: "全选", exact: true })).toBeDisabled();
  await expect(mixed.getByRole("checkbox", { name: /待装订|待核实结果|待打印/ })).toHaveCount(3);
  await all.click();
  await expect(mixed.getByRole("checkbox", { name: /已打印无需装订/ })).toBeChecked();
  for (const name of [/待装订/, /待核实结果/, /待打印/]) {
    const item = mixed.getByRole("checkbox", { name });
    await expect(item).toBeDisabled();
    await expect(item).not.toBeChecked();
  }
  await expect(mixed.getByRole("button", { name: "确认资料齐全并已装袋" })).toBeDisabled();
  await expect(ready.getByRole("checkbox", { checked: true })).toHaveCount(0);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await all.evaluate((button) => {
      const card = button.closest(".packing-card")!;
      const rect = button.getBoundingClientRect();
      const box = card.getBoundingClientRect();
      const style = getComputedStyle(card);
      return {
        scrollWidth: document.documentElement.scrollWidth,
        offset: scrollX,
        height: rect.height,
        leftGap: rect.left - box.left - parseFloat(style.paddingLeft),
        rightGap: box.right - rect.right - parseFloat(style.paddingRight),
      };
    });
    expect(bounds.scrollWidth).toBeLessThanOrEqual(width + 1);
    expect(bounds.offset).toBe(0);
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.leftGap).toBeGreaterThanOrEqual(-1);
    expect(bounds.rightGap).toBeGreaterThanOrEqual(-1);
    if (width === 390 || width === 1440)
      await mixed.screenshot({ path: info.outputPath(`packing-select-${width}.png`) });
  }
  expect(await page.evaluate(() => (window as any).fixture.calls)).toEqual([]);
  await ready.getByRole("button", { name: "全选", exact: true }).click();
  await expect(ready.getByRole("checkbox", { checked: true })).toHaveCount(2);
  await ready.getByRole("button", { name: "确认资料齐全并已装袋" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).fixture.calls)).toEqual([
    {
      path: "/admin/orders/ready-order/pack",
      body: {
        expectedVersion: 7, checklistVersion: 2,
        checks: [{ fileId: "ready-1", confirmed: true }, { fileId: "ready-2", confirmed: true }],
      },
    },
  ]);
});

test("packing checklist shows names and file counts inside the card", async ({
  page,
}, info) => {
  await fixture(page, "packing");
  const cards = page.locator(".packing-card");
  await expect(cards.locator(".badge")).toHaveText(["待装袋", "已装袋"]);
  const card = cards.last();
  await expect(card.getByText("实验报告（终稿）.docx")).toBeVisible();
  await expect(card.getByText("文件 3", { exact: true })).toBeVisible();
  await expect(card).not.toContainText(/internal-packing-id|missing-file-name/);
  const countedFile = card.locator(".packing-check").filter({ hasText: "实验报告（终稿）.docx" });
  await expect(countedFile.getByText("10 张", { exact: true })).toBeVisible();
  await expect(countedFile.getByText("9 页", { exact: true })).toBeVisible();
  await expect(card.locator(".packing-check").filter({ hasText: "文件 3" })).not.toContainText("A4 张数");
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await card.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const contentLeft = box.left + parseFloat(style.paddingLeft);
      const contentRight = box.right - parseFloat(style.paddingRight);
      const text = Array.from(element.querySelectorAll(".packing-check b, .production-file-counts > div"));
      return {
        pageWidth: document.documentElement.scrollWidth,
        offset: scrollX,
        contentLeft,
        contentRight,
        textLeft: Math.min(...text.map((node) => node.getBoundingClientRect().left)),
        textRight: Math.max(...text.map((node) => node.getBoundingClientRect().right)),
        hitHeight: Math.min(...Array.from(element.querySelectorAll(".packing-check"), (label) => label.getBoundingClientRect().height)),
      };
    });
    expect(bounds.pageWidth).toBeLessThanOrEqual(width + 1);
    expect(bounds.offset).toBe(0);
    expect(bounds.textLeft).toBeGreaterThanOrEqual(bounds.contentLeft - 1);
    expect(bounds.textRight).toBeLessThanOrEqual(bounds.contentRight + 1);
    expect(bounds.hitHeight).toBeGreaterThanOrEqual(44);
    if (width === 390 || width === 1440)
      await card.screenshot({
        path: info.outputPath(`packing-names-${width}.png`),
      });
  }
});

test("binding cards show original filenames and file counts without duplicate order reads", async ({
  page,
}, info) => {
  await fixture(page, "binding");
  const list = page.locator(".production-list");
  await expect(list.locator(".badge")).toHaveText([
    "待装订", "待生产完成", "待生产完成", "已完成",
  ]);
  await expect(list.locator(".binding-card .selection-tick")).toHaveCount(0, { timeout: 1500 });
  await expect(list.locator(".binding-card")).toHaveText([
    "左上角单钉", "左侧双钉", "左上角单钉", "左上角单钉",
  ]);
  await expect(list.getByRole("button", { name: /左上角单钉|左侧双钉/ })).toHaveCount(0);
  await expect(
    list.getByText("实验报告（终稿）.docx", { exact: true }),
  ).toBeVisible();
  await expect(list).not.toContainText(/internal-binding-|\bCOMPLETED\b/);
  await expect(list.getByText("文件名未记录", { exact: true })).toBeVisible();
  const name = page.getByText(`${"verylong".repeat(25)}.pdf`, { exact: true });
  const countedCard = list.locator(".panel").filter({ hasText: "实验报告（终稿）.docx" });
  await expect(countedCard.getByText("10 张", { exact: true })).toBeVisible();
  await expect(countedCard.getByText("9 页", { exact: true })).toBeVisible();
  const olderCard = list.locator(".panel").filter({ has: name });
  await expect(olderCard.getByText("4 张", { exact: true })).toBeVisible();
  await expect(olderCard.getByText("12 页", { exact: true })).toBeVisible();
  const missingCounts = list.locator(".panel").filter({ hasText: "文件名未记录" }).locator(".production-file-counts dd");
  await expect(missingCounts).toHaveText(["未记录", "未记录"]);
  expect(await page.evaluate(() => (window as any).fixture.orderReads)).toEqual(["older-order"]);
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await name.evaluate((element) => {
      const card = element.closest(".panel")!;
      const content = card.getBoundingClientRect();
      const style = getComputedStyle(card);
      const text = document.createRange();
      text.selectNodeContents(element);
      const textBox = text.getBoundingClientRect();
      const facts = Array.from(card.querySelectorAll(".production-file-counts > div"), (fact) => fact.getBoundingClientRect());
      const pickup = card.querySelector(".order-pickup-line strong")!.getBoundingClientRect();
      const binding = card.querySelector(".binding-card")!.getBoundingClientRect();
      const label = card.querySelector(".binding-card > strong")!.getBoundingClientRect();
      return {
        pageWidth: document.documentElement.scrollWidth,
        offset: scrollX,
        contentLeft: content.left + parseFloat(style.paddingLeft),
        contentRight: content.right - parseFloat(style.paddingRight),
        textLeft: Math.min(textBox.left, binding.left, ...facts.map((fact) => fact.left)),
        textRight: Math.max(textBox.right, binding.right, ...facts.map((fact) => fact.right)),
        bindingLabelFits: label.left >= binding.left && label.right <= binding.right,
        overlapsPickup: textBox.top < pickup.bottom && textBox.bottom > pickup.top && textBox.left < pickup.right + 4,
        buttonHeight: card.querySelector(".binding-task-body > .btn")!.getBoundingClientRect().height,
      };
    });
    expect(bounds.pageWidth).toBeLessThanOrEqual(width + 1);
    expect(bounds.offset).toBe(0);
    expect(bounds.textLeft).toBeGreaterThanOrEqual(bounds.contentLeft - 1);
    expect(bounds.textRight).toBeLessThanOrEqual(bounds.contentRight + 1);
    expect(bounds.bindingLabelFits).toBe(true);
    expect(bounds.overlapsPickup).toBe(false);
    expect(bounds.buttonHeight).toBeGreaterThanOrEqual(44);
    if (width === 390 || width === 1440)
      await list.screenshot({
        path: info.outputPath(`binding-names-${width}.png`),
      });
  }
});

test("withdrawing a started batch requires confirmation and sends its version", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, "detail");
  await page.evaluate(() => {
    const fixture = (window as any).fixture;
    fixture.data.batches = [
      {
        ...fixture.data.batches[0],
        status: "DELIVERING",
        version: 5,
        allowedActions: ["WITHDRAW_PUBLICATION"],
      },
    ];
    fixture.refresh();
  });
  await page.getByRole("button", { name: "撤回发布", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "撤回发布" });
  const confirm = dialog.getByRole("button", { name: "确认撤回" });
  await expect(confirm).toBeDisabled();
  await dialog
    .getByRole("checkbox", { name: "我已确认所有资料尚未交给客户" })
    .check();
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await dialog.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const text = element.querySelector("textarea")!.getBoundingClientRect();
      const padding = getComputedStyle(element);
      return {
        scroll: document.documentElement.scrollWidth,
        left: text.left,
        right: text.right,
        contentLeft: box.left + parseFloat(padding.paddingLeft),
        contentRight: box.right - parseFloat(padding.paddingRight),
      };
    });
    expect(bounds.scroll).toBeLessThanOrEqual(width + 1);
    expect(bounds.left).toBeGreaterThanOrEqual(bounds.contentLeft - 1);
    expect(bounds.right).toBeLessThanOrEqual(bounds.contentRight + 1);
    if (width === 390 || width === 1440)
      await dialog.screenshot({
        path: info.outputPath(`withdraw-publication-${width}.png`),
      });
  }
  await confirm.click();
  await expect
    .poll(() => page.evaluate(() => (window as any).fixture.calls[0]))
    .toEqual({
      path: "/admin/batches/source/withdraw-publication",
      body: { expectedVersion: 5, confirmNoHandover: true, reason: "" },
    });
});


test("dispatch loads batch members beyond the general order page and sinks delivered orders", async ({ page }) => {
  await fixture(page, "detail");
  await page.evaluate(() => {
    const state = (window as any).fixture;
    const regular = state.data.orders[0];
    const urgent = { ...regular, id: "urgent", pickupCode: "URG11", priority: true };
    const delivered = { ...regular, id: "delivered", pickupCode: "FIN11", status: "DELIVERED", priority: true };
    state.batchMemberPages = {
      first: { items: [urgent], nextCursor: "0:urgent" },
      "0:urgent": { items: [delivered], nextCursor: null },
    };
    state.data.batches[0].orderIds = [delivered.id, regular.id, urgent.id];
    state.refresh();
  });
  const rows = page.locator(".batch-orders tbody tr");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("URG11");
  await expect(rows.nth(1)).toContainText("P1");
  await expect(rows.nth(2)).toContainText("FIN11");
  expect(await page.evaluate(() => (window as any).fixture.calls.map(({ path }: { path: string }) => path)))
    .toEqual(["/admin/orders?batch=source&limit=100", "/admin/orders?batch=source&limit=100&cursor=0%3Aurgent"]);
});
