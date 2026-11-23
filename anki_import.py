"""Bounded APKG reader. Never extracts archive paths or executes card scripts."""
import base64
from contextlib import closing
import html
import io
import json
import mimetypes
import re
import sqlite3
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import unquote

MAX_EXPANDED = 128 * 1024 * 1024
MAX_CARDS = 20000


def decompress(data):
    if not data.startswith(b'\x28\xb5\x2f\xfd'):
        return data
    try:
        from compression import zstd
        try:
            with zstd.ZstdFile(io.BytesIO(data)) as stream:
                result = stream.read(MAX_EXPANDED + 1)
        except zstd.ZstdError as error:
            raise ValueError('Invalid Zstandard content in Anki package.') from error
        if len(result) > MAX_EXPANDED:
            raise ValueError('Anki package expands beyond 128 MB.')
        return result
    except ImportError:
        pass
    try:
        import zstandard
        try:
            with zstandard.ZstdDecompressor().stream_reader(io.BytesIO(data)) as stream:
                result = stream.read(MAX_EXPANDED + 1)
        except zstandard.ZstdError as error:
            raise ValueError('Invalid Zstandard content in Anki package.') from error
    except ImportError:
        raise ValueError('Modern Anki packages require Python 3.14 or zstandard: python3 -m pip install zstandard')
    if len(result) > MAX_EXPANDED:
        raise ValueError('Anki package expands beyond 128 MB.')
    return result


def protobuf(data):
    fields = {}
    offset = 0
    def varint():
        nonlocal offset
        value = 0
        for shift in range(0, 70, 7):
            if offset >= len(data):
                raise ValueError('Truncated Anki metadata.')
            byte = data[offset]
            offset += 1
            value |= (byte & 127) << shift
            if byte < 128:
                return value
        raise ValueError('Invalid Anki metadata.')
    while offset < len(data):
        key = varint()
        wire = key & 7
        if wire == 0:
            value = varint()
        elif wire == 2:
            size = varint()
            if size > len(data) - offset:
                raise ValueError('Truncated Anki metadata.')
            value = data[offset:offset + size]
            offset += size
        elif wire in (1, 5):
            size = 8 if wire == 1 else 4
            value = data[offset:offset + size]
            offset += size
        else:
            raise ValueError('Unsupported Anki metadata encoding.')
        fields.setdefault(key >> 3, []).append(value)
    return fields


def proto_text(config, key):
    return config.get(key, [b''])[0].decode('utf-8')


def load_models(db):
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if 'notetypes' not in tables:
        models, decks = db.execute('SELECT models, decks FROM col LIMIT 1').fetchone()
        return json.loads(models), {str(k): v['name'] for k, v in json.loads(decks).items()}
    models = {}
    for mid, name, raw in db.execute('SELECT id, name, config FROM notetypes'):
        config = protobuf(raw)
        fields = [{'name': row[0]} for row in db.execute('SELECT name FROM fields WHERE ntid=? ORDER BY ord', (mid,))]
        templates = []
        for ordinal, template_name, raw_template in db.execute('SELECT ord,name,config FROM templates WHERE ntid=? ORDER BY ord', (mid,)):
            template = protobuf(raw_template)
            templates.append({'ord': ordinal, 'name': template_name, 'qfmt': proto_text(template, 1), 'afmt': proto_text(template, 2)})
        models[str(mid)] = {'name': name, 'type': config.get(1, [0])[0], 'flds': fields, 'tmpls': templates}
    decks = {str(key): name.replace('\x1f', '::') for key, name in db.execute('SELECT id,name FROM decks')}
    return models, decks


def render(template, fields, ordinal, answer, warnings):
    token = re.compile(r'{{(.*?)}}', re.S)
    def section(position=0, closing=None, depth=0):
        if depth > 30:
            raise ValueError('Anki template nesting is too deep.')
        result = []
        while True:
            match = token.search(template, position)
            if not match:
                if closing:
                    raise ValueError('Unclosed Anki template section.')
                return ''.join(result) + template[position:], len(template)
            result.append(template[position:match.start()])
            name = match.group(1).strip()
            position = match.end()
            if name.startswith('/'):
                if name[1:] != closing:
                    raise ValueError('Mismatched Anki template section.')
                return ''.join(result), position
            if name.startswith(('#', '^')):
                body, position = section(position, name[1:], depth + 1)
                present = bool(re.sub('<[^>]+>', '', fields.get(name[1:], '')).strip())
                if present != name.startswith('^'):
                    result.append(body)
                continue
            filters = name.split(':')
            value = fields.get(filters[-1], '')
            for filter_name in reversed(filters[:-1]):
                if filter_name == 'cloze':
                    if re.search(r'{{c\d+::(?:(?!}}).)*{{c\d+::', value, re.S):
                        raise ValueError('Nested cloze deletions are unsupported. Export rendered cards as text instead.')
                    def cloze(match):
                        number, body, hint = match.groups()
                        if int(number) != ordinal + 1:
                            return body
                        return '<span class="cloze">' + (body if answer else '[' + (hint or '…') + ']') + '</span>'
                    value = re.sub(r'{{c(\d+)::(.*?)(?:::(.*?))?}}', cloze, value, flags=re.S)
                elif filter_name == 'text':
                    value = re.sub('<[^>]+>', '', value)
                elif filter_name == 'type':
                    warnings.add('Typed-answer fields are displayed as regular answers; typing comparison is not imported.')
                    value = value if answer else '[type your answer]'
                else:
                    raise ValueError(f'Unsupported Anki template filter: {filter_name}. Export rendered cards as text instead.')
            result.append(value)
    return section()[0]


def import_apkg(raw, filename):
    warnings = {'Anki scheduling is not imported. Scripts, custom CSS, external resources, custom fonts, image occlusion, and LaTeX generation are unsupported.'}
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            infos = archive.infolist()
            names = [info.filename for info in infos]
            if len(infos) > 50000 or len(set(names)) != len(names) or sum(info.file_size for info in infos) > MAX_EXPANDED:
                raise ValueError('Anki archive is duplicated, too large, or contains too many files.')
            if any(info.flag_bits & 1 or '/' in info.filename or '\\' in info.filename or info.filename in ('.', '..') for info in infos):
                raise ValueError('Anki archive contains unsafe paths or encrypted files.')
            collection = next((name for name in ('collection.anki21b', 'collection.anki21', 'collection.anki2') if name in names), None)
            if not collection:
                raise ValueError('No Anki collection database found in package.')
            modern = collection.endswith('21b')
            expanded = 0
            def read(name):
                nonlocal expanded
                data = decompress(archive.read(name))
                expanded += len(data)
                if expanded > MAX_EXPANDED:
                    raise ValueError('Anki package expands beyond 128 MB.')
                return data
            database = read(collection)
            if not database.startswith(b'SQLite format 3\0'):
                raise ValueError('Invalid Anki collection database.')
            media = {}
            if 'media' in names:
                metadata = read('media')
                if modern:
                    mapping = {str(index): proto_text(protobuf(entry), 1) for index, entry in enumerate(protobuf(metadata).get(1, []))}
                else:
                    mapping = json.loads(metadata)
                if not isinstance(mapping, dict):
                    raise ValueError('Invalid Anki media index.')
                for index, name in mapping.items():
                    if not isinstance(name, str) or not str(index).isdigit() or index not in names:
                        raise ValueError('Invalid or missing Anki media entry.')
                    mime = mimetypes.guess_type(name)[0] or ''
                    if mime in ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'audio/mpeg', 'audio/ogg', 'audio/wav'):
                        media[name] = 'data:' + mime + ';base64,' + base64.b64encode(read(index)).decode()
                    else:
                        warnings.add('Unsupported media files (including SVG and custom fonts) were omitted.')
            def embed(content):
                content = re.sub(r'\[sound:([^\]]+)\]', lambda match: '<audio controls src="' + media[match[1]] + '"></audio>' if match[1] in media else '[Missing audio: ' + html.escape(match[1]) + ']', content)
                def source(match):
                    name = html.unescape(unquote(match[2]))
                    if name in media:
                        return match[1] + '="' + media[name] + '"'
                    warnings.add('Some media references were missing or unsupported and were removed.')
                    return match[1] + '=""'
                return re.sub(r'\b(src|poster)\s*=\s*[\"\']([^\"\']*)[\"\']', source, content, flags=re.I)
            with tempfile.TemporaryDirectory(prefix='flash-me-anki-') as directory:
                path = Path(directory) / 'collection.sqlite'
                path.write_bytes(database)
                with closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
                    db.execute('PRAGMA trusted_schema=OFF')
                    if hasattr(db, 'setlimit'):
                        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, MAX_EXPANDED)
                    steps = 0
                    def progress():
                        nonlocal steps
                        steps += 1
                        return steps > 10000
                    db.set_progress_handler(progress, 1000)
                    models, decks = load_models(db)
                    cards = []
                    rendered_size = 0
                    query = 'SELECT c.id,c.ord,c.did,n.mid,n.flds,n.tags FROM cards c JOIN notes n ON n.id=c.nid ORDER BY c.id LIMIT ?'
                    for cid, ordinal, did, mid, values, tags in db.execute(query, (MAX_CARDS + 1,)):
                        if len(cards) == MAX_CARDS:
                            raise ValueError('Anki imports are limited to 20,000 cards.')
                        model = models[str(mid)]
                        if any('image-occlusion' in template.get('qfmt', '').lower() for template in model['tmpls']):
                            raise ValueError('Image occlusion note types are unsupported. Export rendered cards as text instead.')
                        fields = dict(zip((field['name'] for field in model['flds']), values.split('\x1f')))
                        fields.update({'Tags': tags.strip(), 'Type': model.get('name', ''), 'Deck': decks.get(str(did), ''), 'Subdeck': decks.get(str(did), '').split('::')[-1], 'Card': ''})
                        template = model['tmpls'][0 if model.get('type') == 1 else ordinal]
                        fields['Card'] = template.get('name', '')
                        front = render(template['qfmt'], fields, ordinal, False, warnings)
                        fields['FrontSide'] = front
                        back = render(template['afmt'], fields, ordinal, True, warnings)
                        front, back = embed(front), embed(back)
                        rendered_size += len(front.encode()) + len(back.encode())
                        if rendered_size > 64 * 1024 * 1024:
                            raise ValueError('Rendered Anki cards exceed the 64 MB limit. Import a smaller deck.')
                        cards.append({'id': str(cid), 'front': front or '(Empty Anki question)', 'back': back or '(Empty Anki answer)', 'tags': tags.strip(), 'source_deck': decks.get(str(did), ''), 'content_format': 'html'})
                    if not cards:
                        raise ValueError('The Anki package contains no generated cards.')
                    return {'deck': Path(filename).stem, 'cards': cards, 'warnings': sorted(warnings)}
    except (zipfile.BadZipFile, sqlite3.Error, KeyError, IndexError, TypeError, UnicodeError, RuntimeError, OSError) as error:
        raise ValueError(f'Invalid or unsupported Anki package: {error}') from error
