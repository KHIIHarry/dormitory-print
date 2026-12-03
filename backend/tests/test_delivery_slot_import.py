"""Excel import goes through the real delivery routes and PostgreSQL."""
from datetime import datetime, time, timedelta
from io import BytesIO
from zoneinfo import ZoneInfo

from openpyxl import load_workbook
from sqlalchemy import select

from app.models import Campus, DeliverySlot, utcnow

APP_MODULES = ['auth', 'delivery']
PATH = '/admin/slots/import'
XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
HEADERS = ('配送校区', '时段名称', '配送日期', '预计配送开始', '预计配送结束',
           '开放下单时间', '截单时间', '预约容量', '启用', '自动发布')


def setup_campuses(db):
    active = Campus(name='崇明校区', selection_enabled=True)
    closed = Campus(name='已关闭校区', selection_enabled=False)
    db.add_all([active, closed])
    db.commit()
    return active, closed


def template(api, client):
    response = api(client, PATH + '/template', method='GET')
    assert response.status_code == 200, response.text
    assert response.headers['content-type'] == XLSX
    assert '.xlsx' in response.headers['content-disposition']
    return load_workbook(BytesIO(response.content))


def slot_row(campus, *, name='午间配送', start=time(12, 15)):
    day = utcnow().astimezone(ZoneInfo('Asia/Shanghai')).date() + timedelta(days=3)
    return [campus, name, day, start, time(12, 40),
            datetime.combine(day - timedelta(days=1), time(8)),
            f'{day} 10:30', 24, '是', '否']


def upload(api, client, workbook):
    stream = BytesIO()
    workbook.save(stream)
    return api(client, PATH + '/preview', files={'file': ('配送.xlsx', stream.getvalue(), XLSX)})


def test_download_template_and_import_uses_real_campus_and_slot_rules(db, api, admin_client):
    active, closed = setup_campuses(db)
    workbook = template(api, admin_client)
    sheet = workbook['配送时段']
    assert tuple(cell.value for cell in sheet[1]) == HEADERS
    assert sheet.max_row == 1
    assert sheet.data_validations.count >= 1
    assert active.name in {cell.value for cell in workbook['填写说明']['A']}
    assert closed.name not in {cell.value for cell in workbook['填写说明']['A']}

    first = slot_row(active.name)
    second = slot_row(active.name, name='加开时段')
    second[7:] = ['35', '否', '是']
    sheet.append(first)
    sheet.append(second)
    sheet['I350'].number_format = '0'  # Styled blank cells are not import rows.
    response = upload(api, admin_client, workbook)
    assert response.status_code == 200, response.text
    preview = response.json()['data']
    assert preview['errors'] == []
    assert [row['row'] for row in preview['rows']] == [2, 3]
    assert preview['rows'][0]['start'] == '12:15'
    assert preview['rows'][0]['campusName'] == active.name
    assert preview['rows'][1]['capacity'] == 35 and preview['rows'][1]['autoPublish']
    assert db.scalars(select(DeliverySlot)).all() == []

    payload = {'planId': preview['planId']}
    result = api(admin_client, PATH + '/commit', payload)
    assert result.status_code == 200, result.text
    assert result.json()['data']['createdCount'] == 2
    replay = api(admin_client, PATH + '/commit', payload)
    assert replay.status_code == 200 and replay.json()['data']['createdCount'] == 2
    rows = {slot.name: slot for slot in db.scalars(select(DeliverySlot))}
    assert set(rows) == {'午间配送', '加开时段'}
    assert rows['午间配送'].campus_id == active.id
    assert rows['午间配送'].occupied == 0 and rows['午间配送'].capacity == 24
    assert rows['午间配送'].cutoff_at.astimezone(ZoneInfo('Asia/Shanghai')).time() == time(10, 30)
    assert rows['加开时段'].enabled is False and rows['加开时段'].data['autoPublish'] is True


def test_invalid_workbook_rows_identify_problems_and_do_not_issue_plan(db, api, admin_client):
    active, closed = setup_campuses(db)
    workbook = template(api, admin_client)
    sheet = workbook['配送时段']
    sheet.append(slot_row(active.name))
    sheet.append(slot_row(active.name))
    sheet.append(slot_row(closed.name))
    sheet.append(slot_row('不存在的校区'))
    after_delivery = slot_row(active.name, name='截单填错')
    after_delivery[6] = f'{after_delivery[2]} 13:00'
    sheet.append(after_delivery)
    formula = slot_row(active.name, name='公式行')
    formula[7] = '=12*2'
    sheet.append(formula)
    extreme = slot_row(active.name, name='日期超出范围')
    extreme[5] = '0001-01-01 00:00'
    sheet.append(extreme)
    response = upload(api, admin_client, workbook)
    assert response.status_code == 200, response.text
    data = response.json()['data']
    assert data['planId'] is None
    assert [row['row'] for row in data['rows']] == [2]
    assert [error['row'] for error in data['errors']] == [3, 4, 5, 6, 7, 8]
    assert db.scalars(select(DeliverySlot)).all() == []


def test_commit_checks_live_configuration_and_rolls_back_whole_import(db, api, admin_client):
    active, _ = setup_campuses(db)
    workbook = template(api, admin_client)
    sheet = workbook['配送时段']
    sheet.append(slot_row(active.name, name='唯一时段'))
    second = slot_row(active.name, name='已被其他管理员添加')
    sheet.append(second)
    response = upload(api, admin_client, workbook)
    assert response.status_code == 200, response.text
    preview = response.json()['data']
    assert preview['planId']
    result = api(admin_client, '/admin/slots', {
        'campusId': active.id, 'name': second[1], 'date': second[2].strftime('%Y%m%d'),
        'start': '12:15', 'end': '12:40', 'openAt': second[5].isoformat(),
        'cutoffAt': second[6], 'capacity': 24,
    })
    assert result.status_code == 200, result.text

    committed = api(admin_client, PATH + '/commit', {'planId': preview['planId']})
    assert committed.status_code == 409, committed.text
    assert committed.json()['error']['details']['rows'][0]['row'] == 3
    assert [slot.name for slot in db.scalars(select(DeliverySlot))] == [second[1]]


def test_preview_replays_same_workbook_and_commit_checks_campus_owner(db, api, admin_client, client_factory):
    active, _ = setup_campuses(db)
    workbook = template(api, admin_client)
    workbook['配送时段'].append(slot_row(active.name))
    stream = BytesIO()
    workbook.save(stream)
    files = {'file': ('配送.xlsx', stream.getvalue(), XLSX)}
    first = api(admin_client, PATH + '/preview', key='same-excel', files=files)
    replay = api(admin_client, PATH + '/preview', key='same-excel', files=files)
    assert first.status_code == replay.status_code == 200
    assert first.json()['data']['planId'] == replay.json()['data']['planId']
    conflict = api(admin_client, PATH + '/preview', key='same-excel',
                   files={'file': ('配送.xlsx', b'a different file', XLSX)})
    assert conflict.status_code == 409
    assert conflict.json()['error']['code'] == 'IDEMPOTENCY_CONFLICT'

    payload = {'planId': first.json()['data']['planId']}
    # No session may commit a preview it cannot access, even with its ID.
    assert api(client_factory(), PATH + '/commit', payload).status_code in (401, 403)
    active.selection_enabled = False
    db.commit()
    result = api(admin_client, PATH + '/commit', payload)
    assert result.status_code == 409, result.text
    assert result.json()['error']['details']['rows'][0]['row'] == 2
    assert db.scalars(select(DeliverySlot)).all() == []


def test_bad_excel_and_non_admin_are_rejected(db, api, admin_client, client):
    setup_campuses(db)
    assert api(client, PATH + '/template', method='GET').status_code in (401, 403)
    response = api(admin_client, PATH + '/preview',
                   files={'file': ('bad.xlsx', b'not a workbook', XLSX)})
    assert response.status_code == 422, response.text
    assert db.scalars(select(DeliverySlot)).all() == []
