from contextlib import closing
import io
import json
import sqlite3
import tempfile
import unittest
import zipfile
from pathlib import Path

from server import import_deck
from anki_import import render


def wire(key, value):
    if isinstance(value, str):
        value = value.encode()
    if isinstance(value, bytes):
        return bytes([key * 8 + 2, len(value)]) + value
    return bytes([key * 8, value])


def package(modern=False):
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'db'
        with closing(sqlite3.connect(path)) as db:
            db.executescript('CREATE TABLE cards(id integer,nid integer,ord integer,did integer); CREATE TABLE notes(id integer,mid integer,flds text,tags text);')
            db.executescript("INSERT INTO cards VALUES(1,10,0,1),(2,10,1,1),(3,11,0,1),(4,11,1,1); INSERT INTO notes VALUES(10,1,'Question'||char(31)||'Answer <img src=\"pic.png\">',' tag '),(11,2,'{{c1::one}} and {{c2::two::hint}}'||char(31)||'Extra',' cloze ');")
            models = {'1': {'name':'Basic reverse','type':0,'flds':[{'name':'Front'},{'name':'Back'}], 'tmpls':[{'name':'Forward','qfmt':'{{Front}}','afmt':'{{FrontSide}}<hr>{{Back}}'},{'name':'Reverse','qfmt':'{{Back}}','afmt':'{{Front}}'}]}, '2':{'name':'Cloze','type':1,'flds':[{'name':'Text'},{'name':'Extra'}], 'tmpls':[{'name':'Cloze','qfmt':'{{cloze:Text}}','afmt':'{{cloze:Text}} {{Extra}}'}]}}
            if modern:
                db.executescript('CREATE TABLE notetypes(id integer,name text,config blob); CREATE TABLE fields(ntid integer,ord integer,name text); CREATE TABLE templates(ntid integer,ord integer,name text,config blob); CREATE TABLE decks(id integer,name text); INSERT INTO decks VALUES(1,\'Study\');')
                for mid, model in models.items():
                    db.execute('INSERT INTO notetypes VALUES(?,?,?)',(int(mid),model['name'],wire(1,model['type'])))
                    for ordinal, field in enumerate(model['flds']): db.execute('INSERT INTO fields VALUES(?,?,?)',(int(mid),ordinal,field['name']))
                    for ordinal, template in enumerate(model['tmpls']): db.execute('INSERT INTO templates VALUES(?,?,?,?)',(int(mid),ordinal,template['name'],wire(1,template['qfmt'])+wire(2,template['afmt'])))
            else:
                db.execute('CREATE TABLE col(models text,decks text)')
                db.execute('INSERT INTO col VALUES(?,?)',(json.dumps(models),json.dumps({'1':{'name':'Study'}})))
            db.commit()
        data = path.read_bytes()
    output = io.BytesIO()
    with zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as archive:
        if modern:
            from compression import zstd
            archive.writestr('collection.anki21b',zstd.compress(data))
            archive.writestr('media', zstd.compress(wire(1,wire(1,'pic.png')+wire(2,3))))
            archive.writestr('0',zstd.compress(b'png'))
        else:
            archive.writestr('collection.anki2',data)
            archive.writestr('media',json.dumps({'0':'pic.png'}))
            archive.writestr('0',b'png')
    return output.getvalue()


class AnkiTests(unittest.TestCase):
    def check_package(self, modern):
        deck = import_deck(package(modern),'Study.apkg')
        self.assertEqual(len(deck['cards']),4)
        self.assertEqual(deck['cards'][0]['front'],'Question')
        self.assertIn('data:image/png;base64,',deck['cards'][0]['back'])
        self.assertEqual(deck['cards'][1]['back'],'Question')
        self.assertIn('class="cloze">[…]',deck['cards'][2]['front'])
        self.assertIn('one',deck['cards'][2]['back'])
        self.assertIn('[hint]',deck['cards'][3]['front'])
        self.assertEqual(deck['cards'][0]['source_deck'],'Study')
    def test_legacy(self): self.check_package(False)
    def test_modern(self): self.check_package(True)
    def test_conditional(self):
        self.assertEqual(render('{{#A}}yes {{A}}{{/A}}{{^B}}no{{/B}}',{'A':'x'},0,False,set()), 'yes xno')
    def test_unsafe_and_malformed(self):
        for raw in (b'bad zip', b'PK\x03\x04bad'):
            with self.assertRaises(ValueError): import_deck(raw,'bad.apkg')
        output=io.BytesIO()
        with zipfile.ZipFile(output,'w') as archive: archive.writestr('../collection.anki2',b'bad')
        with self.assertRaisesRegex(ValueError,'unsafe'): import_deck(output.getvalue(),'bad.apkg')
    def test_corrupt_zstd(self):
        output = io.BytesIO()
        with zipfile.ZipFile(output, 'w') as archive:
            archive.writestr('collection.anki21b', b'\x28\xb5\x2f\xfdinvalid')
        with self.assertRaises(ValueError): import_deck(output.getvalue(), 'bad.apkg')
    def test_nested_cloze_rejected(self):
        with self.assertRaisesRegex(ValueError, 'Nested cloze'):
            render('{{cloze:Text}}', {'Text':'{{c1::one {{c2::two}}}}'}, 0, False, set())
    def test_filter_rejected(self):
        with self.assertRaisesRegex(ValueError,'Unsupported'): render('{{unknown:Front}}',{'Front':'a'},0,False,set())

if __name__ == '__main__': unittest.main()
