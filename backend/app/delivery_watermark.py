"""Server-issued delivery photos. The private source stays immutable.

Bind the upload to its assignment, seal delivery facts in the proof transaction,
then render only from authenticated bytes after the normal asset ACL check.
A JPEG comment authenticates the exported file without disclosing order IDs.
"""
from __future__ import annotations

import hashlib
import hmac
import io
import re
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from zoneinfo import ZoneInfo

import pymupdf
from PIL import Image, ImageDraw, ImageFont, ImageOps
from sqlalchemy import select

from .core import DomainError, canonical_hash, touch
from .models import Asset, DeliveryProof
from .proof_photos import proof_uses_photo
from .settings import get_settings


def _mac(purpose: bytes, payload: bytes) -> str:
    key = hmac.digest(get_settings().master_secret().encode(), b'dormprint/delivery/v1/' + purpose, 'sha256')
    return hmac.digest(key, payload, 'sha256').hex()


def _matches(actual, expected: str) -> bool:
    return isinstance(actual, str) and actual.isascii() and hmac.compare_digest(actual, expected)


def _invalid():
    return DomainError('PROOF_INTEGRITY_FAILED', '交付照片校验失败，请重新拍摄或联系管理员核对。', 409)


def source_mac(asset: Asset) -> str:
    fields = [asset.id, asset.assignment_id, asset.staff_id, asset.sha256, asset.size]
    # Keep existing receipts verifiable. No device timestamp is inferred for old cameras.
    if 'deviceCapturedAt' in (asset.data or {}):
        fields.append(asset.data['deviceCapturedAt'])
    return _mac(b'upload', canonical_hash(fields).encode())


def _verified_bytes(asset: Asset, path: Path) -> bytes:
    try:
        if path.stat().st_size != asset.size or asset.size > get_settings().max_request_bytes:
            raise _invalid()
        with path.open('rb') as source:
            raw = source.read(asset.size + 1)
    except OSError as error:
        raise _invalid() from error
    if hashlib.sha256(raw).hexdigest() != asset.sha256:
        raise _invalid()
    return raw


def _stamp_mac(asset: Asset, place: str, delivered_at: str) -> str:
    return _mac(b'stamp', canonical_hash([source_mac(asset), place, delivered_at]).encode())


def prepare_photos(photos: list[Asset], place: str, now: datetime) -> dict[str, str]:
    """Called once per selection, while all uploaded assets are locked."""
    from .media import _storage_path

    signatures = {}
    for photo in photos:
        data = photo.data or {}
        if 'deliveryStamp' in data:
            raise DomainError('PHOTO_INVALID', '交付照片已用于其他交付，请重新拍摄。', 409)
        if not _matches(data.get('proofSourceMac'), source_mac(photo)):
            raise DomainError('PROOF_INTEGRITY_FAILED', '交付照片未通过上传校验，请移除后重新拍摄。', 409)
        raw = _verified_bytes(photo, _storage_path(photo.storage_key))
        try:
            with Image.open(io.BytesIO(raw)) as image:
                image.load()
        except (OSError, ValueError, Image.DecompressionBombError) as error:
            raise _invalid() from error
        signature = _stamp_mac(photo, place, now.isoformat())
        photo.data = {**data, 'deliveryStamp': {
            'place': place, 'deliveredAt': now.isoformat(), 'signature': signature,
        }}
        touch(photo)
        signatures[photo.id] = signature
    return signatures


def _link_mac(proof: DeliveryProof, signature: str) -> str:
    return _mac(b'proof', canonical_hash([
        proof.id, proof.order_id, proof.assignment_id, proof.data.get('serverDeliveredAt'), signature,
    ]).encode())


def bind_photos(proof: DeliveryProof, signatures: dict[str, str]) -> None:
    if signatures:
        proof.data = {**proof.data, 'photoSeals': {
            key: _link_mac(proof, value) for key, value in signatures.items()
        }}


def receipt_content(db, photo: Asset, path: Path) -> tuple[bytes, str] | None:
    proofs = list(db.scalars(select(DeliveryProof).where(proof_uses_photo(photo.id))))
    data = photo.data or {}
    if 'deliveryStamp' not in data:
        # Preserve pre-rollout history and the courier's pre-submission preview.
        if any('photoSeals' in proof.data for proof in proofs) or (proofs and 'proofSourceMac' in data):
            raise _invalid()
        return None
    stamp = data['deliveryStamp']
    if not proofs or not isinstance(stamp, dict) or not _matches(data.get('proofSourceMac'), source_mac(photo)):
        raise _invalid()
    place, timestamp = stamp.get('place'), stamp.get('deliveredAt')
    signature = _stamp_mac(photo, place, timestamp)
    if not _matches(stamp.get('signature'), signature):
        raise _invalid()
    for proof in proofs:
        seals = proof.data.get('photoSeals')
        if not isinstance(seals, dict) or not _matches(seals.get(photo.id), _link_mac(proof, signature)):
            raise _invalid()
    # Decode the exact buffer that was verified, never reopen the path for streaming.
    raw = _verified_bytes(photo, path)
    code = signature[:16].upper()
    device_time = data.get('deviceCapturedAt')
    return _render(raw, place, datetime.fromisoformat(timestamp), code,
                   datetime.fromisoformat(device_time) if device_time else None), code


@lru_cache(maxsize=2)
def _font_bytes(name: str) -> bytes:
    return pymupdf.Font(name).buffer


def _font(size: int, name='china-s'):
    return ImageFont.truetype(io.BytesIO(_font_bytes(name)), size)


def _fit(value, font, width):
    if font.getlength(value) <= width:
        return value
    while value and font.getlength(value + '…') > width:
        value = value[:-1]
    return value + '…'


def _render(raw: bytes, place: str, delivered_at: datetime, code: str,
            device_time: datetime | None = None) -> bytes:
    with Image.open(io.BytesIO(raw)) as source:
        source.thumbnail((1920, 1920))
        image = ImageOps.exif_transpose(source).convert('RGB')
    width, height = image.size
    if width < 480 and width / 3 <= height <= width * 4:
        image = image.resize((480, round(height * 480 / width)), Image.Resampling.LANCZOS)
        width, height = image.size
    unit = max(1, round(min(width, height * 1.55) / 100))
    # Transparent at the top of the band. Keep the centre of the photo unobscured.
    band = min(height, unit * (37 if device_time else 30))
    shade = Image.linear_gradient('L').resize((width, band)).point(lambda n: int(205 * (n / 255) ** 0.65))
    image.paste((22, 18, 15), (0, height - band, width, height), shade)
    draw = ImageDraw.Draw(image)
    title = _font(round(unit * 4.5))
    text = _font(round(unit * 3.6))
    small = _font(round(unit * 2.85), 'hebo')
    x, y = unit * 5, height - unit * (21 if device_time else 16)
    draw.rounded_rectangle((x, y - unit * 2, x + unit * 0.7, y + unit * 2.3),
                           radius=unit / 3, fill='#F4AC76')
    draw.text((x + 2 * unit, y), _fit(place, title, width - 2 * x - 2 * unit),
              font=title, fill='white', anchor='lm')
    zone = ZoneInfo('Asia/Shanghai')
    if device_time:
        time_x = x + text.getlength('服务器确认') + 2 * unit
        for label, instant, offset in (('设备拍摄', device_time, 15), ('服务器确认', delivered_at, 10)):
            row = height - offset * unit
            draw.text((x, row), label, font=text, fill='white', anchor='lm')
            draw.text((time_x, row), instant.astimezone(zone).strftime('%Y-%m-%d %H:%M:%S'),
                      font=text, fill='white', anchor='lm')
    else:
        draw.text((x, height - 10 * unit), f'确认送达  {delivered_at.astimezone(zone):%Y-%m-%d %H:%M:%S}',
                  font=text, fill='white', anchor='lm')
    draw.text((x, height - 5 * unit), 'DormPrint', font=small, fill='#F9DCC5', anchor='lm')
    draw.text((width - x, height - 5 * unit), 'DP-' + code,
              font=small, fill='#F6EDE5', anchor='rm')

    # Authenticate all JPEG bytes including the receipt number. Only the fixed
    # signature slot is zeroed when recomputing the tag on a downloaded copy.
    output = io.BytesIO()
    comment = b'DormPrint-v1:' + code.encode('ascii') + b':' + b'0' * 64
    image.save(output, format='JPEG', quality=92, comment=comment)
    jpeg = output.getvalue()
    return jpeg.replace(comment, comment[:-64] + _mac(b'jpeg', jpeg).encode(), 1)


def verify_export(jpeg: bytes) -> str | None:
    """Verify untrusted downloads without passing them to a decoder."""
    match = re.search(rb'DormPrint-v1:([0-9A-F]{16}):([0-9a-f]{64})', jpeg)
    if not match:
        return None
    unsigned = jpeg[:match.start(2)] + b'0' * 64 + jpeg[match.end(2):]
    if hmac.compare_digest(match[2], _mac(b'jpeg', unsigned).encode()):
        return match[1].decode('ascii')
    return None
