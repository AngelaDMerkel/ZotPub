"""Desktop group imports must retain library identity across review, staging and publication."""
import contextlib
import sqlite3

import directory_import as importer
from desktop_test_fixture import DesktopLibraryFixture


class GroupImport(DesktopLibraryFixture):
    def setUp(self):
        super().setUp()
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute('CREATE TABLE IF NOT EXISTS groups(groupID INTEGER PRIMARY KEY,libraryID INTEGER,name TEXT,description TEXT,version INT)')
            db.execute("INSERT INTO groups(groupID,libraryID,name,description,version) VALUES(8001,2,'Field team','',1)")
            db.execute("UPDATE items SET key='PAPER001' WHERE itemID=8")
            db.execute("INSERT INTO itemDataValues(valueID,value) VALUES(191,'Group citation')")
            db.execute("INSERT INTO itemData(itemID,fieldID,valueID) VALUES(8,1,191)")
            db.execute("INSERT INTO collections(collectionID,libraryID,collectionName,key) VALUES(23,2,'Group studies','COLLECT2')")
            db.execute("INSERT INTO collectionItems(collectionID,itemID) VALUES(23,8)")
            db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) VALUES(31,2,2,'DATA8888','2025-01-01','2025-01-02')")
            db.execute("INSERT INTO itemAttachments(itemID,parentItemID,path,linkMode,contentType) VALUES(31,8,'storage:table.csv',0,'text/csv')")
        folder = self.source / 'storage/DATA8888'
        folder.mkdir()
        (folder / 'table.csv').write_bytes(b'group bytes')
        (folder / 'support.txt').write_bytes(b'companions')
        self.access = dict(account=7, groups=[dict(id=8001, name='Field team', read=True,write=True,filesRead=True,filesWrite=True)])
        self.group = self.data / 'groups/8001'
        self.manifest = dict(allowMissing=True, files=[dict(path=p.relative_to(self.source).as_posix(), size=p.stat().st_size)
                                                     for p in self.source.rglob('*') if p.is_file()])

    def test_scoped_review_import_replay_and_full_rights(self):
        with self.subTest('scan'):
            review = importer.execute('scan', self.source, self.data, self.manifest, group_access=lambda:self.access)
            self.assertEqual([r['id'] for r in review['groupReview']], [8001])
            self.assertFalse(self.group.exists())
            self.assertIn('storage/DATA8888/support.txt', [r['path'] for r in review['needed']])
        for _ in range(2):
            report = importer.execute('import', self.source, self.data, self.manifest,
                                      group_access=lambda:self.access, reviewed_groups=review['groupReview'])
            self.assertFalse(report['excludedLibraries'])
        self.assertEqual(self.dst.execute("SELECT name FROM collections WHERE id='COLLECT2'").fetchone()[0], 'Subfolder')
        self.assertNotIn('Group citation',self.dst.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()[0])
        self.assertFalse(self.dst.execute("SELECT 1 FROM items WHERE id='DATA8888'").fetchone())
        self.assertEqual(self.dst.execute('SELECT id,account,writable,file_writable FROM zotpub_groups').fetchall(), [(8001,7,1,1)])
        with contextlib.closing(sqlite3.connect(self.group / 'library.sqlite')) as db:
            self.assertEqual(db.execute('SELECT groupID FROM zotpub_library_scope').fetchall(), [(8001,)])
            self.assertEqual(db.execute('SELECT id FROM collections').fetchall(), [('COLLECT2',)])
            self.assertEqual(db.execute('SELECT item_id,collection_id FROM memberships').fetchall(), [('PAPER001','COLLECT2')])
            self.assertIn('Group citation', db.execute("SELECT data FROM items WHERE id='PAPER001'").fetchone()[0])
            primary, = db.execute("SELECT path FROM attachments WHERE id='DATA8888'").fetchone()
            self.assertEqual((self.group / primary).read_bytes(), b'group bytes')
            _, relative = db.execute('SELECT member,path FROM zotero_pdf_members').fetchone()
            self.assertEqual((self.group / relative).read_bytes(), b'companions')

    def test_revoked_mismatched_and_unreviewed_groups_do_not_publish(self):
        review = importer.execute('scan', self.source, self.data, self.manifest, group_access=lambda:self.access)
        self.manifest['reviewedGroups'] = review['groupReview']
        partial = {**self.access, 'groups':[{**self.access['groups'][0],'filesWrite':False}]}
        cases = [(lambda:None, review['groupReview']), (lambda:partial, review['groupReview']),
                 (lambda:{**self.access,'account':9},review['groupReview']), (lambda:self.access, [])]
        # Permission loss with the group transaction already prepared must also roll back.
        grants = iter([self.access, partial])
        cases.append((lambda:next(grants, partial), review['groupReview']))
        for access, reviewed in cases:
            report = importer.execute('import', self.source, self.data, self.manifest, group_access=access, reviewed_groups=reviewed)
            self.assertEqual(report['excludedLibraries'][0]['groupID'], 8001)
            self.assertFalse(self.group.exists())
            self.assertFalse(self.dst.execute("SELECT name FROM sqlite_schema WHERE name='zotpub_groups'").fetchone())
            self.assertTrue(self.dst.execute("SELECT 1 FROM items WHERE id='PAPER001'").fetchone())

    def test_existing_group_revoked_at_commit_keeps_its_original_metadata_and_bytes(self):
        review = importer.execute('scan', self.source, self.data, self.manifest, group_access=lambda:self.access)
        importer.execute('import', self.source, self.data, self.manifest, group_access=lambda:self.access,
                        reviewed_groups=review['groupReview'])
        with contextlib.closing(sqlite3.connect(self.group / 'library.sqlite')) as db:
            before = db.execute("SELECT id,data,version FROM items ORDER BY id").fetchall()
            path = db.execute("SELECT path FROM attachments WHERE id='DATA8888'").fetchone()[0]
            account = db.execute("SELECT account FROM zotpub_group_account").fetchone()[0]
        self.assertEqual(account, 7)
        updated = self.source / 'storage/DATA8888/table.csv'
        updated.write_bytes(b'changed source')
        for entry in self.manifest['files']:
            if entry['path'] == 'storage/DATA8888/table.csv':
                entry['size'] = updated.stat().st_size
        permissions = iter([self.access, {}])
        result = importer.execute('import', self.source, self.data, self.manifest,
                                  group_access=lambda:next(permissions, {}), reviewed_groups=review['groupReview'])
        self.assertEqual(result['excludedLibraries'][0]['groupID'], 8001)
        with contextlib.closing(sqlite3.connect(self.group / 'library.sqlite')) as db:
            self.assertEqual(db.execute("SELECT id,data,version FROM items ORDER BY id").fetchall(), before)
            self.assertEqual(db.execute("SELECT path FROM attachments WHERE id='DATA8888'").fetchone()[0], path)
        self.assertEqual((self.group / path).read_bytes(), b'group bytes')

    def test_reviewed_groups_recheck_their_own_identity_and_permissions_at_publication(self):
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("INSERT INTO libraries(libraryID,type,editable,filesEditable) VALUES(3,'group',1,1)")
            db.execute("INSERT INTO groups(groupID,libraryID,name,description,version) VALUES(8002,3,'Project','',1)")
            db.execute("INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified) "
                       "VALUES(39,1,3,'BOOK2222','2025-01-01','2025-01-02')")
        next(f for f in self.manifest['files'] if f['path']=='zotero.sqlite')['size'] = self.input.stat().st_size
        second = dict(self.access['groups'][0], id=8002, name='Project')
        self.access['groups'].append(second)
        review = importer.execute('scan', self.source, self.data, self.manifest, group_access=lambda:self.access)
        calls = []
        def check(group, account):
            calls.append((group,account))
            member = next(g for g in self.access['groups'] if g['id']==group)
            if group==8001 and len(calls)==2:
                member = dict(member, filesWrite=False)
            return dict(account=account,groups=[member])
        report = importer.execute('import', self.source, self.data, self.manifest,
            group_access=lambda:self.fail('Unexpected discovery'), reviewed_groups=review['groupReview'], authorize_group=check)
        self.assertEqual(calls, [(8001,7),(8001,7),(8002,7),(8002,7)])
        self.assertEqual([g['groupID'] for g in report['excludedLibraries']], [8001])
        self.assertFalse(self.group.exists())
        with contextlib.closing(sqlite3.connect(self.data/'groups/8002/library.sqlite')) as db:
            self.assertEqual(db.execute("SELECT id FROM items").fetchall(), [('BOOK2222',)])
        self.assertEqual(self.dst.execute('SELECT id,account FROM zotpub_groups').fetchall(), [(8002,7)])

    def test_group_exports_and_cloud_snapshots_use_their_own_collection_keys(self):
        # Initialize the group through its normal permission and publication path.
        importer.execute('import', self.source, self.data, self.manifest, group_access=lambda:self.access)
        with contextlib.closing(sqlite3.connect(self.group / 'library.sqlite')) as dst, dst:
            dst.execute("INSERT INTO collections VALUES('desktop-shelf','Shelf',NULL)")
            dst.execute("INSERT INTO collections VALUES('cloud-shelf','Shelf',NULL)")
            dst.execute("""CREATE TABLE IF NOT EXISTS zotero_desktop_keys(kind TEXT,source TEXT,desktop TEXT,
                           PRIMARY KEY(kind,source),UNIQUE(kind,desktop))""")
            dst.execute("INSERT INTO zotero_desktop_keys VALUES('collections','desktop-shelf','SHELF222')")
            dst.execute("""CREATE TABLE IF NOT EXISTS zotero_sync_bindings(kind TEXT,local TEXT,remote TEXT,
                           PRIMARY KEY(kind,local),UNIQUE(kind,remote))""")
            dst.execute("INSERT INTO zotero_sync_bindings VALUES('collections','cloud-shelf','SHELF222')")
        with contextlib.closing(sqlite3.connect(self.input)) as src, src:
            src.execute('CREATE TABLE IF NOT EXISTS settings(setting TEXT,key TEXT,value)')
            src.execute("INSERT INTO settings(setting,key,value) VALUES('account','localUserKey','LOCAL222')")
            src.execute("INSERT INTO collections(collectionID,libraryID,collectionName,key) VALUES(25,2,'Shelf','SHELF222')")
        for item, target in [(45, 'desktop-shelf'), (46, 'cloud-shelf')]:
            key = 'GRPREF' + str(item)
            with contextlib.closing(sqlite3.connect(self.input)) as src, src:
                if target == 'cloud-shelf':
                    src.execute("INSERT INTO settings(setting,key,value) VALUES('account','userID','7')")
                    src.execute('DELETE FROM collectionItems WHERE collectionID=25')
                src.execute("""INSERT INTO items(itemID,itemTypeID,libraryID,key,dateAdded,dateModified)
                    VALUES(?,1,2,?,'2025-01-01','2025-01-01')""",(item,key))
                src.execute('INSERT INTO collectionItems(collectionID,itemID) VALUES(25,?)',(item,))
            next(f for f in self.manifest['files'] if f['path'] == 'zotero.sqlite')['size'] = self.input.stat().st_size
            review = importer.execute('scan', self.source, self.data, self.manifest, group_access=lambda:self.access)
            importer.execute('import', self.source, self.data, self.manifest, group_access=lambda:self.access,
                             reviewed_groups=review['groupReview'])
            with contextlib.closing(sqlite3.connect(self.group / 'library.sqlite')) as dst:
                self.assertEqual(dst.execute('SELECT collection_id FROM memberships WHERE item_id=?',(key,)).fetchall(), [(target,)])

    def test_colliding_storage_keys_need_scoped_resolutions(self):
        with contextlib.closing(sqlite3.connect(self.input)) as db, db:
            db.execute("UPDATE items SET key='ATTACH01' WHERE itemID=31")
            db.execute("UPDATE itemAttachments SET path='storage:paper.pdf',contentType='application/pdf' WHERE itemID=31")
        review = importer.execute('scan', self.source, self.data, self.manifest, group_access=lambda:self.access)
        self.assertNotIn('storage/ATTACH01/paper.pdf', [f['path'] for f in review['needed']])
        collisions = [m for m in review['missing'] if m['key'] == 'ATTACH01']
        self.assertEqual({m.get('groupID') for m in collisions}, {None, 8001})
        self.assertTrue(all(m['sharedStorage'] for m in collisions))
        import zipfile
        staged = self.source / 'resolutions'
        staged.mkdir()
        self.manifest['resolutions'] = {}
        for prefix, contents in [('', b'personal copy'),('g8001.', b'group copy')]:
            key = prefix + 'ATTACH01'
            path = staged / (key + '.zip')
            with zipfile.ZipFile(path, 'w') as archive:
                archive.writestr('paper.pdf', contents)
            self.manifest['resolutions'][key] = dict(kind='webdav', path='resolutions/' + path.name, size=path.stat().st_size)
        importer.execute('import', self.source, self.data, self.manifest,
                        group_access=lambda:self.access, reviewed_groups=review['groupReview'])
        for data, contents in [(self.data,b'personal copy'),(self.group,b'group copy')]:
            with contextlib.closing(sqlite3.connect(data / 'library.sqlite')) as db:
                path = db.execute("SELECT path FROM attachments WHERE id='ATTACH01'").fetchone()[0]
            self.assertEqual((data / path).read_bytes(), contents)
