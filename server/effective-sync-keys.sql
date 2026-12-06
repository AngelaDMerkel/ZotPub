-- Cloud bindings take precedence over Desktop reservations on both sides.
SELECT kind, local, remote FROM zotero_sync_bindings
UNION ALL
SELECT d.kind, d.source AS local, d.desktop AS remote FROM zotero_desktop_keys d
WHERE NOT EXISTS (SELECT 1 FROM zotero_sync_bindings b WHERE b.kind=d.kind AND b.local=d.source)
  AND NOT EXISTS (SELECT 1 FROM zotero_sync_bindings b WHERE b.kind=d.kind AND b.remote=d.desktop)
