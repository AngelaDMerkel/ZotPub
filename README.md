<h1 align="center"><img src="assets/zotpub-banner.svg" alt="ZotPub · Self-hosted Zotero Web Library" width="100%"></h1>

<p align="center"><a href="DEPLOY.md#start-on-the-nas"><strong>Deploy on a NAS</strong></a> &nbsp;·&nbsp; <a href="connector/README.md">Chrome Connector</a> &nbsp;·&nbsp; <a href="#architecture">Architecture</a> &nbsp;·&nbsp; <a href="https://github.com/AngelaDMerkel/ZotPub/releases">Releases</a></p>

ZotPub runs a single-user research library on your NAS. Capture papers from Chrome, manage them in Zotero’s Web Library, and edit attachment files directly on disk. Zotero Desktop and a zotero.org account are optional for a personal library.

## Architecture

```mermaid
flowchart TD
    Web["Zotero Web Library"] <-->|Web API v3| Library
    Chrome["ZotPub Connector for Chrome"] -->|Save references and files| Library
    subgraph NAS["Personal NAS"]
        Library["ZotPub library service<br/>and Desktop import/export workers"]
        Storage[("NAS bind mount<br/>SQLite catalogs and attachment files")]
        Translator["Private Zotero translation service"]
        Library <--> Storage
        Library <-->|Citation import, lookup and export| Translator
    end
    Library <-->|Optional sync| Cloud["zotero.org"]
    classDef client fill:#e2f0e5,stroke:#738b78,color:#203d33
    classDef service fill:#174b40,stroke:#79a78e,color:#fff8e7
    classDef store fill:#fdebd8,stroke:#b98f6e,color:#482f25
    class Web,Chrome client
    class Library,Translator service
    class Storage store
```

Zotero’s Web Library supplies the editor, collections, reader, identifier lookup and citation import/export controls.

## What ZotPub adds

- **Move a Desktop library.** Import a Zotero data folder or export a library that Desktop can reopen with its notes, highlights and stored files.
- **Work with attachments on disk.** Edit source files and their companions on the NAS. Optional citation-based filenames follow changes to the reference.
- **Review citation suggestions.** ZotPub checks files and identifiers in the background. Metadata Review lists only actionable results. You choose which changes to save and when to create a parent. Optional [automatic maintenance](DEPLOY.md#automatic-library-maintenance) handles PDF downloads and duplicate cleanup.
- **Merge duplicate references.** Manually merge references across item types, choose the record and fields to keep, and retain annotations on the surviving attachment. Verified duplicate copies go to Trash. Optional automatic merging matches records of the same type by DOI or whole books by edition ISBN.
- **Sync personal and group libraries.** Sync with zotero.org using a dedicated key. Each imported group has its own catalog and files and requires read/write access to both records and files.

With the Web Library item list focused, press `/` to search, `N` for New Item, or `I` for Add by Identifier. Select two or more eligible records and press `M` to review a merge. In Duplicates, selecting one record selects its possible matches. Confirming a merge selects the next set for review.

![ZotPub Web Library showing collections, references and the selected paper.](assets/library-dark.png)

## Docker Compose

Start with the [NAS setup guide](DEPLOY.md#start-on-the-nas). It covers release downloads, local builds, storage and backups. To save from Chrome, [install and pair the ZotPub Connector](connector/README.md).

Compose now binds to `127.0.0.1` by default. Before upgrading a NAS reached from other devices, check the [proxy and bind address instructions](DEPLOY.md#start-on-the-nas).

## License

ZotPub is licensed under [AGPL-3.0-only](LICENSE). Bundled third-party components retain their own licenses.
