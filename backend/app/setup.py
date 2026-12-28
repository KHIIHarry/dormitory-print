"""Deployment-only credential issuance and super-admin onboarding."""
from datetime import datetime, timedelta
import secrets
import shutil
import tempfile
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Request
from pydantic import Field, StrictInt, field_validator
from sqlalchemy import select, text

from .auth import _is_active_super_admin, create_initial_admin
from .auth_schemas import _validate_password, normalize_email
from .config import (AnnouncementPatch, ContactPatch, DEFAULTS, FulfillmentPatch, PhotoPatch,
                     PricePatch, SectionsView, ServicesPatch, WorkflowPatch, config_admin,
                     config_patch, fulfillment_config, get_config, update_fulfillment_settings)
from .core import (Actor, DomainError, DTO, Envelope, actor_dep, audit, lock, ok, require_admin,
                   token_hash, touch)
from .db import get_db
from .mail import mail_available, seed_templates
from .models import Account, Installation, Order, Staff, utcnow
from .readiness import Check, evaluate, lock_inputs
from .settings import get_settings

router = APIRouter()


def claimable(db, row):
    return bool(row and row.fresh and not row.claimed and not row.completed
                and not any(db.scalar(select(model.id).limit(1)) for model in (Staff, Account, Order)))


def unclaimed(db):
    row = db.get(Installation, 1, with_for_update=True, populate_existing=True)
    if not claimable(db, row):
        raise DomainError('CLAIM_CLOSED', '网页创建已关闭，请使用统一账号登录或由部署负责人核验。', 409)
    return row


def issue_code(db):
    row = unclaimed(db)
    code = secrets.token_urlsafe(24)
    row.code_hash = token_hash(code)
    row.expires_at = utcnow() + timedelta(minutes=15)
    row.failures = 0
    audit(db, 'system', 'SETUP_CODE_ISSUED', 'INSTALLATION', 1)
    return code


class Claim(DTO):
    username: str = Field(min_length=1, max_length=120)
    email: str
    password: str = Field(repr=False, json_schema_extra={'writeOnly': True})
    confirm_password: str = Field(repr=False, max_length=128, json_schema_extra={'writeOnly': True})
    code: str = Field(repr=False, min_length=1, max_length=128, json_schema_extra={'writeOnly': True})
    _email = field_validator('email')(normalize_email)
    _password = field_validator('password')(_validate_password)


class ClaimStatus(DTO):
    claimable: bool


@router.get('/setup', response_model=Envelope[ClaimStatus])
def status(db=Depends(get_db)):
    return ok({'claimable': claimable(db, db.get(Installation, 1))})


@router.post('/setup/claim', response_model=Envelope[ClaimStatus])
def claim(body: Claim, request: Request, db=Depends(get_db)):
    settings = get_settings()
    origin = request.headers.get('origin', '')
    local = urlsplit(origin).hostname in ('localhost', '127.0.0.1', '::1')
    if not (origin.startswith('https://') or (local and settings.environment != 'production')
            or (origin == 'http://testserver' and settings.environment == 'test')):
        raise DomainError('ORIGIN_REJECTED', '请通过 HTTPS 或本机回环地址创建。', 403)
    if body.password != body.confirm_password:
        raise DomainError('PASSWORD_MISMATCH', '两次输入的密码不一致。')
    row = unclaimed(db)
    if row.failures >= 8:
        raise DomainError('CLAIM_LIMIT', '尝试次数过多，请在部署终端重新签发。', 429)
    if not (row.code_hash and row.expires_at and row.expires_at > utcnow()
            and secrets.compare_digest(row.code_hash, token_hash(body.code))):
        if row.code_hash:
            row.failures += 1
            if row.failures >= 8:
                row.code_hash = row.expires_at = None
            audit(db, 'anonymous', 'SETUP_CODE_REJECTED', 'INSTALLATION', 1)
        raise DomainError('INVALID_SETUP_CODE', '激活码错误或已过期，请核对或在部署终端重新签发。', 403, commit=True)
    # No registration can race the absence check and enter CLI account reuse.
    db.execute(text('LOCK TABLE customer_accounts, staff IN SHARE ROW EXCLUSIVE MODE'))
    if not claimable(db, row):
        raise DomainError('CLAIM_CLOSED', '已有账号，请由部署负责人核验。', 409)
    create_initial_admin(db, body.username, body.password, email=body.email)
    for section in DEFAULTS:
        get_config(db, section)
    seed_templates(db)
    return ok({'claimable': False})


class Version(DTO):
    expected_version: StrictInt


class ContactStep(Version):
    step: Literal['contact']
    contact: ContactPatch
    announcement: AnnouncementPatch


class PricesStep(Version):
    step: Literal['prices']
    prices: PricePatch
    services: ServicesPatch


class RulesStep(Version):
    step: Literal['rules']
    workflow: WorkflowPatch
    services: ServicesPatch
    photo: PhotoPatch


class PickupStep(Version):
    step: Literal['pickup']
    fulfillment: FulfillmentPatch
    prices: PricePatch


class MailStep(Version):
    step: Literal['mail']


class Progress(DTO):
    version: int
    completed: bool
    deferred: bool
    saved: list[str]


class SetupView(Progress):
    sections: SectionsView
    accepting: bool
    ready: bool
    checks: list[Check]
    checked_at: datetime


def authorize(db, actor, write=False):
    require_admin(actor)
    staff = db.get(Staff, actor.staff_id, with_for_update=write, populate_existing=True)
    if write and actor.account_id:
        db.get(Account, actor.account_id, with_for_update={'read': True}, populate_existing=True)
    if not _is_active_super_admin(db, staff) or actor.account_id != staff.account_id:
        raise DomainError('SUPER_ADMIN_REQUIRED', '仅现任超级管理员可以进行营业检查。', 403)


def progress(row):
    return dict(version=row.version, saved=row.saved, completed=row.completed, deferred=row.deferred)


@router.get('/admin/setup/progress', response_model=Envelope[Progress])
def resume(db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    authorize(db, actor)
    row = db.get(Installation, 1)
    return ok(progress(row) if row else dict(version=0, completed=True, deferred=False, saved=[]))


def diagnostics(db):
    settings = get_settings()

    def item(label, message, status='PASS', step='runtime'):
        return Check(step=step, label=label, status=status, message=message)

    checks = []
    if db.scalar(text('SELECT 1')) == 1:
        checks.append(item('数据库', 'PostgreSQL 查询成功。'))
    try:
        settings.storage_root.mkdir(exist_ok=True, parents=True)
        with tempfile.TemporaryFile(dir=settings.storage_root) as probe:
            probe.write(b'probe')
            probe.flush()
        checks.append(item('文件存储', 'API 已在私有目录写入并清理测试文件。'))
    except OSError:
        checks.append(item('文件存储', '请检查 API 私有卷权限和空间。', 'WARN'))
    for label, path in [('Office 转换', settings.soffice_path), ('灰度处理', settings.ghostscript_path)]:
        checks.append(item(label, 'API 环境可找到可执行文件。') if shutil.which(path)
                      else item(label, 'API 环境未找到程序，请检查文件处理镜像。', 'WARN'))
    try:
        from redis import Redis
        from redis.retry import Retry
        from redis.backoff import NoBackoff
        with Redis.from_url(settings.redis_url, socket_connect_timeout=.5, socket_timeout=.5,
                            retry=Retry(NoBackoff(), 0)) as redis:
            if redis.ping():
                checks.append(item('任务队列', 'Redis PING 响应正常。'))
    except Exception:
        checks.append(item('任务队列', 'Redis 未响应，请检查队列连接。', 'WARN'))
    checks.append(item('文件处理进程', '请试传 PDF 核对实际转换、队列消费与打印效果。', 'UNKNOWN'))
    checks.append(item('邮件服务', '配置校验通过，实际投递请主动测试。', step='mail') if mail_available(db)
                  else item('邮件服务', '未配置可用 SMTP，注册验证和找回密码受限。', 'WARN', 'mail'))
    return checks


@router.get('/admin/setup', response_model=Envelope[SetupView])
def review(runtime: bool=False, db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    authorize(db, actor)
    row = db.get(Installation, 1)
    if not row:
        raise DomainError('SETUP_UNAVAILABLE', '缺少安装记录，请核验数据库迁移。', 409)
    result = evaluate(db, row)
    sections = config_admin(db, actor)['data']['sections']
    return ok(dict(**progress(row), sections=sections, ready=result.ready, accepting=result.accepting,
                   checks=result.checks + (diagnostics(db) if runtime else []), checkedAt=utcnow()))


@router.post('/admin/setup/step', response_model=Envelope[Progress])
def save_step(body: ContactStep | PricesStep | RulesStep | PickupStep | MailStep,
              db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    authorize(db, actor, True)
    row = lock(db, Installation, 1, body.expected_version)
    if isinstance(body, PickupStep):
        if not body.fulfillment.delivery_enabled and not body.fulfillment.pickup_enabled:
            raise DomainError('INVALID_STEP', '请至少选择一种领取方式。')
        if body.fulfillment.pickup_enabled and not body.fulfillment.pickup.address:
            raise DomainError('INVALID_STEP', '请填写详细自取地址。')
        if body.prices.model_fields_set - {'expected_version', 'delivery'}:
            raise DomainError('INVALID_STEP', '领取方式仅可调整配送费。')
        body.fulfillment.accepting_orders = fulfillment_config(db)['acceptingOrders']
        update_fulfillment_settings(body.fulfillment, db, actor)
    for section in ('contact', 'announcement', 'prices', 'services', 'workflow', 'photo'):
        patch = getattr(body, section, None)
        if patch is None:
            continue
        data = patch.model_dump(by_alias=True, exclude_unset=True)
        if 'serviceEnabled' in data or (section == 'workflow' and not data.get('unpaidTimeoutMinutes')):
            raise DomainError('INVALID_STEP', '请核对本步配置，最终检查时再开启营业。')
        config_patch(section, data, db, actor)
    db.flush()
    if body.step in ('contact', 'prices'):
        for check in evaluate(db, row).checks:
            if check.step == body.step and check.status == 'BLOCK':
                raise DomainError('SETUP_INCOMPLETE', check.message, 422)
    if body.step not in row.saved:
        row.saved = [*row.saved, body.step]
    row.version += 1
    audit(db, actor, 'SETUP_SAVED', 'INSTALLATION', 1, data={'step': body.step})
    return ok(progress(row))


@router.post('/admin/setup/defer', response_model=Envelope[Progress])
def defer(body: Version, db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    authorize(db, actor, True)
    row = lock(db, Installation, 1, body.expected_version)
    if not row.completed and not row.deferred:
        section = get_config(db, 'fulfillment')
        section = lock(db, type(section), section.id)
        section.data = {**section.data, 'acceptingOrders': False}
        touch(section)
        row.deferred = True
        row.version += 1
        audit(db, actor, 'SETUP_DEFERRED', 'INSTALLATION', 1)
    return ok(progress(row))


@router.post('/admin/setup/open', response_model=Envelope[Progress])
def open_service(body: Version, db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    authorize(db, actor, True)
    row = lock(db, Installation, 1, body.expected_version)
    lock_inputs(db)
    result = evaluate(db, row)
    if result.accepting and row.completed:
        raise DomainError('ALREADY_OPEN', '接单开关已开启，请刷新。', 409)
    if not result.ready or not (result.pickup or result.delivery):
        raise DomainError('SETUP_INCOMPLETE', '营业条件已变化，请重新检查并补齐必填项。', 409)
    section = get_config(db, 'fulfillment')
    section.data = {**section.data, 'acceptingOrders': True}
    touch(section)
    row.completed = True
    row.deferred = False
    row.version += 1
    audit(db, actor, 'SERVICE_OPENED', 'INSTALLATION', 1)
    return ok(progress(row))
