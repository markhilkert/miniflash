import base64
from email.message import Message
import io
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from functools import partial

import luna
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(Path(__file__).parent))
from server import Handler, MAX_IMPORT  # noqa: E402
from test_anki import package  # noqa: E402


class HandlerTests(unittest.TestCase):
    def post(self, payload, *, path='/api/import', origin=None, host='localhost:8765',
             length=None, mime='application/json', server=None):
        handler = object.__new__(Handler)
        handler.path = path
        handler.server = server if server is not None else SimpleNamespace(server_port=8765)
        handler.connection = SimpleNamespace(settimeout=lambda seconds: None)
        handler.headers = Message()
        handler.headers['Content-Type'] = mime
        if origin is not None:
            handler.headers['Origin'] = origin
        if host is not None:
            handler.headers['Host'] = host
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        handler.headers['Content-Length'] = str(len(body) if length is None else length)
        handler.rfile = io.BytesIO(body)
        handler.wfile = io.BytesIO()
        handler.send_response = lambda status: setattr(handler, 'status', status)
        handler.send_header = lambda *args: None
        handler.end_headers = lambda: None
        handler.do_POST()
        return {'status': handler.status, 'data': json.loads(handler.wfile.getvalue())}

    def get(self, path, *, server=None, host='localhost:8765'):
        handler = object.__new__(Handler)
        handler.path = path
        handler.server = server if server is not None else SimpleNamespace(server_port=8765)
        handler.directory = str(ROOT / 'static')
        handler.headers = Message()
        if host is not None:
            handler.headers['Host'] = host
        handler.request_version = 'HTTP/1.1'
        handler.wfile = io.BytesIO()
        handler.response_headers = {}
        handler.respond = lambda status, data: setattr(handler, 'response', {'status': status, 'data': data})
        handler.send_response = lambda status, *args: setattr(handler, 'status', status)
        handler.send_header = lambda name, value: handler.response_headers.__setitem__(name.lower(), value)
        handler.end_headers = lambda: None
        handler.send_error = lambda status, *args: setattr(handler, 'status', status)
        Handler.do_GET(handler)
        return handler

    def test_text_import_route(self):
        result = self.post({'filename': 'notes.txt', 'text': '#separator:Tab\nQuestion\tAnswer\n'})
        self.assertEqual(result['status'], 200)
        self.assertEqual((result['data']['cards'][0]['front'], result['data']['cards'][0]['back']), ('Question', 'Answer'))

    def test_binary_apkg_import_route(self):
        result = self.post({'filename': 'study.apkg', 'base64': base64.b64encode(package()).decode()})
        self.assertEqual(result['status'], 200)
        self.assertEqual(len(result['data']['cards']), 4)
        self.assertEqual(result['data']['cards'][0]['front'], 'Question')

    def test_origin_and_path_rejection(self):
        payload = {'filename': 'notes.txt', 'text': 'Q\tA'}
        self.assertEqual(self.post(payload, origin='https://evil.example')['status'], 403)
        self.assertEqual(self.post(payload, origin='http://localhost:8765')['status'], 200)
        self.assertEqual(self.post(payload, path='/unexpected')['status'], 404)

    def test_invalid_and_oversized_requests(self):
        self.assertEqual(self.post(b'{bad')['status'], 400)
        self.assertEqual(self.post({'filename': 'study.apkg', 'base64': '%%%'} )['status'], 400)
        result = self.post(b'', length=MAX_IMPORT + 1)
        self.assertEqual(result['status'], 400)
        self.assertIn('20 MB', result['data']['error'])

    @patch('server.luna.check_answer')
    def test_local_json_check_only(self, check):
        payload = {'question':'Q', 'reference':'A', 'draft':'test'}
        endpoint = {'path':'/api/check-answer', 'origin':'http://localhost:8765'}
        for change, status in [({'origin':None},403), ({'origin':'null'},403),
                               ({'origin':'http://evil:8765','host':'evil:8765'},403),
                               ({'origin':'http://localhost:8000','host':'localhost:8000'},403),
                               ({'mime':'text/plain'},415), ({'length':32769},413)]:
            self.assertEqual(self.post(payload, **{**endpoint, **change})['status'], status)
        for invalid in [b'{"draft":"x","draft":"y"}', b'{bad']:
            self.assertEqual(self.post(invalid, **endpoint)['status'],400)
        check.assert_not_called()
        check.return_value = {'verdict':'uncertain','recommendation':'medium','explanation':'Insufficient detail.'}
        self.assertEqual(self.post(payload, **endpoint), {'status':200,'data':check.return_value})
        check.assert_called_once_with(payload)

    def test_grade_from_cli_schema_through_http(self):
        payload = {'question':'Synthetic question', 'reference':'Synthetic reference', 'draft':'Synthetic answer'}
        endpoint = {'path':'/api/check-answer', 'origin':'http://localhost:8765'}
        explanation = 'The answer omits a detail.'
        for expected in ('hard', None):
            def executor(argv, data, cwd, deadline, **kwargs):
                if argv[1:] == ['login', 'status']:
                    return b'Logged in using ChatGPT'
                self.assertEqual(argv[1], 'exec')
                self.assertEqual(argv[-1], '-')
                instructions, fields = data.split(b'\n', 1)
                self.assertIn(b'Always choose one recommendation', instructions)
                self.assertEqual(json.loads(fields), payload)
                schema = json.loads(Path(argv[argv.index('--output-schema') + 1]).read_text())
                props = schema['properties']
                self.assertEqual(set(schema['required']), {'verdict', 'recommendation', 'explanation'})
                allowed = props['recommendation']['enum']
                self.assertNotIn(None, allowed)
                # Generate the normal fixture from the serialized schema; separately inject a nonconforming null.
                rating = next(value for value in allowed if value == 'hard') if expected else None
                fixture = {'verdict': next(v for v in props['verdict']['enum'] if v == 'partial'),
                           'recommendation': rating, 'explanation': explanation}
                return json.dumps(fixture).encode()

            grade = partial(luna.check_answer, executor=executor)
            with self.subTest(expected=expected), patch('luna.shutil.which', return_value='/fake/codex'), \
                    patch('luna.check_capabilities', return_value=[]), patch('server.luna.check_answer', grade):
                response = self.post(payload, **endpoint)
            self.assertEqual(response, {'status':200, 'data':{
                'verdict':'partial', 'recommendation':expected, 'explanation':explanation}})

    def test_example_endpoint(self):
        handler = self.get('/api/example')
        self.assertEqual(handler.response['status'], 200)
        source = json.loads((ROOT / 'example_cards.json').read_text())
        self.assertEqual(handler.response['data']['cards'],
                         [{**card, 'id': str(card['id'])} for card in source['cards']])

    def test_review_advances_to_next_due_card(self):
        deck = {
            'deck': 'Synthetic review',
            'deck_id': 'synthetic-review',
            'cards': [
                {'id': 'first', 'front': 'What is 1 + 1?', 'back': '2'},
                {'id': 'second', 'front': 'What is 1 + 2?', 'back': '3'},
            ],
        }
        with TemporaryDirectory() as directory:
            fixture = Path(directory)
            deck_root = fixture / 'app'
            deck_root.mkdir()
            (deck_root / 'example_cards.json').write_text(json.dumps(deck), encoding='utf-8')
            study_server = SimpleNamespace(server_port=8765, study_data_dir=fixture / 'study')

            def next_due(server=study_server):
                handler = self.get('/api/srs/next', server=server)
                fallback = {'status': getattr(handler, 'status', None)}
                response = getattr(handler, 'response', fallback)
                self.assertEqual(response['status'], 200, 'The study endpoint should return the next due card')
                return response['data']

            def send_review(payload, server=study_server):
                return self.post(payload, path='/api/srs/reviews', origin='http://localhost:8765', server=server)

            with patch('server.ROOT', deck_root):
                current = next_due()
                self.assertEqual(current['card']['id'], 'first')
                other_client = next_due()
                self.assertEqual(other_client, current)
                payload = {
                    'deck_id': deck['deck_id'],
                    'card_id': current['card']['id'],
                    'rating': 'easy',
                    'request_id': 'synthetic-review-1',
                    'revision': current['revision'],
                }
                review = send_review(payload)
                self.assertEqual(review['status'], 200)
                self.assertEqual(next_due()['card']['id'], 'second')

                reopened = SimpleNamespace(server_port=8765, study_data_dir=study_server.study_data_dir)
                resumed = next_due(reopened)
                self.assertEqual(resumed['card']['id'], 'second')
                self.assertNotEqual(resumed['revision'], current['revision'])
                self.assertEqual(send_review(payload, reopened), review)
                self.assertEqual(send_review({**payload, 'rating': 'hard'}, reopened)['status'], 409)
                stale = {**payload, 'card_id': resumed['card']['id'], 'request_id': 'synthetic-review-2',
                         'revision': other_client['revision']}
                self.assertEqual(send_review(stale, reopened)['status'], 409)
                self.assertEqual(next_due(reopened), resumed)

            self.assertEqual(self.get('/api/srs/next').status, 404)
            self.assertEqual(self.post(payload, path='/api/srs/reviews', origin='http://localhost:8765')['status'], 404)

    def test_study_get_requires_local_host_before_initializing(self):
        with TemporaryDirectory() as directory:
            data_dir = Path(directory) / 'study'
            study_server = SimpleNamespace(server_port=8765, study_data_dir=data_dir)
            for host in (None, 'example.test:8765'):
                with self.subTest(host=host):
                    result = self.get('/api/srs/next', server=study_server, host=host)
                    self.assertEqual(result.response['status'], 403)
                    self.assertFalse(data_dir.exists())
            result = self.get('/api/srs/next', server=study_server, host='127.0.0.1:8765')
            self.assertEqual(result.response['status'], 200)
            self.assertTrue((data_dir / 'study.sqlite3').is_file())

    def test_static_root_and_asset_routes(self):
        for path, marker in [('/', b'MiniFlash'), ('/renderer-tests.html', b'Renderer verification'), ('/vendor/marked.js', b'Marked')]:
            handler = self.get(path)
            self.assertEqual(handler.status, 200, path)
            self.assertIn(marker, handler.wfile.getvalue(), path)
            self.assertIn('content-type', handler.response_headers)


if __name__ == '__main__':
    unittest.main()
