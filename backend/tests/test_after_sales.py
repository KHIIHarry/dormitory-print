from datetime import timedelta
import pytest

from app.core import Actor,DomainError
from app.models import AfterSale,Order,utcnow
from test_commerce import ready_preparation


def test_refund_suggestion_uses_original_net_line_allocation():
    from app.after_sales import calculate_refund
    quote={'lines':[{'key':'a','quantity':3,'amountCents':100},{'key':'b','quantity':1,'amountCents':40}],
           'discountAllocations':[{'lineKey':'a','amountCents':10},{'lineKey':'b','amountCents':0}]}
    assert calculate_refund(quote,[{'lineKey':'a','quantity':2}])==60
    assert calculate_refund(quote,[])==130


def test_custom_refund_requires_adjustment_basis():
    from app.after_sales import ReviewInput
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        ReviewInput.model_validate({'expectedVersion':1,'decision':'APPROVE','approvedCents':50,'reason':'核实'})


def test_self_reason_refund_rejected_after_actual_start(db,ready_preparation):
    from app.after_sales import create_case,CaseInput
    from app.commerce import submit_order,OrderSubmit
    actor,prep,artifact,slot,body=ready_preparation
    order=submit_order(db,actor,OrderSubmit.model_validate(body))
    order.status='PENDING_PRINT';order.settlement_kind='CASH_MANUAL';order.cash_received_cents=10
    order.actual_started_at=utcnow()
    db.flush()
    with pytest.raises(DomainError) as error:
        create_case(db,actor,order,CaseInput(responsibility='CUSTOMER',solution='REFUND',reason='不需要了'))
    assert error.value.code=='PRODUCTION_ALREADY_STARTED'


APP_MODULES=['auth','commerce','after_sales','growth','mail','production','payroll','supplementary']


@pytest.mark.parametrize('admin', [False, True])
def test_creating_after_sale_queues_admin_mail_in_same_transaction(
        db, ready_preparation, staff_factory, admin):
    from sqlalchemy import select
    from app.after_sales import create_case, CaseInput
    from app.commerce import submit_order, OrderSubmit
    from app.core import unseal
    from app.models import EmailJob
    from test_mail import seed_mail_config

    actor, prep, artifact, slot, body = ready_preparation
    order = submit_order(db, actor, OrderSubmit.model_validate(body))
    order.status = 'PENDING_PRINT'
    order.settlement_kind = 'CASH_MANUAL'
    order.cash_received_cents = 10
    member = staff_factory(email='reviewer@example.invalid', email_verified=True,
                           capabilities=['payment.manage'])
    config = seed_mail_config(db, 12345)
    config.data = {**config.data, 'security': 'SSL_TLS'}
    db.commit()
    if admin:
        actor = Actor(staff_id=member.id, staff_role='ADMIN', capabilities={'payment.manage'})
    case = create_case(db, actor, order, CaseInput(
        responsibility='MERCHANT', solution='REFUND', reason='材料错误，请退款'), admin)
    jobs = list(db.scalars(select(EmailJob).where(
        EmailJob.template_key == 'ADMIN_AFTER_SALE_CREATED')))
    assert len(jobs) == 1
    payload = unseal(jobs[0].protected_payload)
    assert case.id in payload['textBody']
    assert '退款' in payload['textBody']
    assert ('管理员代建' if admin else '客户申请') in payload['textBody']
    db.rollback()
    assert list(db.scalars(select(EmailJob))) == []
    assert list(db.scalars(select(AfterSale))) == []


def test_admin_queue_returns_open_cases_before_newer_completed_cases(db, ready_preparation, staff_factory):
    from app.after_sales import admin_list
    from app.commerce import OrderSubmit, submit_order

    customer, _, _, _, body = ready_preparation
    order = submit_order(db, customer, OrderSubmit.model_validate(body))
    staff = staff_factory()
    admin = Actor(staff_id=staff.id, staff_role='ADMIN', capabilities={'payment.manage'})
    now = utcnow()
    completed, pending = [
        AfterSale(
            order_id=order.id, source='ADMIN', actor_id=staff.id, responsibility='MERCHANT',
            solution='REFUND', status=status, reason='错印', created_at=created_at,
        )
        for status, created_at in [('REFUNDED', now), ('REVIEW_PENDING', now - timedelta(days=1))]
    ]
    db.add_all([completed, pending])
    db.flush()

    assert [row['id'] for row in admin_list(limit=1, db=db, actor=admin)['data']['items']] == [pending.id]
    assert [row['id'] for row in admin_list(limit=2, db=db, actor=admin)['data']['items']] == [pending.id, completed.id]
    filtered = admin_list(status='REFUNDED', limit=1, db=db, actor=admin)
    assert [row['id'] for row in filtered['data']['items']] == [completed.id]


def test_employee_uses_customer_surface_for_own_after_sale(db,ready_preparation,customer_client,staff_factory):
    from app.after_sales import create_case,CaseInput
    from app.commerce import submit_order,OrderSubmit
    from app.models import Principal
    actor,prep,artifact,slot,body=ready_preparation
    order=submit_order(db,actor,OrderSubmit.model_validate(body))
    order.settlement_kind='CASH_MANUAL';order.cash_received_cents=10;order.status='PENDING_PRINT'
    case=create_case(db,actor,order,CaseInput(responsibility='MERCHANT',solution='REFUND',reason='错印'))
    order.owner_account_id=customer_client.account.id
    staff_factory(role='COURIER',account_id=customer_client.account.id)
    db.commit()
    response=customer_client.get('/api/v1/after-sales/'+case.id)
    assert response.status_code==200,response.text
    assert response.json()['data']['id']==case.id


@pytest.mark.parametrize('solution',['REPRINT','REFUND'])
def test_after_sale_closes_batch_with_no_remaining_delivery(db,ready_preparation,staff_factory,solution):
    from app.after_sales import create_case,CaseInput,ReviewInput,RefundInput,review_case,record_refund
    from app.commerce import submit_order,OrderSubmit
    from app.models import DeliveryBatch,DeliveryAssignment
    actor,prep,artifact,slot,body=ready_preparation
    order=submit_order(db,actor,OrderSubmit.model_validate(body))
    order.status='DELIVERING';order.settlement_kind='CASH_MANUAL';order.cash_received_cents=10
    admin=staff_factory()
    operator=Actor(staff_id=admin.id,staff_role='ADMIN',capabilities={'*'})
    batch=DeliveryBatch(name='原交付批次',courier_id=admin.id,starts_at=utcnow(),ends_at=utcnow()+timedelta(hours=1),status='DELIVERING')
    db.add(batch);db.flush()
    assignment=DeliveryAssignment(order_id=order.id,batch_id=batch.id,courier_id=admin.id,status='STARTED',active=True)
    db.add(assignment);db.flush()
    case=create_case(db,operator,order,CaseInput(responsibility='MERCHANT',solution=solution,reason='商家核实错印'),True)
    review_case(db,operator,case,ReviewInput(expectedVersion=case.version,decision='APPROVE',reason='核实处理'))
    if solution=='REFUND':
        record_refund(db,operator,case,RefundInput(expectedVersion=case.version,amountCents=10,reason='现金退回'))
    db.flush()
    assert assignment.active is False
    assert batch.status=='CANCELLED'


def test_settled_order_with_open_print_attempt_cannot_cancel_or_approve_customer_refund(
    db, ready_preparation, staff_factory,
):
    from sqlalchemy import select

    from app.after_sales import CaseInput, ReviewInput, create_case, review_case
    from app.commerce import OrderSubmit, cancel_pending, submit_order
    from app.models import PrintTask
    from app.production import create_print_attempt, start_production
    from app.production_schemas import ActualStartInput, PrintAttemptInput

    customer, _, _, _, body = ready_preparation
    order = submit_order(db, customer, OrderSubmit.model_validate(body))
    order.status = 'PENDING_PRINT'
    order.settlement_kind = 'CASH_MANUAL'
    order.cash_received_cents = order.total_cents
    staff = staff_factory()
    admin = Actor(staff_id=staff.id, staff_role='ADMIN', capabilities={'*'})
    db.flush()
    task = db.scalar(select(PrintTask).where(PrintTask.order_id == order.id))

    with pytest.raises(DomainError, match='不能直接撤销'):
        cancel_pending(db, order, '取消订单', customer)
    attempt = create_print_attempt(
        task.id, PrintAttemptInput(expectedVersion=order.version, artifactId=task.artifact_id),
        db=db, actor=admin,
    )
    assert order.actual_started_at is None
    case = create_case(db, customer, order, CaseInput(
        responsibility='CUSTOMER', solution='REFUND', reason='暂时不需要',
    ))
    with pytest.raises(DomainError) as failure:
        review_case(db, admin, case, ReviewInput(
            expectedVersion=case.version, decision='APPROVE', reason='核对打印状态',
        ))
    assert failure.value.code == 'PRINT_ATTEMPT_UNRESOLVED'
    with pytest.raises(DomainError) as invalid_attempt:
        start_production(order.id, ActualStartInput(
            expectedVersion=order.version, attemptId='unknown',
        ), db=db, actor=admin)
    assert invalid_attempt.value.code == 'OPEN_DOCUMENT_ATTEMPT_REQUIRED'
    with pytest.raises(DomainError) as locked:
        create_print_attempt(
            task.id, PrintAttemptInput(expectedVersion=order.version, artifactId=task.artifact_id),
            db=db, actor=admin,
        )
    assert locked.value.code == 'REFUND_LOCKED'
    start_production(order.id, ActualStartInput(
        expectedVersion=order.version, attemptId=attempt['data']['attemptId'],
    ), db=db, actor=admin)
    assert order.actual_started_at is not None
    with pytest.raises(DomainError) as duplicate:
        start_production(order.id, ActualStartInput(
            expectedVersion=order.version, attemptId=attempt['data']['attemptId'],
        ), db=db, actor=admin)
    assert duplicate.value.code == 'ACTUAL_START_ALREADY_RECORDED'
    with pytest.raises(DomainError) as after_start:
        review_case(db, admin, case, ReviewInput(
            expectedVersion=case.version, decision='APPROVE', reason='核对开印记录',
        ))
    assert after_start.value.code == 'PRODUCTION_ALREADY_STARTED'
    assert order.status == 'PENDING_PRINT'
    assert order.refunded_cents == 0


@pytest.fixture
def settled_case_order(db, ready_preparation):
    from app.commerce import OrderSubmit, submit_order
    from app.models import Quote
    actor, _, _, _, body = ready_preparation
    order = submit_order(db, actor, OrderSubmit.model_validate(body))
    quote = db.get(Quote, order.quote_id)
    quote.subtotal_cents, quote.discount_cents, quote.delivery_fee_cents = 120, 20, 50
    quote.total_cents = order.total_cents = 150
    quote.data = {**quote.data, 'deliveryFeeCents': 50, 'selectedEligibleSubtotalCents': 120,
                  'selectedPromotionType': 'VOLUME_TIER',
                  'discounts': [{'kind': 'VOLUME_TIER', 'policyId': 'volume', 'policyVersion': 1, 'tierId': 'tier',
                                 'a4Sheets': 3, 'payRateBps': 8333, 'amountCents': 20, 'description': '满量优惠'}],
                  'lines': [{**quote.data['lines'][0], 'key': 'file-one:segment-one', 'relatedId': 'segment-one', 'quantity': 3, 'amountCents': 120, 'unitPriceCents': 40}],
                  'discountAllocations': [{'lineKey': 'file-one:segment-one', 'relatedId': 'segment-one', 'amountCents': 20}]}
    order.data = {**order.data, 'settlement': {'settlementKind': 'CASH_MANUAL', 'cashReceivedCents': 150,
                  'discountCents': 20, 'confirmedAt': utcnow().isoformat(), 'confirmedBy': 'test'}}
    order.pickup_code = 'K7ABC'
    order.settlement_kind, order.status, order.cash_received_cents = 'CASH_MANUAL', 'PENDING_PRINT', 150
    db.commit()
    return order


def test_after_sale_lookup_and_case_search(db, settled_case_order, admin_client, client):
    order = settled_case_order
    path = '/api/v1/admin/after-sale-orders'
    assert client.get(path, params={'q': '7ab'}).status_code in (401, 403)
    for term in (' 7aB ', 'k7abc', order.id.upper()):
        response = admin_client.get(path, params={'q': term})
        assert response.status_code == 200, response.text
        rows = response.json()['data']['items']
        assert [row['id'] for row in rows] == [order.id]
        assert 'phone' not in rows[0]
    assert admin_client.get(path, params={'q': '%'}).json()['data']['items'] == []
    for reason in ('缺页', '折痕'):
        db.add(AfterSale(order_id=order.id, source='ADMIN', actor_id=admin_client.staff.id,
                         responsibility='MERCHANT', solution='REFUND', status='REJECTED', reason=reason))
    db.commit()
    path = '/api/v1/admin/after-sales'
    first = admin_client.get(path, params={'q': '7aB', 'limit': 1}).json()['data']
    assert first['nextCursor']
    second = admin_client.get(path, params={'q': '7aB', 'limit': 1, 'cursor': first['nextCursor']}).json()['data']
    assert second['items'][0]['id'] != first['items'][0]['id']
    assert not second['nextCursor']
    assert len(admin_client.get(path, params={'q': '缺页'}).json()['data']['items']) == 1
    assert not admin_client.get(path, params={'q': 'nonsense'}).json()['data']['items']
    order.deleted_at = utcnow()
    db.commit()
    assert not admin_client.get('/api/v1/admin/after-sale-orders?q=k7').json()['data']['items']


def test_full_refund_includes_delivery_once_and_preview_matches(db, settled_case_order, admin_client, api):
    order = settled_case_order
    path = f'/admin/orders/{order.id}/after-sales'
    body = dict(expectedVersion=order.version, responsibility='MERCHANT', solution='REFUND', reason='整单遗失')
    result = api(admin_client, path, body).json()['data']
    assert result['suggestedCents'] == 150
    preview = api(admin_client, f"/admin/after-sales/{result['id']}/refund-preview", {}).json()['data']
    assert preview['suggestedCents'] == preview['remainingCashCents'] == 150
    assert api(admin_client, path, body).status_code == 409
    info = admin_client.get(f'/api/v1/admin/orders/{order.id}/after-sale-options').json()['data']
    assert info['openCaseId'] == result['id']


def test_partial_refunds_use_successive_net_units_and_preserve_delivery(db, settled_case_order, admin_client, api):
    order = settled_case_order
    path = f'/admin/orders/{order.id}/after-sales'
    def apply(quantity):
        db.refresh(order)
        return api(admin_client, path, dict(expectedVersion=order.version, responsibility='MERCHANT',
            solution='REFUND', reason='部分缺页', affectedItems=[dict(lineKey='file-one:segment-one', quantity=quantity)]))
    for quantity, amount in ((1, 34), (2, 66)):
        case = apply(quantity).json()['data']
        assert case['suggestedCents'] == amount
        endpoint = '/admin/after-sales/' + case['id']
        assert api(admin_client, endpoint+'/refund-preview', {}).json()['data']['suggestedCents'] == amount
        approved = api(admin_client, endpoint+'/review', dict(expectedVersion=case['version'],
                       decision='APPROVE', reason='核实缺页')).json()['data']
        assert approved['approvedCents'] == amount
        db.refresh(order)
        assert not order.refund_locked
        assert apply(1).json()['error']['code'] == 'AFTER_SALE_ALREADY_OPEN'
        record = dict(expectedVersion=approved['version'], reason='线下退款', amountCents=amount)
        assert api(admin_client, endpoint+'/record-refund', record).status_code == 200
        assert api(admin_client, endpoint+'/record-refund', record).status_code == 409
    assert apply(1).status_code == 422
    assert order.refunded_cents == 100
    assert order.total_cents == 150
    assert not order.refund_locked


def test_order_draft_validates_before_locking(db, settled_case_order, admin_client, api):
    order = settled_case_order
    path = f'/admin/orders/{order.id}/after-sales'
    data = dict(responsibility='MERCHANT', solution='REFUND', reason='缺页')
    assert api(admin_client, path, data).status_code == 422
    data['expectedVersion'] = order.version
    for extra in ({'reason': '   '}, {'affectedItems': [{'lineKey':'file-one:segment-one','quantity':4}]},
                  {'affectedItems': [{'lineKey':'file-one:segment-one','quantity':1}]*2}):
        assert api(admin_client, path, {**data, **extra}).status_code == 422
    db.refresh(order)
    assert not order.refund_locked


def test_referral_keeps_only_unreturned_net_value(db, settled_case_order, admin_client):
    from app.growth import _remaining_qualified_service_cents
    from app.models import Refund
    order = settled_case_order
    db.add(Refund(order_id=order.id, staff_id=admin_client.staff.id, amount_cents=34,
                  reason='第一张缺页', data={'affectedItems': [{'lineKey': 'file-one:segment-one', 'quantity': 1}]}))
    db.flush()
    assert _remaining_qualified_service_cents(db, order, 'A4', 34) == 66


def test_reports_reconcile_rounding_over_multiple_partial_refunds():
    from types import SimpleNamespace
    from app.business_reports import _paid_line_amounts
    fact = SimpleNamespace(payment_cents=150, order_cash=150, order_refunded=100, quote_total=150,
        payment_quote_id='q', quote_id='q', quote_subtotal=120, quote_discount=20,
        quote_data={'lines': [{'key': 'a', 'quantity': 3, 'amountCents': 120, 'service': 'A4'}],
                    'discountAllocations': [{'lineKey': 'a', 'amountCents': 20}]},
        refunds=[{'amountCents': amount, 'affectedItems': [{'lineKey': 'a', 'quantity': quantity}]}
                 for quantity, amount in [(1, 34), (2, 66)]])
    assert _paid_line_amounts(fact) == {'a': (0, 3, 'A4')}


@pytest.mark.parametrize('cash', [0, 145, 165])
def test_actual_balance_for_whole_orders_and_zero_cancellation(db, admin_client, api, settled_case_order, cash):
    order = settled_case_order
    order.cash_received_cents = cash
    if not cash:
        order.settlement_kind = 'WAIVED_MANUAL'
    db.commit()
    path = f'/admin/orders/{order.id}/after-sales'
    data = {'expectedVersion': order.version, 'responsibility': 'CUSTOMER', 'solution': 'REFUND', 'reason': '取消'}
    case = api(admin_client, path, data).json()['data']
    assert case['suggestedCents'] == cash
    endpoint = '/admin/after-sales/' + case['id']
    assert api(admin_client, endpoint+'/refund-preview', {}).json()['data']['suggestedCents'] == cash
    approved = api(admin_client, endpoint+'/review', dict(expectedVersion=case['version'],
                   decision='APPROVE', reason='未开印取消')).json()['data']
    assert api(admin_client, endpoint+'/record-refund', dict(expectedVersion=approved['version'],
               amountCents=cash, reason='已确认')).status_code == 200
    db.refresh(order)
    assert order.status == 'CANCELLED'
    assert api(admin_client, path, {**data, 'expectedVersion': order.version}).status_code == 409


def test_pickup_fragment_ranks_before_order_id_fragment(db, admin_client, settled_case_order):
    from auth_helpers import make_order
    order = settled_case_order
    # Make the older order match only by pickup code and the newer one only by ID.
    other = make_order(db, order.principal_id)
    other.pickup_code = 'ZYYYY'
    term = other.id[:3].upper()
    order.pickup_code = 'K' + term + 'Q'
    db.commit()
    rows = admin_client.get('/api/v1/admin/after-sale-orders', params={'q': term.lower()}).json()['data']['items']
    assert [row['id'] for row in rows] == [order.id, other.id]


def test_approval_consuming_last_balance_stays_locked_until_cancelled(db, settled_case_order, admin_client, api):
    order = settled_case_order
    order.refunded_cents = 116
    db.commit()
    case = api(admin_client, f'/admin/orders/{order.id}/after-sales', dict(
        expectedVersion=order.version, responsibility='MERCHANT', solution='REFUND', reason='缺页',
        affectedItems=[dict(lineKey='file-one:segment-one', quantity=1)])).json()['data']
    endpoint = '/admin/after-sales/' + case['id']
    approved = api(admin_client, endpoint + '/review', dict(
        expectedVersion=case['version'], decision='APPROVE', reason='核实')).json()['data']
    db.refresh(order)
    assert approved['approvedCents'] == 34 and order.refund_locked
    recorded = api(admin_client, endpoint + '/record-refund', dict(
        expectedVersion=approved['version'], amountCents=34, reason='线下退还'))
    assert recorded.status_code == 200, recorded.text
    db.refresh(order)
    assert order.status == 'CANCELLED' and not order.refund_locked


@pytest.mark.parametrize('status,approved,other,unlock', [
    ('REFUND_APPROVED', 49, False, True),
    ('REFUND_APPROVED', 50, False, False),
    ('REFUND_APPROVED', 49, True, False),
    ('REFUND_APPROVED', None, False, False),
    ('REQUESTED', None, False, False),
])
def test_migrate_partial_approval_lock(db, settled_case_order, status, approved, other, unlock):
    from pathlib import Path
    import runpy
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    order = settled_case_order
    order.refunded_cents = 100
    order.refund_locked = True
    for state in ([status, 'REVIEW_PENDING'] if other else [status]):
        db.add(AfterSale(order_id=order.id, source='ADMIN', actor_id='admin', responsibility='MERCHANT',
                         solution='REFUND', status=state, approved_cents=approved, reason='旧售后单'))
    db.flush()
    version = order.version
    path = Path(__file__).resolve().parents[1] / 'alembic/versions/b9332dc1ef91_partial_refund_locks.py'
    upgrade = runpy.run_path(str(path))['upgrade']
    with Operations.context(MigrationContext.configure(db.connection())):
        upgrade()
        upgrade()
    db.refresh(order)
    assert order.refund_locked is not unlock
    assert order.version == version + int(unlock)
    assert order.refunded_cents == 100
