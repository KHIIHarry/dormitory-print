from datetime import timedelta
import pytest

from app.models import (Artifact,Asset,ConfigSection,DeliverySlot,Location,Preparation,Principal,Quote,utcnow)
from app.core import Actor,DomainError
from auth_helpers import configure_slot, ensure_test_campus


@pytest.fixture
def ready_preparation(db):
    return make_ready_preparation(db)


def make_ready_preparation(db):
    from app.config import get_config
    principal=Principal()
    db.add(principal);db.flush()
    for section in ('services','announcement'):
        config=get_config(db,section)
        config.data={**config.data,'serviceEnabled':True}
    workflow=get_config(db,'workflow')
    workflow.data={**workflow.data,'unpaidTimeoutMinutes':60}
    prices=get_config(db,'prices')
    prices.data={**prices.data,'bwSingle':10}
    asset=Asset(principal_id=principal.id,purpose='PRINT_SOURCE',name='test.pdf',mime='application/pdf',size=100,
                sha256='a'*64,storage_key='fixtures/source.pdf',status='READY',pages=1)
    db.add(asset);db.flush()
    prep=Preparation(principal_id=principal.id,status='READY',expires_at=utcnow()+timedelta(hours=24),
        input={'files':[{'clientFileId':'file-one','assetId':asset.id,'kind':'DOCUMENT','segments':[{'clientSegmentId':'segment-one','ranges':[{'from':1,'to':1}],'colorMode':'BW','sides':'SINGLE','flip':'NONE','copies':1}],'excludedPages':[],'bindingType':'NONE'}]},data={})
    db.add(prep);db.flush()
    final=Asset(principal_id=principal.id,purpose='FINAL_PDF',name='final.pdf',mime='application/pdf',size=100,
                sha256='b'*64,storage_key='fixtures/final.pdf',status='READY',pages=1)
    db.add(final);db.flush()
    artifact=Artifact(preparation_id=prep.id,asset_id=final.id,client_file_id='file-one',client_segment_id='segment-one',
        sha256='b'*64,pages=1,sheets=1,settings={'range':'1','copies':1,'colorMode':'BW','sides':'SINGLE','flip':'NONE','blankBacks':0},page_map=[{'sourcePage':1,'copyIndex':1,'sheetIndex':1,'side':'FRONT'}])
    db.add(artifact);db.flush()
    quote=Quote(preparation_id=prep.id,price_version=prices.version,expires_at=utcnow()+timedelta(minutes=15),
                subtotal_cents=10,total_cents=10,discount_cents=0,data={'id':'seed','priceVersion':prices.version,'lines':[{'key':'a4-one','relatedId':artifact.id,'unit':'SHEET','quantity':1,'unitPriceCents':10,'amountCents':10,'service':'A4'}],'discounts':[],'discountAllocations':[],'selectionMode':'AUTO','selectedPromotionType':'NONE','deliveryFeeCents':0,'volumeDiscountCandidate':None,'selectedEligibleSubtotalCents':0,'checkoutAccountId':None})
    db.add(quote);db.flush()
    prep.quote_id=quote.id
    campus=ensure_test_campus(db)
    location=Location(name='一号楼',x=.5,y=.5,campus_id=campus.id)
    slot=configure_slot(DeliverySlot(campus_id=campus.id,date='2030-01-01',name='晚间',starts_at=utcnow()+timedelta(days=1),ends_at=utcnow()+timedelta(days=1,hours=1),capacity=1))
    db.add_all([location,slot]);db.flush()
    body={'preparationId':prep.id,'quoteId':quote.id,'previewAcks':[{'artifactId':artifact.id,'sha256':artifact.sha256}],
          'contact':{'wechatNickname':'测试用户','phone':'13800000000'},'locationId':location.id,'slotId':slot.id,'customerNote':'备注'}
    db.commit()
    return Actor(principal_id=principal.id,guest_principal_id=principal.id),prep,artifact,slot,body


def test_submit_requires_exact_artifact_hash(db,ready_preparation):
    from app.commerce import submit_order,OrderSubmit
    actor,prep,artifact,slot,body=ready_preparation
    for acknowledgements in ([],[{'artifactId':artifact.id,'sha256':'c'*64}],body['previewAcks']*2):
        with pytest.raises(DomainError) as error:
            submit_order(db,actor,OrderSubmit.model_validate({**body,'previewAcks':acknowledgements}))
        assert error.value.code=='PREVIEW_REQUIRED'


def test_submitted_order_does_not_reserve_capacity(db,ready_preparation):
    from app.commerce import submit_order,OrderSubmit
    actor,prep,artifact,slot,body=ready_preparation
    order=submit_order(db,actor,OrderSubmit.model_validate(body))
    db.flush()
    assert order.total_cents==10
    assert order.status=='PENDING_CONFIRMATION'
    assert order.confirmed_slot_id is None
    assert db.get(DeliverySlot,slot.id).occupied==0


def test_customer_note_over_thirty_characters_rejected():
    from app.commerce import OrderSubmit
    from pydantic import ValidationError
    with pytest.raises(ValidationError):
        OrderSubmit.model_validate({'preparationId':'p','quoteId':'q','previewAcks':[],
            'contact':{'wechatNickname':'测试','phone':'13800000000'},'locationId':'l','slotId':'s','customerNote':'字'*31})


def test_contact_rejects_blank_nickname():
    from pydantic import ValidationError
    from app.commerce import Contact
    with pytest.raises(ValidationError):
        Contact(wechatNickname='   ',phone='13800000000')


APP_MODULES=['auth','commerce','growth','mail','media','production','after_sales','supplementary','payroll','benefits']


def test_unmatched_receipt_lists_remaining_cash_after_partial_refund(db,ready_preparation,admin_client,api):
    from app.commerce import submit_order,OrderSubmit
    actor,prep,artifact,slot,body=ready_preparation
    order=submit_order(db,actor,OrderSubmit.model_validate(body))
    db.commit()
    response=api(admin_client,f'/admin/orders/{order.id}/receipts',{'amountCents':100,'reason':'到期后收到现金'})
    assert response.status_code==200,response.text
    receipt=response.json()['data']
    refund=api(admin_client,f'/admin/receipts/{receipt["id"]}/refund',{'expectedVersion':receipt['version'],'amountCents':40,'reason':'先退回部分现金'})
    assert refund.status_code==200,refund.text
    items=admin_client.get('/api/v1/admin/receipts?status=UNMATCHED').json()['data']['items']
    current=next(row for row in items if row['id']==receipt['id'])
    assert current['refundedCents']==40
    assert current['refundableCents']==60
    summary=admin_client.get('/api/v1/admin/dashboard').json()['data']
    assert summary['unmatchedReceiptCents']==100
    assert summary['unmatchedReceiptRefundCents']==40
    assert summary['cashReceivedCents']==0
    final=api(admin_client,f'/admin/receipts/{receipt["id"]}/refund',{'expectedVersion':current['version'],'amountCents':60,'reason':'退清剩余现金'})
    assert final.status_code==200,final.text
    assert final.json()['data']['status']=='REFUNDED'


def test_dashboard_keeps_supplementary_cash_separate_from_original(db,ready_preparation,admin_client):
    from app.commerce import submit_order,OrderSubmit
    from app.models import SupplementaryCharge
    actor,prep,artifact,slot,body=ready_preparation
    order=submit_order(db,actor,OrderSubmit.model_validate(body))
    order.cash_received_cents=10;order.settlement_kind='CASH_MANUAL';order.status='DELIVERED'
    db.add(SupplementaryCharge(order_id=order.id,purpose='排版服务',amount_cents=90,include_in_payroll=True,cash_received_cents=90,refunded_cents=20,created_by=admin_client.staff.id))
    db.commit()
    response=admin_client.get('/api/v1/admin/dashboard')
    assert response.status_code==200,response.text
    summary=response.json()['data']
    assert summary['cashReceivedCents']==10
    assert summary['payableCents']==10
    assert summary['supplementaryFeesCents']==90
    assert summary['supplementaryCashReceivedCents']==90
    assert summary['supplementaryRefundCents']==20
    assert summary['supplementaryOutstandingCents']==0


def test_admin_order_views_tolerate_null_proof_fields(db,ready_preparation,admin_client,api):
    """A proof row may store placementNote/deliveredAt as JSON null.

    dict.get(key,default) only applies to missing keys, so the serializer must
    coerce nulls or every admin order response fails response validation.
    """
    from app.commerce import OrderSubmit,submit_order
    from app.models import DeliveryAssignment,DeliveryBatch,DeliveryProof
    actor,prep,artifact,slot,body=ready_preparation
    order=submit_order(db,actor,OrderSubmit.model_validate(body))
    now=utcnow()
    batch=DeliveryBatch(name='交付凭证回归批次',courier_id=admin_client.staff.id,
        starts_at=now,ends_at=now+timedelta(hours=1),status='COMPLETED',data={})
    db.add(batch);db.flush()
    assignment=DeliveryAssignment(order_id=order.id,batch_id=batch.id,
        courier_id=admin_client.staff.id,status='DELIVERED',active=True,data={})
    db.add(assignment);db.flush()
    db.add(DeliveryProof(order_id=order.id,assignment_id=assignment.id,active=True,
        data={'placementNote':None,'deliveredAt':None}))
    db.commit()

    detail=api(admin_client,f'/admin/orders/{order.id}',None,method='GET')
    assert detail.status_code==200,detail.text
    proof=detail.json()['data']['proof']
    assert proof['placementNote']==''
    assert proof['deliveredAt']

    listing=api(admin_client,'/admin/orders',None,method='GET')
    assert listing.status_code==200,listing.text
    assert order.id in [item['id'] for item in listing.json()['data']['items']]


def test_dashboard_ignores_inactive_production_work(db, admin_client):
    from test_production import _seed

    for status in ('PENDING_CONFIRMATION', 'DELIVERING', 'DELIVERED', 'CANCELLED'):
        _seed(db, status=status, binding='CORNER')
    deleted = _seed(db, status='PENDING_PRINT', binding='CORNER')
    deleted.order.deleted_at = utcnow()
    current = _seed(db, binding='CORNER', file_count=2)
    current.order.content_revision = 2
    current.files[0].revision = 2
    db.commit()

    def pending():
        response = admin_client.get('/api/v1/admin/dashboard')
        assert response.status_code == 200, response.text
        summary = response.json()['data']
        return summary['pendingPrintTaskCount'], summary['pendingBindingCount']

    assert pending() == (1, 1)
    current.order.status = 'DELIVERED'
    db.commit()
    assert pending() == (0, 0)


def test_admin_order_search_matches_current_filename(db, ready_preparation, admin_client):
    from app.commerce import OrderSubmit, submit_order

    actor, _, _, _, body = ready_preparation
    order = submit_order(db, actor, OrderSubmit.model_validate(body))
    db.commit()
    result = admin_client.get('/api/v1/admin/orders', params={'q': 'TEST.PDF'})
    assert result.status_code == 200, result.text
    assert [item['id'] for item in result.json()['data']['items']] == [order.id]


def test_admin_order_priority_ends_on_delivery_and_resumes_chronological_order(
        db, admin_client, account_factory, ready_preparation):
    from tests.auth_helpers import make_order

    account = account_factory()
    priority = make_order(db, account.principal_id, 'PENDING_PRINT', total_cents=10)
    regular = make_order(db, account.principal_id, 'READY_FOR_DELIVERY', total_cents=10)
    finished_priority = make_order(db, account.principal_id, 'DELIVERED', total_cents=10)
    finished = make_order(db, account.principal_id, 'CANCELLED', total_cents=10)
    _, prep, _, _, _ = ready_preparation
    quote_data = db.get(Quote, prep.quote_id).data
    now = utcnow()
    for hours, row in enumerate((finished, finished_priority, regular, priority)):
        row.created_at = now - timedelta(hours=hours)
        db.get(Quote, row.quote_id).data = dict(quote_data)
    priority.data = finished_priority.data = {'priority': True}
    db.commit()

    first = admin_client.get('/api/v1/admin/orders?limit=2').json()['data']
    assert [row['id'] for row in first['items']] == [priority.id, finished.id]
    second = admin_client.get('/api/v1/admin/orders', params={
        'limit': 2, 'cursor': first['nextCursor'],
    }).json()['data']
    assert [row['id'] for row in second['items']] == [finished_priority.id, regular.id]
    assert second['nextCursor'] is None

    priority_page = admin_client.get('/api/v1/admin/orders?limit=1').json()['data']
    priority.status = 'DELIVERED'
    db.commit()
    next_page = admin_client.get('/api/v1/admin/orders', params={
        'limit': 1, 'cursor': priority_page['nextCursor'],
    }).json()['data']
    assert [row['id'] for row in next_page['items']] == [finished.id]

    updated = admin_client.get('/api/v1/admin/orders').json()['data']['items']
    assert [row['id'] for row in updated] == [finished.id, finished_priority.id, regular.id, priority.id]


def test_admin_numbered_pages_count_filtered_orders_and_keep_cursor_mode(
        db, admin_client, account_factory, ready_preparation):
    from datetime import datetime, timezone
    from tests.auth_helpers import make_order

    account = account_factory()
    _, prep, _, slot, _ = ready_preparation
    quote = db.get(Quote, prep.quote_id).data
    rows = []
    for i in range(52):
        order = make_order(db, account.principal_id, 'PENDING_PRINT', total_cents=10)
        db.get(Quote, order.quote_id).data = dict(quote)
        order.created_at = datetime(2026, 12, 23, 16, 50, tzinfo=timezone.utc) - timedelta(minutes=i)
        rows.append(order)
    rows[0].confirmed_slot_id = slot.id
    db.commit()
    params = {'page': 6, 'limit': 10, 'campus': slot.campus_id, 'date': '2026-12-24'}
    def read(**opts):
        response = admin_client.get('/api/v1/admin/orders', params={**params, **opts})
        assert response.status_code == 200, response.text
        return response.json()['data']

    last = read()
    assert last['total'] == 51
    assert [item['id'] for item in last['items']] == [rows[50].id]
    assert read(page=1, campus='elsewhere')['total'] == 0
    assert read(page=1, date='2026-12-23')['total'] == 1
    assert read(page=1, building=rows[0].location_id)['total'] == 1
    assert read(page=1, status='DELIVERED')['total'] == 0
    assert read(page=1, slot=slot.id)['total'] == 1
    assert read(page=1, slot=rows[0].requested_slot_id)['total'] == 0
    assert admin_client.get('/api/v1/admin/orders?page=2&cursor=abc').status_code == 422


@pytest.mark.parametrize("existing", ["", "自己设置的昵称"])
def test_first_registered_order_sets_only_an_empty_nickname(db, ready_preparation, existing):
    from app.commerce import OrderSubmit, submit_order
    from auth_helpers import make_account

    account = make_account(db, display_name=existing)
    version = account.version
    for index, nickname in enumerate(('  小林同学  ', '第二单昵称')):
        actor, prep, _, _, body = ready_preparation if index == 0 else make_ready_preparation(db)
        actor.account_id = account.id
        actor.principal_id = prep.principal_id = account.principal_id
        prep.checkout_account_id = account.id
        quote = db.get(Quote, prep.quote_id)
        quote.checkout_account_id = account.id
        quote.data = {**quote.data, 'checkoutAccountId': account.id}
        db.commit()
        if index == 0:
            with pytest.raises(DomainError):
                submit_order(db, actor, OrderSubmit.model_validate({**body, 'previewAcks': []}))
            assert account.display_name == existing
        body['contact']['wechatNickname'] = nickname
        order = submit_order(db, actor, OrderSubmit.model_validate(body))
        db.commit()
        db.refresh(account)
        assert order.nickname == nickname.strip()
        assert account.display_name == (existing or '小林同学')
        assert account.version == version + (0 if existing else 1)


def test_guest_quote_after_login_does_not_set_account_nickname(db, ready_preparation):
    from app.commerce import OrderSubmit, submit_order
    from auth_helpers import make_account

    actor, _, _, _, body = ready_preparation
    account = make_account(db, display_name='')
    actor.account_id = account.id
    db.commit()
    order = submit_order(db, actor, OrderSubmit.model_validate(body))
    db.commit()
    db.refresh(account)
    assert order.checkout_account_id is None
    assert account.display_name == ''


def test_backfill_only_uses_first_registered_checkout_for_blank_accounts(db):
    from importlib.util import module_from_spec, spec_from_file_location
    from pathlib import Path
    from alembic.migration import MigrationContext
    from alembic.operations import Operations
    from auth_helpers import make_account, make_order

    customer = make_account(db, display_name='')
    named = make_account(db, display_name='保留昵称')
    guest_owner = make_account(db, display_name='')
    for index, (account, nickname, registered) in enumerate((
        (customer, '游客补领', False), (customer, '  首次下单  ', True),
        (customer, '第二次下单', True), (named, '订单联系人', True),
        (guest_owner, '游客订单', False),
    )):
        order = make_order(db, account.principal_id)
        order.checkout_account_id = account.id if registered else None
        order.nickname = nickname
        order.created_at = utcnow() + timedelta(minutes=index)
    db.flush()
    version = customer.version
    path = Path(__file__).parents[1] / 'alembic/versions/b246b7791ca0_first_checkout_nickname.py'
    spec = spec_from_file_location('first_checkout_nickname', path)
    migration = module_from_spec(spec)
    spec.loader.exec_module(migration)
    with Operations.context(MigrationContext.configure(db.connection())):
        migration.upgrade()
        migration.upgrade()
    db.expire_all()
    assert (customer.display_name, customer.version) == ('首次下单', version + 1)
    assert named.display_name == '保留昵称'
    assert guest_owner.display_name == ''
