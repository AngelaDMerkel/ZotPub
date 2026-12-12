"""Shared catalog DDL. Execute each statement at its original point in the worker transaction."""
from pathlib import Path


_SERVER = Path(__file__).resolve().parents[1] / 'server'


def _table(name):
    return (_SERVER / 'schema' / (name + '.sql')).read_text()


WEB_FILE_DATA = _table('web_file_data')
WEB_COLLECTION_DATA = _table('web_collection_data')
DESKTOP_KEYS = _table('zotero_desktop_keys')
IMPORT_VALUES = _table('zotero_import_values')
SOURCE_DATES = _table('zotero_source_dates')
GROUPS = _table('zotpub_groups')
DIRECTORY_FILES = 'CREATE TABLE IF NOT EXISTS zotero_directory_files(id TEXT PRIMARY KEY,path TEXT NOT NULL,sha256 TEXT NOT NULL)'

# Only install the connection-local writer before BEGIN. All other callers
# use execute() so SQLite never commits an in-progress import.
WRITER_SCHEMA = _table('zotero_sync_preserved_items') + WEB_FILE_DATA + (_SERVER / 'library-writer.sql').read_text()
