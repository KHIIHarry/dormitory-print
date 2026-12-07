import type { Batch, Order } from "./types";

export function workRank(finished: boolean, priority?: boolean) {
  return finished ? 2 : priority ? 0 : 1;
}

function orderFinished(status: Order["status"]) {
  return status === "DELIVERED" || status === "PICKED_UP" || status === "CANCELLED";
}

export function adminOrderRank(order: Pick<Order, "status" | "priority">) {
  return Number(orderFinished(order.status) || !order.priority);
}

export function deliveryOrderWorkRank(order: Order) {
  const status = order.assignment?.status;
  return status === "DELIVERED" || status === "PICKED_UP" || status === "CANCELLED"
    ? 2
    : workRank(orderFinished(order.status), order.priority);
}

export function batchWorkRank(batch: Batch, orders: readonly Order[]) {
  return workRank(
    batch.status === "COMPLETED" || batch.status === "CANCELLED",
    batch.hasPriorityOrders ?? orders.some(
      (order) => batch.orderIds.includes(order.id) && deliveryOrderWorkRank(order) === 0,
    ),
  );
}
