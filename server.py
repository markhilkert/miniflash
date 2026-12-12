#!/usr/bin/env python3
"""MiniFlash local flashcard importer and web server."""
import argparse
import base64
import binascii
from anki_import import import_apkg
import csv
import hashlib
import io
import json
import luna
import sqlite3
from study import InvalidReview, StudyConflict, StudyQueue, database_path
import sys
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MAX_IMPORT = 28 * 1024 * 1024
MAX_REVIEW_BODY = 4096


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def normalize_deck(data, name='Imported deck', *, positional_ids=False):
    if isinstance(data, list):
        data = {'cards': data}
    if not isinstance(data, dict) or not isinstance(data.get('cards'), list):
        raise ValueError('JSON must contain a cards array, or be an array of cards.')
    data = {key: value for key, value in data.items() if key != 'warnings' or value is not None}
    if 'warnings' in data and (not isinstance(data['warnings'], list) or not all(isinstance(warning, str) for warning in data['warnings'])):
        raise ValueError('Deck warnings must be an array of strings.')
    if 'deck_id' in data and (not isinstance(data['deck_id'], str) or not data['deck_id'].strip()):
        raise ValueError('deck_id must be a non-empty string.')
    if 'deck' in data and not isinstance(data['deck'], str):
        raise ValueError('Deck name must be text.')
    supplied_ids = not positional_ids
    cards = []
    for index, card in enumerate(data['cards']):
        if not isinstance(card, dict) or not all(isinstance(card.get(k), str) and card[k].strip() for k in ('front', 'back')):
            raise ValueError(f'Card {index + 1} needs non-empty front and back strings.')
        optional_fields = {'topic', 'source', 'source_deck', 'tags', 'content_format'}
        card = {key: value for key, value in card.items() if key not in optional_fields or value is not None}
        supplied_ids = supplied_ids and 'id' in card
        if 'id' in card and type(card['id']) not in (str, int):
            raise ValueError(f'Card {index + 1} ID must be a string or integer.')
        if 'archived' in card and type(card['archived']) is not bool:
            raise ValueError(f'Card {index + 1} archived must be true or false.')
        card_id = str(card.get('id', index + 1))
        if not card_id.strip():
            raise ValueError(f'Card {index + 1} needs a non-empty ID.')
        if card_id in {'__proto__', 'constructor', 'prototype'}:
            raise ValueError(f'Card {index + 1} uses a reserved ID: {card_id}.')
        for field in ('topic', 'source', 'source_deck'):
            if field in card and not isinstance(card[field], str):
                raise ValueError(f'Card {index + 1} metadata {field} must be a string.')
        tags = card.get('tags', '')
        if not isinstance(tags, str) and not (isinstance(tags, list) and all(isinstance(tag, str) for tag in tags)):
            raise ValueError(f'Card {index + 1} metadata tags must be a string or an array of strings.')
        if card.get('content_format', 'markdown') not in ('markdown', 'html'):
            raise ValueError(f'Card {index + 1} content_format must be markdown or html.')
        cards.append({**card, 'id': card_id})
    if not cards:
        raise ValueError('The deck contains no cards.')
    if len({c['id'] for c in cards}) != len(cards):
        raise ValueError('Card IDs must be unique within a deck.')
    deck = {**data, 'deck': str(data.get('deck') or name), 'cards': cards, 'supplied_ids': supplied_ids}
    deck['key'] = hashlib.sha256(json.dumps([deck['deck'], cards], sort_keys=True).encode()).hexdigest()[:20]
    return deck


def import_deck(raw, filename):
    if not isinstance(filename, str) or not filename.strip():
        raise ValueError('A filename is required.')
    if filename.lower().endswith(('.apkg', '.colpkg')):
        return normalize_deck(import_apkg(raw, filename))
    text = raw.decode('utf-8-sig')
    if filename.lower().endswith('.json') or text.lstrip().startswith(('{', '[')):
        return normalize_deck(json.loads(text), Path(filename).stem)
    headers, lines = {}, []
    for line in text.splitlines(keepends=True):
        if not lines and line.startswith('#'):
            key, sep, value = line[1:].strip().partition(':')
            if sep:
                headers[key.lower()] = value.strip()
            continue
        lines.append(line)
    separators = {'tab': '\t', 'comma': ',', 'semicolon': ';', 'pipe': '|', 'space': ' '}
    delimiter = separators.get(headers.get('separator', '').lower(), '\t')
    content = ''.join(lines)
    if 'separator' not in headers and '\t' not in content:
        delimiter = ',' if ',' in content else '\t'
    special = {int(headers[k]) - 1 for k in ('guid column', 'notetype column', 'deck column', 'tags column') if headers.get(k, '').isdigit()}
    cards = []
    for number, row in enumerate(csv.reader(io.StringIO(content), delimiter=delimiter), 1):
        if not row or all(not field.strip() for field in row):
            continue
        fields = [value for i, value in enumerate(row) if i not in special]
        if len(fields) < 2 or not fields[0].strip() or not fields[1].strip():
            raise ValueError(f'Row {number} needs at least two non-empty fields (front and back).')
        card = {'front': fields[0], 'back': fields[1], 'id': str(number)}
        if len(fields) > 2:
            card['extra_fields'] = fields[2:]
        if headers.get('tags column', '').isdigit():
            i = int(headers['tags column']) - 1
            if i < len(row):
                card['tags'] = row[i]
        source_deck = headers.get('deck', '')
        if headers.get('deck column', '').isdigit():
            i = int(headers['deck column']) - 1
            if 0 <= i < len(row) and row[i].strip():
                source_deck = row[i].strip()
        if source_deck:
            card['source_deck'] = source_deck
        card['content_format'] = 'html' if headers.get('html', '').lower() == 'true' else 'markdown'
        cards.append(card)
    return normalize_deck({'deck': headers.get('deck') or Path(filename).stem, 'cards': cards}, positional_ids=True)


def load_example_deck():
    return normalize_deck(json.loads((ROOT / 'example_cards.json').read_text()))


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT / 'static'), **kwargs)

    def do_GET(self):
        if self.path == '/api/example':
            self.respond(200, load_example_deck())
        elif self.path == '/api/srs/next' and getattr(self.server, 'study_data_dir', None) is not None:
            self.handle_study_request()
        else:
            super().do_GET()

    def require_local_host(self):
        port = self.server.server_port
        hosts = {'localhost', '127.0.0.1'} if port == 80 else set()
        hosts.update(f'{host}:{port}' for host in ('localhost', '127.0.0.1'))
        host = self.headers.get('Host')
        if self.headers.get_all('Host') != [host] or host not in hosts:
            raise RequestError(403, 'Use the current local MiniFlash origin.')
        return host

    def read_local_json(self, purpose, max_bytes):
        host = self.require_local_host()
        if self.headers.get_all('Origin') != [f'http://{host}']:
            raise RequestError(403, 'Use the current local MiniFlash origin.')
        if self.headers.get_content_type() != 'application/json' or len(self.headers.get_all('Content-Type', [])) != 1:
            raise RequestError(415, 'Use application/json.')
        lengths = self.headers.get_all('Content-Length', [])
        if ('Transfer-Encoding' in self.headers or len(lengths) != 1 or not lengths[0].isascii()
                or not lengths[0].isdigit() or len(lengths[0]) > 5 or not 0 < int(lengths[0]) <= max_bytes):
            raise RequestError(413, f'Invalid {purpose} request length.')
        try:
            length = int(lengths[0])
            deadline = time.monotonic() + 5
            raw = bytearray()
            while len(raw) < length:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                self.connection.settimeout(remaining)
                chunk = self.rfile.read1(length - len(raw))
                if not chunk:
                    raise ValueError
                raw.extend(chunk)
            return json.loads(raw.decode('utf-8'), object_pairs_hook=luna.unique_object)
        except TimeoutError:
            raise RequestError(408, f'Timed out reading the {purpose} request.') from None
        except (ValueError, RecursionError):
            raise RequestError(400, f'Invalid {purpose} request JSON.') from None

    def check_answer(self):
        try:
            fields = self.read_local_json('check', luna.BODY_BYTES)
            result = luna.check_answer(fields)
        except (RequestError, luna.CheckError) as error:
            self.respond(error.status, {'error': str(error)})
        except TimeoutError:
            self.respond(408, {'error': 'Timed out reading the check request.'})
        except (ValueError, RecursionError):
            self.respond(400, {'error': 'Invalid check request JSON.'})
        else:
            self.respond(200, result)

    def handle_study_request(self, *, review=False):
        try:
            if review:
                payload = self.read_local_json('review', MAX_REVIEW_BODY)
            else:
                self.require_local_host()
            database = database_path(self.server.study_data_dir, ROOT)
            queue = StudyQueue(database, load_example_deck())
            result = queue.record_review(payload) if review else queue.next_card()
        except RequestError as error:
            self.respond(error.status, {'error': str(error)})
        except InvalidReview as error:
            self.respond(400, {'error': str(error)})
        except StudyConflict as error:
            self.respond(409, {'error': str(error)})
        except (OSError, ValueError, sqlite3.Error):
            self.respond(503, {'error': 'The bundled study queue is unavailable.'})
        else:
            self.respond(200, result)

    def do_POST(self):
        if self.path == '/api/check-answer':
            self.check_answer()
            return
        if self.path == '/api/srs/reviews' and getattr(self.server, 'study_data_dir', None) is not None:
            self.handle_study_request(review=True)
            return
        if self.path != '/api/import':
            self.respond(404, {'error': 'Not found'})
            return
        if self.headers.get('Origin') not in (None, f'http://{self.headers.get("Host")}'):
            self.respond(403, {'error': 'Cross-origin requests are not allowed.'})
            return
        try:
            length = int(self.headers.get('Content-Length', 0))
            if not 0 < length <= MAX_IMPORT:
                raise ValueError('Choose a file smaller than 20 MB.')
            payload = json.loads(self.rfile.read(length))
            if not isinstance(payload, dict):
                raise ValueError('Import request must be a JSON object.')
            if 'base64' in payload:
                raw = base64.b64decode(payload['base64'], validate=True)
            else:
                raw = payload['text'].encode('utf-8')
            if len(raw) > 20 * 1024 * 1024:
                raise ValueError('Choose a file smaller than 20 MB.')
            deck = import_deck(raw, payload['filename'])
            self.respond(200, deck)
        except (ValueError, KeyError, UnicodeError, TypeError, csv.Error, binascii.Error) as error:
            self.respond(400, {'error': str(error)})

    def respond(self, status, data):
        encoded = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(encoded)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(encoded)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--study-data-dir', type=Path, metavar='DIRECTORY',
                        help='enable the one-pass synthetic study API with SQLite outside the repository '
                             '(time-based scheduling is deferred)')
    args = parser.parse_args()
    study_data_dir = None
    if args.study_data_dir is not None:
        try:
            study_data_dir = database_path(args.study_data_dir, ROOT).parent
        except ValueError as error:
            parser.error(str(error))
        except OSError:
            parser.error('Cannot resolve the study data directory.')
    try:
        server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    except OSError as error:
        print(f'Cannot start MiniFlash on port {args.port}: {error.strerror or error}. Choose another port with --port.', file=sys.stderr)
        sys.exit(1)
    server.study_data_dir = study_data_dir
    with server:
        print(f'MiniFlash → http://localhost:{server.server_port} (Ctrl+C to stop)', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
