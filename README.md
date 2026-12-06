# ZotPub

ZotPub is a self-hosted alternative to [Zotero Desktop](https://www.zotero.org/download/) for personal and authorized group research libraries. It extends Zotero’s Web Library and connects a modified [Zotero Connector](https://www.zotero.org/download/) directly to your server.

![ZotPub in dark mode with collections, references, and details for a selected paper.](assets/library-dark.png)

## Extended Features

### Import and Export

Use **Add By Identifier** in the desktop toolbar or the mobile actions menu to look up a DOI, ISBN, PubMed ID, arXiv ID, or ADS bibcode. You can also paste a doi.org link or a list of identifiers, one per line. ZotPub saves the results in the current library and collection.

Select references and choose **Export** to download them in BibTeX, RIS, CSL-JSON, CSV, or another listed format. On a phone, choose **Select Items** from the actions menu, select the references, then tap the export icon in the bottom toolbar.

Use the Web Library’s **Import from a File** action for RIS or BibTeX citations. Use **Import entire Zotero library…** for a Desktop data folder. The folder review lists My Library first, then each group by name and ID. Each included library has its own counts. A skipped group shows the reason. Export the selected library with its source documents, notes, and highlights. After a merge, citations in your notes follow the surviving record back to Desktop. [Opening an export in Zotero Desktop](DEPLOY.md#export-to-zotero-desktop)

![Import review with separate counts for My Library and group 8001, and a file-permission explanation for skipped group 8002.](assets/import-review-dark.png)

### Merge and Deduplication

Select two or more references of the same item type and click the **Merge Source Records** icon in the toolbar. Pick the citation fields to keep. The merged record retains their notes, tags, and collections. Identical attachment files become one copy with all their annotations.

![Three copies of a book compared side by side, with the title and publication date selected from different records.](assets/merge-source-records-dark.png)

**Duplicates** filters the normal library list to possible matches, including records with a matching title, author and nearby publication year. Select the records you want to merge and use **Merge Source Records**. **Settings → Automatically Merge Duplicates** enables background merging for unambiguous same-type pairs with a shared DOI or, for whole books, an edition ISBN. It starts off. [Strict matching rules](DEPLOY.md#strict-duplicate-merging)

**Settings → Deduplicate Imports** is on by default. ZotPub matches incoming references by Zotero key, previous merges, or a unique DOI within the same item type. It fills missing fields, keeps local edits, and lists any ambiguous matches it skips in the import report.

### Sync with zotero.org

Enable **Sync with zotero.org** in Settings after configuring a dedicated key. The existing first-sync review identifies the account. Stored files sync automatically when the key permits file access. Independent edits combine. Competing versions are preserved as ordinary library records or attachments that you can inspect in the Web Library. A NAS merge syncs its surviving reference, children, replacement history and Trash state.

A Desktop group library imports only when its Zotero group ID matches a current membership and the configured key can read and write both its records and files. Each accepted group has its own local catalog, files and sync history. Its records go to that same group on zotero.org. The existing import report identifies skipped groups. [Sync and group permissions](DEPLOY.md#sync-with-zoteroorg)

### Stored attachments

Add a file to a reference, drop it into the library, or import it from a Desktop data folder. ZotPub preserves stored files of arbitrary formats, including DOCX, spreadsheets, presentations, HTML, images, audio, video, archives, and custom binary data. PDF, EPUB and HTML snapshots can use Zotero’s reader. Other formats download for their associated applications. [Attachment limits and storage](DEPLOY.md#stored-attachment-formats)

### File Renaming

With **Settings → Rename Source Files** enabled, one source document of a given type uses the citation name, for example `2024/Chen - 2024 - Urban forests.pdf`. If the reference has distinct PDF attachments named `published.pdf` and `accepted.pdf`, their names become `Chen - 2024 - Urban forests [published].pdf` and `Chen - 2024 - Urban forests [accepted].pdf`. Matching original stems use the respective attachment keys. The same rule applies after a merge or citation edit. Resources inside one attachment, such as a saved webpage’s stylesheet, keep their own relative filenames.

If an active attachment’s file disappears from the bind mount, file sync can restore the last verified Zotero Storage bytes to its recorded location. NAS backups cover files or edits that have not synced. [File recovery](DEPLOY.md#restoring-missing-working-files)

### ZotPub Connector

The Chrome Connector saves references and the attachments supplied by the site translator to My Library or one of its collections. For an imported group, use its existing Web Library file and item actions. The Connector also imports RIS, BibTeX, and Refer citation files.

![Saving a paper and its PDF to the Canopy surveys collection in ZotPub.](assets/connector-save.gif)

## Docker Compose

Download `compose.yaml` from the same release as your Connector. Its image digests identify the tested library and translation services. Place the file and the `.env` below in the same directory. [Release Compose download](https://github.com/AngelaDMerkel/ZotPub/releases/latest/download/compose.yaml)

[How the clients, services and NAS storage fit together](DEPLOY.md#architecture)

### `.env`

Set `LIBRARY_DATA` to your existing ZotPub data directory. To start a new library, create an empty directory on your NAS and place an empty file named `.zotpub-new-library` inside it. For an existing named volume, follow [the migration instructions](DEPLOY.md#moving-an-existing-named-volume-to-a-bind-mount).

Generate a token with `openssl rand -hex 32` and paste it after `LIBRARY_TOKEN=`.

```dotenv
LIBRARY_DATA=/absolute/path/to/your/library
LIBRARY_TOKEN=

# Optional browser login
# LIBRARY_USERNAME=reader
# LIBRARY_PASSWORD=

# Optional zotero.org sync
# ZOTERO_API_KEY=
```

Start the services with `docker compose up -d` and open `http://SERVER-IP:51234` or your configured address. For an upgrade, follow the [deployment and backup instructions](DEPLOY.md#start-on-the-nas).

### Compose settings

Set these options in `.env` for the release Compose deployment.

| Option | Default | Purpose |
| --- | --- | --- |
| `LIBRARY_USERNAME` | `library` | Browser sign-in name. |
| `LIBRARY_PASSWORD` | Value of `LIBRARY_TOKEN` | Browser sign-in password. |
| `ZOTERO_API_KEY` | Empty | Dedicated key for the personal or group libraries you intend to sync. |
| `ZOTERO_API_KEY_FILE` | Empty | Container path to a mounted secret containing the key. |
| `ZOTERO_SYNC_ATTACHMENT_FILES` | Automatic | An existing explicit `false` keeps metadata-only sync. Otherwise ZotPub uses the file permissions granted to the key. |
| `LIBRARY_PORT` | `51234` | Host port. Set `0` for a free port and find it with `docker compose port library 8080`. |
| `LIBRARY_BIND_ADDRESS` | `0.0.0.0` | Set `127.0.0.1` for host-only access. |
| `LIBRARY_DATA` | Required | Existing NAS directory holding the library database and files. |
| `LIBRARY_UID`, `LIBRARY_GID` | `1000`, `1000` | Match ownership when using a host directory. |
| `APP_ORIGIN` | Empty | Base address users open, including the scheme and any port. [Tailscale HTTP setup](DEPLOY.md#http-with-tailscale-serve) · [HTTPS setup](DEPLOY.md#remote-access-over-https) |
| `DIRECTORY_IMPORT_MAX_GIB`, `DIRECTORY_IMPORT_MAX_ENTRIES` | `32`, `100000` | Maximum size in GiB and file count per library import. |
| `LIBRARY_IMAGE`, `TRANSLATION_IMAGE` | Image digests in the release download, `latest` in the repository | Override the library or translation image. |

## Install the ZotPub Connector

1. Extract `zotero-connector.zip` from the latest GitHub Release. In `chrome://extensions`, enable **Developer mode** and choose **Load unpacked**. Select the folder containing `manifest.json`.
2. Right-click the Connector icon and open **Options → General → Server connection**. On the Docker host, enter `http://127.0.0.1:51234` (or your chosen port). From another computer, enter the same base address you use to open the Web Library, such as `http://nas.example.ts.net` through Tailscale Serve or `https://research.example.net`. [Tailscale HTTP setup](DEPLOY.md#http-with-tailscale-serve)
3. Paste the `LIBRARY_TOKEN` value from your `.env` and click **Connect**. [Connector installation and updates](connector/README.md#install-the-release)

![Pairing the Chrome Connector with a local ZotPub server and confirming the Connected status.](assets/connector-pairing.gif)

## License

ZotPub’s source code is licensed under the [GNU Affero General Public License, version 3](LICENSE) (AGPL-3.0-only). Zotero components and other third-party materials retain their respective copyright notices and license terms. [Zotero licensing](https://www.zotero.org/support/licensing)
