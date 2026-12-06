# ZotPub

ZotPub is a single-user server for running Zotero’s Web Library on your NAS. Its modified Zotero Connector saves papers and attachments from Chrome directly to your personal library. References live in SQLite and attachments are ordinary files on disk. You can use the library without Zotero Desktop or a Zotero account.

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
```

Zotero’s Web Library supplies the editor, collections, reader, identifier lookup and citation import/export controls.

## What ZotPub adds

- **Move a Desktop library.** Import a Zotero data folder or export a library that Desktop can reopen with its notes, highlights and stored files.
- **Work with attachments on disk.** Edit source files and their companions on the NAS. Optional citation-based filenames follow changes to the reference.
- **Merge duplicate references.** Choose fields from each record and keep the annotations from identical attachments. Optional automatic merging matches records of the same type by DOI or whole books by edition ISBN.
- **Sync personal and group libraries.** Sync with zotero.org using a dedicated key. Each imported group has its own catalog and files and requires read/write access to both records and files.

![ZotPub Web Library showing collections, references and the selected paper.](assets/library-dark.png)

## Docker Compose

Start with the [NAS setup guide](DEPLOY.md#start-on-the-nas). It covers release downloads, local builds, storage and backups. To save from Chrome, [install and pair the ZotPub Connector](connector/README.md).

## License

ZotPub is licensed under [AGPL-3.0-only](LICENSE). Bundled third-party components retain their own licenses.
