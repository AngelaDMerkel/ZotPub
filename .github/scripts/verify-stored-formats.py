"""Save arbitrary attachments using the packaged Web Library file API and verify the Desktop export."""
import hashlib
import io
import json
import os
import sqlite3
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import Request, urlopen
import zipfile
import wave

origin = 'http://127.0.0.1:8080'
token = os.environ['LIBRARY_TOKEN']


def request(method, path, body=None, headers=None):
    url = urljoin(origin, path)
    assert urlsplit(url).netloc == urlsplit(origin).netloc
    with urlopen(Request(url, data=body, method=method,
                         headers={'Authorization': 'Bearer ' + token, **(headers or {})}), timeout=60) as response:
        return response.read()


def archive(members):
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w', zipfile.ZIP_DEFLATED) as z:
        for name, data in members.items():
            z.writestr(name, data)
    return output.getvalue()


def save(name, mime, primary, companions=None):
    data = dict(itemType='attachment', linkMode='imported_file', filename=name, title=name, contentType=mime)
    receipt = json.loads(request('POST', '/zapi/users/1/items', json.dumps([data]).encode(),
                                 {'Content-Type':'application/json'}))
    assert not receipt['failed'], receipt['failed']
    key = receipt['success']['0']
    path = '/zapi/users/1/items/' + key
    contents = archive({name:primary, **companions}) if companions else primary
    form = dict(filename=name, md5=hashlib.md5(primary).hexdigest(), filesize=len(contents), mtime=1700000000000,
                contentType=mime)
    if companions:
        form.update(zipMD5=hashlib.md5(contents).hexdigest(),zipFilename=key+'.zip')
    precondition = {'If-None-Match':'*','Content-Type':'application/x-www-form-urlencoded'}
    upload = json.loads(request('POST',path+'/file',urlencode(form).encode(),precondition))
    request('POST',upload['url'],upload['prefix'].encode() + contents + upload['suffix'].encode(),
            {'Content-Type':upload['contentType']})
    request('POST',path+'/file',urlencode({'upload':upload['uploadKey']}).encode(),precondition)
    data = json.loads(request('GET',path))['data']
    assert (data['filename'],data['contentType']) == (name,mime), (name,data)
    assert request('GET','/files/'+key) == primary, name
    transferred = request('GET',path+'/file')
    if companions:
        with zipfile.ZipFile(io.BytesIO(transferred)) as stored:
            assert stored.read(name) == primary
            for member, expected in companions.items():
                assert stored.read(member) == expected
    else:
        assert transferred == primary, name
    return key


word_type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
word = archive({
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:body><w:p><w:r><w:t>Release attachment</w:t></w:r></w:p></w:body></w:document>',
})
audio = io.BytesIO()
with wave.open(audio, 'wb') as wav:
    wav.setparams((1, 1, 8000, 0, 'NONE', 'not compressed'))
    wav.writeframes(bytes([128]) * 32)
cases = [
    ('Evaluation.DOCX',word_type,word,{}),
    ('snapshot.html','text/html',b'<link href="styles/site.css" rel="stylesheet"><p>sample</p>',
     {'styles/site.css':b'p {font-weight: bold}'}),
    ('sound.wav','audio/wav',audio.getvalue(),{}),
    ('preserve.ZIP','application/zip',archive({'sample/inside.txt':b'opaque user archive'}),{}),
    ('sample.custom','application/x-instrument',bytes(range(256)),{}),
    ('README','application/octet-stream',b'extensionless attachment',{}),
    ('empty.custom','application/octet-stream',b'',{}),
]
keys = [save(*case) for case in cases]
download = json.loads(request('POST','/api/desktop-exports',b'{}',{'Content-Type':'application/json'}))
with zipfile.ZipFile(io.BytesIO(request('GET',download['url']))) as exported:
    db = sqlite3.connect(':memory:')
    try:
        db.deserialize(exported.read('Zotero/zotero.sqlite'))
        for key,(name,mime,primary,companions) in zip(keys,cases):
            path,media = db.execute('SELECT path,contentType FROM items JOIN itemAttachments USING(itemID) WHERE key=?',(key,)).fetchone()
            assert (path,media) == ('storage:'+name,mime), (name,path,media)
            prefix = 'Zotero/storage/'+key+'/'
            for member,expected in {name:primary, **companions}.items():
                assert exported.read(prefix+member) == expected, member
    finally:
        db.close()
print('Verified direct upload, metadata, file download and Desktop export for Word, HTML with CSS, audio, ZIP, custom, extensionless and empty files.')
