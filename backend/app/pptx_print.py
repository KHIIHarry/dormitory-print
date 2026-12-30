"""Build a print-only PPTX from saved chart values and object appearances.

Never open the embedded packages or fetch linked files. Only materialize the
edited archive in the conversion worker, leaving the original bytes untouched.
"""
from __future__ import annotations

from pathlib import Path
import re
import shutil
import zipfile

from lxml import etree

_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
_NS = {
    'r': _REL,
    'p': 'http://schemas.openxmlformats.org/presentationml/2006/main',
    'a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
    'c': 'http://schemas.openxmlformats.org/drawingml/2006/chart',
}
_ID = f'{{{_REL}}}id'
_MAX_BYTES = 512 * 1024 * 1024
Edits = dict[str, bytes | None]  # None omits a part entirely.


class UnsupportedContent(ValueError):
    pass


def _xml(archive, name, limit=16_000_000):
    if archive.getinfo(name).file_size > limit:
        raise UnsupportedContent
    root = etree.fromstring(archive.read(name), etree.XMLParser(
        resolve_entities=False, load_dtd=False, no_network=True, huge_tree=False,
    ))
    if root.getroottree().docinfo.doctype:
        raise UnsupportedContent
    return root


def _serialize(root):
    return etree.tostring(root, encoding='UTF-8', xml_declaration=True, standalone=True)


def _detach_chart(chart, rid):
    links = chart.findall('c:externalData', _NS)
    if len(links) != 1 or links[0].get(_ID) != rid or chart.find('.//c:ser', _NS) is None:
        raise UnsupportedContent
    # A workbook may be the only source of some series. Never print an
    # empty chart in place of values that were not cached by PowerPoint.
    for kind in ('num', 'str', 'multiLvlStr'):
        for ref in chart.iter(f"{{{_NS['c']}}}{kind}Ref"):
            if ref.find(f'c:{kind}Cache//c:pt/c:v', _NS) is None:
                raise UnsupportedContent
    if chart.find('.//c:numCache/c:pt/c:v', _NS) is None and chart.find('.//c:numLit/c:pt/c:v', _NS) is None:
        raise UnsupportedContent
    chart.remove(links[0])


def _flatten_object(slide, rid, pictures):
    objects = [node for node in slide.iterfind('.//p:oleObj', _NS) if node.get(_ID) == rid]
    if not objects:
        raise UnsupportedContent
    for obj in objects:
        pic = obj.find('p:pic', _NS)
        blip = obj.find('p:pic/p:blipFill/a:blip', _NS)
        frame = obj.find('../../..')
        if (obj.find('p:embed', _NS) is None or pic is None or blip is None
                or blip.get(f'{{{_REL}}}embed') not in pictures
                or frame is None or frame.tag != f"{{{_NS['p']}}}graphicFrame"
                or pic.find('p:spPr/a:xfrm', _NS) is None):
            raise UnsupportedContent
        frame.getparent().replace(frame, pic)


def _internal_part(target: str, folder: str) -> str | None:
    # Resolve only a sibling folder or an absolute package part, never a filesystem path.
    match = re.fullmatch(r'(?:\.\./|/ppt/)' + folder + r'/([^/\\]+)', target)
    return f'ppt/{folder}/{match[1]}' if match else None


def _plan(archive):
    names = set(archive.namelist())
    if sum(info.file_size for info in archive.infolist()) > _MAX_BYTES:
        raise UnsupportedContent
    attachments = {n for n in names if not n.endswith('/') and (
        '/embeddings/' in n.lower() or n.lower().endswith('oleobject.bin')
    )}
    edits: Edits = {}
    for name in names:
        if not name.lower().endswith('.rels'):
            continue
        rels = _xml(archive, name, 4_000_000)
        links = rels.findall('{http://schemas.openxmlformats.org/package/2006/relationships}Relationship')
        if len(links) != len(rels.findall('*')) or len({r.get('Id') for r in links}) != len(links):
            raise UnsupportedContent
        pictures = {
            r.get('Id') for r in links if r.get('Type') == _REL + '/image'
            and r.get('TargetMode', 'Internal') == 'Internal'
            and _internal_part(r.get('Target', ''), 'media') in names
        }
        owner = name.replace('/_rels/', '/')[:-5]
        part = None
        for link in links:
            target, kind, rid = link.get('Target', '').strip(), link.get('Type', ''), link.get('Id')
            mode = link.get('TargetMode', 'Internal')
            external = mode == 'External'
            if not target or not rid or mode not in ('Internal', 'External'):
                raise UnsupportedContent
            if external and kind == _REL + '/hyperlink' and target.lower().startswith(('https://', 'http://', 'mailto:')):
                continue
            if not external and kind not in (_REL + '/oleObject', _REL + '/package'):
                if '/embeddings/' in target.lower() or target.lower().startswith(('file:', '//', '\\')):
                    raise UnsupportedContent
                continue
            if owner not in names:
                raise UnsupportedContent
            if part is None:
                part = _xml(archive, owner)
            if external:
                if kind != _REL + '/hyperlink':
                    raise UnsupportedContent
                for tag in ('a:hlinkClick', 'a:hlinkHover', 'a:hlinkMouseOver'):
                    for node in list(part.iterfind('.//' + tag, _NS)):
                        if node.get(_ID) == rid:
                            node.getparent().remove(node)
            else:
                attachment = _internal_part(target, 'embeddings')
                if not attachment or attachment not in attachments:
                    raise UnsupportedContent
                if (owner.startswith('ppt/charts/') and kind == _REL + '/package'
                        and attachment.lower().endswith('.xlsx')):
                    _detach_chart(part, rid)
                elif owner.startswith('ppt/slides/'):
                    # Office uses both package and oleObject for embedded files.
                    # Only the matching slide shape's saved picture survives.
                    _flatten_object(part, rid, pictures)
                else:
                    raise UnsupportedContent
                edits[attachment] = None
            rels.remove(link)
        if part is not None:
            edits[name] = _serialize(rels)
            edits[owner] = _serialize(part)
    if not attachments.issubset(edits):
        raise UnsupportedContent
    if attachments:
        types = _xml(archive, '[Content_Types].xml')
        for item in list(types):
            if item.get('PartName', '').lstrip('/') in attachments:
                types.remove(item)
        edits['[Content_Types].xml'] = _serialize(types)
    return edits


def plan(source: Path) -> Edits:
    try:
        with zipfile.ZipFile(source) as archive:
            return _plan(archive)
    except (KeyError, etree.XMLSyntaxError, zipfile.BadZipFile, RuntimeError, NotImplementedError) as error:
        raise UnsupportedContent from error


def write_copy(source: Path, destination: Path, edits: Edits) -> None:
    with zipfile.ZipFile(source) as archive, zipfile.ZipFile(destination, 'x', zipfile.ZIP_DEFLATED) as output:
        for item in archive.infolist():
            name = item.filename
            if item.is_dir():
                continue
            if name in edits:
                replacement = edits[name]
                if replacement is not None:
                    output.writestr(name, replacement)
            else:
                with archive.open(item) as src, output.open(name, 'w') as dst:
                    shutil.copyfileobj(src, dst)
