# Running the library

The NAS runs Zotero's native Web Library and a single-user TypeScript service. A private Zotero translation service imports citation text and exports selected Web Library records. The library service owns a SQLite database and attachment files on the configured NAS bind mount. Chrome saves directly to that service. No Zotero account or desktop process is required. Optional account sync connects the NAS to zotero.org.

## Architecture

```mermaid
flowchart TB
    Connector["Chrome Connector"] -->|Captured records and files| API
    Desktop["Zotero Desktop data folder"] <-->|Folder import and ZIP export| Web["Web Library in the browser"]
    Web <-->|Web API v3 and import jobs| API["ZotPub library service · TypeScript"]
    API <-->|Citation text and translated items| Translator["Private Zotero translation service"]
    API <-->|Staged import, export and file jobs| Worker["Python workers in the library container"]
    subgraph NAS["NAS bind mount · LIBRARY_DATA"]
        Catalog[("SQLite catalog per library")]
        Files["Managed primary files and companions"]
    end
    API <--> Catalog
    API <--> Files
    Worker <--> Catalog
    Worker <--> Files
    API <-->|Optional record and file sync| Cloud["zotero.org"]
```

The Connector captures sources and the Web Library handles review and editing. The library service assigns keys, checks versions and coordinates transfers. The Desktop worker uses the same SQLite write operations during folder import. The private translator returns records for imported citations and formatted downloads for selected-item exports. Only the library service is published by Compose.

My Library owns `library.sqlite` and `files/` at the mount root. Each imported group owns the corresponding paths under `groups/<groupID>/`. Each catalog records parentage, memberships, file locations and its own cloud sync checkpoint. The files on the mount are editable working copies. ZotPub assembles transfer archives as needed.

## Start on the NAS

For a packaged install, download `compose.yaml` and the matching `zotero-connector.zip` from the same [GitHub release](https://github.com/AngelaDMerkel/ZotPub/releases). For a source install, use the repository’s `compose.yaml` and follow [Build the services from source](#build-the-services-from-source).

**Choose an encrypted connection before signing in.** For access from another device, use an [HTTPS reverse proxy or Tailscale Serve](#remote-access-over-https) on the NAS. The library listens on the Docker host’s loopback address by default. Set `APP_ORIGIN` to the address you open in the browser. For local testing on the host, omit it and use `http://127.0.0.1:51234`.

**Upgrading from a release that listened on all interfaces?** If your proxy runs on another machine or in a separate container, configure `LIBRARY_BIND_ADDRESS` with a specific NAS interface reachable by that proxy and restrict access to the proxy. A host-only listener cannot accept direct LAN connections. Keep the backend connection on a trusted private network or encrypted tunnel.

Create a `.env` file beside `compose.yaml`. Replace the example address and data directory, then paste the output of `openssl rand -hex 32` after `LIBRARY_TOKEN=`.

```dotenv
LIBRARY_DATA=/absolute/path/to/your/library
LIBRARY_TOKEN=
APP_ORIGIN=https://research.example.net
```

Each published release uses library and translation images tested on Linux AMD64 and ARM64. Each release’s Compose download pins a multi-platform digest for each service, so Docker selects the matching image for your NAS. To upgrade, stop the library and back up the entire data directory, or take a consistent filesystem snapshot. Replace the Compose file with the new release’s copy and reapply any custom host port before running `docker compose pull` and `docker compose up -d`. Keep the previous Compose file with its matching backup for recovery.

Set `LIBRARY_DATA` to the existing directory on your NAS containing `library.sqlite` and `files/`. Compose refuses to create an absent host directory. ZotPub checks the catalog before opening it. The directory must support SQLite locking and hard links, and be writable by the configured container user. Stop the library or take a consistent filesystem snapshot to back up this directory.

For a new installation, create the intended directory using your NAS file manager and place an empty file named `.zotpub-new-library` in it. ZotPub consumes the file on the first start. Selecting a different empty directory later produces a startup error. Existing ZotPub libraries are recognized from their catalog.

The library publishes host port `51234` by default. To choose another port, edit `51234` in the library service’s `ports` entry in `compose.yaml`. The final `8080` is the port inside the container. To let Docker assign a host port, use `0` and run `docker compose port library 8080` after startup to find it.

Start the services with `docker compose up -d`. Open your configured address and sign in as `library` with the token. Use the same address when pairing Chrome. Avoid sending the token over plain HTTP outside a private encrypted tunnel or loopback.

### Build the services from source

From the repository root, build both service images for your Docker host.

```sh
docker build -t zotpub-library:local .
docker build -t zotpub-translation:local ./translation
```

The repository’s Compose file defaults to the published `latest` images. To use the images you just built, add these two lines to your `.env` before starting Compose. Build the Chrome extension from the same checkout using the [Connector build instructions](connector/README.md#build-from-source).

```dotenv
LIBRARY_IMAGE=zotpub-library:local
TRANSLATION_IMAGE=zotpub-translation:local
```

### Compose settings

| Option | Default | Purpose |
| --- | --- | --- |
| `LIBRARY_USERNAME`, `LIBRARY_PASSWORD` | `library`, value of `LIBRARY_TOKEN` | Override either browser login setting. The Connector uses the token. |
| `LIBRARY_USER` | `1000:1000` | Set the numeric user and group IDs that can write to the NAS directory, for example `1026:100`. |
| `LIBRARY_BIND_ADDRESS` | `127.0.0.1` | Set the host interface on which Docker publishes the library port. Keep the default for a same-host proxy. |
| `APP_ORIGIN` | Empty | Set the base address users open, including scheme and port. |
| `ZOTERO_API_KEY` | Read from `/run/secrets/zotero-api-key` if mounted | Supply a dedicated key for [account sync](#sync-with-zoteroorg). |
| `ZOTERO_SYNC_ATTACHMENT_FILES` | Automatic | File transfers follow the key’s permissions. An explicit `false` keeps metadata-only sync. |
| `DIRECTORY_IMPORT_MAX_GIB`, `DIRECTORY_IMPORT_MAX_ENTRIES` | `32`, `100000` | Set the size in GiB and file count allowed per Desktop import. |

## Check SQLite locking before deployment

The server tests the intended directory using a temporary database before opening a catalog or consuming the new-library marker. A Python worker must see committed rows, respect the Node writer lock, and leave the open journal intact. Both processes must see each other’s writes after commit and reopen. You can test a directory independently with `docker compose run --rm --no-deps library node server/sqlite-storage.ts`. The check never opens the catalog. Exit 78 means the filesystem failed the locking or readback check.

If the check fails, keep writes stopped. Back up the whole library, including any SQLite sidecars. Verify the backup before moving it. Do not discard journal files to make the check pass. On a NAS, choose a local Linux path that passes. A host share on Docker Desktop may fail even when the underlying host disk works normally.

### Docker Desktop volume option

The optional `compose.volume.yaml` override keeps the complete library together inside a Docker-managed Linux volume. The normal NAS configuration still uses a bind mount. With the override, the original host directory is a rollback copy. New files are accessible through the Web Library, export and the Docker volume. They no longer appear in the original host directory.

For an existing **stopped** library, set `LIBRARY_DATA` to its absolute path and `ZOTPUB_RELEASE_IMAGE` to the matching library image in your shell. Choose a new volume name, keep the original intact, and use the same numeric UID and GID for migration and service startup. This example uses the image default of 1000:1000.

```sh
docker volume create zotpub-verified
docker run --rm --network none --user 1000:1000 \
  --mount type=bind,source="$LIBRARY_DATA",target=/previous,readonly \
  --mount type=volume,source=zotpub-verified,target=/data \
  "$ZOTPUB_RELEASE_IMAGE" python3 scripts/migrate_library_data.py /previous /data/library
```

The migration verifies inventory, file hashes, catalog integrity and counts before publishing the copy. For a new empty installation only, initialize a fresh volume instead with `docker run --rm -v zotpub-verified:/data "$ZOTPUB_RELEASE_IMAGE" sh -ec 'mkdir /data/library && touch /data/library/.zotpub-new-library'`.

Place both Compose files together. Keep `LIBRARY_DATA` set for base configuration parsing. Set `LIBRARY_VOLUME=zotpub-verified` and `LIBRARY_USER=1000:1000` in `.env`. Set `COMPOSE_FILE=compose.yaml:compose.volume.yaml` in the same file on macOS. Use a Compose version supporting `!override`. Check `docker compose config --volumes` and run `docker compose run --rm --no-deps library node server/sqlite-storage.ts` before starting. Verify attachments, notes and groups on the copy. Back up the volume’s entire `library/` directory from now on. Keep the override in place on upgrade.

## Back up a bind-mounted library

Stop the library and pause edits through the NAS file manager before copying. With a Compose file and library image from this release, run the read-only preflight against the same data directory.

```sh
docker compose stop library
docker compose run --rm --no-deps library python3 scripts/migrate_library_data.py --check-backup /data
```

The check lists missing registered primary files and companions by attachment key and path, including group libraries. Restore them before migration or a complete backup. If you need to preserve the surviving files immediately, run the same check with `--check-backup --allow-missing` and label the resulting backup as incomplete. That option still checks for unfinished operations and cannot authorize a migration.

A pending rename, cleanup or staged transfer can still depend on the original filesystem identity. If the check reports one, resolve it on the original mount and rerun the check after stopping the service. After it passes, copy the **entire** data directory, including group directories and SQLite sidecar files, and keep the matching Compose file. Restart the service after the copy finishes. To test a restore, start a separate Compose project on the restored directory with cloud credentials omitted, then open a reference, its children and an attachment.

## Moving an existing named volume to a bind mount

Keep the old Compose file. Stop its library service before copying. Identify the old data volume using the NAS container manager or `docker inspect` on the stopped library container. Choose an existing host parent directory and a **new** destination name within it. The example uses a parent of `/volume1/research` and a new folder named `zotpub`.

Run the migration with the new library image from the release Compose file. Set `ZOTPUB_RELEASE_IMAGE` to the library image and digest from the new release Compose file. Substitute the old volume name, host parent and your library UID/GID. Setting the source volume read-only keeps it available for rollback.

```sh
docker run --rm --user 1000:1000 \
  --mount type=volume,source=zotero-nas_library-data,target=/previous,readonly \
  --mount type=bind,source=/volume1/research,target=/destination \
  "$ZOTPUB_RELEASE_IMAGE" python3 scripts/migrate_library_data.py /previous /destination/zotpub
```

The migration checks for unfinished transfers in My Library and each registered group before copying. Finish pending uploads and sync transfers on the original mount first. It can carry over verified rename and cleanup operations by rebasing their file identities on the copy. It preserves hard links and checks file hashes, record counts and group catalogs before publishing the destination. Set `LIBRARY_DATA=/volume1/research/zotpub` in the release environment and start the new Compose file. Keep the old volume until you have opened the library and checked your files.

## Upgrading a bind-mounted library

Before starting the new Compose file, set `LIBRARY_DATA=./data` in your existing `.env` (or keep your custom data path). Compose continues to use `LIBRARY_UID` and `LIBRARY_GID` unless you set `LIBRARY_USER`. For example, you can replace `LIBRARY_UID=1026` and `LIBRARY_GID=100` with `LIBRARY_USER=1026:100`. Copy the token from `secrets/library-token` or your custom token file into `LIBRARY_TOKEN` in `.env` so paired browsers can reconnect.

If your `.env` sets `LIBRARY_PORT`, move its value into `compose.yaml` by replacing `51234` in the library service’s `ports` entry. You can then remove `LIBRARY_PORT` from `.env`. To retain the old host-only endpoint at `127.0.0.1:8080`, set `LIBRARY_BIND_ADDRESS=127.0.0.1` in `.env` and use `8080` as the host port.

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

Use the [Connector build and pairing instructions](connector/README.md). Pair it with the same base address and your library token. One NAS installation serves multiple browsers. In the library, make a collection, capture a paper with the Chrome toolbar, select the collection, and open the attachment through the native reader. The Web Library’s attachment action accepts ordinary local files up to 128 MiB per upload, including Office documents, HTML, media, archives and files without a recognized extension. Use the same token from `.env` when moving the installation or pairing another device. The unpaired extension build contains no credential.

For a standalone attachment, **Create Parent Item** can look up bibliographic metadata from a DOI, ISBN, PubMed ID, arXiv ID, or ADS bibcode. The Web Library saves the parent in the current library and keeps the attachment key. **Manual Entry** is also available. The translator uses its outbound Compose network to contact public metadata providers with the identifier. The Compose service publishes no translator port. Personal lookups work without a Zotero account or sync API key.

Select one or more standalone attachments and choose the document-plus icon, **Create Parent from Metadata**, in the items toolbar or touch selection bar. When the attachments identify different works, choose the work this parent describes. Its title and identifiers stay together. Other works can supply additional field values when explicitly selected. Review the item type and choose among competing values. **Create parent** files one reference in the selected attachments’ collections and places all selected attachments beneath it. Their keys, notes and annotations stay with them.

Open **Metadata Review** beside **Duplicates** to see completed suggestions. Each open library checks stored PDFs, HTML snapshots and known bibliographic identifiers in the background. The first scan can take time. Rows appear as results become available. Pending lookups, unchanged results, and attachments with only a filename or title stay out of the list.

Select a standalone attachment and choose **Create Parent from Metadata**, or choose **Find Missing Citation Fields** on a reference. Only your confirmation creates a parent or changes citation fields, including after an upgrade from a version with automatic metadata updates enabled. The review opens stored results. If the record or its files change, ZotPub rechecks the suggestions. After saving, the item leaves the list unless more changes are available.

ZotPub reads documents locally. After the first scan, edits queue checks for the affected items. Moving an attachment rechecks both its previous and current parent. A periodic scan also detects changes made directly on disk. Results survive restarts. When a successful local read produces no suggestions and requires no identifier lookup, ZotPub waits for a change to the file, record or parser before parsing it again. Unreadable files remain eligible for retry.

The private translator can send identifiers to public providers. ZotPub normally refreshes these lookups after a day. If a provider is temporarily unavailable, sources in the same batch share the failed request. ZotPub schedules another attempt after one minute, with backoff up to an hour. A previous suggestion for the same unchanged source remains available for at most 48 hours from verification, subject to current access. A definitive no-match removes it. The authenticated `GET /api/metadata-review/status` endpoint reports counts and retry timing for the library.

For an existing reference, **Find Missing Citation Fields** opens the citation comparison from the items toolbar or touch selection bar. It can use a stored PDF, a saved HTML snapshot, an identifier, a publisher URL, or a substantial scholarly title with authors. Choose a source when several are available. A suggested correction to a populated field starts with the current value selected. Choose the replacement and use **Save selected fields** to apply it.

Both manual reviews try DOIs before other identifiers. ZotPub checks the reference’s DOI field and labelled Extra entry, PDF metadata, article imprints and links on the first five pages, and recognized article URLs. A verified DOI supplies the preferred suggestions. Other supported identifiers and publisher pages remain fallbacks.

**Manual title search.** For a fresh lookup, use **Create Parent from Metadata** or **Find Missing Citation Fields** from the ordinary library or a collection outside Metadata Review. When no DOI resolves and there is no authoritative saved or embedded DOI, the private translator can send the paper title to Crossref. The NAS compares author names, title, and available year and type locally. Only one distinct match qualifies, and ZotPub looks up that DOI again before proposing fields. An inconclusive search leaves the local evidence available. Background metadata preparation never sends titles for discovery or visits publisher pages. Update both the library and translation images to enable this workflow.

The translator needs outbound DNS and HTTPS for identifier lookup. The supplied Compose file connects it to `lookup-egress`. When upgrading an older installation that only has the internal `import-service` network, apply the current Compose configuration with `docker compose up -d --no-deps translation`.

For citation-file imports, the library contacts the bundled translator at `http://translation:1969` on the private Compose network. The library sends the citation text to its `/import` endpoint and stores the translated records in the collection selected when the import started. The translation image preserves HTTP(S) attachment links from upstream translators as linked URLs.

## Sync with zotero.org

The library container connects to Zotero over outbound HTTPS. To sync My Library, use a dedicated key with personal library, notes and write access. Grant file access if you intend to transfer stored files. The server verifies the account and permissions and binds the first confirmed sync to the returned Zotero user ID. You can rotate the key for the same account. A key for another account pauses sync. [Zotero account keys](https://www.zotero.org/settings/keys) · [Zotero sync protocol](https://www.zotero.org/support/dev/web_api/v3/syncing)

Mount the key read-only at `/run/secrets/zotero-api-key` inside the library container, or set `ZOTERO_API_KEY` in `.env`. A nonempty `ZOTERO_API_KEY` takes precedence. If you mount the secret elsewhere, set `ZOTERO_API_KEY_FILE` to that path inside the container. Only the availability flag is sent to the browser. With no key configured, Settings, the toolbar, and the narrow menu omit sync.

Enable **Sync with zotero.org** in the Web Library and review the account and transfer counts. Uploads include new records that preserve conflicting edits and potential duplicates that will sync separately. Records held for review remain pending. When confirming My Library will start sync for eligible imported groups, the dialog names them separately. The displayed transfer counts cover the selected library only. The NAS then syncs in the background. The sync action also starts an immediate check.

Stored attachments transfer automatically when the key grants file access. A previously configured `ZOTERO_SYNC_ATTACHMENT_FILES=false` retains that installation’s metadata-only policy. A key with metadata access alone can sync personal records. Each file transfer supports up to 1 GiB. [Zotero Storage protocol](https://www.zotero.org/support/dev/web_api/v3/file_upload)

### Groups

Folder import matches each Desktop group’s permanent Zotero ID against the configured key’s current memberships. It checks the account, the group-specific or all-groups key grant, the account’s role in the group, and the group’s separate policies for editing records and files. A group requires full effective read and write permission for both records and files. Unmatched, partially authorized, or unverifiable groups appear as excluded in the import report. A later permission grant requires a new scan to include that group. Personal import proceeds independently.

A key may have full access to a group without write access to My Library. In that case, select the imported group, enable sync in its existing settings, and confirm that group’s first comparison. This pairs the group independently. If access later becomes incomplete, its transfers pause and its local catalog and files are preserved.

Each accepted group gets its own `groups/<groupID>/library.sqlite` and `groups/<groupID>/files/` under the host bind mount. Its records, attachment keys, merge history and cloud checkpoints are isolated from My Library and other groups. A group export carries the original group ID into Zotero Desktop. Keep the whole bind mount for a complete backup. Cloud access is rechecked for each group, and group sync addresses the group’s own API endpoint. [Zotero library endpoints](https://www.zotero.org/support/dev/web_api/v3/basics#user_and_group_library_urls) · [Group permissions](https://www.zotero.org/support/groups#library_settings)

### Changes, duplicates and merges during sync

ZotPub compares stable object keys and the last acknowledged versions. Independent changes to different fields can sync together. If the same populated field or attachment contents change incompatibly on both sides, ZotPub preserves the competing data in ordinary counterpart records. For competing files the online version retains its original key. The edited NAS bytes receive their own attachment key. ZotPub uses recorded ownership when moving annotations to a preserved file. A retry or restart reuses an existing counterpart.

When zotero.org merges two sources, ZotPub uses the merge history to find the surviving reference. Notes and attachments move under that reference, and highlights stay with their PDF. If both PDFs were edited, the survivor can hold both editions. Notes that were only in unpublished NAS Trash stay there. Trashing a restored source later keeps its children with it. If the online history identifies several possible survivors or the retired source has conflicting NAS citation edits, ZotPub preserves the local edition separately.

If two libraries merged the same records and chose opposite survivors, ZotPub keeps the online key when the surviving editions agree. Conflicting editions stay on their respective sides for review. The sync status identifies both keys so you can save any distinct material and reconcile the two editions. A staged Web Library upload can finish before sync retires its attachment.

An explicit attachment replacement can move highlights and owned citation links to the surviving file. ZotPub checks the document version and the available local file receipts. A metadata-only peer can use the previously observed PDF or EPUB checksum. If the edition is uncertain and the NAS has no file to preserve, sync holds the affected records for review. Links to other libraries retain their original targets.

Similar references with distinct identities can sync as separate items. Use **Duplicates** or **Merge Source Records** in the Web Library to combine them. The strict automatic merge setting remains optional. A NAS merge syncs the surviving reference, children, replacement history and retired reference’s Trash state. An intentional conflict copy is protected from automatic consolidation. A package update that omits a registered companion cannot silently remove it. See [Restoring missing working files](#restoring-missing-working-files).

### Restoring missing working files

A file removed through a NAS file manager still has a Zotero attachment record. On a file-enabled sync, ZotPub checks the library mount, the attachment and its parents, and the latest available storage version. It verifies the missing files individually. A later title edit or ZIP recompression is compatible with recovery when the missing bytes still match their recorded checksums. ZotPub reinstalls each verified missing file at its recorded path and reports any remaining files that need a backup. Existing files and edits keep their bytes. A moved or unavailable mount pauses recovery. Trashing or deleting the attachment in Zotero Desktop, Web Library, or ZotPub prevents automatic restoration of the retired attachment.

For example, a spreadsheet added alongside a PDF under a paper is an independent attachment. An HTML snapshot is also one attachment, although it may need an HTML file, a stylesheet, and images to display. ZotPub can restore a missing spreadsheet file or an individual missing snapshot resource. A different or incomplete cloud package cannot prove a deletion. If the verified bytes are unavailable, use your NAS backup. A backup also covers edits made since the last successful file sync.

## Stored attachment formats

A Zotero attachment has an item key, filename, media type, and file contents. Stored-file import and sync use the same path for recognized and unrecognized formats. Word, Excel, PowerPoint, ODF and other ZIP-based documents retain their original bytes, just like an ordinary ZIP attachment. A transport ZIP represents a multi-file attachment only when Zotero identifies it as such. A saved HTML page can carry its stylesheets and images in that package.

The Web Library opens PDFs, EPUBs and saved HTML snapshots in Zotero’s reader. Other formats download with their filenames for use in their associated applications. The original filename and extension are retained when the library’s citation-renaming policy does not apply. A Desktop folder import supports files up to 1 GiB each. The direct attachment upload limit is 128 MiB for both transferred bytes and the total expanded contents of a transport package. Zotero citation translators handle bibliographic import formats such as RIS and BibTeX through **Import from a File**. [Zotero’s attachment model](https://www.zotero.org/support/attaching_files)

## Automatic library maintenance

Open **Settings** in the desktop or mobile Web Library. Each library has its own switches for downloads, duplicate handling and filenames. Metadata suggestions are always subject to approval.

**Automatically Download PDFs** extends the earlier **Download Linked PDFs** preference. It starts off and retains its previous value on upgrade. When enabled, the NAS tries saved PDF links first. For references missing a stored PDF, it can send DOIs to Zotero’s open-access resolver and request public publisher pages, DOI landing pages and PDF links from saved snapshots. It verifies a discovered PDF against the citation before storing it. A missing registered PDF remains a recovery case. Failed requests retry with increasing delays up to a day. A snapshot without a usable link or another source is checked again after a relevant edit.

For a saved link that requires sign-in, open the publisher in Chrome with the paired Connector. The Connector can also find a PDF when the exact saved article page is open and identifies one same-origin download. For a group, select the linked attachment or the source reference in the paired Web Library. Publisher cookies stay in Chrome. A verified direct PDF download replaces the original link, which moves to Trash. A discovered article PDF becomes a new stored child without replacing the reference or snapshot.

The local parser can recover a multi-line title, an author list and a delimited abstract even when a PDF lacks embedded metadata. Use **Metadata Review** to confirm the proposed parent and fields. Unverified publication details stay blank.

**Automatically Trash Duplicate Files** starts off. It checks for duplicates already under an individual reference. Merges handle duplicates even when this switch is off. Under a single reference, the NAS compares the current file contents, companion paths and bytes, and attachment metadata. Compatible copies consolidate under one attachment. Distinct versions, deliberately related files and preserved sync conflicts stay separate. Notes and annotations follow the kept copy. The redundant file and its key remain in Trash until permanent deletion. Restoring that file keeps it out of future automatic cleanup. Restoration leaves transferred annotations on the kept file.

## Attachment filenames on disk

**Settings → Rename Source Files** controls physical placement in the NAS data directory. With a host bind mount configured through `LIBRARY_DATA`, the primary PDF is an ordinary file such as `files/2024/Chen - 2024 - Mapping the urban forest.pdf`. The same naming worker handles EPUB, HTML, and recognized document and bibliographic formats. Images, media and archives keep readable original filenames where supplied. New libraries start with renaming on. A library upgraded with existing PDFs starts with renaming off until you enable it.

With renaming on, primary source documents use the author, year and title when available. A missing year uses the `Undated/` directory. One source document of a given type uses the citation filename. When a reference has several of the same type, each receives the citation filename followed by its original filename stem in brackets. If the stems coincide under the host’s filename normalization, each uses its attachment key in brackets. Separate documents retain their attachment keys and children. Portable filenames and attachment-key suffixes protect against incompatible characters and collisions. Turning renaming off keeps existing placements and uses the original basename for newly saved PDFs. Imports use the choice recorded for the job through completion and retries.

A multi-file attachment has one Zotero key. The editable primary document follows the naming rule above. Its editable companions live under `files/companions/<attachment-directory>/`, normally with their original relative paths. SQLite records which files belong together and their names inside the attachment. You can edit the primary or a registered companion in place. Keep the containing directories and filenames in place so ZotPub can find them. ZotPub reports a missing member. Attachment downloads, exports and file sync discover ordinary files added to this attachment’s companion directory. If a known companion goes missing, a complete download or upload identifies the affected attachment. Desktop export includes the available files and lists the missing paths in its report. File sync can restore the missing member when a verified copy is available. Restoring the file from a NAS backup to its recorded location also completes the attachment. Where the host cannot distinguish two companion names by case, ZotPub can store them at distinct paths and preserve their original names on export.

Complete-attachment downloads and file uploads assemble a temporary ZIP from those working files. Desktop export writes the files into the attachment’s Desktop storage folder. Back up the whole data directory, including SQLite and `files/companions/`. The first start after upgrading verifies and extracts companions from previously retained PDF archives and recognized, verifiable HTML snapshot archives. If an editable PDF already exists, its bytes take precedence. ZotPub removes the old archive after the new files and database records are durable. An archive that fails verification is kept for recovery and the service logs the affected attachment. Allow temporary space for the extracted files during upgrade. Startup also checks for interrupted transfers. If the service cannot verify ownership of a staged file or directory, it logs the path and preserves it for inspection. Other attachments can still sync.

Ordinary edits to a managed file are reflected in Web API checksums and item versions. A companion-only edit can advance the attachment version while its primary MD5 stays the same. Missing files remain registered for recovery.

Only the NAS-managed copy is organized. Reader links and annotations keep their attachment keys. If the server reports that a PDF could not be placed, check NAS permissions and free space. A restart retries pending placements. The data directory needs a filesystem with SQLite locking and same-filesystem hard-link support.

To merge sources, select two or more top-level source records and click the **Merge Source Records** icon in the toolbar. On touch devices, it appears in the bottom toolbar in selection mode. The top selected record is the default keeper. For mixed item types, the record you keep determines the merged item’s key and type. ZotPub maps equivalent Zotero fields and preserves fields and creator roles the chosen type cannot represent in Extra. Choose the values to keep, then select **Merge records**.

When you merge source records, the NAS compares the attached files by content and metadata. When compatible copies match, the dialog shows how many will move to Trash. The NAS rechecks the selection and the files before committing. It prefers the copy on the record you keep. Its notes, tags, and annotations include those from the other copies. Conflicting rights, source URLs or descriptive titles keep copies separate in both the main list and Duplicates. Different files are kept even when their names match. With **Rename Source Files** on, the merge organizes the surviving files under the merged year. Source documents use the merged citation and, when several are of the same type, their original stems or attachment keys. A filename collision receives an attachment-key suffix. Matching linked URLs can consolidate when their full addresses and metadata agree. Distinct links and external file paths stay separate.

### Strict duplicate merging

Select **Duplicates** in My Library to review possible matches. A shared DOI can flag different item types, such as a journal article and a webpage about it. The same title and full web URL also flag captures for review. Within one item type, the filter checks whole-book ISBNs, matching titles and creators even when both dates are absent, and titles with a shared author and publication years at most one year apart. Anonymous records without URLs can match on title when their dates and publication titles agree, including when both are blank. The review also recognizes matching full author names split differently across captures, publisher article IDs, and PDF or site labels added to captured titles. A one-word omission in a long title needs matching authors, year, and publication. Conflicting identifiers, book editions, and volumes exclude a pair. A book ISBN can belong to several chapters. When a numbered chapter title is corroborated by its chapter URL or by a containing book title and page range, other numbered chapters of the book stay separate. Select the matching rows to use **Merge Source Records**.

**Settings → Automatically Merge Duplicate Records** starts off. When enabled, it checks the active library after a quiet interval and considers two kinds of pairs.

- **Exact captures.** Two sources of the same type share a nonempty HTTP(S) URL, title, date, ordered creators with their roles, and the remaining citation fields. URL queries and fragments count. Both captures can omit creators when they also share a valid DOI. A third plausible same-type citation requires review, even at another URL. A different work that shares a landing page can be distinguished by its citation fields and identifiers. Exact article copies and exact webpage copies can merge within each type even when the different types share a DOI.
- **Identifier matches.** Two sources share an item-level DOI or a checksum-valid whole-book ISBN, with compatible citation fields. An identical nonempty date on DOI copies can be retained verbatim, including imported values such as `1998/ed`. Contradictory native dates, conflicting populated fields, or ambiguous ownership require review. An ISBN on a chapter or conference paper cannot identify the entire cited work.

Automatic merging keeps the oldest eligible source and combines collections, tags, and children. Both manual and automatic merges move verified redundant attachments to Trash, retaining their original keys and files. Notes and annotations follow the kept copy. Restoring a duplicate does not move those annotations back. Different editions, conflicting metadata and protected sync copies stay separate. Missing registered files and pending transfers defer an automatic merge.

The server rechecks record versions, identifier ownership, attachment metadata and the setting before committing each automatic merge. The oldest eligible record by date added survives. A stable key breaks a tie. Desktop imports are coordinated with file publication. A pending PDF replacement delays consolidation of that file. The automatic worker retries temporary transfer and file errors with backoff. Switching the setting off stops further automatic merges. Restoring a retired source from Trash cannot undo attachment consolidation or citation-link updates.

## Import from the Web Library

Each group uses its own reviewed naming and deduplication preferences. Group imports check the specific account and group again before staging and publication. Trash history for both items and collections is tracked by source. Reimporting a different export cannot use an earlier profile’s agreement to restore or trash records. Older history without a verifiable source cannot authorize changes. The report also flags conflicting ownership and incompatible file formats for review, preserving the existing file and annotations.

In Zotero Desktop, open **Settings → Advanced → Show Data Directory** to identify the source folder. Quit Zotero before selecting it. In the native Web Library, the **Import entire Zotero library…** button is the building-and-arrow icon beside Settings. On narrow screens, open the navigation menu and select **Import Library…**.

1. Choose the folder containing `zotero.sqlite`. The browser sends a file inventory and a read-only copy of the database to the NAS. Review the counts for notes, documents, embedded note images, and annotations.
2. If any documents are missing, select **Import available items** to import the library now, or **Locate files…** to supply them first. The NAS remembers which missing attachments you chose to skip for that import. If you reopen it after a reload, reselect the original folder when asked so the browser can send any remaining files. A rescan asks about newly missing attachments. For a linked document, select its local folder or the exact file if prompted. For a WebDAV-only attachment, select the original Zotero archive named `<attachment-key>.zip`. The keyed archive and original filename identify the document. You can also download stored attachments in Zotero Desktop before starting.
3. With all files available, select **Import library**. Transfers can be paused and resumed. After a page reload, select the same source folder again if requested. Once the NAS begins the database import, it can finish while the dialog is closed.
4. Review the counts of missing, skipped, and preserved records. Use **Download report** for individual filenames and reasons. It lists reference and collection outcomes, individual attachment files and companions, and the file checksums used for comparison. A partial import retains attachment records and lists each missing filename and parent reference. Reimport the same library when you have the files to fill in those records. Repeated imports compare the incoming and NAS files to their last agreed contents. A change confined to the NAS is preserved, and a change confined to the Desktop source can update the NAS copy. If the versions diverge, the existing import report identifies the affected attachment and its file checksums. Other records can still import. A matching collection keeps its NAS name and parent. If the import skips a conflicting collection, a later retry can file the imported items once the collection is identified. A confirmed reference merge carries pending filing to the surviving item. Personal Trash and its children retain their identities and state. Imported PDFs become NAS-managed files, including PDFs supplied through **Locate files…**. Stored attachments include their companion files. Shared libraries are imported separately under the permission rules above; skipped groups appear in the existing report.

A standalone stored attachment already present on the NAS can receive its Desktop file under the same item key. The worker checks existing file contents, or verifies the identity of a metadata-only attachment before filling it. An existing NAS title is retained. When a first Desktop import encounters the same reference with a different Trash state, it preserves the NAS state and reports the held records.

**Deduplicate Imports** is a library-wide setting, enabled by default. A matching Zotero key, a previously matched or merged reference, or a unique normalized DOI of the same item type identifies a shared record. The importer keeps its populated citation fields and adds new notes, missing citation fields, creators, tags, and collections. Previously imported notes keep their local edits. If several existing references share a DOI, the incoming record and its children are skipped and reported until a unique match can be made. The import review shows a duplicate count and the downloaded report identifies each match. For records imported before metadata receipts existed, the first reimport establishes a baseline and preserves local removals. Turning the setting off allows distinct keys with the same DOI to import separately; known Zotero keys and prior matches still retain their identities. A scan uses the same setting through transfer and retries.

The review shows counts for My Library and each eligible group. A skipped group shows the reason beside its name and numeric ID when one is available. Related Items, My Publications membership and attachment character sets travel with the Desktop import and export.

The service stages jobs in `directory-imports/` under the library data directory, with space also needed for preparing and storing the imported documents. Completed jobs release their staged source files. On restart, ZotPub cleans temporary files it can identify as belonging to an interrupted job. After a failed import, published files that were edited independently remain in place. Older scratch directories or published paths whose ownership cannot be verified are retained for inspection. The default inventory limit per job is 32 GiB and 100,000 file entries. Change `DIRECTORY_IMPORT_MAX_GIB` or `DIRECTORY_IMPORT_MAX_ENTRIES` in `.env` and recreate the service to raise these limits. The database limit is 8 GiB, and an individual attachment or replacement archive can be up to 1 GiB. Linked URLs are preserved as metadata. Multi-file webpage snapshots retain the HTML, stylesheets and images as working files.

## Export to Zotero Desktop

New exports record the Desktop profile identity in the originating NAS catalog. When that local profile returns, the importer can map reserved Desktop keys back to the original NAS items and children. Earlier exports without this record and profiles signed into a different account cannot rely on automatic restoration of custom keys.

In the Web Library, click **Export for Zotero Desktop…** beside the import icon and Settings. On mobile, open the navigation menu. Check the library shown in the dialog and select **Download ZIP**. My Library downloads as **Zotero Desktop.zip**. A group download includes its ID, for example **Zotero Desktop - Group 1042.zip**. Extract the ZIP to find `Zotero/zotero.sqlite` and the `Zotero/storage/<attachment-key>/` directories.

To open the copy, use a fresh Zotero Desktop profile or back up your current data directory first. In **Settings → Advanced → Files and Folders**, choose the extracted `Zotero/` folder as the data directory and restart Zotero. An export from My Library opens as a personal library. A group export retains the original numeric Zotero group ID and places its records in that group. Opening the exported directory in a separate profile keeps your existing Desktop library available.

The CLI can export directly from the library volume. Mount an existing output directory writable by the container user.

```sh
docker compose run --rm --no-deps -v /absolute/nas/exports:/exports \
  library python3 scripts/export_zotero.py --data /data --output /exports/Zotero
```

Use `--zip --output /path/to/new-library.zip` for an archive. The exporter captures the catalog and file revisions, streams the working files into the pending ZIP or directory, and verifies the catalog and file inventory before publication. An edit during export can require a retry. Missing attachments and companions are identified in the export report alongside the available files. The NAS keeps those key reservations across exports so replacement history still identifies a deleted record. Editing can resume while the archive is built. Allow space at the destination for the finished export and its Desktop catalog. A browser download also stages its output on the NAS. The server holds up to two prepared archives. Unclaimed downloads expire after 15 minutes or are removed at shutdown. CLI ZIP publication requires hard-link support or an atomic no-replace rename on the destination.

The copy includes the current records, item and collection keys, membership, notes, annotations, managed documents, embedded note images, linked URLs and trash state. The exporter assigns stable Desktop keys to custom NAS keys that Desktop cannot use. Recognized HTML snapshots are restored together with their assets. An unmarked legacy ZIP is preserved as received. When exporting a historical ZIP snapshot that could not be migrated, ZotPub keeps the ZIP if expansion exceeds the limit, its names cannot be represented in the destination, or moving a nested page would break its links. When an archive is kept for one of these reasons, attachment bytes are missing, or an external file needs locating, the export includes `export-report.txt`. Each line identifies the affected attachment, reason and filename. Zotero can still open the library and its available files.

For patents, cases, and statutes, the importer remembers the original type-specific dates. Editing one date on the NAS preserves the full text you enter. For older, edited records without this history, export preserves the current NAS text. Reimporting the original Desktop source supplies the missing date history while keeping NAS edits.

The bundled empty database comes from a fresh Zotero Desktop 10.0.9 profile. The exporter creates a new local library identity for each copy. Desktop initializes its own search indexes. To regenerate the catalog from an empty, closed Desktop profile, run `python3 scripts/make_desktop_template.py /path/to/empty/zotero.sqlite scripts/desktop-template.sqlite.gz`. The generator copies the schema, field catalogs, and release version settings. The upstream schema license accompanies the template.

## Release verification and publication

Pull requests and default manual runs of **Weekly containers and Chrome connector** check server types, patch compatibility and schema consistency before building on native Linux AMD64 and ARM64 runners. The AMD64 job also packages the shared Chrome extension and verifies desktop and touch workflows.

For a one-time release, run `gh workflow run weekly-containers.yml --ref main -f publish=true`. After both architectures pass, the workflow uploads revision-specific images, both Compose files and the Connector ZIP. It checks downloaded files against the tested bytes and SHA-256 digests before promoting the images and GitHub release to `latest`. Promotion is sequential. If interrupted, retry the run to repair incomplete assets and complete promotion. On first publication, check the GitHub Packages visibility settings for anonymous downloads.

To enable scheduled publication, the repository owner sets the GitHub Actions repository variable `ZOTPUB_PUBLISH_RELEASES` to `true`. The weekly run checks `main` for eligible merges, tests that revision on both architectures, then publishes the tested images and the matching Compose and Connector downloads. Leave the variable unset during private rehearsal.

## Upstream maintenance and checks

| Component | Where the pin lives | How to verify an update |
|---|---|---|
| Zotero Web Library, reader and note editor | `native-ui/build.sh` pins Web Library, whose submodules pin its reader and editor. The same script pins the CSL style catalog. | Build the image, then browse, edit, and open a PDF in the web UI. Each upstream path belongs to one patch. ZotPub feature modules live in `native-ui/features/`. |
| Citation-file import | `translation/Dockerfile` pins the upstream Zotero translation server, including its translator and schema submodules. | Build the service, import a citation file in Chrome, and verify the resulting items and collection. |
| Chrome Connector and translators | `connector/Dockerfile` pins each repository. | Build and pair an unpacked extension, capture a citation and PDF, then verify collection assignment. |
| Zotero Desktop compatibility | `scripts/test-desktop-compat.py` pins the release schema and its checksum. | Run that script and the importer tests on a closed copy before migrating an existing library. |
| Source-record merge | `native-ui/toolbars.patch` mounts the merge dialog on the same Web Library revision. | Merge two sources with identical PDFs and open their highlights on the surviving attachment. |

```sh
bash .github/scripts/check-types.sh
bash .github/scripts/check-clients.sh
node --test server/*.test.ts native-ui/tests/*.test.mjs connector/tests/*.test.mjs translation/*.test.cjs
python3 -m unittest discover -s scripts -p 'test_*.py'
python3 scripts/test-desktop-compat.py
```

The first Python run covers the full suite. The second reruns cases derived from `DesktopSchemaCase` against the pinned Zotero Desktop schema. Use that base for tests that create Desktop input databases indirectly. Tests based on `DesktopLibraryFixture` already inherit it.

Docker caches the pinned Web Library checkout, dependencies, reader modules and citation styles before applying local features and patches. A fresh builder prepares those inputs once. The runtime worker file list lives in `.dockerignore`. Catalog definitions shared by the server and Desktop workers live in `server/schema/`.

The release gate exercises native Web API reads and writes, a bundled PDF folder import, its primary and individual companion files on a host bind mount, and export after local edits to both. The AMD64 job also verifies the packaged Connector in Chrome using `.github/scripts/verify-connector-browser.cjs` and checks metadata approval and group export with `.github/scripts/verify-review-export.cjs`. To run the Web API cases against a disposable local upstream Data Server, set `WEB_API_LIBRARY_URL` to its personal-library URL and supply its test `ZOTERO_API_KEY` to `node .github/scripts/verify-web-api.mjs`. The script creates and deletes fixture records. ZotPub requires the current library version for nonempty batch deletes, including reader annotation deletes.

To exercise merges at scale, run `node .github/scripts/verify-bulk-merge.mjs 1000`. An optional second argument selects a closed copy of a NAS library database as the starting point. The check creates a disposable working copy and verifies merge decisions, retry behavior, child keys and file hashes after restart.

When running the Node server outside Docker, it uses `http://127.0.0.1:1969` for translation by default. Set `TRANSLATION_SERVER_URL` to use a different translator during development. To include the RIS, BibTeX, and Refer integration tests, set the variable to the running translator’s URL, even when using the default address.

For a Web Library update, change its revision in `native-ui/build.sh`, then rebuild. Git checks all patches against that revision before the feature modules are copied. If the pinned Zotero schema also changes, refresh the local metadata template using `python3 scripts/update-web-schema.py /path/to/web-library/modules/zotero-schema` and review the resulting diff. To update the Connector, change its pin in `connector/Dockerfile` and rebuild it separately.

Use Node 24 for the TypeScript tests. `GET /health` checks service and database availability. `docker compose logs library` shows startup and server errors. Use `docker compose down` to stop the service. The configured host data directory persists across container recreation.

This release supports My Library and separately authorized imported Zotero group libraries. The NAS implements the Web API operations used for library browsing, editing, collections, tags, notes, PDF annotations, local bibliographies, and managed attachments. Selected-item export supports the 16 formats in the Web Library menu for up to 100 records per request. File downloads and complete Desktop library exports use their own controls. Each synced library has an independent cloud checkpoint. Desktop word-processor integration remains outside this release.
