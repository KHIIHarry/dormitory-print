"""Ordering shared by the operational queues."""

from sqlalchemy import case

from .models import Order

FINISHED_ORDER_STATUSES = ('DELIVERED', 'PICKED_UP', 'CANCELLED')
FINISHED_BATCH_STATUSES = ('COMPLETED', 'CANCELLED')


def order_priority(order: Order) -> bool:
    return (order.data or {}).get('priority') is True


def work_rank(finished: bool, priority: bool) -> int:
    return 2 if finished else 0 if priority else 1


def admin_order_rank(order: Order) -> int:
    return int(order.status in FINISHED_ORDER_STATUSES or not order_priority(order))


def admin_order_rank_sql():
    pinned = Order.status.notin_(FINISHED_ORDER_STATUSES) & Order.data['priority'].as_boolean().is_(True)
    return case((pinned, 0), else_=1)


def order_work_rank_sql(finished):
    return case((finished, 2), (Order.data['priority'].as_boolean().is_(True), 0), else_=1)
