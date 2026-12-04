"""Ordering shared by the operational queues."""

from sqlalchemy import case

from .models import Order

FINISHED_ORDER_STATUSES = ('DELIVERED', 'CANCELLED')
FINISHED_BATCH_STATUSES = ('COMPLETED', 'CANCELLED')


def order_priority(order: Order) -> bool:
    return (order.data or {}).get('priority') is True


def work_rank(finished: bool, priority: bool) -> int:
    return 2 if finished else 0 if priority else 1


def order_work_rank(order: Order) -> int:
    return work_rank(order.status in FINISHED_ORDER_STATUSES, order_priority(order))


def order_work_rank_sql(finished):
    return case((finished, 2), (Order.data['priority'].as_boolean().is_(True), 0), else_=1)
