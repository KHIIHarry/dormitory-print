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

function finishTime(value?: string | null) {
  return value ? Date.parse(value) || 0 : 0;
}

export function compareDeliveryOrders(a: Order, b: Order) {
  const rank = deliveryOrderWorkRank(a);
  return rank - deliveryOrderWorkRank(b) || (rank === 2
    ? finishTime(b.assignment?.deliveredAt ?? b.proof?.deliveredAt) -
      finishTime(a.assignment?.deliveredAt ?? a.proof?.deliveredAt)
    : 0);
}

export function compareDeliveryBatches(orders: readonly Order[]) {
  return (a: Batch, b: Batch) => {
    const rank = batchWorkRank(a, orders);
    return rank - batchWorkRank(b, orders) || (rank === 2
      ? finishTime(b.completedAt ?? b.updatedAt) - finishTime(a.completedAt ?? a.updatedAt)
      : 0);
  };
}
