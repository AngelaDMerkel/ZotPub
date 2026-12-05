"""Exercise the packaged folder-import worker, normal Web API and Desktop exporter on the release bind mount."""
import gzip
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time
from urllib.parse import quote
from urllib.request import Request, urlopen
import zipfile

base = 'http://127.0.0.1:8080'
headers = {'Authorization': 'Bearer ' + os.environ['LIBRARY_TOKEN']}


def request(method, path, data=None):
    h = dict(headers)
    if isinstance(data, dict):
        data = json.dumps(data).encode()
        h['Content-Type'] = 'application/json'
    with urlopen(Request(base + path, method=method, headers=h, data=data), timeout=60) as response:
        raw = response.read()
        return json.loads(raw) if response.headers.get_content_type() == 'application/json' and raw else raw


def wait(path, phase):
    for _ in range(200):
        job = request('GET', path)
        if job['phase'] == phase:
            return job
        if job['phase'] == 'error':
            raise RuntimeError(job['error'])
        time.sleep(0.1)
    raise TimeoutError(f'Import did not reach {phase}')


def import_folder(files):
    job = request('POST', '/api/directory-imports', {
        'folder': 'Zotero',
        'files': [{'path': path, 'size': len(data)} for path, data in files.items()],
    })
    path = '/api/directory-imports/' + job['id']

    def put(name):
        request('PUT', path + '/file?path=' + quote(name, safe=''), files[name])

    put('zotero.sqlite')
    request('POST', path + '/scan')
    reviewed = wait(path, 'review')
    assert not reviewed['missing']
    for entry in reviewed['remaining']:
        put(entry['path'])
    request('POST', path + '/start')
    return wait(path, 'done')['report']['checks']


with tempfile.TemporaryDirectory() as tmp:
    source = Path(tmp) / 'zotero.sqlite'
    source.write_bytes(gzip.decompress(Path('/app/scripts/desktop-template.sqlite.gz').read_bytes()))
    with sqlite3.connect(source) as db:
        for number, kind, key in [(1, 'book', 'PAPRA234'), (2, 'attachment', 'FILEA234'), (3, 'annotation', 'MARKA234')]:
            db.execute("""INSERT INTO items(itemID,itemTypeID,libraryID,key)
                SELECT ?,itemTypeID,1,? FROM itemTypes WHERE typeName=?""", (number, key, kind))
        for field, value in [('title', 'Release bundle'), ('date', '2024')]:
            value_id = db.execute('INSERT INTO itemDataValues(value) VALUES(?)', (value,)).lastrowid
            db.execute('INSERT INTO itemData SELECT 1,fieldID,? FROM fields WHERE fieldName=?', (value_id, field))
        db.execute("INSERT INTO creators(creatorID,firstName,lastName,fieldMode) VALUES(1,'Dana','Chen',0)")
        db.execute("INSERT INTO itemCreators SELECT 1,1,creatorTypeID,0 FROM creatorTypes WHERE creatorType='author'")
        db.execute("""INSERT INTO itemAttachments(itemID,parentItemID,linkMode,contentType,path)
            VALUES(2,1,0,'application/pdf','storage:article/paper.pdf')""")
        db.execute("""INSERT INTO itemAnnotations(itemID,parentItemID,type,text,color,sortIndex,position,isExternal)
            VALUES(3,2,1,'Verified highlight','#ffff00','00000','{"pageIndex":0}',0)""")
    db.close()
    with sqlite3.connect(source) as db:
        db.execute("INSERT INTO settings VALUES('account','userID',42)")
        db.execute("INSERT INTO publicationsItems VALUES(1)")
        db.execute("INSERT INTO relationPredicates(predicate) VALUES('dc:relation')")
        db.execute("""INSERT INTO itemRelations SELECT 1,predicateID,'http://zotero.org/users/42/items/FILEA234'
                      FROM relationPredicates WHERE predicate='dc:relation'""")
        db.execute("UPDATE itemAttachments SET charsetID=(SELECT charsetID FROM charsets WHERE charset='utf-8') WHERE itemID=2")
    db.close()
    pdf = b'%PDF-1.4 release fixture'
    companion = b'publisher companion bytes'
    inputs = {'zotero.sqlite': source.read_bytes(), 'storage/FILEA234/article/paper.pdf': pdf,
              'storage/FILEA234/data/results.csv': companion}
    files_dir = Path('/data/files')
    before = {p for p in files_dir.rglob('*') if p.is_file()}
    for _ in range(2):
        checks = import_folder(inputs)
        assert checks['missing'] == 0 and checks['annotations'] == 1 and checks['files'] == 1, checks
    primary = files_dir / '2024/Chen - 2024 - Release bundle.pdf'
    with sqlite3.connect('file:/data/library.sqlite?mode=ro', uri=True) as catalog:
        row = catalog.execute("SELECT member,path FROM zotero_pdf_members WHERE id='FILEA234'").fetchone()
        assert row and row[0] == 'data/results.csv' and row[1].startswith('files/companions/')
        companion_path = Path('/data') / row[1]
        assert not catalog.execute("SELECT 1 FROM zotero_pdf_bundles WHERE id='FILEA234'").fetchone()
    catalog.close()
    assert companion_path.read_bytes() == companion
    working = before | {primary, companion_path}
    assert {p for p in files_dir.rglob('*') if p.is_file()} == working
    assert primary.read_bytes() == pdf
    assert request('GET', '/zapi/users/1/items/MARKA234')['data']['parentItem'] == 'FILEA234'
    assert request('GET', '/files/FILEA234') == pdf
    # An ordinary filesystem edit must also reach downloads and Desktop exports.
    updated = pdf + b' (NAS edit)'
    primary.write_bytes(updated)
    updated_companion = b'updated companion on the NAS'
    companion_path.write_bytes(updated_companion)
    added = companion_path.parent / 'notes.txt'
    added.write_bytes(b'new working companion')
    working.add(added)
    with zipfile.ZipFile(io.BytesIO(request('GET', '/files/FILEA234/archive'))) as archive:
        assert archive.read('article/' + primary.name) == updated
        assert archive.read('data/results.csv') == updated_companion
        assert archive.read('data/notes.txt') == added.read_bytes()
    download = request('POST', '/api/desktop-exports', {})
    with zipfile.ZipFile(io.BytesIO(request('GET', download['url']))) as archive:
        assert archive.read('Zotero/storage/FILEA234/article/' + primary.name) == updated
        assert archive.read('Zotero/storage/FILEA234/data/results.csv') == updated_companion
        assert archive.read('Zotero/storage/FILEA234/data/notes.txt') == added.read_bytes()
        desktop = Path(tmp) / 'roundtrip.sqlite'
        desktop.write_bytes(archive.read('Zotero/zotero.sqlite'))
        with sqlite3.connect(desktop) as db:
            assert db.execute("SELECT key FROM publicationsItems JOIN items USING(itemID) WHERE key='PAPRA234'").fetchone()
            assert db.execute("""SELECT charset FROM charsets JOIN itemAttachments USING(charsetID)
                JOIN items USING(itemID) WHERE key='FILEA234'""").fetchone() == ('utf-8',)
            assert db.execute("""SELECT object FROM itemRelations JOIN items USING(itemID)
                WHERE key='PAPRA234' AND object LIKE 'http://zotero.org/users/local/%/items/FILEA234'""").fetchone()
        db.close()

    assert {p for p in files_dir.rglob('*') if p.is_file()} == working
    added.unlink()
    partial = request('POST', '/api/desktop-exports', {})
    assert partial['missing'] >= 1
    with zipfile.ZipFile(io.BytesIO(request('GET', partial['url']))) as archive:
        assert b'data/notes.txt' in archive.read('Zotero/export-report.txt')
        assert archive.read('Zotero/storage/FILEA234/data/results.csv') == updated_companion
        assert archive.read('Zotero/storage/FILEA234/article/' + primary.name) == updated
    # Repeat the ordinary PDF case that previously failed at its original import checksum.
    plain_db = Path(tmp) / 'plain.sqlite'
    plain_db.write_bytes(gzip.decompress(Path('/app/scripts/desktop-template.sqlite.gz').read_bytes()))
    with sqlite3.connect(plain_db) as db:
        db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key) SELECT 1,itemTypeID,1,'PLAIN234' FROM itemTypes WHERE typeName='attachment'")
        db.execute("INSERT INTO itemAttachments(itemID,linkMode,contentType,path) VALUES(1,0,'application/pdf','storage:standalone.pdf')")
    db.close()
    inputs = {'zotero.sqlite': plain_db.read_bytes(), 'storage/PLAIN234/standalone.pdf': b'%PDF-1.4 baseline'}
    import_folder(inputs)
    inputs['storage/PLAIN234/standalone.pdf'] = b'%PDF-1.4 corrected on Desktop'
    assert import_folder(inputs)['missing'] == 0
    assert request('GET', '/files/PLAIN234') == b'%PDF-1.4 corrected on Desktop'
    with sqlite3.connect('file:/data/library.sqlite?mode=ro', uri=True) as catalog:
        managed, = catalog.execute("SELECT path FROM attachments WHERE id='PLAIN234'").fetchone()
    catalog.close()
    (Path('/data') / managed).write_bytes(b'%PDF-1.4 local edit')
    assert import_folder(inputs)['missing'] == 0
    assert request('GET', '/files/PLAIN234') == b'%PDF-1.4 local edit'
    inputs['storage/PLAIN234/standalone.pdf'] = b'%PDF-1.4 incoming edit'
    assert import_folder(inputs)['missing'] == 0
    assert request('GET', '/files/PLAIN234') == b'%PDF-1.4 local edit'

    # Two document editions and a separately attached spreadsheet have three
    # independent Zotero keys even though they belong to one citation.
    versions = [('ACPT2234', 'accepted.pdf', b'%PDF-1.4 accepted'),
                ('PUBL2234', 'published.pdf', b'%PDF-1.4 published'),
                ('SHEET234', 'results.csv', b'plot,canopy_cover\nnorth,64\n')]
    with sqlite3.connect(source) as db:
        db.execute("UPDATE items SET key='PAPRB234' WHERE itemID=1")
        db.execute("UPDATE items SET key='ACPT2234' WHERE itemID=2")
        db.execute("UPDATE items SET key='MARKB234' WHERE itemID=3")
        db.execute("UPDATE itemDataValues SET value='Urban forests' WHERE value='Release bundle'")
        db.execute("UPDATE itemAttachments SET path='storage:accepted.pdf' WHERE itemID=2")
        for number,(key,name,_) in enumerate(versions[1:],4):
            db.execute("""INSERT INTO items(itemID,itemTypeID,libraryID,key)
                SELECT ?,itemTypeID,1,? FROM itemTypes WHERE typeName='attachment'""", (number,key))
            db.execute("INSERT INTO itemAttachments(itemID,parentItemID,linkMode,contentType,path) VALUES(?,1,0,?,?)",
                       (number,'text/csv' if name.endswith('.csv') else 'application/pdf','storage:'+name))
    db.close()
    inputs = {'zotero.sqlite':source.read_bytes(), **{'storage/'+key+'/'+name: data for key,name,data in versions}}
    assert import_folder(inputs)['missing'] == 0
    children = request('GET', '/zapi/users/1/items/PAPRB234/children')
    assert {row['key'] for row in children} == {key for key,_,_ in versions}
    assert request('GET','/zapi/users/1/items/MARKB234')['data']['parentItem'] == 'ACPT2234'
    for key,name,contents in versions:
        suffix = ' ['+Path(name).stem+']' if name.endswith('.pdf') else ''
        target = files_dir/'2024'/('Chen - 2024 - Urban forests'+suffix+Path(name).suffix)
        assert target.read_bytes() == contents
        assert request('GET','/files/'+key) == contents

print('Verified one working copy per attachment file, stable annotation, replay and export after edits to PDF and companion.')
