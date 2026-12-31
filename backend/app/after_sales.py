from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import Field, StrictInt, model_validator
from sqlalchemy import func, or_, select

from .commerce import add_history, quote_view
from .core import Actor, AdminOrderPickup, DTO, DomainError, Envelope, actor_dep, admin_order_pickup, audit, authorize_order, lock, ok, require_admin, touch
from .db import get_db
from .refund_math import NetUnits, remaining_units
from .models import (AfterSale, Asset, OrderFile, BindingTask, BusinessException, DeliveryAssignment, DeliveryBatch, DeliveryProof,
    DeliverySlot, Order, PackingTask, PrintAttempt, PrintTask, Quote, Refund, utcnow)

from .work_queue import order_work_rank_sql

router=APIRouter()
OPEN_STATUSES=('REQUESTED','REVIEW_PENDING','REFUND_APPROVED','REPRINTING','REPRINT_READY')


class AffectedItem(DTO):
    line_key:str
    quantity:StrictInt=Field(gt=0)


class CaseInput(DTO):
    responsibility:Literal['CUSTOMER','MERCHANT']
    solution:Literal['REFUND','REPRINT']
    reason:str=Field(min_length=1,max_length=2000)
    affected_items:list[AffectedItem]=Field(default_factory=list,max_length=200)
    expected_version:StrictInt|None=None


class AdminCaseInput(CaseInput):
    expected_version: StrictInt


class ReviewInput(DTO):
    expected_version:StrictInt
    decision:Literal['APPROVE','REJECT']
    solution:Literal['REFUND','REPRINT']|None=None
    approved_cents:StrictInt|None=Field(default=None,ge=0)
    adjustment_basis:str=Field(default='',max_length=2000)
    reason:str=Field(min_length=1,max_length=2000)

    @model_validator(mode='after')
    def custom_amount_basis(self):
        if self.approved_cents is not None and not self.adjustment_basis.strip():
            raise ValueError('自定义退款金额必须填写依据；使用系统建议金额时省略approvedCents')
        return self


class PreviewInput(DTO):
    affected_items:list[AffectedItem]=Field(default_factory=list,max_length=200)


class RefundInput(DTO):
    expected_version:StrictInt
    amount_cents:StrictInt=Field(ge=0)
    reason:str=Field(min_length=1,max_length=2000)


class ChoiceInput(DTO):
    expected_version:StrictInt
    solution:Literal['REFUND','REPRINT']


class CaseAction(DTO):
    expected_version:StrictInt
    reason:str=Field(min_length=1,max_length=2000)


class CaseView(DTO):
    id:str
    order_id:str
    version:int
    status:str
    source:str
    responsibility:str
    solution:str
    reason:str
    suggested_cents:int
    approved_cents:int|None=None
    adjustment_basis:str
    data:dict
    created_at:str


class AdminCaseView(CaseView):
    admin_pickup:AdminOrderPickup|None=None
    order_code:str|None=None


class AdminCaseList(DTO):
    items:list[AdminCaseView]
    next_cursor:str|None=None


class CaseList(DTO):
    items:list[CaseView]
    next_cursor:str|None=None


class RefundPreview(DTO):
    suggested_cents:int
    remaining_cash_cents:int
    affected_items:list[AffectedItem]


def case_view(case,admin=False, *, db=None, actor=None, order=None):
    data=dict(case.data or {})
    if not admin:
        data={k:v for k,v in data.items() if k in ('affectedItems','reviewReason','reviewedAt','refundRecordedAt','refundAmountCents','customerChoiceAt','completedAt','reprintTaskIds')}
    result={'id':case.id,'orderId':case.order_id,'version':case.version,'status':case.status,
        'source':case.source,'responsibility':case.responsibility,'solution':case.solution,'reason':case.reason,
        'suggestedCents':case.suggested_cents,'approvedCents':case.approved_cents,
        'adjustmentBasis':case.adjustment_basis,'data':data,'createdAt':case.created_at.isoformat()}
    if admin and db is not None and actor is not None:
        order=order or db.get(Order,case.order_id)
        if order is not None:
            result['adminPickup']=admin_order_pickup(order,actor)
            result['orderCode']=order.pickup_code
    return result


class SaleOrderMatch(DTO):
    id: str
    pickup_code: str
    nickname: str
    status: str
    created_at: datetime
    total_cents: int


class SaleOrderMatches(DTO):
    items: list[SaleOrderMatch]
    has_more: bool


class RefundLine(DTO):
    line_key: str
    label: str
    unit: str
    remaining_quantity: int
    unit_cents: int
    extra_cent_units: int

    def amount(self, quantity):
        return NetUnits(self.unit_cents, self.extra_cent_units).amount(quantity)


class SaleOrderOptions(SaleOrderMatch):
    version: int
    started: bool
    settled: bool
    open_case_id: str | None
    fully_refunded: bool
    cash_received_cents: int
    refunded_cents: int
    remaining_cash_cents: int
    delivery_fee_cents: int
    lines: list[RefundLine]


def _order_match(order):
    return dict(id=order.id, pickup_code=order.pickup_code, nickname=order.nickname,
                status=order.status, created_at=order.created_at, total_cents=order.total_cents)


@router.get('/admin/after-sale-orders', response_model=Envelope[SaleOrderMatches])
def search_sale_orders(q: str = Query(min_length=1, max_length=100), offset: int = Query(0, ge=0),
                       db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'payment.manage')
    term = q.strip()
    if not term:
        return ok({'items': [], 'hasMore': False})
    exact = or_(func.lower(Order.pickup_code) == term.lower(), func.lower(Order.id) == term.lower())
    pickup_match = Order.pickup_code.icontains(term, autoescape=True)
    matches = or_(pickup_match, Order.id.icontains(term, autoescape=True))
    rows = db.scalars(select(Order).where(Order.deleted_at.is_(None), matches)
                      .order_by(exact.desc(), pickup_match.desc(), Order.created_at.desc(), Order.id)
                      .offset(offset).limit(11)).all()
    return ok(SaleOrderMatches(items=[SaleOrderMatch(**_order_match(o)) for o in rows[:10]],
                               has_more=len(rows) > 10))


def _previous_units(db, order, exclude_case=None):
    # Only completed, itemised refunds have consumed specific units.
    query = select(Refund.data).where(Refund.order_id == order.id, Refund.amount_cents > 0)
    if exclude_case:
        query = query.where(Refund.after_sale_id != exclude_case)
    used = {}
    for data in db.scalars(query):
        for item in (data or {}).get('affectedItems', []):
            key = item['lineKey']
            used[key] = used.get(key, 0) + item['quantity']
    return used


def _refund_lines(quote, used, names=None):
    discounts = {row['lineKey']: row['amountCents'] for row in quote.get('discountAllocations', [])}
    units = {'SHEET': '张', 'BOOKLET': '份', 'PIECE': '枚'}
    labels = {'A4': 'A4 打印', 'PHOTO': '照片', 'BINDING': '装订'}
    result = {}
    for index, line in enumerate(quote.get('lines', []), 1):
        key, count = line['key'], line['quantity']
        if not count:
            continue
        net = line['amountCents'] - discounts.get(key, 0)
        previous = used.get(key, 0)
        allocation = remaining_units(net, count, previous)
        label = '回形针' if line.get('unit') == 'PIECE' else labels.get(line.get('service'), '打印')
        name = (names or {}).get(key.rsplit(':', 1)[0])
        result[key] = RefundLine(
            line_key=key, label=f'{index}. {label}' + (f' · {name}' if name else ''),
            unit=units.get(line.get('unit'), '张'), remaining_quantity=max(0, count - previous),
            unit_cents=allocation.unit_cents, extra_cent_units=allocation.extra_cent_units)
    return result


def calculate_refund(quote, affected_items, used=None):
    lines = _refund_lines(quote, used or {})
    if not affected_items:
        return sum(row.amount(row.remaining_quantity) for row in lines.values()) + (quote.get('deliveryFeeCents') or 0)
    result = 0
    for raw in affected_items:
        item = raw.model_dump(by_alias=True) if isinstance(raw, DTO) else raw
        line = lines.pop(item['lineKey'], None)
        if not line:
            raise DomainError('REFUND_ITEMS_INVALID', '受影响项目重复或不属于原报价', 422)
        quantity = item['quantity']
        if type(quantity) is not int or not 0 < quantity <= line.remaining_quantity:
            raise DomainError('REFUND_ITEMS_INVALID', '受影响数量超出剩余可退数量', 422)
        result += line.amount(quantity)
    return result


def _suggestion(db, order, items, exclude_case=None):
    remaining = order.cash_received_cents - order.refunded_cents
    # A whole-order cancellation returns the actual balance, even for an accepted payment variance.
    if not items:
        return remaining
    quote = quote_view(db.get(Quote, order.quote_id))
    return min(remaining, calculate_refund(quote, items, _previous_units(db, order, exclude_case)))


def _open_case(db, order):
    return db.scalar(select(AfterSale.id).where(AfterSale.order_id == order.id,
                     AfterSale.deleted_at.is_(None), AfterSale.status.in_(OPEN_STATUSES)))


def _fully_refunded(db, order):
    if order.cash_received_cents:
        return order.refunded_cents >= order.cash_received_cents
    return bool(db.scalar(select(Refund.id).where(Refund.order_id == order.id).limit(1)))


@router.get('/admin/orders/{order_id}/after-sale-options', response_model=Envelope[SaleOrderOptions])
def sale_order_options(order_id: str, db=Depends(get_db), actor: Actor = Depends(actor_dep)):
    require_admin(actor, 'payment.manage')
    order = db.get(Order, order_id)
    if not order or order.deleted_at:
        raise DomainError('NOT_FOUND', '订单不可访问', 404)
    quote = quote_view(db.get(Quote, order.quote_id))
    names = dict(db.execute(select(OrderFile.client_file_id, Asset.name).join(Asset, Asset.id == OrderFile.asset_id)
                            .where(OrderFile.order_id == order.id, OrderFile.revision == order.content_revision)).all())
    lines = _refund_lines(quote, _previous_units(db, order), names)
    return ok(SaleOrderOptions(**_order_match(order), version=order.version, started=bool(order.actual_started_at),
              settled=bool(order.settlement_kind), open_case_id=_open_case(db, order), fully_refunded=_fully_refunded(db, order),
              cash_received_cents=order.cash_received_cents, refunded_cents=order.refunded_cents,
              remaining_cash_cents=order.cash_received_cents - order.refunded_cents,
              delivery_fee_cents=quote.get('deliveryFeeCents') or 0, lines=list(lines.values())))


def _pending_attempts(db,order):
    return db.scalar(select(PrintAttempt.id).join(PrintTask,PrintTask.id==PrintAttempt.task_id)
        .where(PrintTask.order_id==order.id,PrintTask.active.is_(True),PrintTask.file_id.is_not(None),PrintAttempt.outcome.is_(None)).limit(1))


def _sync_refund_lock(db, order):
    # Review blocks fulfillment. Once approved, only cancellation of the
    # remaining balance needs to keep it blocked until the cash is recorded.
    db.flush()
    remaining = order.cash_received_cents - order.refunded_cents
    order.refund_locked = bool(db.scalar(select(AfterSale.id).where(
        AfterSale.order_id == order.id,
        AfterSale.deleted_at.is_(None),
        AfterSale.solution == 'REFUND',
        AfterSale.status.in_(('REQUESTED', 'REVIEW_PENDING', 'REFUND_APPROVED')),
        or_(
            AfterSale.status != 'REFUND_APPROVED',
            AfterSale.responsibility != 'MERCHANT',
            AfterSale.approved_cents.is_(None),
            AfterSale.approved_cents < 0,
            AfterSale.approved_cents >= remaining,
        ),
    ).limit(1)))
    touch(order)


def create_case(db,actor,order,body,admin=False):
    if not admin:authorize_order(db,actor,order,'ORDER_AFTER_SALES')
    else:require_admin(actor,'payment.manage')
    if not order.settlement_kind:
        raise DomainError('SETTLEMENT_REQUIRED','尚未结算订单请直接撤销；实际转款可联系管理员核对',409)
    if order.deleted_at:
        raise DomainError('NOT_FOUND','订单不可访问',404)
    if body.responsibility=='CUSTOMER' and (order.actual_started_at or body.solution!='REFUND'):
        raise DomainError('PRODUCTION_ALREADY_STARTED','实际打印开始后不支持客户自身原因退款；新增内容请新下单',409)
    if not body.reason.strip():
        raise DomainError('REASON_REQUIRED', '请填写售后原因', 422)
    if _open_case(db, order):
        raise DomainError('AFTER_SALE_ALREADY_OPEN','已有未结束售后，请先处理当前申请',409)
    if _fully_refunded(db, order):
        raise DomainError('ALREADY_FULLY_REFUNDED','该单已全额退款或已取消零元结算',409)
    items = [item.model_dump(by_alias=True) for item in body.affected_items] if body.responsibility == 'MERCHANT' else []
    suggested = _suggestion(db, order, items)
    case=AfterSale(order_id=order.id,source='ADMIN' if admin else 'CUSTOMER',actor_id=actor.id,
        responsibility=body.responsibility,solution=body.solution,reason=body.reason.strip(),suggested_cents=suggested,
        data={'affectedItems':items,'orderVersionAtRequest':order.version,'quoteId':order.quote_id})
    db.add(case);db.flush()
    if body.solution=='REFUND':order.refund_locked=True
    touch(order);add_history(order,'售后申请已受理','等待管理员核实；申请不代表已批准或已退款')
    audit(db,actor,'AFTER_SALE_REQUESTED','AFTER_SALE',case.id,data={'source':case.source,'solution':case.solution})
    from .growth import notify_admin_after_sale_created
    notify_admin_after_sale_created(db,order,case)
    return case


@router.post('/orders/{order_id}/after-sales',response_model=Envelope[CaseView])
def customer_create(order_id:str,body:CaseInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=lock(db,Order,order_id,body.expected_version)
    return ok(case_view(create_case(db,actor,order,body)))


@router.post('/admin/orders/{order_id}/after-sales',response_model=Envelope[AdminCaseView])
def admin_create(order_id:str,body:AdminCaseInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage');order=lock(db,Order,order_id,body.expected_version)
    return ok(case_view(create_case(db,actor,order,body,True),True,db=db,actor=actor,order=order))


@router.get('/orders/{order_id}/after-sales',response_model=Envelope[CaseList])
def customer_list(order_id:str,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=db.get(Order,order_id);authorize_order(db,actor,order)
    return ok({'items':[case_view(row) for row in db.scalars(select(AfterSale).where(
        AfterSale.order_id==order.id,AfterSale.deleted_at.is_(None)).order_by(AfterSale.created_at.desc()))],'nextCursor':None})


@router.get('/admin/after-sales',response_model=Envelope[AdminCaseList])
def admin_list(status:str|None=None,q:str|None=None,cursor:int|None=None,limit:int=Query(default=50,ge=1,le=100),db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage')
    query = select(AfterSale, Order).outerjoin(Order, AfterSale.order_id == Order.id).where(
        AfterSale.deleted_at.is_(None))
    if status:
        query = query.where(AfterSale.status == status)
    if term := (q or '').strip():
        query = query.where(or_(*(column.icontains(term, autoescape=True) for column in
                                (Order.pickup_code, AfterSale.order_id, AfterSale.id, AfterSale.reason))))
    rank = order_work_rank_sql(AfterSale.status.notin_(OPEN_STATUSES))
    offset = max(0, cursor or 0)
    cases = db.execute(query.order_by(rank, AfterSale.created_at.desc(), AfterSale.id)
                       .offset(offset).limit(limit + 1)).all()
    return ok({'items': [case_view(case, True, db=db, actor=actor, order=order) for case, order in cases[:limit]],
               'nextCursor': str(offset + limit) if len(cases) > limit else None})


@router.get('/after-sales/{case_id}',response_model=Envelope[CaseView])
def get_case(case_id:str,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    case=db.get(AfterSale,case_id)
    _require_live_case(case)
    authorize_order(db,actor,db.get(Order,case.order_id))
    return ok(case_view(case,False))


@router.get('/admin/after-sales/{case_id}',response_model=Envelope[AdminCaseView])
def admin_get_case(case_id:str,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor)
    if '*' not in actor.capabilities and not actor.capabilities.intersection({'payment.manage','production.manage'}):
        raise DomainError('FORBIDDEN','账号未获售后查看权限',403)
    case=db.get(AfterSale,case_id)
    _require_live_case(case)
    return ok(case_view(case,True,db=db,actor=actor))


@router.post('/orders/{order_id}/after-sales/{case_id}/choice',response_model=Envelope[CaseView])
def change_choice(order_id:str,case_id:str,body:ChoiceInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=lock(db,Order,order_id);authorize_order(db,actor,order,'ORDER_AFTER_SALES')
    case=lock(db,AfterSale,case_id,body.expected_version)
    _require_live_case(case)
    if case.order_id!=order.id or case.status not in ('REQUESTED','REVIEW_PENDING'):
        raise DomainError('INVALID_TRANSITION','当前售后不能更改处理选择',409)
    if case.responsibility=='CUSTOMER' and body.solution!='REFUND':
        raise DomainError('INVALID_SOLUTION','客户新增内容须新下单',422)
    case.solution=body.solution;case.data={**case.data,'customerChoiceAt':utcnow().isoformat()};touch(case)
    _sync_refund_lock(db, order)
    return ok(case_view(case))


def _require_live_case(case):
    if case is None or case.deleted_at is not None:
        raise DomainError('NOT_FOUND','售后申请不存在',404)


def _lock_case_order(db,case_id,expected_version=None):
    # Match customer mutations: parent order first, then the case. Reading only
    # the FK before locking avoids holding a case lock while waiting for Order.
    order_id=db.scalar(select(AfterSale.order_id).where(AfterSale.id==case_id))
    if order_id is None:raise DomainError('NOT_FOUND','售后申请不存在',404)
    order=lock(db,Order,order_id)
    case=lock(db,AfterSale,case_id,expected_version)
    _require_live_case(case)
    if order.deleted_at is not None:
        raise DomainError('NOT_FOUND','订单不可访问',404)
    return case,order


def _refresh_affected_batches(db,batch_ids):
    from .delivery import refresh_batch
    # Session autoflush is disabled: projections must see deactivations first.
    db.flush()
    for batch_id in sorted(batch_ids):
        lock(db,DeliveryBatch,batch_id)
        refresh_batch(db,batch_id)


@router.post('/admin/after-sales/{case_id}/refund-preview',response_model=Envelope[RefundPreview])
def preview_refund(case_id:str,body:PreviewInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage');case,order=_lock_case_order(db,case_id)
    items=[item.model_dump(by_alias=True) for item in body.affected_items] if body.affected_items else case.data.get('affectedItems',[])
    if case.responsibility == 'CUSTOMER':
        items = []
    amount = _suggestion(db, order, items, case.id)
    return ok({'suggestedCents':amount,
        'remainingCashCents':order.cash_received_cents-order.refunded_cents,'affectedItems':items})


def review_case(db,actor,case,body):
    require_admin(actor,'payment.manage')
    _require_live_case(case)
    order=lock(db,Order,case.order_id)
    if case.status not in ('REQUESTED','REVIEW_PENDING'):
        raise DomainError('INVALID_TRANSITION','该售后已审核，请核实已有结果',409)
    if body.decision=='REJECT':
        case.status='REJECTED';case.data={**case.data,'reviewReason':body.reason,'reviewedAt':utcnow().isoformat()}
        touch(case);_sync_refund_lock(db, order)
        audit(db,actor,'AFTER_SALE_REJECTED','AFTER_SALE',case.id,body.reason)
        return case
    if body.solution and body.solution!=case.solution:
        raise DomainError('CUSTOMER_CHOICE_REQUIRED','处理方式须与客户选择一致；请先由客户确认',409)
    if case.responsibility=='CUSTOMER':
        if order.actual_started_at:
            raise DomainError('PRODUCTION_ALREADY_STARTED','实际开印后不支持客户自身原因退款',409)
        if _pending_attempts(db,order):
            raise DomainError('PRINT_ATTEMPT_UNRESOLVED','有未结打印尝试，请先核实实体开印情况',409)
    if case.solution=='REFUND':
        amount=case.suggested_cents if body.approved_cents is None else body.approved_cents
        if amount>order.cash_received_cents-order.refunded_cents:
            raise DomainError('REFUND_EXCEEDS_CASH','累计现金退款不能超过实收',422)
        if case.responsibility=='CUSTOMER' and amount!=order.cash_received_cents-order.refunded_cents:
            raise DomainError('FULL_REFUND_REQUIRED','未开印的自身原因取消按已批准规则全额退款',422)
        case.approved_cents=amount;case.adjustment_basis=body.adjustment_basis.strip();case.status='REFUND_APPROVED'
    else:
        if case.responsibility!='MERCHANT':raise DomainError('INVALID_SOLUTION','免费重做须核实商家责任',422)
        if _pending_attempts(db,order):raise DomainError('PRINT_ATTEMPT_UNRESOLVED','请先核实未结打印尝试',409)
        # Rework preserves original artifacts and all old attempts/proofs, starting a new execution.
        task_ids=[]
        for task in db.scalars(select(PrintTask).where(PrintTask.order_id==order.id,PrintTask.active.is_(True),PrintTask.file_id.is_not(None)).with_for_update()):
            task.status='EXCEPTION';task.settings={**task.settings,'afterSaleId':case.id};touch(task);task_ids.append(task.id)
        for binding in db.scalars(select(BindingTask).where(BindingTask.order_id==order.id)):
            binding.status='WAITING_PRINT';touch(binding)
        packing=db.scalar(select(PackingTask).where(PackingTask.order_id==order.id))
        if packing:packing.status='BLOCKED';touch(packing)
        affected_batches=set()
        for assignment in db.scalars(select(DeliveryAssignment).where(DeliveryAssignment.order_id==order.id,DeliveryAssignment.active.is_(True)).order_by(DeliveryAssignment.id).with_for_update()):
            affected_batches.add(assignment.batch_id)
            assignment.active=False
            if assignment.status not in ('DELIVERED','CANCELLED'):assignment.status='EXCEPTION'
            touch(assignment)
        _refresh_affected_batches(db,affected_batches)
        order.status='PENDING_PRINT';order.packing_status='BLOCKED'
        if order.fulfillment_method == 'PICKUP':
            data = dict(order.data or {})
            data.pop('pickedUpAt', None)
            data.pop('pickupReadyAt', None)
            order.data = data
        case.status='REPRINTING';case.data={**case.data,'reprintTaskIds':task_ids}
        db.add(BusinessException(order_id=order.id,type='AFTER_SALE_REPRINT',reason='商家责任售后重做，完成核对后重新安排交付',blocks_delivery=True,data={'afterSaleId':case.id}))
    case.data={**case.data,'reviewReason':body.reason,'reviewedAt':utcnow().isoformat(),'reviewedBy':actor.staff_id}
    touch(case)
    _sync_refund_lock(db, order)
    add_history(order,'售后已审核','请按客户确认的方式处理；退款批准不代表已完成线下退款')
    audit(db,actor,'AFTER_SALE_APPROVED','AFTER_SALE',case.id,body.reason,
        {'suggestedCents':case.suggested_cents,'approvedCents':case.approved_cents,'adjusted':body.approved_cents is not None})
    return case


@router.post('/admin/after-sales/{case_id}/review',response_model=Envelope[AdminCaseView])
def review(case_id:str,body:ReviewInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage');case,order=_lock_case_order(db,case_id,body.expected_version)
    return ok(case_view(review_case(db,actor,case,body),True,db=db,actor=actor))


def record_refund(db,actor,case,body):
    require_admin(actor,'payment.manage');order=lock(db,Order,case.order_id)
    _require_live_case(case)
    if case.status!='REFUND_APPROVED' or body.amount_cents!=case.approved_cents:
        raise DomainError('REFUND_APPROVAL_MISMATCH','实际退款须与本次批准金额一致',409)
    if order.refunded_cents+body.amount_cents>order.cash_received_cents:
        raise DomainError('REFUND_EXCEEDS_CASH','累计现金退款不能超过实收',422)
    if case.responsibility=='CUSTOMER' and (order.actual_started_at or _pending_attempts(db,order)):
        raise DomainError('PRODUCTION_REVIEW_REQUIRED','请先核实是否已实际开印',409)
    row=Refund(order_id=order.id,after_sale_id=case.id,amount_cents=body.amount_cents,staff_id=actor.staff_id,reason=body.reason,
        data={'affectedItems':case.data.get('affectedItems',[]),'suggestedCents':case.suggested_cents,'adjustmentBasis':case.adjustment_basis})
    db.add(row);db.flush()
    order.refunded_cents+=body.amount_cents
    full=order.refunded_cents==order.cash_received_cents
    if full and order.status not in ('DELIVERED', 'PICKED_UP'):
        slot=lock(db,DeliverySlot,order.confirmed_slot_id) if order.confirmed_slot_id else None
        order.status='CANCELLED'
        affected_batches=set()
        for assignment in db.scalars(select(DeliveryAssignment).where(DeliveryAssignment.order_id==order.id,DeliveryAssignment.active.is_(True)).order_by(DeliveryAssignment.id).with_for_update()):
            affected_batches.add(assignment.batch_id)
            assignment.active=False
            if assignment.status!='DELIVERED':assignment.status='CANCELLED'
            touch(assignment)
        _refresh_affected_batches(db,affected_batches)
        if slot is not None:
            if slot.occupied>0:slot.occupied-=1;touch(slot)
        for task in db.scalars(select(PrintTask).where(PrintTask.order_id==order.id,PrintTask.active.is_(True))):
            task.active=False
            if task.status!='COMPLETED':task.status='VOIDED'
            touch(task)
    case.status='REFUNDED'
    case.data={**case.data,'refundRecordedAt':utcnow().isoformat(),'refundAmountCents':body.amount_cents,'refundId':row.id}
    touch(case);_sync_refund_lock(db, order)
    from .growth import on_refund
    on_refund(db,order,row)
    from .payroll import on_refund as update_wages_for_refund
    update_wages_for_refund(db,order,row)
    from .growth import notify_order_event
    notify_order_event(db,order,'STATUS_UPDATED')
    add_history(order,'零元结算已取消' if order.cash_received_cents==0 else '管理员已登记线下退款',
        '保留原报价、结算和处理历史；补偿券及邀请奖励按规则处理')
    audit(db,actor,'REFUND_RECORDED','REFUND',row.id,body.reason,{'amountCents':row.amount_cents})
    return case


@router.post('/admin/after-sales/{case_id}/record-refund',response_model=Envelope[AdminCaseView])
def record(case_id:str,body:RefundInput,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'payment.manage');case,order=_lock_case_order(db,case_id,body.expected_version)
    return ok(case_view(record_refund(db,actor,case,body),True,db=db,actor=actor))


@router.post('/admin/after-sales/{case_id}/reprint-ready',response_model=Envelope[AdminCaseView])
def reprint_ready(case_id:str,body:CaseAction,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'production.manage');case,order=_lock_case_order(db,case_id,body.expected_version)
    if case.status!='REPRINTING' or order.packing_status!='PACKED':
        raise DomainError('PACKING_REQUIRED','重做须全部生产及人工装袋完成',409)
    tasks=list(db.scalars(select(PrintTask).where(PrintTask.id.in_(case.data.get('reprintTaskIds',[])))))
    if not tasks or any(task.status!='COMPLETED' for task in tasks):raise DomainError('PRODUCTION_INCOMPLETE','重做任务未完成',409)
    for exception in db.scalars(select(BusinessException).where(
            BusinessException.order_id == order.id, BusinessException.type == 'AFTER_SALE_REPRINT',
            BusinessException.status.in_(('OPEN', 'IN_PROGRESS')))):
        if exception.data.get('afterSaleId')==case.id:exception.status='RESOLVED';touch(exception)
    case.status='REPRINT_READY';touch(case)
    if order.fulfillment_method == 'PICKUP':
        from .production import refresh_production

        refresh_production(db, order)
    audit(db,actor,'REPRINT_READY','AFTER_SALE',case.id,body.reason)
    return ok(case_view(case,True,db=db,actor=actor))


@router.post('/admin/after-sales/{case_id}/complete',response_model=Envelope[AdminCaseView])
def complete_case(case_id:str,body:CaseAction,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    require_admin(actor,'production.manage');case,order=_lock_case_order(db,case_id,body.expected_version)
    proof=db.scalar(select(DeliveryProof).where(DeliveryProof.order_id==order.id,DeliveryProof.created_at>=case.created_at).order_by(DeliveryProof.created_at.desc()).limit(1))
    if order.fulfillment_method == 'PICKUP':
        picked_up = (order.data or {}).get('pickedUpAt')
        fulfilled = order.status == 'PICKED_UP' and bool(
            picked_up and datetime.fromisoformat(picked_up) >= case.created_at)
    else:
        fulfilled = order.status == 'DELIVERED' and proof is not None
    if case.status != 'REPRINT_READY' or not fulfilled:
        raise DomainError('REDELIVERY_REQUIRED','免费重做尚未完成重新交付',409)
    case.status='COMPLETED';case.data={**case.data,'completedAt':utcnow().isoformat()};touch(case)
    audit(db,actor,'AFTER_SALE_COMPLETED','AFTER_SALE',case.id,body.reason)
    return ok(case_view(case,True,db=db,actor=actor))


@router.post('/orders/{order_id}/after-sales/{case_id}/withdraw',response_model=Envelope[CaseView])
def withdraw_case(order_id:str,case_id:str,body:CaseAction,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
    order=lock(db,Order,order_id);authorize_order(db,actor,order,'ORDER_AFTER_SALES');case=lock(db,AfterSale,case_id,body.expected_version)
    _require_live_case(case)
    if case.order_id!=order.id or case.status not in ('REQUESTED','REVIEW_PENDING'):
        raise DomainError('INVALID_TRANSITION','该申请当前不能撤回',409)
    case.status='CANCELLED';touch(case);_sync_refund_lock(db, order)
    audit(db,actor,'AFTER_SALE_WITHDRAWN','AFTER_SALE',case.id,body.reason)
    return ok(case_view(case))
