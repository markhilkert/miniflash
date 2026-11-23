import unittest
import json
from server import import_deck, normalize_deck

class ImportTests(unittest.TestCase):
    def test_example(self):
        from pathlib import Path
        deck = import_deck(Path('example_cards.json').read_bytes(), 'example.json')
        source = json.loads(Path('example_cards.json').read_text())
        self.assertTrue(source['cards'])
        self.assertEqual([(c['front'], c['back']) for c in deck['cards']],
                         [(c['front'], c['back']) for c in source['cards']])
        self.assertEqual(deck['cards'][0]['topic'], 'blocks')

    def test_quoted_anki_headers_bom(self):
        raw = '\ufeff#separator:Tab\r\n#html:true\r\n#tags column:3\r\n"front, one\nsecond line"\t"<b>answer</b>"\ttag\r\n'
        card = import_deck(raw.encode(), 'notes.txt')['cards'][0]
        self.assertEqual(card['front'], 'front, one\nsecond line')
        self.assertEqual(card['tags'], 'tag')
        self.assertEqual(card['content_format'], 'html')

    def test_metadata_columns(self):
        text = '#separator:Tab\n#guid column:1\n#notetype column:2\n#deck column:3\nguid\tBasic\tDeck\tQuestion\tAnswer\textra\n'
        card = import_deck(text.encode(), 'anki.txt')['cards'][0]
        self.assertEqual((card['front'], card['back'], card['extra_fields']), ('Question', 'Answer', ['extra']))
        self.assertEqual(card['source_deck'], 'Deck')

    def test_invalid(self):
        for data in ({'cards': []}, {'cards': [{'front': 'q', 'back': ''}]}, {'cards': [{'id': 1, 'front':'q', 'back':'a'}, {'id':1, 'front':'q2', 'back':'a2'}]}):
            with self.assertRaises(ValueError): normalize_deck(data)
        with self.assertRaisesRegex(ValueError, 'Row 1'): import_deck(b'just one field', 'notes.txt')

    def test_reserved_ids(self):
        for card_id in ('__proto__', 'constructor', 'prototype'):
            with self.assertRaisesRegex(ValueError, 'reserved ID'):
                normalize_deck([{'id':card_id, 'front':'Q', 'back':'A'}])

    def test_known_types(self):
        for card_id in ('', '  '):
            with self.assertRaisesRegex(ValueError, 'non-empty ID'):
                normalize_deck([{'id':card_id, 'front':'Q', 'back':'A'}])
        with self.assertRaisesRegex(ValueError, 'content_format'):
            normalize_deck([{'front':'Q', 'back':'A', 'content_format':'script'}])
        with self.assertRaisesRegex(ValueError, 'warnings'):
            normalize_deck({'cards':[{'front':'Q', 'back':'A'}], 'warnings':[{}]})

    def test_metadata_types(self):
        for field in ('topic', 'source', 'source_deck'):
            for value in ([], {}, 3):
                with self.assertRaisesRegex(ValueError, 'must be a string'):
                    normalize_deck([{'front':'Q', 'back':'A', field:value}])
        for tags in ({}, 3, [None], ['valid', 3]):
            with self.assertRaisesRegex(ValueError, 'array of strings'):
                normalize_deck([{'front':'Q', 'back':'A', 'tags':tags}])
        self.assertEqual(normalize_deck([{'front':'Q', 'back':'A', 'topic':'Ruby'}])['cards'][0]['topic'], 'Ruby')

    def test_metadata_nulls_and_tag_array(self):
        card = {'front':'Q', 'back':'A', 'topic':None, 'source':None, 'source_deck':None, 'content_format':None, 'tags':['Ruby', 'basics']}
        deck = normalize_deck({'cards':[card], 'warnings':None})
        self.assertEqual(deck['cards'][0], {'front':'Q', 'back':'A', 'id':'1', 'tags':['Ruby', 'basics']})
        self.assertNotIn('warnings', deck)
        self.assertIn('topic', card)
        base = normalize_deck([{'front':'Q', 'back':'A'}])
        null_tags = normalize_deck([{'front':'Q', 'back':'A', 'tags':None}])
        self.assertEqual(base['key'], null_tags['key'])

    def test_text_subdeck_and_tags(self):
        text = '#separator:Tab\n#deck:Programming\n#deck column:3\n#tags column:4\nQ\tA\tProgramming::Ruby::Objects\tRuby basics\nQ2\tA2\t\tother\n'
        deck = import_deck(text.encode(), 'notes.txt')
        self.assertEqual(deck['deck'], 'Programming')
        self.assertEqual(deck['cards'][0]['source_deck'], 'Programming::Ruby::Objects')
        self.assertEqual(deck['cards'][0]['tags'], 'Ruby basics')
        self.assertEqual(deck['cards'][1]['source_deck'], 'Programming')
        named = import_deck(b'#deck:Ruby::Basics\nQ\tA\n', 'notes.txt')
        self.assertEqual(named['cards'][0]['source_deck'], 'Ruby::Basics')

    def test_update_source_identity_and_archive_metadata(self):
        card = {'front':'Q', 'back':'A', 'id':1, 'archived':False, 'supersedes':['old']}
        deck = normalize_deck({'deck_id':'ruby', 'cards':[card]})
        self.assertTrue(deck['supplied_ids'])
        self.assertEqual(deck['cards'], [{**card, 'id':'1'}])
        self.assertEqual(deck['deck_id'], 'ruby')
        self.assertFalse(normalize_deck({'supplied_ids':True, 'cards':[{'front':'Q','back':'A'}]})['supplied_ids'])
        self.assertFalse(import_deck(b'Q\tA', 'deck.tsv')['supplied_ids'])
        for value in (None, 'false', 1, {}, []):
            with self.assertRaisesRegex(ValueError, 'archived'):
                normalize_deck([{**card, 'archived':value}])
        for value in (None, False, [], {}):
            with self.assertRaisesRegex(ValueError, 'ID'):
                normalize_deck([{**card, 'id':value}])
        with self.assertRaisesRegex(ValueError, 'unique'):
            normalize_deck([card, {**card, 'id':'1'}])

    def test_identity(self):
        a = normalize_deck({'deck': 'A', 'cards':[{'front':'Q', 'back':'A'}]})
        self.assertEqual(a['key'], normalize_deck(a)['key'])

if __name__ == '__main__': unittest.main()
