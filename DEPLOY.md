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

## Import a Zotero library

Quit Zotero and copy the complete personal data directory to a NAS-local import directory. Mount this copy read-only. Start the service once to initialize `data/library.sqlite`. The importer preserves original keys and copies available stored files into managed storage.

```sh
docker compose run --rm --no-deps \
  -v /absolute/nas/import-copy:/import:ro \
  -v /absolute/nas/webdav/zotero:/webdav:ro \
  library python3 scripts/import_zotero.py --source /import --data /data --webdav-dir /webdav
```

Omit the WebDAV mount and `--webdav-dir` when all files are in Zotero's `storage/`. For an HTTPS WebDAV service, use `--webdav-url https://host/dav/zotero/`; this must be the directory containing Zotero's keyed ZIP files. Pass `-e WEBDAV_USERNAME -e WEBDAV_PASSWORD` to Compose if authentication is required. A rerun can fill missing attachments while preserving NAS edits. Review the import counts and any skipped keys. Group libraries and linked files outside the source directory need separate handling. The importer reads WebDAV archives. Ongoing changes live on the NAS.

## Upstream maintenance and checks

| Component | Where the pin lives | How to verify an update |
|---|---|---|
| Zotero Web Library, reader and note editor | `native-ui/build.sh` pins Web Library, whose submodules pin its reader and editor. The same script pins the CSL style catalog. | Build the image, then browse, edit, and open a PDF in the web UI. Review `native-ui/nas-web-library.patch` for local transport and asset handling. |
| Chrome Connector and translators | `connector/Dockerfile` pins each repository. | Build and pair an unpacked extension, capture a citation and PDF, then verify collection assignment. |
| Zotero Desktop compatibility | `scripts/test-desktop-compat.py` pins the release schema and its checksum. | Run that script and the importer tests on a closed copy before migrating an existing library. |

```sh
node --test server/*.test.ts
python3 -m unittest discover -s scripts -p 'test_*.py'
python3 scripts/test-desktop-compat.py
```

Use Node 24 for the TypeScript tests. `GET /health` checks service and database availability. `docker compose logs library` shows startup and server errors. Use `docker compose down` to stop the service. The bind mounts persist across container recreation.

This release supports a personal local library. The NAS implements the Web API operations used for library browsing, editing, collections, tags, notes, PDF annotations, local bibliographies, and managed attachments. Some commands exposed by the upstream frontend require other Zotero services, including identifier translation, advanced export formats, and cloud sharing. Desktop word-processor integration and synchronization with zotero.org are outside this release.
