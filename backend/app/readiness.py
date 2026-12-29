"""One decision for new intake. Existing orders keep their own snapshots."""
from dataclasses import dataclass
from datetime import datetime
import re
from typing import Literal
from zoneinfo import ZoneInfo

from sqlalchemy import select

from .config import fulfillment_config, get_config, section_data
from .core import DTO, DomainError
from .models import Asset, Campus, DeliverySlot, Installation, Location, Staff, utcnow


class Check(DTO):
    step: str
    label: str
    status: Literal['PASS', 'BLOCK', 'WARN', 'UNKNOWN']
    message: str


@dataclass
class Decision:
    checks: list[Check]
    accepting: bool
    delivery: bool
    pickup: bool
    state: str
    opens_at: datetime | None
    ready: bool


def delivery_status(db, now):
    from .delivery_plan import slot_acceptance, OPEN, NOT_OPEN, FULL, CUTOFF, SEALED
    campuses = set(db.scalars(select(Campus.id).where(Campus.selection_enabled)))
    if not campuses:
        return False, '请创建校区并开放选点。', None
    usable = set(db.scalars(select(Location.campus_id).where(
        Location.enabled, Location.campus_id.in_(campuses))))
    if not usable:
        return False, '请在开放选点的校区添加并启用楼栋。', None
    future, states = [], set()
    today = now.astimezone(ZoneInfo('Asia/Shanghai')).date().isoformat()
    slots = db.scalars(select(DeliverySlot).where(DeliverySlot.campus_id.in_(usable),
                       DeliverySlot.date >= today, DeliverySlot.enabled)
                       .order_by(DeliverySlot.open_at))
    for slot in slots:
        if slot.ends_at <= now:
            states.add(CUTOFF)
            continue
        status = slot_acceptance(db, slot, now, service_open=True)['status']
        states.add(status)
        if status == OPEN:
            return True, '已有匹配校区、楼栋和可预约时段。', None
        if status == NOT_OPEN and slot.occupied < slot.capacity and slot.open_at < slot.cutoff_at:
            future.append(slot.open_at)
    if future:
        when = min(future)
        return False, '下次开放时间为 ' + when.astimezone(ZoneInfo('Asia/Shanghai')).strftime('%Y-%m-%d %H:%M（北京时间）'), when
    if FULL in states:
        return False, '当前时段已满，请增加容量或排班。', None
    if states & {CUTOFF, SEALED} or db.scalar(select(DeliverySlot.id).where(
            DeliverySlot.campus_id.in_(usable), DeliverySlot.enabled,
            DeliverySlot.cutoff_at <= now).limit(1)):
        return False, '当前时段已截单，请补充新时段。', None
    return False, '请为有可用楼栋的校区设置开放时间和截单时间。', None


def evaluate(db, row, *, revision=None):
    from .auth import _is_active_super_admin
    checks = []
    ready = True
    strict = row is not None and row.fresh

    def check(step, label, valid, reason, optional=False, success='已配置'):
        nonlocal ready
        if not valid and not optional:
            ready = False
        status = 'PASS' if valid else ('WARN' if optional or not strict else 'BLOCK')
        checks.append(Check(step=step, label=label, status=status, message=success if valid else reason))

    def config(name):
        return section_data(name, get_config(db, name))

    contact, prices, services = config('contact'), config('prices'), config('services')
    workflow = config('workflow')
    pauses = workflow['pauses']
    fulfillment = fulfillment_config(db)
    admin = db.scalar(select(Staff).where(Staff.is_super_admin))
    check('account', '超级管理员', (not strict or row.claimed) and _is_active_super_admin(db, admin),
          '请在受控终端核验管理员授权。')
    check('contact', '营业名称', contact['displayName'].strip() and contact['serviceName'].strip(),
          '请填写服务名称和公开展示名称。', optional=not strict)
    qr = re.fullmatch(r'/api/v1/assets/([^/]+)/content', contact['qrUrl'])
    asset = db.get(Asset, qr[1]) if qr else None
    reachable = (contact['wechat'].strip() or re.fullmatch(r'\+?[0-9 ()-]{5,32}', contact['phone'].strip())
                 and len(re.sub(r'\D', '', contact['phone'])) >= 5
                 or asset and asset.status == 'READY' and not asset.deleted_at
                 and asset.purpose == 'PUBLIC_WECHAT_QR' and asset.storage_key)
    check('contact', '线下联系', reachable, '请填写微信号、有效电话或上传微信二维码。', optional=not strict)
    single = prices['bwSingle'] is not None or prices['colorSingle'] is not None
    check('prices', 'A4 文档', single and 'pdf' in services['formats'], '请允许 PDF 并设置至少一种单面价格。')
    for key, name in [('bw', '黑白'), ('color', '彩色')]:
        if prices[key+'Duplex'] is not None:
            check('prices', name+'双面', prices[key+'Single'] is not None,
                  '单页强制单面，请补齐同色单面价格。', optional=not strict)
    if services['photoEnabled']:
        check('prices', '照片纸', prices['photo'] is not None and services['photoCalibrated'],
              '请完成实机校准并填写照片单价，或关闭照片服务。', optional=not strict)
    for key, name in [('corner', '角订'), ('side', '侧订')]:
        if prices[key] is not None:
            check('prices', name, (services['bindingLimits'].get(key.upper()) or 0) >= 2,
                  '请填写每册实体纸张上限，至少 2 张。', optional=not strict)
    minutes = workflow.get('unpaidTimeoutMinutes')
    check('rules', '待付款关闭期限', type(minutes) is int and 5 <= minutes <= 10080, '请设置 5 至 10080 分钟。')
    for key, label in [('newOrders', '新订单'), ('fileProcessing', '文件处理'), ('production', '生产')]:
        if pauses.get(key):
            check('rules', label, False, '已手动暂停，请核实后在订单规则中解除。')
    pickup = bool(fulfillment['pickupAvailable'] and fulfillment['pickup']['address'].strip())
    delivery, when = False, None
    if fulfillment['deliveryEnabled']:
        if pauses.get('delivery'):
            reason = '配送已手动暂停，请在订单规则中核实。'
        elif prices['delivery'] is None:
            reason = '请设置每单配送费，免费请填 0。'
        else:
            now = utcnow()
            delivery, reason, when = delivery_status(db, now)
            if not delivery and revision is not None:
                from .delivery_plan import retained_revision_slot
                delivery = retained_revision_slot(db, revision, now) is not None
                if delivery:
                    reason = '可沿用本单原申请时段。'
        check('pickup', '配送', delivery, reason, pickup, reason)
    if fulfillment['pickupEnabled']:
        check('pickup', '自取', pickup, '请填写详细自取地址，无需地图。', delivery)
    if not fulfillment['deliveryEnabled'] and not fulfillment['pickupEnabled']:
        check('pickup', '领取方式', False, '请至少开启一种领取方式。')
    accepting = fulfillment['acceptingOrders']
    if strict and not row.completed:
        state = 'PREPARING'
    elif not accepting or any(pauses.get(k) for k in ('newOrders', 'fileProcessing', 'production')):
        state = 'PAUSED'
    elif not pickup and not delivery and fulfillment['deliveryEnabled']:
        state = 'NO_SLOTS'
    elif not ready or not (pickup or delivery):
        state = 'PAUSED'
    else:
        state = 'OPEN'
    return Decision(checks, accepting, delivery, pickup, state, when, ready)


def intake(db, method=None, *, actor=None, revision_order_id=None):
    row = db.get(Installation, 1)
    if not row:
        return
    if not row.fresh:
        # Keep legacy section fallback and historic quotes. An explicit
        # acceptance override must still close new uploads when switched off.
        if get_config(db, 'fulfillment').data.get('acceptingOrders') is False:
            raise DomainError('SERVICE_DISABLED', '当前暂停接单', 409)
        return
    if not row.completed:
        raise DomainError('SERVICE_DISABLED', '服务筹备中', 409)
    revision = None
    if revision_order_id and actor:
        # Only the owner of a pending application can use its original slot
        # while processing files. All other readiness checks still apply.
        from .core import authorize_order
        from .models import Order
        revision = db.get(Order, revision_order_id)
        authorize_order(db, actor, revision, 'ORDER_REVISE_PENDING')
    result = evaluate(db, row, revision=revision)
    if result.state != 'OPEN':
        raise DomainError('SERVICE_DISABLED', '当前暂不接单，请稍后再试', 409)
    if method == 'DELIVERY' and not result.delivery:
        raise DomainError('DELIVERY_UNAVAILABLE', '当前无可预约配送时段', 409)
    if method == 'PICKUP' and not result.pickup:
        raise DomainError('PICKUP_UNAVAILABLE', '当前暂不提供自取', 409)


def lock_inputs(db):
    # Only the rare opening operation takes these read locks. Writers may
    # continue after commit. Inserts cannot invalidate an already usable slot.
    from .models import ConfigSection
    db.scalars(select(ConfigSection).order_by(ConfigSection.id).with_for_update(read=True)
               .execution_options(populate_existing=True)).all()
    if fulfillment_config(db)['deliveryEnabled']:
        for model in (Campus, Location, DeliverySlot):
            statement = select(model.id)
            if model is DeliverySlot:
                statement = statement.where(DeliverySlot.cutoff_at > utcnow(), DeliverySlot.enabled)
            db.execute(statement.order_by(model.id).with_for_update(read=True)).all()
    qr = get_config(db, 'contact').data.get('qrUrl') or ''
    if qr.endswith('/content'):
        db.get(Asset, qr.split('/')[-2], with_for_update={'read': True}, populate_existing=True)


def validate_selection(db, specs):
    row = db.get(Installation, 1)
    if not row or not row.fresh:
        return
    prices = get_config(db, 'prices').data
    services = get_config(db, 'services').data
    for spec in specs:
        if spec.get('kind') == 'PHOTO' and not services.get('photoEnabled'):
            raise DomainError('PHOTO_DISABLED', '照片纸服务暂未开放。', 409)
        binding = spec.get('bindingType', 'NONE')
        if binding != 'NONE' and (prices.get(binding.lower()) is None or
                spec.get('bindingThickness', 0) > (services['bindingLimits'].get(binding) or float('inf'))):
            raise DomainError('BINDING_UNAVAILABLE', '请重新选择装订方式或改为散页。', 409)
        for segment in spec.get('segments', []):
            key = ('bw' if segment['colorMode'] == 'BW' else 'color')
            key += 'Single' if segment['sides'] == 'SINGLE' else 'Duplex'
            if prices.get(key) is None:
                raise DomainError('PRICE_NOT_CONFIGURED', '请重新选择已开放的打印颜色和面数。', 409)
