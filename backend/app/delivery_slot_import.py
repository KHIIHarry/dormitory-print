"""Excel template and parser for bulk creation of delivery slots."""
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from io import BytesIO
from xml.etree.ElementTree import ParseError
from zipfile import BadZipFile, ZipFile

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.utils.exceptions import InvalidFileException
from openpyxl.workbook.defined_name import DefinedName
from openpyxl.worksheet.datavalidation import DataValidation
from pydantic import ValidationError

from .core import DomainError
from .delivery_schemas import SlotImportIssue, SlotInput
from .models import Campus

XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
MAX_UPLOAD_BYTES = 2 * 1024 * 1024
MAX_ROWS = 200
EXCEL_MAX_ROW = 1_048_576
HEADERS = ('配送校区', '时段名称', '配送日期', '预计配送开始', '预计配送结束',
           '开放下单时间', '截单时间', '预约容量', '启用', '自动发布')
SHEET_NAME = '配送时段'
GUIDE_NAME = '填写说明'


@dataclass
class ImportRow:
    number: int
    campus_name: str
    slot: SlotInput


def _header(cells) -> None:
    for cell in cells:
        cell.font = Font(bold=True, color='FFFFFF')
        cell.fill = PatternFill('solid', fgColor='884F31')
        cell.alignment = Alignment(vertical='center')


def _list_validation(sheet, formula: str, column: str) -> None:
    validation = DataValidation(type='list', formula1=formula, allow_blank=True,
                                showErrorMessage=True, errorTitle='请选择可用选项',
                                error='请使用模板提供的选项。')
    sheet.add_data_validation(validation)
    validation.add(f'{column}2:{column}{MAX_ROWS + 1}')


def slot_template(campus_names: list[str], today: date) -> bytes:
    book = Workbook()
    sheet = book.active
    sheet.title = SHEET_NAME
    sheet.append(HEADERS)
    sheet.row_dimensions[1].height = 25
    sheet.freeze_panes = 'C2'
    _header(sheet[1])
    widths = (20, 26, 17, 17, 17, 24, 24, 14, 12, 13)
    for column, width in enumerate(widths, 1):
        sheet.column_dimensions[get_column_letter(column)].width = width
    for column, format_ in {
        'C': 'yyyy-mm-dd', 'D': 'hh:mm', 'E': 'hh:mm',
        'F': 'yyyy-mm-dd hh:mm', 'G': 'yyyy-mm-dd hh:mm',
    }.items():
        sheet.column_dimensions[column].number_format = format_

    guide = book.create_sheet(GUIDE_NAME)
    guide.append(['填写说明'])
    _header(guide[1])
    guide.append([f'在「{SHEET_NAME}」填写实际数据，每行一个时段，最多 {MAX_ROWS} 行。'])
    guide.append(['所有时间使用上海时间。开放下单时间 < 截单时间 < 预计配送开始 < 预计配送结束。'])
    guide.append(['配送校区请从下拉列表选择。预约容量填 1–100000 的整数。启用默认是，自动发布默认否。'])
    guide.append(['示例仅供参考。'])
    guide.append(HEADERS)
    _header(guide[6])
    example = today + timedelta(days=2)
    guide.append([campus_names[0] if campus_names else '请先配置配送校区', '午间配送',
                  example.isoformat(), '12:15', '12:40', f'{today} 08:00',
                  f'{example} 10:00', 24, '是', '否'])
    guide['A7'].data_type = 's'

    guide.append([])
    guide.append(['当前可用校区'])
    _header([guide['A9']])
    for name in campus_names:
        guide.append([name])
        guide.cell(guide.max_row, 1).data_type = 's'
    for column, width in enumerate(widths, 1):
        guide.column_dimensions[get_column_letter(column)].width = width
    for row in range(2, 6):
        guide.merge_cells(start_row=row, start_column=1, end_row=row, end_column=9)
        guide.cell(row, 1).alignment = Alignment(wrap_text=True, vertical='center')
        guide.row_dimensions[row].height = 22

    if campus_names:
        book.defined_names.add(DefinedName('AvailableCampuses',
                                           attr_text=f"'{GUIDE_NAME}'!$A$10:$A${9 + len(campus_names)}"))
        _list_validation(sheet, 'AvailableCampuses', 'A')
    for column in ('I', 'J'):
        _list_validation(sheet, '"是,否"', column)
    output = BytesIO()
    book.save(output)
    return output.getvalue()


def _text(value) -> str:
    return value.strip() if isinstance(value, str) else ''


def _date(value) -> str:
    if isinstance(value, datetime):
        value = value.date()
    if isinstance(value, date):
        return value.isoformat()
    try:
        return date.fromisoformat(_text(value).replace('/', '-')).isoformat()
    except ValueError:
        raise ValueError('配送日期请填写为 YYYY-MM-DD。') from None


def _clock(value, field: str) -> str:
    if isinstance(value, datetime):
        value = value.time()
    try:
        clock = value if isinstance(value, time) else time.fromisoformat(_text(value))
        if clock.second or clock.microsecond or clock.tzinfo:
            raise ValueError
        return clock.strftime('%H:%M')
    except ValueError:
        raise ValueError(f'{field}请填写为 HH:MM。') from None


def _instant(value, field: str) -> datetime:
    if isinstance(value, datetime):
        return value
    text = _text(value).replace('/', '-')
    try:
        if len(text) <= 10:
            raise ValueError
        return datetime.fromisoformat(text)
    except ValueError:
        raise ValueError(f'{field}请填写为 YYYY-MM-DD HH:MM。') from None


def _capacity(value) -> int:
    try:
        if isinstance(value, bool):
            raise ValueError
        result = int(value)
        if (isinstance(value, float) and result != value) or not 1 <= result <= 100000:
            raise ValueError
        return result
    except (TypeError, ValueError, OverflowError):
        raise ValueError('预约容量请填写 1–100000 的整数。') from None


def _switch(value, field: str, *, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    text = _text(value).casefold()
    if value is None or (isinstance(value, str) and not text):
        return default
    if text in ('是', 'true'):
        return True
    if text in ('否', 'false'):
        return False
    raise ValueError(f'{field}请填写「是」或「否」。')


def _row(number: int, cells, campuses: dict[str, Campus]) -> ImportRow:
    if any(cell.data_type in ('f', 'e') for cell in cells):
        raise ValueError('请粘贴实际值，表格公式或错误值无法导入。')
    campus_name, name, day, start, end, opens, cutoff, capacity, enabled, auto = (
        cell.value for cell in cells
    )
    campus = campuses.get(_text(campus_name))
    if campus is None:
        raise ValueError('请选择模板中列出的配送校区。')
    if not campus.selection_enabled:
        raise ValueError('该配送校区已关闭。')
    name = _text(name)
    if not 1 <= len(name) <= 120:
        raise ValueError('时段名称须填写 1–120 个字符。')
    slot = SlotInput(
        campus_id=campus.id, name=name, date=_date(day),
        start=_clock(start, HEADERS[3]), end=_clock(end, HEADERS[4]),
        open_at=_instant(opens, HEADERS[5]), cutoff_at=_instant(cutoff, HEADERS[6]),
        capacity=_capacity(capacity), enabled=_switch(enabled, HEADERS[8], default=True),
        auto_publish=_switch(auto, HEADERS[9], default=False),
    )
    return ImportRow(number, campus.name, slot)


def parse_slot_workbook(content: bytes, campuses: dict[str, Campus]) -> tuple[list[ImportRow], list[SlotImportIssue]]:
    rows: list[ImportRow] = []
    issues: list[SlotImportIssue] = []
    try:
        with ZipFile(BytesIO(content)) as archive:
            entries = archive.infolist()
            if (len(entries) > 256 or sum(entry.file_size for entry in entries) > 16 * 1024 * 1024
                    or any(entry.flag_bits & 1 or entry.filename.endswith('vbaProject.bin') for entry in entries)):
                raise DomainError('SLOT_IMPORT_INVALID_FILE', '请使用下载的模板，并去除宏或文件保护', 422)
        workbook = load_workbook(BytesIO(content), read_only=True, keep_links=False)
        try:
            if SHEET_NAME not in workbook.sheetnames:
                raise DomainError('SLOT_IMPORT_INVALID_TEMPLATE', f'找不到「{SHEET_NAME}」工作表', 422)
            page = workbook[SHEET_NAME]
            page.reset_dimensions()
            records = page.iter_rows(max_col=len(HEADERS))
            actual_headers = tuple(_text(cell.value) for cell in next(records, ()))
            if actual_headers != HEADERS:
                raise DomainError('SLOT_IMPORT_INVALID_TEMPLATE', 'Excel 表头与模板不一致，请重新下载模板', 422)
            for number, cells in enumerate(records, start=2):
                if number > EXCEL_MAX_ROW:
                    raise DomainError('SLOT_IMPORT_INVALID_FILE', 'Excel 工作表行号超出有效范围', 422)
                if all(cell.value is None or isinstance(cell.value, str) and not cell.value.strip()
                       for cell in cells):
                    continue
                if len(rows) + len(issues) >= MAX_ROWS:
                    raise DomainError('SLOT_IMPORT_TOO_MANY_ROWS', f'一次最多导入 {MAX_ROWS} 行', 422)
                try:
                    rows.append(_row(number, cells, campuses))
                except ValidationError as error:
                    issue = error.errors()[0]
                    description = str(issue['ctx']['error']) if 'error' in issue.get('ctx', {}) else '时段字段无效。'
                    issues.append(SlotImportIssue(row=number, message=description))
                except ValueError as error:
                    issues.append(SlotImportIssue(row=number, message=str(error)))
                except OverflowError:
                    issues.append(SlotImportIssue(row=number, message='日期或时间超出有效范围。'))
        finally:
            workbook.close()
    except (BadZipFile, InvalidFileException, OSError, ParseError, IndexError, KeyError, TypeError, ValueError) as error:
        raise DomainError('SLOT_IMPORT_INVALID_FILE', '无法读取 Excel，请使用模板并保存为 .xlsx 后重试', 422) from error
    if not rows and not issues:
        raise DomainError('SLOT_IMPORT_EMPTY', '请在模板中填写至少一条配送时段', 422)
    return rows, issues
