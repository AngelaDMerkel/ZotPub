# Running the library

The NAS runs Zotero's native Web Library and a single-user TypeScript service. The service owns a SQLite database and attachment files on a bind mount. Chrome saves directly to that service. No Zotero account or desktop process is required. The initial image and extension builds download pinned upstream sources. Library operations use the NAS and the sites you choose to capture.

## Start on the NAS

From the checkout, run these commands as the user who should own the library. The host needs Docker Compose and Python 3.

```sh
python3 scripts/setup.py
docker compose up -d --build
docker compose ps
```

Open `http://127.0.0.1:8080/library` on the Docker host. The browser prompts for username `library` and the password stored in `secrets/library-token`. Setup preserves existing credentials and data when rerun. It records your UID and GID in `.env`; the container runs as that numeric user. The `data/` directory holds the database and managed attachment bytes. Use `LIBRARY_DATA` in `.env` for a different NAS-local directory. It must be writable by that UID/GID. SQLite needs local filesystem locking. Use a closed snapshot when moving or backing up the entire data directory, or stop the service while making the copy.

Expose the loopback service through Tailscale Serve. With Tailscale on the NAS, a typical command is:

```sh
tailscale serve --bg http://127.0.0.1:8080
```

Set `APP_ORIGIN` in `.env` to the complete HTTPS origin printed by Tailscale, e.g. `https://research.example-tailnet.ts.net`. Run `docker compose up -d` to apply it. Open that HTTPS URL from an authorized tailnet device. If the NAS already has a Serve configuration at the root of that hostname, select a dedicated hostname or HTTPS port for this service. The app expects to run at the root of its origin.

## Pair Chrome

Use the [Connector build and pairing instructions](connector/README.md). Pair it with the same NAS HTTPS origin and library token. One NAS installation serves multiple browsers. In the library, make a collection, capture a paper with the Chrome toolbar, select the collection, and open the attachment through the native reader. The web toolbar also accepts local PDF uploads up to 128 MiB per file. Use the separate library credential file when moving the installation or pairing another device. The unpaired extension build contains no credential.

## PDF filenames on the bind mount

**Settings → Rename Source Files** controls the physical filenames under the NAS data directory. Turning it on organizes existing managed PDFs and future PDF saves from web uploads, the Chrome Connector, and imports. For example, a paper can be stored as `files/2024/Chen - 2024 - Mapping the urban forest.pdf`. Turning it off keeps existing paths and uses the original basename for newly saved PDFs. New libraries start with renaming on. When upgrading a library that already contains PDFs, its first setting is off until you enable it.

Web Library imports automatically follow the library-wide filename setting. Files are grouped by year in either mode, with `Undated/` for a missing year. The primary PDF uses author, year and title when available. Supplements and secondary PDFs retain their own names. When a Connector capture has no PDF filename in its download URL, its attachment title supplies the original-name fallback. Duplicate names receive an attachment-key suffix. The app sanitizes characters that are unsuitable for NAS/SMB paths.

Only the NAS-managed copy is organized. Reader links and annotations keep their attachment keys. If the server reports that a PDF could not be placed, check NAS permissions and free space. A restart retries pending placements. The data directory needs a filesystem with SQLite locking and same-filesystem hard-link support.

To merge sources, select two or more records of the same item type and choose **More → Merge Source Records…**. The top selected record is the default keeper. Choose the values to keep, then select **Merge records**.

When you merge source records, the NAS compares the attached files by content. Identical managed files become one attachment, preferring the copy on the record you keep. Its notes, tags, and annotations include those from the other copies. Different files are kept even when their names match. With **Rename Source Files** on, the merge organizes the surviving files under the merged year. The primary file of each media type uses the merged citation, and supplements and secondary files use their original names. A filename collision receives an attachment-key suffix. Files referenced only by a URL or an external path stay as separate attachment records.

## Import from the Web Library

In Zotero Desktop, open **Settings → Advanced → Show Data Directory** to identify the source folder. Quit Zotero before selecting it. In the native Web Library, the **Import entire Zotero library…** button is the building-and-arrow icon beside Settings. On narrow screens, open the navigation menu and select **Import Library…**.

1. Choose the folder containing `zotero.sqlite`. The browser sends a file inventory and a read-only copy of the database to the NAS. Review the counts for notes, documents, embedded note images, and annotations.
2. If any documents are missing, select **Import available items** to import the library now, or **Locate files…** to supply them first. For a linked document, select its local folder or the exact file if prompted. For a WebDAV-only attachment, select the original Zotero archive named `<attachment-key>.zip`. The keyed archive and original filename identify the document. You can also download stored attachments in Zotero Desktop before starting.
3. With all files available, select **Import library**. Transfers can be paused and resumed. After a page reload, select the same source folder again if requested. Once the NAS begins the database import, it can finish while the dialog is closed.
4. Review the verification counts and use **Download report** for the CSV with per-record results and file hashes. A partial import retains attachment records and lists each missing filename and parent reference. Reimport the same library when you have the files to fill in those records. Repeated imports preserve NAS edits and deletions; the report lists those separately. Group libraries require a separate destination and block this personal-library import.

**Deduplicate Imports** is a library-wide setting, enabled by default. A matching Zotero key, a previously matched or merged reference, or a unique normalized DOI of the same item type identifies a shared record. The importer keeps its populated citation fields and adds new notes, missing citation fields, creators, tags, and collections. Previously imported notes keep their local edits. If several existing references share a DOI, the incoming record and its children are skipped and reported until a unique match can be made. The import review shows a duplicate count and the downloaded report identifies each match. For records imported before metadata receipts existed, the first reimport establishes a baseline and preserves local removals. Turning the setting off allows distinct keys with the same DOI to import separately; known Zotero keys and prior matches still retain their identities. A scan uses the same setting through transfer and retries.

The service stages jobs under the library's `directory-imports/` bind mount, with space also needed for preparing and storing the imported documents. Completed jobs release their staged source files. The default inventory limit per job is 32 GiB and 100,000 file entries. Change `DIRECTORY_IMPORT_MAX_GIB` or `DIRECTORY_IMPORT_MAX_ENTRIES` in `.env` and recreate the service to raise these limits. The database limit is 8 GiB, and an individual attachment or replacement archive can be up to 1 GiB. Linked URLs are preserved as metadata; multi-file webpage snapshots are stored as ZIPs.

## Import from a NAS-mounted copy

Quit Zotero and copy the complete personal data directory to a NAS-local import directory. Mount this copy read-only. Start the service once to initialize `data/library.sqlite`. The importer preserves original keys and copies available stored files into managed storage.

```sh
docker compose run --rm --no-deps \
  -v /absolute/nas/import-copy:/import:ro \
  -v /absolute/nas/webdav/zotero:/webdav:ro \
  library python3 scripts/import_zotero.py --source /import --data /data --webdav-dir /webdav
```

Omit the WebDAV mount and `--webdav-dir` when all files are in Zotero's `storage/`. For an HTTPS WebDAV service, use `--webdav-url https://host/dav/zotero/`; this must be the directory containing Zotero's keyed ZIP files. Pass `-e WEBDAV_USERNAME -e WEBDAV_PASSWORD` to Compose if authentication is required. A rerun can fill missing attachments while preserving NAS edits. Review the import counts and any skipped keys. Group libraries and linked files outside the source directory need separate handling. The importer reads WebDAV archives. Ongoing changes live on the NAS. Mounted imports inherit **Deduplicate Imports**. The existing `--duplicates skip` and `--duplicates fill-missing` flags are explicit overrides for the older metadata policies.

## Upstream maintenance and checks

| Component | Where the pin lives | How to verify an update |
|---|---|---|
| Zotero Web Library, reader and note editor | `native-ui/build.sh` pins Web Library, whose submodules pin its reader and editor. The same script pins the CSL style catalog. | Build the image, then browse, edit, and open a PDF in the web UI. The build applies the network/asset patch and the two UI mount patches. Import and filename components live in `native-ui/features/`. |
| Chrome Connector and translators | `connector/Dockerfile` pins each repository. | Build and pair an unpacked extension, capture a citation and PDF, then verify collection assignment. |
| Zotero Desktop compatibility | `scripts/test-desktop-compat.py` pins the release schema and its checksum. | Run that script and the importer tests on a closed copy before migrating an existing library. |
| Source-record merge | `native-ui/item-merge.patch` mounts the merge dialog on the same Web Library revision. | Merge two sources with identical PDFs and open their highlights on the surviving attachment. |

```sh
node --test server/*.test.ts native-ui/tests/*.test.mjs
python3 -m unittest discover -s scripts -p 'test_*.py'
python3 scripts/test-desktop-compat.py
```

For a Web Library update, change its revision in `native-ui/build.sh`, then rebuild. Git checks all patches against that revision before the feature modules are copied. If the pinned Zotero schema also changes, refresh the local metadata template using `python3 scripts/update-web-schema.py /path/to/web-library/modules/zotero-schema` and review the resulting diff. To update the Connector, change its pin in `connector/Dockerfile` and rebuild it separately.

Use Node 24 for the TypeScript tests. `GET /health` checks service and database availability. `docker compose logs library` shows startup and server errors. Use `docker compose down` to stop the service. The bind mounts persist across container recreation.

This release supports a personal local library. The NAS implements the Web API operations used for library browsing, editing, collections, tags, notes, PDF annotations, local bibliographies, and managed attachments. Some commands exposed by the upstream frontend require other Zotero services, including identifier translation, advanced export formats, and cloud sharing. Desktop word-processor integration and synchronization with zotero.org are outside this release.
