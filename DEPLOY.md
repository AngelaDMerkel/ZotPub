# Running the library

The NAS runs Zotero's native Web Library and a single-user TypeScript service. A private Zotero translation service converts citation files for the connector. The library service owns a SQLite database and attachment files in a Docker volume. Chrome saves directly to that service. No Zotero account or desktop process is required. Optional account sync connects the NAS to zotero.org.

## Start on the NAS

Place the release’s `compose.yaml` and a `.env` file in the same directory. Set `LIBRARY_TOKEN` to a random secret of at least 32 characters. The browser login defaults to `library` and that token. You can set either `LIBRARY_USERNAME` or `LIBRARY_PASSWORD` independently. Run `docker compose up -d` to apply the settings, then open `http://SERVER-IP:51234`. The base address opens the Web Library directly.

Each release’s Compose download pins the library and translator by image digest. To upgrade, back up the volume, replace the Compose file with the new release’s copy, then run `docker compose pull` and `docker compose up -d`. Keep the previous Compose file with its matching backup for recovery.

Docker stores the SQLite database and attachments in the `library-data` named volume. Stop the library or use a consistent filesystem snapshot before backing up the entire volume. To use a host directory instead, set `LIBRARY_DATA` to its absolute path. It must support SQLite locking and hard links and be writable by the container user (UID/GID 1000 by default).

## Upgrading a bind-mounted library

Before starting the new Compose file, set `LIBRARY_DATA=./data` in your existing `.env` (or keep your custom data path). Keep your `LIBRARY_UID` and `LIBRARY_GID` values. Copy the token from `secrets/library-token` or your custom token file into `LIBRARY_TOKEN` in `.env` so paired browsers can reconnect. To retain the old host-only endpoint, set `LIBRARY_BIND_ADDRESS=127.0.0.1` and `LIBRARY_PORT=8080`, or keep your existing overrides.

## Remote access over HTTPS

Point your HTTPS reverse proxy at the library’s published host port. Set `APP_ORIGIN` in `.env` to the address users open, such as `https://research.example.net`, then run `docker compose up -d`. ZotPub expects a dedicated origin with no path prefix.

If you use Tailscale Serve on the NAS, forward to the published port. The default is `51234`.

```sh
tailscale serve --bg http://127.0.0.1:51234
```

Use the HTTPS origin printed by Tailscale for `APP_ORIGIN`, then open it from an authorized tailnet device.

## HTTP with Tailscale Serve

On the NAS, expose the library on port 80 within your tailnet. This example uses the default Docker host port of `51234`.

```sh
tailscale serve --bg --http=80 http://127.0.0.1:51234
```

Copy the NAS’s full MagicDNS name from the Machines page in the Tailscale admin console. For example, if the name is `nas.example.ts.net`, set `APP_ORIGIN=http://nas.example.ts.net` in `.env` and run `docker compose up -d`. Use that same address to open the Web Library and pair the Connector. The full name avoids collisions with machines named `nas` when you move between networks. If you choose another Serve port, include it in all three places. Tailscale encrypts the connection between tailnet devices. Use HTTPS for access across an untrusted network outside the tunnel. [Tailscale Serve reference](https://tailscale.com/docs/reference/tailscale-cli/serve#use-https-and-http-servers)

## Pair Chrome

Use the [Connector build and pairing instructions](connector/README.md). Pair it with the same base address and your library token. One NAS installation serves multiple browsers. In the library, make a collection, capture a paper with the Chrome toolbar, select the collection, and open the attachment through the native reader. The web toolbar also accepts local PDF uploads up to 128 MiB per file. Use the same token from `.env` when moving the installation or pairing another device. The unpaired extension build contains no credential.

The library image uses `http://translation:1969` for citation-file imports. Docker resolves `translation` on the private Compose network. When running the Node server outside Docker, the default is `http://127.0.0.1:1969`. Set `TRANSLATION_SERVER_URL` in the library process environment to use another endpoint. The library sends the citation text to its `/import` endpoint and stores the translated records in the collection selected when the import started. The translation image preserves HTTP(S) attachment links from upstream translators as linked URLs.

## Sync with zotero.org

The library container connects to Zotero over outbound HTTPS. Create a dedicated key with personal library, notes, and write access. Grant file access if you intend to transfer stored files. The server verifies the account and permissions and binds the first confirmed sync to the returned Zotero user ID. You can rotate the key for the same account. A key for another account pauses sync. [Zotero account keys](https://www.zotero.org/settings/keys) · [Zotero sync protocol](https://www.zotero.org/support/dev/web_api/v3/syncing)

Put the key in `ZOTERO_API_KEY` in the library service's `.env`. Alternatively, mount a read-only secret and point `ZOTERO_API_KEY_FILE` at its path inside the container. A nonempty `ZOTERO_API_KEY` takes precedence. Only the availability flag is sent to the browser. With neither source configured, Settings, the toolbar, and the narrow menu omit sync.

```dotenv
ZOTERO_SYNC_ATTACHMENT_FILES=false
```

The default above syncs bibliographic data, collections, membership, tags, notes, annotations, and attachment records. Set the variable to `true` to transfer stored PDFs, snapshots, embedded note images, and other managed files in both directions. Apply environment changes with `docker compose up -d library`. Previously uploaded files continue to occupy their Zotero Storage space. Linked-file paths and linked URLs travel as metadata. Each stored file transfer supports up to 1 GiB. [Zotero Storage file protocol](https://www.zotero.org/support/dev/web_api/v3/file_upload)

1. Enable **Settings → Sync with zotero.org**. The first pass compares the two libraries and reports the account, download and upload counts, and records requiring review.
2. The **Review first sync** dialog shows the verified account, record counts, matched records, previous merges, and possible duplicate references and files held for review. If file transfers are enabled, it also estimates upload size and transfer counts. Select **Confirm sync** to apply that comparison, or **Cancel** to leave it pending. Reopen it from the sync icon or the narrow navigation menu. If the plan changes, ZotPub presents the updated comparison for confirmation.
3. After confirmation, the NAS checks for local changes and polls Zotero in the background. Select the sync action for an immediate check. The tooltip or menu reports progress, a completed sync time, conflicts, or a service error.

### Existing libraries, imports, and merges

ZotPub compares stable object keys and previously acknowledged versions. Custom NAS keys use the stable key reservations shared with Zotero Desktop export. If the NAS already contains an imported library, a unique recorded import match can bind the existing NAS reference to its online key. Conflicting edits to the same populated field are held for review. Linked and stored attachments can represent the same key differently on the two systems. Sync preserves the existing link mode on each side and reconciles their editable metadata. Independent changes, such as a title correction on the NAS and a new publication place in Zotero, can sync together.

If sync runs first, later Desktop imports use **Deduplicate Imports** and the existing key, DOI, and merge-history matching rules. If an existing NAS reference and an online reference have different keys and qualify as possible duplicates, ZotPub can download the online record and hold the new NAS upload and its dependent records. Review the pair under **Duplicates** or use the existing **Automatically Merge Duplicates** setting for eligible strict pairs. For a known replacement with different metadata, select the sources in My Library. The surviving record, collection memberships, children, and replacement links propagate on the next sync. If an online merge would hide new NAS notes or edited attachments, move that work to the surviving reference before accepting the removal.

With sync enabled, a NAS merge publishes the surviving record and its replacement history, moves children to the surviving keys, and syncs the retired record to Trash. Merging source records uses the existing size and SHA-256 comparison for managed files. Byte-identical copies can share the surviving attachment and its annotations. Different content and unverified files keep separate identities. A similar filename on the same parent can prompt review before a new upload. With file transfers enabled, ZotPub checks the last acknowledged contents and uses Zotero's upload authorization to reuse bytes already in Storage. For repeated downloads of a regular file, ZotPub can reuse a NAS copy after checking its SHA-256 and the checksum supplied by Zotero. Distinct attachment records retain independently editable paths and annotations. A filesystem with copy-on-write cloning can share their disk blocks. Independently edited local and remote files are held for review. If a WebDAV-backed item has a checksum but no file in Zotero Storage, ZotPub can upload a NAS copy that matches that checksum. A quota error leaves the NAS file available and appears in sync status.

When an item has been permanently removed on one side, sync can retain its counterpart in Trash. This preserves recoverable attachment bytes. Repeat syncs remember the deletion. A deletion racing with an edit is held for review.

### Imports and filename changes during sync

A reviewed browser import uses the deduplication and naming choices saved with that job. If the import changes the library during a transfer, ZotPub checks the new library revision and reconciles the outstanding work. It keeps track of writes that Zotero has already accepted, including successful items in a partially rejected batch.

Enabling **Rename Source Files** can change the filename on an attachment record. Sync sends the updated filename as metadata. A rename alone uses no additional file transfer. Disabling renaming keeps existing paths. If a file is renamed or replaced during upload, sync verifies the open file and its contents before registering the upload. A browser PDF replacement can finish before sync publishes another version of the same attachment. If both copies changed, including while file sync was off, ZotPub keeps both versions for review.

### Review sync conflicts

On the NAS, list pending records, then inspect a specific pair. The keys in this example are illustrative.

```sh
docker compose exec library python3 scripts/zotero_sync_review.py list
docker compose exec library python3 scripts/zotero_sync_review.py show items ABCD2345
```

For conflicting fields, choose the NAS or online values with `--keep local` or `--keep remote`. Use the revision printed by `show`. Independent field edits are retained. For a held NAS-only duplicate, choosing local authorizes a separate online record. To combine two references, merge them in the library first. If a note’s citation links are ambiguous, edit the affected links in the note. Other records continue syncing. Use `files` for a binary conflict and `collections` for a collection conflict.

```sh
docker compose exec library python3 scripts/zotero_sync_review.py resolve items ABCD2345 --keep local --revision REVIEW_REVISION
```

Select Sync or let the next background pass apply the decision. A subsequent edit invalidates the reviewed choice. For an archived snapshot, ZotPub compares the checksum of the complete stored ZIP. A change to an image or stylesheet downloads even when the primary document and its timestamp are unchanged. If both copies changed, the file stays in review until you choose which one to keep. The choice applies to the specific archive you reviewed. The Web Library opens the primary document of a bundled PDF in its reader. A complete PDF attachment download includes the current bytes of its PDF and every registered companion. ZotPub tracks the last acknowledged remote ZIP checksum separately from local file contents, so a change in compression alone can be distinguished from a local file edit. A permanent API validation error is listed against its object. Correct its data and sync again; unrelated records can proceed.

## PDF filenames on disk

**Settings → Rename Source Files** controls physical placement in the NAS data directory. With a host bind mount configured through `LIBRARY_DATA`, the primary PDF is an ordinary file such as `files/2024/Chen - 2024 - Mapping the urban forest.pdf`. The same naming worker handles EPUB, HTML, and recognized document and bibliographic formats. Embedded note assets and opaque archives retain their managed representation. New libraries start with renaming on. A library upgraded with existing PDFs starts with renaming off until you enable it.

With renaming on, primary source documents use the author, year and title when available. A missing year uses the `Undated/` directory. Supplements and secondary files retain their original basenames. Portable filenames and attachment-key suffixes protect against incompatible characters and collisions. Turning renaming off keeps existing placements and uses the original basename for newly saved PDFs. Imports use the choice recorded for the job through completion and retries.

A multi-file PDF has one attachment key. The editable PDF follows the naming rule above. Its editable companions live under `files/companions/<attachment-directory>/`, normally with their original relative paths. SQLite records which files belong together and their names inside the attachment. You can edit the PDF or a registered companion in place. Keep the containing directories and filenames in place so ZotPub can find them. ZotPub reports a missing member. Additional files placed in a companion directory are included in backups of that directory, but only registered companions are included in attachment downloads, exports and sync. Where the host cannot distinguish two companion names by case, ZotPub can store them at distinct paths and preserve their original names on export.

Complete-attachment downloads and file uploads assemble a temporary ZIP from those working files. Desktop export writes the files into the attachment’s Desktop storage folder. Back up the whole data directory, including SQLite and `files/companions/`. The first start after upgrading verifies and extracts companions from previously retained PDF archives. If an editable PDF already exists, its bytes take precedence. ZotPub removes the old archive after the new files and database records are durable. An archive that fails verification is kept for recovery and the service logs the affected attachment. Allow temporary space for the extracted files during upgrade. Startup also checks for interrupted transfers. If the service cannot verify ownership of a staged file or directory, it logs the path and preserves it for inspection. Other attachments can still sync.

Only the NAS-managed copy is organized. Reader links and annotations keep their attachment keys. If the server reports that a PDF could not be placed, check NAS permissions and free space. A restart retries pending placements. The data directory needs a filesystem with SQLite locking and same-filesystem hard-link support.

To merge sources, select two or more records of the same item type and click the **Merge Source Records** icon in the toolbar. On touch devices, it appears in the bottom toolbar in selection mode. The top selected record is the default keeper. Choose the values to keep, then select **Merge records**.

When you merge source records, the NAS compares the attached files by content. Identical managed files become one attachment, preferring the copy on the record you keep. Its notes, tags, and annotations include those from the other copies. Different files are kept even when their names match. With **Rename Source Files** on, the merge organizes the surviving files under the merged year. The primary file of each media type uses the merged citation, and supplements and secondary files use their original names. A filename collision receives an attachment-key suffix. Files referenced only by a URL or an external path stay as separate attachment records.

### Strict duplicate merging

Select **Duplicates** in My Library to filter the usual item list. The filter includes active source records of the same type with a shared DOI, a matching whole-book ISBN, or the same normalized title, a shared author (surname and first initial, or the same organization), and publication years at most one year apart. Conflicting identifiers and differing book editions or volumes exclude a pair. Select rows and use the existing **Merge Source Records** action. A manual merge from this list retains both attachments when equal files have conflicting metadata.

**Settings → Automatically Merge Duplicates** starts off. When enabled, the server checks the current library and later changes, including imports, after a quiet interval. Exactly two active, top-level sources of the same type must share an item-level DOI or, for whole books, a checksum-valid edition ISBN. Equivalent ISBN-10 and ISBN-13 forms match. The ISBN on a chapter or conference paper cannot identify that source. Titles, ordered creators and roles, and publication years must agree. Missing optional fields can be filled. Conflicting populated citation fields, ambiguous identifiers, and conflicting metadata on identical attachments require manual review.

The server rechecks record versions, identifier ownership, attachment metadata and the setting before committing each automatic merge. The first source key in sort order survives. Mounted Desktop imports hold a transfer lock until their files are published. A pending PDF replacement delays consolidation of that file. The automatic worker retries temporary transfer and file errors with backoff. Switching the setting off stops further automatic merges. Restoring a retired source from Trash cannot undo attachment consolidation or citation-link updates.

## Import from the Web Library

In Zotero Desktop, open **Settings → Advanced → Show Data Directory** to identify the source folder. Quit Zotero before selecting it. In the native Web Library, the **Import entire Zotero library…** button is the building-and-arrow icon beside Settings. On narrow screens, open the navigation menu and select **Import Library…**.

1. Choose the folder containing `zotero.sqlite`. The browser sends a file inventory and a read-only copy of the database to the NAS. Review the counts for notes, documents, embedded note images, and annotations.
2. If any documents are missing, select **Import available items** to import the library now, or **Locate files…** to supply them first. For a linked document, select its local folder or the exact file if prompted. For a WebDAV-only attachment, select the original Zotero archive named `<attachment-key>.zip`. The keyed archive and original filename identify the document. You can also download stored attachments in Zotero Desktop before starting.
3. With all files available, select **Import library**. Transfers can be paused and resumed. After a page reload, select the same source folder again if requested. Once the NAS begins the database import, it can finish while the dialog is closed.
4. Review the verification counts and use **Download report** for the CSV with per-record results and file hashes. A partial import retains attachment records and lists each missing filename and parent reference. Reimport the same library when you have the files to fill in those records. Repeated imports preserve NAS edits and deletions; the report lists those separately. Group libraries require a separate destination and block this personal-library import.

**Deduplicate Imports** is a library-wide setting, enabled by default. A matching Zotero key, a previously matched or merged reference, or a unique normalized DOI of the same item type identifies a shared record. The importer keeps its populated citation fields and adds new notes, missing citation fields, creators, tags, and collections. Previously imported notes keep their local edits. If several existing references share a DOI, the incoming record and its children are skipped and reported until a unique match can be made. The import review shows a duplicate count and the downloaded report identifies each match. For records imported before metadata receipts existed, the first reimport establishes a baseline and preserves local removals. Turning the setting off allows distinct keys with the same DOI to import separately; known Zotero keys and prior matches still retain their identities. A scan uses the same setting through transfer and retries.

The service stages jobs in `directory-imports/` under the library data directory, with space also needed for preparing and storing the imported documents. Completed jobs release their staged source files. The default inventory limit per job is 32 GiB and 100,000 file entries. Change `DIRECTORY_IMPORT_MAX_GIB` or `DIRECTORY_IMPORT_MAX_ENTRIES` in `.env` and recreate the service to raise these limits. The database limit is 8 GiB, and an individual attachment or replacement archive can be up to 1 GiB. Linked URLs are preserved as metadata; multi-file webpage snapshots are stored as ZIPs.

## Export to Zotero Desktop

In the Web Library, click **Export for Zotero Desktop…** beside the import icon and Settings. On mobile, open the navigation menu. Select **Download ZIP** and extract **Zotero Desktop.zip**. The extracted `Zotero/` directory contains a native `zotero.sqlite` and stored documents under `storage/<attachment-key>/`.

To open the copy, use a fresh Zotero Desktop profile or back up your current data directory first. In **Settings → Advanced → Files and Folders**, choose the extracted `Zotero/` folder as the data directory and restart Zotero. This opens a separate personal library. To add items to an existing library, open the copy separately first.

The CLI can export directly from the library volume. Mount an existing output directory writable by the container user.

```sh
docker compose run --rm --no-deps -v /absolute/nas/exports:/exports \
  library python3 scripts/export_zotero.py --data /data --output /exports/Zotero
```

Use `--zip --output /path/to/new-library.zip` for an archive. The exporter copies managed primary and companion files into a private workspace, then takes the SQLite writer lock to verify the captured file revisions, read the records and reserve Desktop keys. An in-place edit during capture can require a retry. The NAS keeps those key reservations across exports so replacement history still identifies a deleted record. Editing can resume while the archive is built. Allow space in the NAS data directory for the private file copies and at the destination for the complete export. A browser download also stages its output on the NAS. The server holds up to two prepared archives. Unclaimed downloads expire after 15 minutes or are removed at shutdown. CLI ZIP publication requires hard-link support or an atomic no-replace rename on the destination.

The copy includes the current records, item and collection keys, membership, notes, annotations, managed documents, embedded note images, linked URLs and trash state. The exporter assigns stable Desktop keys to custom NAS keys that Desktop cannot use. Recognized HTML snapshots are restored together with their assets. An unmarked legacy ZIP is preserved as received. Snapshots that exceed the expansion limit, contain nonportable filenames, or have nested pages whose links depend on the original layout are also kept as original ZIP attachments. When an archive is kept for one of these reasons, attachment bytes are missing, or an external file needs locating, the export includes `export-report.txt`. Each line identifies the affected attachment, reason and filename. Zotero can still open the library and its available files.

For patents, cases, and statutes, the importer remembers the original type-specific dates. Editing one date on the NAS preserves the full text you enter. For older, edited records without this history, export preserves the current NAS text. Reimporting the original Desktop source supplies the missing date history while keeping NAS edits.

The bundled empty database comes from a fresh Zotero Desktop 10.0.9 profile. The exporter creates a new local library identity for each copy. Desktop initializes its own search indexes. To regenerate the catalog from an empty, closed Desktop profile, run `python3 scripts/make_desktop_template.py /path/to/empty/zotero.sqlite scripts/desktop-template.sqlite.gz`. The generator copies the schema, field catalogs, and release version settings. The upstream schema license accompanies the template.

## Upstream maintenance and checks

| Component | Where the pin lives | How to verify an update |
|---|---|---|
| Zotero Web Library, reader and note editor | `native-ui/build.sh` pins Web Library, whose submodules pin its reader and editor. The same script pins the CSL style catalog. | Build the image, then browse, edit, and open a PDF in the web UI. The build applies the network/asset patch and the two UI mount patches. Import and filename components live in `native-ui/features/`. |
| Citation-file import | `translation/Dockerfile` pins the upstream Zotero translation server, including its translator and schema submodules. | Build the service, import a citation file in Chrome, and verify the resulting items and collection. |
| Chrome Connector and translators | `connector/Dockerfile` pins each repository. | Build and pair an unpacked extension, capture a citation and PDF, then verify collection assignment. |
| Zotero Desktop compatibility | `scripts/test-desktop-compat.py` pins the release schema and its checksum. | Run that script and the importer tests on a closed copy before migrating an existing library. |
| Source-record merge | `native-ui/item-merge.patch` mounts the merge dialog on the same Web Library revision. | Merge two sources with identical PDFs and open their highlights on the surviving attachment. |

```sh
node --test server/*.test.ts native-ui/tests/*.test.mjs connector/tests/*.test.mjs
python3 -m unittest discover -s scripts -p 'test_*.py'
python3 scripts/test-desktop-compat.py
```

The release gate exercises native Web API reads and writes, a bundled PDF folder import, its primary and individual companion files on a host bind mount, and export after local edits to both. To run the same Web API cases against a disposable local upstream Data Server, set `WEB_API_LIBRARY_URL` to its personal-library URL and supply its test `ZOTERO_API_KEY` to `node .github/scripts/verify-web-api.mjs`. The script creates and deletes fixture records. The opt-in packaged Connector browser check is documented in `.github/scripts/verify-connector-browser.cjs`.

To exercise merges at scale, run `node .github/scripts/verify-bulk-merge.mjs 1000`. An optional second argument selects a closed copy of a NAS library database as the starting point. The check creates a disposable working copy and verifies merge decisions, retry behavior, child keys and file hashes after restart.

Set `TRANSLATION_SERVER_URL` when running the Node tests to include RIS, BibTeX, and Refer imports against a running translation server.

For a Web Library update, change its revision in `native-ui/build.sh`, then rebuild. Git checks all patches against that revision before the feature modules are copied. If the pinned Zotero schema also changes, refresh the local metadata template using `python3 scripts/update-web-schema.py /path/to/web-library/modules/zotero-schema` and review the resulting diff. To update the Connector, change its pin in `connector/Dockerfile` and rebuild it separately.

Use Node 24 for the TypeScript tests. `GET /health` checks service and database availability. `docker compose logs library` shows startup and server errors. Use `docker compose down` to stop the service. The library volume persists across container recreation.

This release supports a personal local library. The NAS implements the Web API operations used for library browsing, editing, collections, tags, notes, PDF annotations, local bibliographies, and managed attachments. Some commands exposed by the upstream frontend require other Zotero services, including identifier translation, advanced export formats, and cloud sharing. The optional zotero.org worker syncs the personal library. Desktop word-processor integration remains outside this release.
