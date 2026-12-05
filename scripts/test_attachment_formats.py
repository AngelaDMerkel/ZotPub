"""Exercise type-independent Desktop attachment storage using the folder-import worker."""
import base64
import contextlib
import io
from pathlib import Path
import sqlite3
import unittest
import wave
import zipfile

import test_directory_import as fixtures
from export_zotero import export_library


def archive(members):
    result = io.BytesIO()
    with zipfile.ZipFile(result, 'w', zipfile.ZIP_DEFLATED) as package:
        for name, data in members.items():
            package.writestr(name, data)
    return result.getvalue()


def document(text):
    return archive({
        '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
            '<w:body><w:p><w:r><w:t>' + text + '</w:t></w:r></w:p></w:body></w:document>',
    })


class DesktopAttachmentFormats(unittest.TestCase):
    def test_stored_attachments_reimport_and_export_by_content(self):
        f = fixtures.DirectoryImport()
        f.setUp()
        self.addCleanup(f.doCleanups)
        pixel = base64.b64decode('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==')
        audio = io.BytesIO()
        with wave.open(audio, 'wb') as wav:
            wav.setparams((1, 1, 8000, 0, 'NONE', 'not compressed'))
            wav.writeframes(bytes([128]) * 32)
        word_mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        formats = [
            ('TYPEWAAA', 'Method.DOCX', word_mime, document('Original'), {'data/results.csv':b'v1'}),
            ('TYPEHAAA', 'Memo.HTML', 'text/html', b'<!doctype html><p>Local note</p>', {}),
            ('TYPESAAA', 'index.html', 'text/html', b'<link rel="stylesheet" href="styles/page.css"><img src="images/pixel.gif">',
             {'styles/page.css':b'body { color: navy }', 'images/pixel.gif':pixel}),
            ('TYPEGAAA', 'Image.GIF', 'image/gif', pixel, {}),
            ('TYPEAAAA', 'Voice.WAV', 'audio/wav', audio.getvalue(), {}),
            ('TYPEZAAA', 'raw.zip', 'application/zip', archive({'unrelated/readme.txt': b'zip is the document'}), {}),
            ('TYPECAAA', 'sample.lab-data', 'application/x-instrument-data', bytes(range(256)), {}),
            ('TYPEBAAA', 'README', 'application/octet-stream', b'extensionless', {}),
            ('TYPEFAAA', '.instrument', 'application/octet-stream', b'configuration', {}),
            ('TYPEEAAA', 'empty.unknown', 'application/octet-stream', b'', {}),
        ]
        with contextlib.closing(sqlite3.connect(f.input)) as db, db:
            for number,(key,name,mime,data,others) in enumerate(formats,100):
                db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(?,2,1,?,'2025-01-01','2025-01-02')", (number,key))
                db.execute('INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType) VALUES(?,1,?,0,?)', (number,'storage:'+name,mime))
                for logical, contents in {name:data, **others}.items():
                    member = f.source / 'storage' / key / logical
                    member.parent.mkdir(parents=True, exist_ok=True)
                    member.write_bytes(contents)
        f.manifest.update(renameSourceFiles=False, allowMissing=True, files=[
            {'path': p.relative_to(f.source).as_posix(), 'size': p.stat().st_size}
            for p in f.source.rglob('*') if p.is_file()])
        first = f.run_job('import')
        self.assertFalse([r for r in first['records'] if r.get('key','').startswith('TYPE') and r['status']=='missing'])
        reports = {(r['kind'],r['key'],r.get('name')) for r in first['records']}
        for key,name,*_ in formats:
            self.assertIn(('files',key,name), reports)
        self.assertIn(('attachment member','TYPEWAAA','data/results.csv'), reports)
        self.assertIn(('attachment member','TYPESAAA','styles/page.css'), reports)
        self.assertTrue(any(kind=='reference' and key=='PAPER001' for kind,key,_ in reports))
        self.assertTrue(any(kind=='collection' for kind,_,_ in reports))
        def managed(key):
            path, = f.dst.execute('SELECT path FROM attachments WHERE id=?',(key,)).fetchone()
            return f.data / path
        for key,name,mime,contents,others in formats:
            with self.subTest(key=key):
                self.assertEqual(managed(key).read_bytes(),contents)
                self.assertEqual(managed(key).name,name)
                if others:
                    members = f.working_members(f.dst, key)
                    for member,expected in others.items():
                        self.assertEqual((f.data/members[member]).read_bytes(),expected)
        page = f.working_members(f.dst, 'TYPESAAA')
        edited_css = b'p {color: navy}'
        (f.data/page['styles/page.css']).write_bytes(edited_css)
        edited_doc = document('Edited on the NAS')
        managed('TYPEWAAA').write_bytes(edited_doc)
        edited_html = b'<p>Edited HTML</p>'
        managed('TYPEHAAA').write_bytes(edited_html)
        f.run_job('import')
        output = Path(f.tmp.name) / 'Desktop'
        export_library(f.data, output)
        with contextlib.closing(sqlite3.connect(output/'zotero.sqlite')) as db:
            for key,name,mime,contents,others in formats:
                with self.subTest(export=key):
                    result = db.execute('SELECT path,contentType FROM items JOIN itemAttachments USING(itemID) WHERE key=?',(key,)).fetchone()
                    self.assertEqual(result, ('storage:'+name,mime))
                    folder = output / 'storage' / key
                    expected = {'TYPEWAAA':edited_doc,'TYPEHAAA':edited_html}.get(key,contents)
                    self.assertEqual((folder/name).read_bytes(),expected)
                    for member,data in others.items():
                        self.assertEqual((folder/member).read_bytes(),edited_css if member == 'styles/page.css' else data)
