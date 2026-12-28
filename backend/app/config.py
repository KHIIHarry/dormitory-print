from datetime import datetime
from copy import deepcopy
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import Field, HttpUrl, StrictBool, StrictInt, create_model, field_validator, model_validator
from sqlalchemy import select

from .core import Actor, DTO, DomainError, Envelope, actor_dep, advisory_lock, audit, lock, ok, require_admin, touch
from .db import get_db
from .models import Asset, Campus, ConfigSection, Location, Installation
from .settings import get_settings

router = APIRouter()
WORKFLOW_WEBSITE_MAX_BYTES = 240
DEFAULTS = {
    'prices': {**dict.fromkeys(('bwSingle','bwDuplex','colorSingle','colorDuplex','photo','corner','side','paperclip')), 'delivery': 0},
    'services': {'serviceEnabled':False,'maxFiles':10,'maxMb':50,'maxOrderMb':200,'maxPages':1000,'maxCopies':100,
        'maxPixels':40000000,'maxExpandedPages':10000,'maxFinalMb':500,'bindingApproved':True,
        'bindingLimits':{'CORNER':None,'SIDE':None},'formats':['pdf','doc','docx','ppt','pptx','xls','xlsx','jpg','jpeg','png','webp','heic'],
        'photoEnabled':False,'photoCalibrated':False},
    'photo': {'photoWidthMm':127,'photoHeightMm':89,'margins':{'top':3,'bottom':3,'left':3,'right':3},
        'a4Margins':{'top':3,'bottom':3,'left':3,'right':3}},
    'contact': {'serviceName':'DormPrint','wechat':'','phone':'','qrUrl':'','displayName':'DormPrint','guide':''},
    'announcement': {'announcement':'','serviceEnabled':False},
    'workflow': {'unpaidTimeoutMinutes':None,'quoteMinutes':15,'locationMaxAgeSeconds':300,'locationMaxAccuracyMeters':100,
        'shortCodeLength':5,'orderIdentificationEnabled':False,'orderIdentificationWebsiteUrl':'','officialWebsiteUrl':'',
        'orderIdentificationQrAssetId':None,'pauses':{'newOrders':False,'fileProcessing':False,'production':False,'delivery':False}},
    'retention': {'sourceDays':7,'finalDays':30,'proofDays':30,'draftHours':24,'exportHours':24,'trashHours':24},
    'map': {'mapUrl':'','mapVersion':1,'assetId':None},
    'fulfillment': {'acceptingOrders': None, 'deliveryEnabled': True, 'pickupEnabled': None,
                    'pickup': {'locationId': None, 'address': '', 'hours': '', 'photoAssetId': None}},
    'volume-discounts': {'id':'volume-main','enabled':False,'description':'','effectiveAt':None,'tiers':[],'stackable':False},
    'mail': {'enabled':False,'host':None,'port':None,'securityMode':'STARTTLS','smtpAuthEnabled':True,'username':None,
        'fromName':None,'fromAddress':None,'replyTo':None,'connectionTimeoutSeconds':10,'configurationStatus':'UNCONFIGURED'},
}


def get_config(db, section, *, read_lock=False):
    if section not in DEFAULTS:
        raise DomainError('UNKNOWN_CONFIG_SECTION', '配置分类不存在', 404)
    statement = select(ConfigSection).where(ConfigSection.section == section)
    if read_lock:
        statement = statement.with_for_update(read=True).execution_options(populate_existing=True)
    row = db.scalar(statement)
    if not row:
        from sqlalchemy.dialects.postgresql import insert
        if db.bind.dialect.name=='postgresql':
            db.execute(insert(ConfigSection).values(section=section,data=deepcopy(DEFAULTS[section])).on_conflict_do_nothing(index_elements=['section']))
            row=db.scalar(statement)
        else:
            row = ConfigSection(section=section, data=deepcopy(DEFAULTS[section]))
            db.add(row)
            db.flush()
    return row


def section_data(section, row):
    """Fill in defaults added after a section row was first written.

    Sections are stored as JSON documents rather than per-field columns, so a
    row saved before a new field existed does not contain that field. Merging
    defaults keeps reads and patches forward compatible without a migration.
    """
    data = deepcopy(DEFAULTS[section])
    data.update(row.data or {})
    if section == 'workflow':
        data.pop('orderIdentificationQrUrl', None)
    return data


def customer_website_url():
    return get_settings().public_origin.rstrip('/') + '/u/'


def identification_website_url(workflow):
    return workflow['orderIdentificationWebsiteUrl'] or customer_website_url()


def _validate_workflow_website(value: str, error_code: str) -> str:
    url = value.strip()
    if not url:
        return ''
    try:
        scheme, separator, rest = url.partition('://')
        if (scheme.lower() not in ('http', 'https') or not separator or not rest
                or rest[0] in '/?#' or '\\' in url
                or any(char.isspace() or ord(char) < 32 or ord(char) == 127 for char in url)):
            raise ValueError
        parsed = HttpUrl(url)
        if parsed.username is not None or parsed.password is not None:
            raise ValueError
    except ValueError as error:
        raise DomainError(error_code, '请输入完整的 http 或 https 链接，链接中不能包含账号或密码', 422) from error
    if len(url.encode('utf-8')) > WORKFLOW_WEBSITE_MAX_BYTES:
        raise DomainError(error_code, f'网站链接最多 {WORKFLOW_WEBSITE_MAX_BYTES} 字节，请缩短链接后重试', 422)
    return url


class PickupLocationInput(DTO):
    location_id: str | None = Field(default=None, max_length=64)
    address: str = Field(default='', max_length=150)
    hours: str = Field(default='', max_length=90)
    photo_asset_id: str | None = Field(default=None, max_length=64)

    @field_validator('address', 'hours')
    @classmethod
    def strip_copy(cls, value: str) -> str:
        return value.strip()


class PickupLocationView(PickupLocationInput):
    photo_url: str = ''


class FulfillmentView(DTO):
    accepting_orders: bool
    delivery_enabled: bool
    pickup_enabled: bool
    pickup_available: bool
    pickup: PickupLocationView


class FulfillmentSettingsView(FulfillmentView):
    version: int


class FulfillmentPatch(DTO):
    expected_version: StrictInt
    accepting_orders: StrictBool
    delivery_enabled: StrictBool
    pickup_enabled: StrictBool
    pickup: PickupLocationInput


def fulfillment_config(db, *, row=None, announcement=None, workflow=None, map_data=None):
    row = row if row is not None else get_config(db, 'fulfillment')
    data = section_data('fulfillment', row)
    accepting = data['acceptingOrders']
    if accepting is None:
        announcement = announcement if announcement is not None else get_config(db, 'announcement').data
        workflow = workflow if workflow is not None else get_config(db, 'workflow').data
        accepting = bool(announcement.get('serviceEnabled') and not (workflow.get('pauses') or {}).get('newOrders'))
    pickup_enabled = data['pickupEnabled']
    if pickup_enabled is None:
        map_data = map_data if map_data is not None else get_config(db, 'map').data
        mapped_campus = db.scalar(select(Campus.id).where(
            Campus.selection_enabled.is_(True),
            (Campus.map_url != '') | Campus.map_asset_id.is_not(None),
        ).limit(1))
        pickup_enabled = not bool(map_data.get('mapUrl') or map_data.get('assetId') or mapped_campus)
    pickup = {**DEFAULTS['fulfillment']['pickup'], **(data.get('pickup') or {})}
    asset_id = pickup['photoAssetId']
    pickup['photoUrl'] = f'/api/v1/assets/{asset_id}/content' if asset_id else ''
    return {
        'version': row.version,
        'acceptingOrders': accepting,
        'deliveryEnabled': data['deliveryEnabled'],
        'pickupEnabled': pickup_enabled,
        'pickupAvailable': bool(pickup_enabled and pickup['address']),
        'pickup': pickup,
    }


@router.get('/admin/config/fulfillment', response_model=Envelope[FulfillmentSettingsView])
def get_fulfillment_settings(db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    require_admin(actor, 'config.manage')
    return ok(fulfillment_config(db))


@router.patch('/admin/config/fulfillment', response_model=Envelope[FulfillmentSettingsView])
def update_fulfillment_settings(body: FulfillmentPatch, db=Depends(get_db), actor: Actor=Depends(actor_dep)):
    require_admin(actor, 'config.manage')
    installation = db.get(Installation, 1, with_for_update=True)
    row = lock(db, ConfigSection, get_config(db, 'fulfillment').id, body.expected_version)
    opening = body.accepting_orders and not fulfillment_config(db, row=row)['acceptingOrders']
    if opening and installation and installation.fresh and not installation.completed:
        raise DomainError('SETUP_REQUIRED', '请由超级管理员先完成营业检查。', 409)
    if body.pickup.location_id:
        location = db.get(Location, body.pickup.location_id)
        if location is None:
            raise DomainError('INVALID_PICKUP_LOCATION', '请选择现有校园地图楼栋', 422)
    if body.pickup.photo_asset_id:
        asset = db.scalar(select(Asset).where(Asset.id == body.pickup.photo_asset_id)
                          .with_for_update().execution_options(populate_existing=True))
        if (asset is None or asset.purpose != 'PUBLIC_PICKUP_PHOTO' or asset.status != 'READY'
                or asset.deleted_at or not asset.storage_key):
            raise DomainError('INVALID_PICKUP_PHOTO', '请选择已上传的自取点照片', 422)
    row.data = body.model_dump(by_alias=True, exclude={'expected_version'})
    touch(row)
    if opening and installation and installation.fresh:
        from .readiness import evaluate, lock_inputs
        db.flush()
        lock_inputs(db)
        if not evaluate(db, installation).ready:
            raise DomainError('SETUP_INCOMPLETE', '请先在营业检查中补齐必填项。', 409)
    audit(db, actor, 'CONFIG_UPDATED', 'CONFIG', 'fulfillment',
          data={'version': row.version, 'deliveryEnabled': body.delivery_enabled,
                'pickupEnabled': body.pickup_enabled, 'acceptingOrders': body.accepting_orders})
    return ok(fulfillment_config(db, row=row))


def public_config(db):
    sections = {name:get_config(db,name) for name in ('prices','services','photo','contact','announcement','workflow','map')}
    result = {}
    for name in ('services','photo','contact','announcement','map'):
        result.update(section_data(name, sections[name]))
    result['prices'] = section_data('prices', sections['prices'])
    result['versions'] = {name:row.version for name,row in sections.items()}
    result['version'] = max(row.version for row in sections.values())
    workflow = section_data('workflow', sections['workflow'])
    official_website = workflow['officialWebsiteUrl'] if workflow['orderIdentificationQrAssetId'] else ''
    result.update({'quoteMinutes':15,'unpaidTimeoutMinutes':workflow.get('unpaidTimeoutMinutes'),
                   'orderWebsiteUrl':official_website or customer_website_url(),
                   'officialWebsiteUrl':official_website,
                   'pauses':workflow.get('pauses',{}),'bindingApproved':True,
                   'locationMaxAgeSeconds':workflow.get('locationMaxAgeSeconds',300),
                   'locationMaxAccuracyMeters':workflow.get('locationMaxAccuracyMeters',100)})
    fulfillment = fulfillment_config(db, announcement=result, workflow=workflow, map_data=result)
    result['versions']['fulfillment'] = fulfillment.pop('version')
    result['version'] = max(result['versions'].values())
    result['fulfillment'] = fulfillment
    result['serviceEnabled'] = fulfillment['acceptingOrders'] and (
        fulfillment['deliveryEnabled'] or fulfillment['pickupAvailable'])
    result['features'] = {'guestCheckoutEnabled':True,'customerEmailAuthAvailable':False,'promotionsEnabled':True,
        'resumableUploads':True,'serverDrafts':True,'afterSales':True,'selfDeletionRequest':True}
    try:
        from .mail import mail_available
        result['features']['customerEmailAuthAvailable'] = mail_available(db)
    except ImportError:
        pass
    result['decisions'] = {'D-01':'EXCLUDED','D-02':'APPROVED','D-03':'APPROVED','D-04':'APPROVED',
        'D-05':'APPROVED','D-06A':'APPROVED','D-06B':'APPROVED','D-06C':'EXCLUDED','D-07':'APPROVED','D-08':'APPROVED'}
    # Only fields accepted by PublicConfigView are public. SMTP, security
    # secrets, storage paths and map publication metadata stay private.
    return {key:value for key,value in result.items() if key in PUBLIC_FIELD_NAMES}


class PricePatch(DTO):
    expected_version: StrictInt
    bw_single: StrictInt | None = Field(default=None, ge=0)
    bw_duplex: StrictInt | None = Field(default=None, ge=0)
    color_single: StrictInt | None = Field(default=None, ge=0)
    color_duplex: StrictInt | None = Field(default=None, ge=0)
    photo: StrictInt | None = Field(default=None, ge=0)
    corner: StrictInt | None = Field(default=None, ge=0)
    side: StrictInt | None = Field(default=None, ge=0)
    paperclip: StrictInt | None = Field(default=None, ge=0)
    delivery: StrictInt | None = Field(default=None, ge=0)


class ServicesPatch(DTO):
    expected_version: StrictInt
    service_enabled: bool | None = None
    max_files: StrictInt | None = Field(default=None,ge=1,le=100)
    max_mb: StrictInt | None = Field(default=None,ge=1,le=200)
    max_order_mb: StrictInt | None = Field(default=None,ge=1,le=2000)
    max_pages: StrictInt | None = Field(default=None,ge=1,le=10000)
    max_copies: StrictInt | None = Field(default=None,ge=1,le=1000)
    max_pixels: StrictInt | None = Field(default=None,ge=1,le=100000000)
    max_expanded_pages: StrictInt | None = Field(default=None,ge=1,le=100000)
    max_final_mb: StrictInt | None = Field(default=None,ge=1,le=2000)
    binding_limits: dict[str, StrictInt | None] | None = None
    formats: list[Literal['pdf','doc','docx','ppt','pptx','xls','xlsx','jpg','jpeg','png','webp','heic']] | None = None
    photo_enabled: bool | None = None
    photo_calibrated: bool | None = None

    @model_validator(mode='after')
    def limits_valid(self):
        if self.binding_limits is not None:
            if set(self.binding_limits)-{'CORNER','SIDE'} or any(v is not None and v <= 0 for v in self.binding_limits.values()):
                raise ValueError('装订上限须为正整数')
        return self


class Margins(DTO):
    top: float = Field(ge=0,le=100)
    bottom: float = Field(ge=0,le=100)
    left: float = Field(ge=0,le=100)
    right: float = Field(ge=0,le=100)


class PhotoPatch(DTO):
    expected_version: StrictInt
    photo_width_mm: float | None = Field(default=None,gt=0,le=500)
    photo_height_mm: float | None = Field(default=None,gt=0,le=500)
    margins: Margins | None = None
    a4_margins: Margins | None = None


class ContactPatch(DTO):
    expected_version: StrictInt
    wechat: str | None = Field(default=None,max_length=120)
    phone: str | None = Field(default=None,max_length=32)
    qr_url: str | None = None
    service_name: str | None = Field(default=None,max_length=120)
    display_name: str | None = Field(default=None,max_length=120)
    guide: str | None = Field(default=None,max_length=1000)


class AnnouncementPatch(DTO):
    expected_version: StrictInt
    announcement: str | None = Field(default=None,max_length=3000)
    service_enabled: bool | None = None


class PauseConfig(DTO):
    new_orders: bool = False
    file_processing: bool = False
    production: bool = False
    delivery: bool = False


class WorkflowPatch(DTO):
    expected_version: StrictInt
    unpaid_timeout_minutes: StrictInt | None = Field(default=None,ge=5,le=10080)
    location_max_age_seconds: StrictInt | None = Field(default=None,ge=10,le=3600)
    location_max_accuracy_meters: StrictInt | None = Field(default=None,ge=1,le=1000)
    short_code_length: StrictInt | None = Field(default=None,ge=5,le=12)
    order_identification_enabled: bool | None = None
    order_identification_website_url: str | None = Field(default=None, max_length=WORKFLOW_WEBSITE_MAX_BYTES)
    order_identification_qr_asset_id: str | None = Field(default=None, min_length=1, max_length=64)
    official_website_url: str | None = Field(default=None, max_length=WORKFLOW_WEBSITE_MAX_BYTES)
    pauses: PauseConfig | None = None


class RetentionPatch(DTO):
    expected_version: StrictInt
    source_days: Literal[7] = 7
    final_days: Literal[30] = 30
    proof_days: Literal[30] = 30
    draft_hours: Literal[24] = 24
    export_hours: Literal[24] = 24
    trash_hours: Literal[24] = 24


PATCH_TYPES = {'prices':PricePatch,'services':ServicesPatch,'photo':PhotoPatch,'contact':ContactPatch,
               'announcement':AnnouncementPatch,'workflow':WorkflowPatch,'retention':RetentionPatch}


class ConfigFeatures(DTO):
    guest_checkout_enabled:bool
    customer_email_auth_available:bool
    promotions_enabled:bool
    resumable_uploads:bool
    server_drafts:bool
    after_sales:bool
    self_deletion_request:bool


class PricesView(DTO):
    bw_single:int|None
    bw_duplex:int|None
    color_single:int|None
    color_duplex:int|None
    photo:int|None
    corner:int|None
    side:int|None
    paperclip:int|None
    delivery:int|None


class PublicConfigView(DTO):
    location_max_age_seconds:int
    location_max_accuracy_meters:float
    service_enabled:bool
    max_files:int
    max_mb:int
    max_order_mb:int
    max_pages:int
    max_copies:int
    max_pixels:int
    max_expanded_pages:int
    max_final_mb:int
    binding_approved:bool
    binding_limits:dict[str,int|None]
    formats:list[str]
    photo_enabled:bool
    photo_calibrated:bool
    photo_width_mm:float
    photo_height_mm:float
    margins:Margins
    a4_margins:Margins
    wechat:str
    phone:str
    qr_url:str
    service_name:str
    service_state:Literal["PREPARING","OPEN","PAUSED","NO_SLOTS"] | None=None
    next_delivery_open_at:datetime | None=None
    display_name:str
    guide:str
    announcement:str
    map_url:str
    map_version:int
    asset_id:str|None
    prices:PricesView
    fulfillment:FulfillmentView
    versions:dict[str,int]
    version:int
    quote_minutes:int
    unpaid_timeout_minutes:int|None
    order_website_url:str
    official_website_url:str
    pauses:PauseConfig
    features:ConfigFeatures
    decisions:dict[str,str]


# Public config is an allowlist derived from the response model, not a
# flattening of stored section data. ConfigSection.data may contain
# operator/audit metadata (for example map publishedBy, hotspotCount and
# migrationConfirmed) that must never reach the public DTO. Nested values are
# still validated by their original DTOs (Margins, PricesView, PauseConfig,
# ConfigFeatures), so nested extras fail closed instead of leaking.
PUBLIC_FIELD_NAMES = frozenset(
    set(PublicConfigView.model_fields)
    | {
        field.alias
        for field in PublicConfigView.model_fields.values()
        if field.alias
    }
)


SECTION_VIEWS={}
for _name,_schema in PATCH_TYPES.items():
    fields={name:(field.annotation,field) for name,field in _schema.model_fields.items() if name!='expected_version'}
    fields['version']=(int,...)
    if _name=='services':fields['binding_approved']=(bool,True)
    # Quote validity is workflow-owned but not operator-patchable; the stored
    # section still exposes it so the admin read response validates.
    if _name=='workflow':
        fields['quote_minutes']=(int,None)
        fields['order_identification_default_website_url']=(str,...)
    SECTION_VIEWS[_name]=create_model(_name.title()+'ConfigView',__base__=DTO,**fields)
SectionsView=create_model('ConfigSectionsView',__base__=DTO,fulfillment=(FulfillmentSettingsView,None),
                          **{name:(value,None) for name,value in SECTION_VIEWS.items()})


class AdminConfigView(PublicConfigView):
    sections:SectionsView|None=None


@router.get('/public/config',response_model=Envelope[PublicConfigView])
def config_public(db=Depends(get_db)):
    result = public_config(db)
    row = db.get(Installation, 1)
    if row and row.fresh:
        from .readiness import evaluate
        decision = evaluate(db, row)
        result.update(serviceState=decision.state, serviceEnabled=decision.state == 'OPEN',
                      nextDeliveryOpenAt=decision.opens_at)
        result['fulfillment'].update(acceptingOrders=result['serviceEnabled'],
                                     deliveryEnabled=decision.delivery, pickupAvailable=decision.pickup)
        if not row.completed:
            result['nextDeliveryOpenAt'] = None
            # The public shell needs the shape of Config, never a draft.
            for name in ('contact','photo','services','announcement','map'):
                result.update(deepcopy(DEFAULTS[name]))
            result.update(prices=DEFAULTS['prices'], unpaidTimeoutMinutes=None,
                          pauses=DEFAULTS['workflow']['pauses'], officialWebsiteUrl='',
                          orderWebsiteUrl=customer_website_url(), versions={}, version=1,
                          fulfillment=dict(acceptingOrders=False, deliveryEnabled=False, pickupEnabled=False,
                                           pickupAvailable=False, pickup=DEFAULTS['fulfillment']['pickup']))
        elif not result['photoEnabled'] or not result['photoCalibrated']:
            result['prices']['photo'] = None
    return ok(result)


@router.get('/admin/config',response_model=Envelope[AdminConfigView])
def config_admin(db=Depends(get_db), actor:Actor=Depends(actor_dep)):
    require_admin(actor)
    result=public_config(db)
    if '*' in actor.capabilities or 'config.manage' in actor.capabilities:
        result['sections']={}
        for name in PATCH_TYPES:
            row=get_config(db,name)
            result['sections'][name]={'version':row.version,**section_data(name,row)}
        result['sections']['workflow']['orderIdentificationDefaultWebsiteUrl'] = customer_website_url()
        result['sections']['fulfillment'] = {'version':result['versions']['fulfillment'], **result['fulfillment']}
    return ok(result)


def config_patch(section:str, payload:dict, db=Depends(get_db), actor:Actor=Depends(actor_dep)):
    require_admin(actor,'config.manage')
    if section not in PATCH_TYPES:
        raise DomainError('UNKNOWN_CONFIG_SECTION','该配置由专属接口管理',404)
    body=PATCH_TYPES[section].model_validate(payload)
    row=get_config(db,section)
    lock(db,ConfigSection,row.id,body.expected_version)
    update=body.model_dump(by_alias=True,exclude_unset=True,exclude={'expected_version'})
    if section != 'prices':
        update={key:value for key,value in update.items() if value is not None
                or (section == 'workflow' and key == 'orderIdentificationQrAssetId')}
    if update.get('serviceEnabled'):
        installation = db.get(Installation, 1)
        if installation and installation.fresh and not installation.completed:
            raise DomainError('SETUP_REQUIRED', '请先完成营业检查。', 409)
    previous = section_data(section, row)
    data = {**previous, **update}
    if section=='photo':
        m=data['margins']
        if m['left']+m['right'] >= data['photoWidthMm'] or m['top']+m['bottom'] >= data['photoHeightMm']:
            raise DomainError('PHOTO_GEOMETRY_INVALID','边距必须小于实际纸张尺寸',422)
    if section=='contact' and data.get('qrUrl'):
        from .models import Asset
        from urllib.parse import urlparse
        path=urlparse(data['qrUrl']).path
        asset_id=path.split('/')[-2] if path.endswith('/content') else ''
        asset=db.get(Asset,asset_id)
        if not asset or asset.purpose!='PUBLIC_WECHAT_QR' or asset.status!='READY' or not data['qrUrl'].startswith('/api/v1/assets/'):
            raise DomainError('INVALID_PUBLIC_ASSET','请选择已上传并就绪的公开二维码资产',422)
    if section == 'workflow':
        if 'orderIdentificationWebsiteUrl' in update:
            data['orderIdentificationWebsiteUrl'] = _validate_workflow_website(
                update['orderIdentificationWebsiteUrl'], 'INVALID_IDENTIFICATION_WEBSITE')
        qr_asset_id = update.get('orderIdentificationQrAssetId')
        if qr_asset_id:
            from .media import IDENTIFICATION_QR_PURPOSE
            from .models import Asset
            if 'orderIdentificationWebsiteUrl' in update and data['orderIdentificationWebsiteUrl']:
                raise DomainError('IDENTIFICATION_QR_SOURCE_CONFLICT', '请选择网站链接或二维码图片其中一种', 422)
            asset = db.scalar(select(Asset).where(Asset.id == qr_asset_id)
                              .with_for_update().execution_options(populate_existing=True))
            if (not asset or asset.purpose != IDENTIFICATION_QR_PURPOSE
                    or asset.status != 'READY' or asset.deleted_at or not asset.storage_key):
                raise DomainError('INVALID_IDENTIFICATION_QR', '请选择已上传的二维码图片', 422)
            # Keep the QR website source for when the administrator switches back.
            data['orderIdentificationWebsiteUrl'] = previous['orderIdentificationWebsiteUrl']
        elif 'orderIdentificationWebsiteUrl' in update:
            data['orderIdentificationQrAssetId'] = None
        if 'officialWebsiteUrl' in update:
            official_website = _validate_workflow_website(
                update['officialWebsiteUrl'], 'INVALID_OFFICIAL_WEBSITE')
            if official_website and not data['orderIdentificationQrAssetId']:
                raise DomainError('OFFICIAL_WEBSITE_REQUIRES_QR_IMAGE', '请先选择上传二维码图片', 422)
            data['officialWebsiteUrl'] = official_website
    row.data=data
    if section == 'workflow' and update.keys() & {
        'orderIdentificationEnabled', 'orderIdentificationQrAssetId', 'orderIdentificationWebsiteUrl',
    }:
        from .order_identification import queue_identification_refreshes
        queue_identification_refreshes(db, data)
    touch(row)
    audit(db,actor,'CONFIG_UPDATED','CONFIG',section,data={'version':row.version,'fields':list(update)})
    result = {'version':row.version,**row.data}
    if section == 'workflow':
        result['orderIdentificationDefaultWebsiteUrl'] = customer_website_url()
    return ok(result)


def _register_section(section,schema):
    def endpoint(payload,db=Depends(get_db),actor:Actor=Depends(actor_dep)):
        return config_patch(section,payload.model_dump(by_alias=True,exclude_unset=True),db,actor)
    endpoint.__name__='update_'+section.replace('-','_')+'_config'
    endpoint.__annotations__['payload']=schema
    router.add_api_route('/admin/config/'+section,endpoint,methods=['PATCH'],response_model=Envelope[SECTION_VIEWS[section]])


for _section,_type in PATCH_TYPES.items():
    _register_section(_section,_type)
