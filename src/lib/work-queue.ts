import type { Batch, Order } from "./types";

export function workRank(finished: boolean, priority?: boolean) {
  return finished ? 2 : priority ? 0 : 1;
}

export function orderWorkRank(order: Pick<Order, "status" | "priority">) {
  return workRank(
    order.status === "DELIVERED" || order.status === "CANCELLED",
    order.priority,
  );
}

export function deliveryOrderWorkRank(order: Order) {
  const status = order.assignment?.status;
  return status === "DELIVERED" || status === "CANCELLED"
    ? 2
    : orderWorkRank(order);
}

export function batchWorkRank(batch: Batch, orders: readonly Order[]) {
  return workRank(
    batch.status === "COMPLETED" || batch.status === "CANCELLED",
    batch.hasPriorityOrders ?? orders.some(
      (order) => batch.orderIds.includes(order.id) && deliveryOrderWorkRank(order) === 0,
    ),
  );
}
