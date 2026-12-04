# ZotPub

ZotPub is a self-hosted alternative to [Zotero Desktop](https://www.zotero.org/download/) for personal research libraries. It extends Zotero’s Web Library and connects a modified [Zotero Connector](https://www.zotero.org/download/) directly to your server.

![ZotPub in dark mode with collections, references, and details for a selected paper.](assets/library-dark.png)

## Extended Features

### Import and Export

ZotPub supports round-trip import and export of personal Zotero Desktop libraries, including source documents, notes, and highlights. After a merge, citations in your notes follow the surviving record back to Desktop. [Opening an export in Zotero Desktop](DEPLOY.md#export-to-zotero-desktop)

![Import review showing one duplicate reference and one missing document in a 12-reference library.](assets/import-review-dark.png)

### Merge and Deduplication

Select two or more references of the same item type and choose **More → Merge Source Records…**. Pick the citation fields to keep. The merged record retains their notes, tags, and collections. Identical attachment files become one copy with all their annotations.

![Three copies of a book compared side by side, with the title and publication date selected from different records.](assets/merge-source-records-dark.png)

**Settings → Deduplicate Imports** is on by default. ZotPub matches incoming references by Zotero key, previous merges, or a unique DOI within the same item type. It fills missing fields, keeps local edits, and lists any ambiguous matches it skips in the import report.

### File Renaming

With **Settings → Rename Source Files** enabled, ZotPub names primary PDFs by author, year and title, for example `2024/Chen - 2024 - Mapping the urban forest.pdf`. Imports use this library-wide setting. After a merge, the primary file of each type takes its name from the merged citation. Supplements keep their original names.

### ZotPub Connector

Save references and available PDFs from Chrome directly to a ZotPub collection. The Connector also imports RIS, BibTeX, and Refer citation files.

![Saving a paper and its PDF to the Canopy surveys collection in ZotPub.](assets/connector-save.gif)

## Docker Compose

1. Download `compose.yaml` from the latest ZotPub release into an empty directory.
2. In that directory, create a file named `.env` containing `LIBRARY_TOKEN=` followed by a random secret of at least 32 characters. You can generate one with `openssl rand -hex 32`.
3. Run `docker compose up -d`. Open `http://SERVER-IP:51234/library` on your local network. By default, sign in as `library` with your token. To choose a browser login, set `LIBRARY_USERNAME` and `LIBRARY_PASSWORD` in `.env` and rerun `docker compose up -d`. The Connector uses `LIBRARY_TOKEN`.

Docker creates a persistent volume for your library. [Upgrading an existing installation](DEPLOY.md#upgrading-a-bind-mounted-library)

### Compose example

```yaml
services:
  library:
    image: ghcr.io/angeladmerkel/zotpub-library:latest
    restart: unless-stopped
    environment:
      LIBRARY_TOKEN: "${LIBRARY_TOKEN:?Set LIBRARY_TOKEN in .env}"
      LIBRARY_USERNAME: "${LIBRARY_USERNAME:-library}"
      LIBRARY_PASSWORD: "${LIBRARY_PASSWORD:-}"
      TRANSLATION_SERVER_URL: http://translation:1969
    ports:
      - "51234:8080"
    volumes:
      - library-data:/data
    networks: [default, import-service]

  translation:
    image: ghcr.io/angeladmerkel/zotpub-translation:latest
    restart: unless-stopped
    networks: [import-service]

networks:
  import-service:
    internal: true

volumes:
  library-data:
```

### Optional Compose settings

| Option | Default | Purpose |
| --- | --- | --- |
| `LIBRARY_USERNAME` | `library` | Browser sign-in name. |
| `LIBRARY_PASSWORD` | Value of `LIBRARY_TOKEN` | Browser sign-in password. |
| `LIBRARY_PORT` | `51234` | Host port. Set `0` for a free port and find it with `docker compose port library 8080`. |
| `LIBRARY_BIND_ADDRESS` | `0.0.0.0` | Set `127.0.0.1` for host-only access. |
| `LIBRARY_DATA` | `library-data` | Use an existing host directory for the database and attachments. |
| `LIBRARY_UID`, `LIBRARY_GID` | `1000`, `1000` | Match ownership when using a host directory. |
| `APP_ORIGIN` | Empty | Public HTTPS address when using a reverse proxy. [HTTPS setup](DEPLOY.md#remote-access-over-https) |
| `DIRECTORY_IMPORT_MAX_GIB`, `DIRECTORY_IMPORT_MAX_ENTRIES` | `32`, `100000` | Maximum size in GiB and file count per library import. |
| `LIBRARY_IMAGE`, `TRANSLATION_IMAGE` | Release images tagged `latest` | Pin a specific image or digest. |

## Install the ZotPub Connector

1. Extract `zotero-connector.zip` from the latest GitHub Release. In `chrome://extensions`, enable **Developer mode** and choose **Load unpacked**. Select the folder containing `manifest.json`.
2. Right-click the Connector icon and open **Options → General → Server connection**. On the Docker host, enter `http://127.0.0.1:51234` (or your chosen port). From another computer, the Connector requires an HTTPS address such as `https://research.example.net`. [HTTPS setup](DEPLOY.md#remote-access-over-https)
3. Paste the `LIBRARY_TOKEN` value from your `.env` and click **Connect**. [Connector installation and updates](connector/README.md#install-the-release)

![Pairing the Chrome Connector with a local ZotPub server and confirming the Connected status.](assets/connector-pairing.gif)
