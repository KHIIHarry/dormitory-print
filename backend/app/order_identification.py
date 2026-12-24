"""Render and publish a private, non-billable order identification sheet."""

from dataclasses import dataclass, replace
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unicodedata

import pymupdf
import qrcode
from PIL import Image, ImageOps
from sqlalchemy import or_, select

from . import pdf_engine
from .config import get_config, identification_website_url, section_data
from .core import DomainError, enqueue_job, touch
from .media import (
    IDENTIFICATION_PURPOSE, IDENTIFICATION_QR_PURPOSE, _artifact_key, _expiry_for,
    _range_label, _root, _storage_path,
)
from .models import Artifact, Asset, Job, Order, OrderFile, PrintAttempt, PrintTask, new_id
from .production_schemas import PRODUCTION_STATUSES, source_page_number


JOB_KIND = 'ORDER_IDENTIFICATION'
FILE_NAME = '订单识别页.pdf'
LAYOUT_VERSION = 3
UNFINISHED_JOB_STATUSES = ('QUEUED', 'PROCESSING', 'FAILED')
HEADER = Path(__file__).with_name('resources') / 'identification-header.pdf'
SCALE = pdf_engine.A4_WIDTH_PT / 794
INK = (0.09, 0.09, 0.09)
MUTED = (0.29, 0.29, 0.29)
ROW_LINE = (0.76, 0.76, 0.76)
FIRST_TABLE_TOP = 386
CONTINUATION_TABLE_TOP = 233
FIRST_TABLE_BOTTOM = 925
NOTE_SIZE = 19
NOTE_LINE_HEIGHT = 25
NOTE_TEXT_X = 133
CONTINUATION_TABLE_BOTTOM = 1052
FONT_SIZE = 16.5
LINE_HEIGHT = 23
ROW_HEIGHT = 46
FIRST_SEGMENT_GAP = 35
SEGMENT_GAP = 26
PAGE_RANGE_SIZE = 15.5
FILE_COLUMN_WIDTH = 303
SPEC_COLUMNS = (('份数', 400), ('颜色', 486), ('单双面', 574))
COLOR_LABELS = {'BW': '黑白', 'COLOR': '彩色'}
SIDES_LABELS = {'SINGLE': '单面', 'DUPLEX': '双面'}
SEGMENT_LABEL_INK = (0.34, 0.34, 0.34)
QR_RIGHT = 738
QR_CORNER_LENGTH = 7


@dataclass(frozen=True)
class IdentificationPart:
    page_range: str
    copies: str
    color: str
    sides: str


@dataclass(frozen=True)
class IdentificationFile:
    name: str
    parts: tuple[IdentificationPart, ...]
    binding: str
    paperclip_count: int | None = None


@dataclass(frozen=True)
class FileLine:
    text: str
    gap: int = LINE_HEIGHT
    size: float = FONT_SIZE
    part: IdentificationPart | None = None
    segment_heading: bool = False


@dataclass(frozen=True)
class FileRow:
    lines: tuple[FileLine, ...]
    binding: str
    continuation: FileLine
    paperclip_count: int | None = None

    @property
    def height(self):
        return ROW_HEIGHT + sum(line.gap for line in self.lines[1:])


def _wrap(text, font, font_size, width):
    # Filenames can contain continuous CJK, long words, or explicit newlines.
    lines = []
    line = ''
    for character in text:
        if character == '\n' or (line and font.text_length(line + character, font_size) > width):
            lines.append(line)
            line = ''
        if character != '\n':
            line += character
    lines.append(line)
    return tuple(lines)


def _wrap_page_range(text, font):
    # Commas separate page numbers and ranges. Keep each such token intact.
    lines = []
    line = ''
    for token in text.split(','):
        candidate = f'{line}{token},'
        if line and font.text_length(candidate, PAGE_RANGE_SIZE) > FILE_COLUMN_WIDTH:
            lines.append(line)
            line = ''
        line += token + ','
    lines.append(line.removesuffix(','))
    return lines


def _printable(text, font):
    # Keep unsupported characters distinguishable in the PDF's BMP-only CJK font.
    return ''.join(
        character if ord(character) <= 0xffff and unicodedata.category(character) not in ('Cc', 'Cf')
        and font.has_glyph(ord(character)) else f'U+{ord(character):04X}'
        for character in text
    )


def _file_rows(files, font):
    for file in files:
        printable = _printable(file.name or '文件名未记录', font)
        names = _wrap(printable, font, FONT_SIZE, FILE_COLUMN_WIDTH)
        segmented = len(file.parts) > 1
        first_part = None if segmented else file.parts[0]
        lines = [FileLine(names[0], part=first_part, segment_heading=segmented)]
        lines.extend(FileLine(name_line) for name_line in names[1:])
        if segmented:
            for index, part in enumerate(file.parts, start=1):
                label = f'第{part.page_range}页' if part.page_range else f'分段 {index}'
                ranges = _wrap_page_range(label, font)
                gap = FIRST_SEGMENT_GAP if index == 1 else SEGMENT_GAP
                lines.append(FileLine(ranges[0], gap=gap, size=PAGE_RANGE_SIZE, part=part))
                lines.extend(FileLine(line, size=PAGE_RANGE_SIZE) for line in ranges[1:])

        suffix = '（续）'
        truncated = _wrap(names[0], font, FONT_SIZE,
                          FILE_COLUMN_WIDTH - font.text_length(suffix, FONT_SIZE))[0]
        continuation = FileLine(f'{truncated}{suffix}', part=first_part, segment_heading=segmented)
        yield FileRow(tuple(lines), file.binding, continuation, file.paperclip_count)


def _split_row(row, capacity):
    height = ROW_HEIGHT
    for index, line in enumerate(row.lines[1:], start=1):
        height += line.gap
        if height > capacity:
            break
    if row.continuation.segment_heading and row.lines[index].size == PAGE_RANGE_SIZE:
        if row.lines[index].part is None:
            start = next((i for i in range(index - 1, 0, -1) if row.lines[i].part), 0)
            if start:
                end = next((i for i in range(index + 1, len(row.lines)) if row.lines[i].part), len(row.lines))
                segment_height = ROW_HEIGHT + sum(line.gap for line in row.lines[start:end])
                if start > 1 and segment_height <= CONTINUATION_TABLE_BOTTOM - CONTINUATION_TABLE_TOP:
                    index = start
                else:
                    # A range spanning a full page retains its settings with the remaining numbers.
                    remainder = replace(row.lines[index], part=row.lines[start].part)
                    row = replace(row, lines=(*row.lines[:index], remainder, *row.lines[index + 1:]))
    return (
        replace(row, lines=row.lines[:index]),
        replace(row, lines=(row.continuation, *row.lines[index:])),
    )


def _paginate(rows, first_bottom):
    pages = [[]]
    y, bottom = FIRST_TABLE_TOP, first_bottom
    for row in rows:
        while row.height > bottom - y:
            # Keep each complete file together when the page already has other rows.
            # An oversized file on an empty page continues under its own heading.
            if not pages[-1]:
                first, row = _split_row(row, bottom - y)
                pages[-1].append(first)
            pages.append([])
            y, bottom = CONTINUATION_TABLE_TOP, CONTINUATION_TABLE_BOTTOM
        pages[-1].append(row)
        y += row.height
    return pages


def _rect(x, y, width, height):
    return pymupdf.Rect(x * SCALE, y * SCALE, (x + width) * SCALE, (y + height) * SCALE)


def _rule(page, x, y, end_x, end_y, color=INK, width=1):
    page.draw_line((x * SCALE, y * SCALE), (end_x * SCALE, end_y * SCALE),
                   color=color, width=width * SCALE)


def _binding(page, x, y, binding, scale=1):
    page.draw_rect(_rect(x, y, 20 * scale, 25 * scale), color=MUTED, width=scale * SCALE)
    positions = {'CORNER': ((5, 5),), 'SIDE': ((5, 7.5), (5, 18.5))}
    if binding in positions:
        for dx, dy in positions[binding]:
            page.draw_circle(((x + dx * scale) * SCALE, (y + dy * scale) * SCALE),
                             2.2 * scale * SCALE, color=None, fill=INK)
    else:
        page.draw_circle(((x + 10 * scale) * SCALE, (y + 12.5 * scale) * SCALE),
                         3 * scale * SCALE, color=INK, width=1.35 * scale * SCALE)


def _paperclip(page, x, y, scale=1):
    def point(dx, dy):
        return ((x + dx * scale) * SCALE, (y + dy * scale) * SCALE)

    shape = page.new_shape()
    shape.draw_line(point(19.8, 11.1), point(11.2, 19.7))
    shape.draw_bezier(point(11.2, 19.7), point(9.2, 21.7), point(6, 21.7), point(4, 19.7))
    shape.draw_bezier(point(4, 19.7), point(2, 17.7), point(2, 14.5), point(4, 12.5))
    shape.draw_line(point(4, 12.5), point(13.2, 3.3))
    shape.draw_bezier(point(13.2, 3.3), point(14.5, 2), point(16.7, 2), point(18, 3.3))
    shape.draw_bezier(point(18, 3.3), point(19.3, 4.6), point(19.3, 6.8), point(18, 8.1))
    shape.draw_line(point(18, 8.1), point(8.9, 17.2))
    shape.draw_bezier(point(8.9, 17.2), point(8.2, 17.9), point(7.2, 17.9), point(6.5, 17.2))
    shape.draw_bezier(point(6.5, 17.2), point(5.8, 16.5), point(5.8, 15.5), point(6.5, 14.8))
    shape.draw_line(point(6.5, 14.8), point(14.7, 6.6))
    shape.finish(color=INK, width=1.85 * scale * SCALE, lineCap=1, lineJoin=1, closePath=False)
    shape.commit()


def _website_qr(page, url, center_y):
    dimension, gap = 108, 0.6
    left, top = QR_RIGHT - dimension - gap, center_y - dimension / 2
    qr = qrcode.QRCode(border=4)
    qr.add_data(url)
    matrix = qr.get_matrix()
    size = dimension / len(matrix)
    shape = page.new_shape()
    for y, row in enumerate(matrix):
        for x, dark in enumerate(row):
            if dark:
                shape.draw_rect(_rect(left + x * size, top + y * size, size, size))
    shape.finish(color=None, fill=INK)
    shape.commit()
    # The matrix already includes the four-module quiet zone. Leave just
    # enough room for the corner strokes to sit outside it.
    _website_qr_frame(page, left, top, dimension, gap)


def _uploaded_website_qr(page, path, center_y):
    dimension, gap = 106, 5
    left, top = QR_RIGHT - dimension - gap, center_y - dimension / 2
    with Image.open(path) as image:
        foreground = ImageOps.exif_transpose(image).convert('RGBA')
        background = Image.new('RGBA', foreground.size, 'white')
        background.alpha_composite(foreground)
        png = BytesIO()
        background.convert('L').save(png, format='PNG')
    page.insert_image(_rect(left, top, dimension, dimension), stream=png.getvalue())
    _website_qr_frame(page, left, top, dimension, gap)


def _website_qr_frame(page, left, top, size, gap):
    for x, dx in ((left - gap, 1), (left + size + gap, -1)):
        for y, dy in ((top - gap, 1), (top + size + gap, -1)):
            shape = page.new_shape()
            shape.draw_polyline([
                ((x + QR_CORNER_LENGTH * dx) * SCALE, y * SCALE),
                (x * SCALE, y * SCALE),
                (x * SCALE, (y + QR_CORNER_LENGTH * dy) * SCALE),
            ])
            shape.finish(color=MUTED, width=0.85 * SCALE, closePath=False)
            shape.commit()


def render_identification(path, pickup_code, files, a4_sheets, photos, website, *,
                          qr_image=None, campus_name='未记录校区', customer_note=''):
    regular = pymupdf.Font('china-s')
    bold = pymupdf.Font('hebo')
    note = ' '.join(customer_note.split())
    note_lines = _wrap(_printable(note, regular), regular, NOTE_SIZE, 738 - NOTE_TEXT_X) if note else ()
    # Anchor the last line above the QR divider. Only the first page loses table space.
    first_bottom = FIRST_TABLE_BOTTOM
    if note_lines:
        note_top = 885 - (len(note_lines) - 1) * NOTE_LINE_HEIGHT
        first_bottom = note_top - 20
    pages = _paginate(_file_rows(files, regular), first_bottom)
    with pymupdf.open() as pdf, pymupdf.open(HEADER) as header:
        for number, rows in enumerate(pages, start=1):
            page = pdf.new_page(width=pdf_engine.A4_WIDTH_PT, height=pdf_engine.A4_HEIGHT_PT)
            writer = pymupdf.TextWriter(page.rect)
            label_writer = pymupdf.TextWriter(page.rect)

            def put(value, x, y, size, font=regular, align='left', muted=False):
                value = str(value)
                width = font.text_length(value, size)
                if align == 'right':
                    x -= width
                elif align == 'center':
                    x -= width / 2
                target = label_writer if muted else writer
                target.append((x * SCALE, y * SCALE), value, font=font, fontsize=size * SCALE)

            if number == 1:
                page.show_pdf_page(_rect(0, 0, 794, 151), header, 0)
                put('订单提取码', 56, 190, 15)
                code_size = min(85, 332 / bold.text_length(pickup_code, 1))
                put(pickup_code, 56, 269, code_size, bold)
                _rule(page, 407, 177, 407, 277, ROW_LINE)
                put('订单识别页', 437, 190, 15)
                for x, total, label in ((437, len(files), '原始文件'), (550, a4_sheets, 'A4 纸张'),
                                        (656, photos, '照片张数')):
                    total_size = min(35, 80 / bold.text_length(str(total), 1))
                    put(total, x, 241, total_size, bold)
                    put(label, x, 265, 15)
                _rule(page, 56, 301, 738, 301, width=1.35)
                put('文件清单', 56, 338, 24)
                y = FIRST_TABLE_TOP
                legend_y = 322
                if note_lines:
                    page.draw_rect(_rect(56, note_top, 4, 927 - note_top), color=None, fill=INK)
                    put('备注', 73, note_top + 27, NOTE_SIZE)
                    for offset, line in enumerate(note_lines):
                        put(line, NOTE_TEXT_X, note_top + 27 + offset * NOTE_LINE_HEIGHT, NOTE_SIZE)
                _rule(page, 56, 945, 738, 945, width=1.35)
                campus_text = '配送地点：' + ' '.join(campus_name.split())
                # On multi-page orders the page number sits between the campus and QR frame.
                campus_lines = _wrap(campus_text, regular, 15, 480 if len(pages) > 1 else 549)
                # Extra-long campus names move the whole text block upward.
                footer_shift = max(0, len(campus_lines) - 2) * 20
                heading_y, heading_size = 1012 - footer_shift, 25
                campus_y, body_size, line_height = 1068 - footer_shift, 15, 20
                put('下次打印，扫码下单', 56, heading_y, heading_size)
                put('在线上传文件，预约宿舍配送。', 56, 1041 - footer_shift, body_size)
                for offset, line in enumerate(campus_lines):
                    put(line, 56, campus_y + offset * line_height, body_size)
                text_top = heading_y - regular.ascender * heading_size
                text_bottom = campus_y + (len(campus_lines) - 1) * line_height - regular.descender * body_size
                center_y = (text_top + text_bottom) / 2
                if qr_image is None:
                    _website_qr(page, website, center_y)
                else:
                    _uploaded_website_qr(page, qr_image, center_y)
            else:
                put('订单提取码', 56, 72, 15)
                put(pickup_code, 54, 127, 53, bold)
                put('订单识别页', 738, 115, 15, align='right')
                _rule(page, 56, 152, 738, 152, width=1.35)
                put('文件清单（续）', 56, 188, 20)
                y = CONTINUATION_TABLE_TOP
                legend_y = 173

            _paperclip(page, 400, legend_y, .67)
            put('回形针', 419, legend_y + 13, 13)
            for x, method, label in ((490, 'CORNER', '左上角钉'), (578, 'SIDE', '左侧装订'),
                                     (666, 'NONE', '无需装订')):
                _binding(page, x, legend_y, method, .67)
                put(label, x + 19, legend_y + 13, 13)
            put('原始文件名', 56, y - 14, 14)
            for label, x in SPEC_COLUMNS:
                put(label, x, y - 14, 14, align='center')
            put('装订方式', 682, y - 14, 14, align='center')
            _rule(page, 56, y, 738, y, width=1.35)
            for row in rows:
                baseline = y + 28
                for index, line in enumerate(row.lines):
                    if index:
                        baseline += line.gap
                    put(line.text, 56, baseline, line.size)
                    if line.segment_heading:
                        for _, x in SPEC_COLUMNS:
                            put('分段', x, baseline, 15, align='center', muted=True)
                    if line.part:
                        part = line.part
                        values = (part.copies, COLOR_LABELS.get(part.color, '—'),
                                  SIDES_LABELS.get(part.sides, '—'))
                        for (label, x), value in zip(SPEC_COLUMNS, values):
                            font = bold if label == '份数' and value.isdigit() else regular
                            put(value, x, baseline, 17, font, align='center')
                binding_top = y + (row.height - 25) / 2
                if row.binding == 'PAPERCLIP':
                    quantity = f'×{row.paperclip_count}'
                    left = 682 - (27 + bold.text_length(quantity, 17)) / 2
                    _paperclip(page, left, binding_top)
                    put(quantity, left + 27, binding_top + 17, 17, bold)
                else:
                    _binding(page, 672, binding_top, row.binding)
                y += row.height
                _rule(page, 56, y, 738, y, ROW_LINE, .85)
            if len(pages) > 1:
                put(f'{number} / {len(pages)}', 595 if number == 1 else 738, 1090, 15, align='right')
            writer.write_text(page, color=INK)
            if not label_writer.text_rect.is_empty:
                label_writer.write_text(page, color=SEGMENT_LABEL_INK)
        pdf.subset_fonts()
        pdf.save(path, garbage=3, deflate=True, no_new_id=True)
    return len(pages)


def _qr_source(config):
    asset_id = config['orderIdentificationQrAssetId']
    return {'qrAssetId': asset_id} if asset_id else {'website': identification_website_url(config)}


def queue_identification(db, order):
    # Hold the selected configuration until the job reference is committed.
    config = section_data('workflow', get_config(db, 'workflow', read_lock=True))
    if config['orderIdentificationEnabled']:
        enqueue_job(db, JOB_KIND, order.id, f'order-identification:{order.id}', {
            'contentRevision': order.content_revision,
            **_qr_source(config),
        })


def _has_print_attempt(task_id):
    return select(PrintAttempt.id).where(PrintAttempt.task_id == task_id).exists()


def queue_identification_refreshes(db, config):
    if not config['orderIdentificationEnabled']:
        return
    source = _qr_source(config)
    jobs = select(Job).join(Order, Order.id == Job.target_id).outerjoin(
        PrintTask, (PrintTask.order_id == Order.id) & PrintTask.file_id.is_(None),
    ).outerjoin(Artifact, Artifact.id == PrintTask.artifact_id).where(
        Job.kind == JOB_KIND, Job.status.in_((*UNFINISHED_JOB_STATUSES, 'READY')),
        Job.data['contentRevision'].as_integer() == Order.content_revision,
        Order.deleted_at.is_(None), Order.settlement_kind.is_not(None), Order.status.in_(PRODUCTION_STATUSES),
        or_(PrintTask.id.is_(None), (
            PrintTask.active.is_(True) & (PrintTask.status == 'PENDING') & ~_has_print_attempt(PrintTask.id)
        )),
        or_(
            Job.data['qrAssetId'].as_string().is_distinct_from(source.get('qrAssetId')),
            Job.data['website'].as_string().is_distinct_from(source.get('website')),
            (Job.status == 'READY') & (Artifact.settings['identificationLayoutVersion'].as_integer()
                                      .is_distinct_from(LAYOUT_VERSION)),
        ),
    ).order_by(Job.id).with_for_update(of=Job)
    # The renderer and print actions take the order lock first. The config
    # transaction only locks jobs, and the renderer rechecks the print state.
    for job in db.scalars(jobs):
        job.data = {'contentRevision': job.data['contentRevision'], **source, 'refresh': True}
        if job.status != 'PROCESSING':
            job.status = 'QUEUED'
            job.attempts = 0
        touch(job)


def identification_refresh_status(db, task, *, lock=False):
    if task.file_id is not None or not task.active or task.status != 'PENDING':
        return None
    query = select(Job).where(Job.business_key == f'order-identification:{task.order_id}')
    job = db.scalar(query.with_for_update().execution_options(populate_existing=True) if lock else query)
    if job and job.status in UNFINISHED_JOB_STATUSES and job.data.get('refresh'):
        return job.status
    return None


def identification_progress(db, order):
    task = db.scalar(select(PrintTask).where(
        PrintTask.order_id == order.id, PrintTask.file_id.is_(None), PrintTask.active.is_(True)))
    if task:
        if refresh_status := identification_refresh_status(db, task):
            return {'enabled': True, 'completed': 0, 'total': 0, 'status': refresh_status}
        artifact = db.get(Artifact, task.artifact_id)
        total = artifact.pages if artifact else 0
        return {'enabled': True, 'completed': total if task.status == 'COMPLETED' else 0,
                'total': total, 'status': task.status}
    job = db.scalar(select(Job).where(Job.kind == JOB_KIND, Job.target_id == order.id))
    if job:
        return {'enabled': True, 'completed': 0, 'total': 0, 'status': job.status}
    return None


def _identification_part(artifact):
    settings = artifact.settings or {}
    page_range = settings.get('range') or settings.get('pageRange')
    if not page_range:
        pages = settings.get('sourcePages') or settings.get('rangeModel')
        if isinstance(pages, str):
            page_range = pages.strip()
        else:
            if not isinstance(pages, (list, tuple)):
                pages = [source_page_number(row) for row in artifact.page_map or ()
                         if isinstance(row, dict) and not row.get('blank')]
            page_range = _range_label(page for page in pages if page)
    return IdentificationPart(
        page_range, str(settings.get('copies') or 1),
        str(settings.get('colorMode') or settings.get('color_mode') or '').upper(),
        str(settings.get('sides') or '').upper(),
    )


def _order_files(db, order):
    from .production import _original_file_names

    files = list(db.scalars(select(OrderFile).where(
        OrderFile.order_id == order.id, OrderFile.revision == order.content_revision,
    ).order_by(OrderFile.created_at, OrderFile.id)))
    names = _original_file_names(db, files)
    parts_by_file = {file.id: [] for file in files}
    for file_id, artifact in db.execute(select(PrintTask.file_id, Artifact)
        .join(Artifact, PrintTask.artifact_id == Artifact.id)
        .where(PrintTask.order_id == order.id, PrintTask.file_id.in_(parts_by_file),
               PrintTask.active.is_(True))):
        parts_by_file[file_id].append(artifact)

    result = []
    a4_sheets = photos = 0
    for file in files:
        parts = sorted(parts_by_file[file.id], key=lambda artifact: (
            int((artifact.settings or {}).get('sequence') or 0), artifact.id,
        ))
        if not parts:
            raise RuntimeError('Order file has no active print artifact')
        result.append(IdentificationFile(
            names[file.id], tuple(_identification_part(artifact) for artifact in parts), file.binding_type,
            (file.data or {}).get('paperclipCount'),
        ))
        sheets = sum(artifact.sheets for artifact in parts)
        if file.kind == 'PHOTO':
            photos += sheets
        else:
            a4_sheets += sheets
    if not result:
        raise RuntimeError('Order has no active files')
    return result, a4_sheets, photos


def process_identification(db, job):
    """Called by the leased worker. The order lock serializes creation and cancellation."""
    lease_token = job.lease_token
    order = db.scalar(select(Order).where(Order.id == job.target_id).with_for_update())
    job = db.scalar(select(Job).where(Job.id == job.id).with_for_update()
                    .execution_options(populate_existing=True))
    if not job or job.lease_token != lease_token or job.status != 'PROCESSING':
        return False
    if (not order or order.deleted_at or not order.settlement_kind
            or order.status not in PRODUCTION_STATUSES
            or order.content_revision != job.data['contentRevision']):
        return False
    task = db.scalar(select(PrintTask).where(
        PrintTask.order_id == order.id, PrintTask.file_id.is_(None),
    ))
    if task and (not job.data.get('refresh') or not task.active or task.status != 'PENDING'
                 or db.scalar(select(_has_print_attempt(task.id)))):
        return True

    qr_image = None
    if qr_asset_id := job.data.get('qrAssetId'):
        qr_asset = db.get(Asset, qr_asset_id)
        if (not qr_asset or qr_asset.purpose != IDENTIFICATION_QR_PURPOSE
                or qr_asset.status != 'READY' or qr_asset.deleted_at or not qr_asset.storage_key):
            raise DomainError('IDENTIFICATION_QR_UNAVAILABLE', '网站二维码不可用', 409)
        qr_image = _storage_path(qr_asset.storage_key)
        if not qr_image.is_file() or pdf_engine.sha256_file(qr_image) != qr_asset.sha256:
            raise DomainError('IDENTIFICATION_QR_UNAVAILABLE', '网站二维码文件不可用', 409)

    files, sheets, photos = _order_files(db, order)
    from .delivery_scope import order_campus_id
    from .models import Campus
    snapshot = (order.data or {}).get('locationSnapshot') or {}
    campus = db.get(Campus, order_campus_id(db, order))
    campus_name = snapshot.get('campusName') or (campus.name if campus else None) or '未记录校区'
    with TemporaryDirectory(dir=_root() / 'tmp') as tmp:
        path = Path(tmp) / FILE_NAME
        website = job.data['website'] if qr_image is None else ''
        pages = render_identification(path, order.pickup_code, files, sheets, photos,
                                      website, qr_image=qr_image, campus_name=campus_name,
                                      customer_note=order.customer_note)
        sha = pdf_engine.sha256_file(path)
        asset_id = new_id() if task else job.id
        key = _artifact_key(asset_id, sha)
        size = path.stat().st_size
        asset = Asset(
            id=asset_id, purpose=IDENTIFICATION_PURPOSE, name=FILE_NAME, mime='application/pdf',
            size=size, sha256=sha, storage_key=key, status='READY', pages=pages,
            expires_at=_expiry_for(IDENTIFICATION_PURPOSE, db),
        )
        db.add(asset)
        db.flush()
        settings = {'contentRevision': order.content_revision, 'identificationLayoutVersion': LAYOUT_VERSION,
                    'nonBillable': True,
                    'copies': 1, 'sides': 'SINGLE', 'flip': 'NONE', 'colorMode': 'BW'}
        artifact = Artifact(
            preparation_id=order.preparation_id, asset_id=asset.id, client_file_id=job.id,
            sha256=sha, pages=pages, sheets=pages, settings=settings, page_map=[],
        )
        db.add(artifact)
        db.flush()
        if task:
            task.artifact_id = artifact.id
            task.settings = {**(task.settings or {}), **settings}
            touch(task)
        else:
            db.add(PrintTask(order_id=order.id, artifact_id=artifact.id, settings=settings))
        db.flush()
        pdf_engine.publish_file(path, _storage_path(key), sha)
    return True
