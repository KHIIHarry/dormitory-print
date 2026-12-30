import { shanghaiToday } from "./slot-date-range";
import { hasCourierRole } from "./staff-roles";
import { orderListQuery } from "./order-pagination";
import { ADMIN } from "./api";
import { adminResources, adminNavAllowed } from "../admin/resources";
import { courierBatchFilters } from "./courier-batch-filters";
import type { DataState } from "./types";
export type ResourcePlan = { name: keyof DataState; path: string };
export function planResources(
  path: string,
  search: string,
  role: string | null,
  capabilities: readonly string[],
  today?: string,
): ResourcePlan[] {
  if (path.startsWith(ADMIN)) {
    if (role !== "ADMIN" || !adminNavAllowed(path, capabilities)) return [];
    const names = adminResources(path, capabilities);
    const orderId = path.slice(ADMIN.length).match(/^\/orders\/([^/]+)\/?$/)?.[1];
    const paths: Record<string, string> = {
      config: "/admin/config",
      orders: orderId
        ? `/admin/orders/${orderId}`
        : "/admin/orders" + (path.replace(/\/$/, "") === `${ADMIN}/orders` ? orderListQuery(search) : ""),
      batches: path.replace(/\/$/, "") === ADMIN
        ? `/admin/batches?date=${today ?? shanghaiToday()}`
        : "/admin/batches",
      staff: "/admin/staff",
      exceptions: "/admin/exceptions",
      trash: "/admin/trash",
      audit: "/admin/audit-logs",
    };
    const result: ResourcePlan[] = names.map((name) => ({
      name,
      path: paths[name],
    }));
    if (path === `${ADMIN}/map`)
      result.push({ name: "config", path: "/public/config" });
    if (path === `${ADMIN}/map` || names.includes("orders"))
      result.push({ name: "buildings", path: "/public/map" });
    if (
      path === `${ADMIN}/slots` ||
      path === `${ADMIN}/orders` ||
      path.startsWith(`${ADMIN}/orders/`) ||
      path.startsWith(`${ADMIN}/batches`)
    )
      result.push({
        name: "slots",
        path:
          capabilities.includes("*") || capabilities.includes("delivery.manage")
            ? "/admin/slots"
            : "/public/slots",
      });
    return result;
  }
  if (path.startsWith("/courier")) {
    if (path.includes("/account") || path.endsWith("/login") || /^\/courier\/pickup\/?$/.test(path)) return [];
    if (!role || !hasCourierRole({role, capabilities})) return [];
    const detail = path.match(/^\/courier\/(orders|batches)\/([^/]+)/);
    let taskPath: string;
    if (detail) taskPath = `/courier/${detail[1]}/${detail[2]}`;
    else {
      const { date, status } = courierBatchFilters(search, today);
      const filters = new URLSearchParams({ date });
      if (status) filters.set("status", status);
      taskPath = `/courier/batches?${filters}`;
    }
    return [
      { name: "orders", path: taskPath },
      { name: "buildings", path: "/public/map" },
      { name: "slots", path: "/public/slots" },
    ];
  }
  if (!path.startsWith("/u")) return [];
  const result: ResourcePlan[] = [{ name: "config", path: "/public/config" }];
  if (path.startsWith("/u/orders")) {
    const id = path.match(/^\/u\/orders\/([^/]+)/)?.[1];
    result.push({
      name: "orders",
      path: id
        ? `/orders/${encodeURIComponent(decodeURIComponent(id))}`
        : "/customer/orders",
    });
  }
  if (path === "/u/orders")
    result.push({ name: "buildings", path: "/public/map" });
  if (path === "/u/review" || path.startsWith("/u/orders/"))
    result.push(
      { name: "buildings", path: "/public/map" },
      { name: "slots", path: "/public/slots" },
    );
  return result;
}
export async function loadIndependently<T>(
  plan: ResourcePlan[],
  load: (resource: ResourcePlan) => Promise<T>,
  success: (resource: ResourcePlan, data: T) => void,
  failure: (resource: ResourcePlan, error: unknown) => void,
) {
  await Promise.all(
    plan.map(async (resource) => {
      try {
        success(resource, await load(resource));
      } catch (error) {
        failure(resource, error);
      }
    }),
  );
}
