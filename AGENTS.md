# Project workflow

- Use a dedicated Git branch and a separate worktree for each new chat. Give both a name that describes the work, such as `feat/library-themes`. Avoid including `codex` anywhere in the branch name unless the user requests it.
- Before creating a branch or worktree, show the base branch, proposed branch name, and worktree path together in a diagram or tree. Wait for the user's explicit approval of both the branch and the worktree.
- Make a semantic commit for each completed change. Use Conventional Commit subjects such as `feat: add a collection filter` or `fix: preserve attachment keys`.
- Keep discussions, plans, and design previews outside the repository.
- Before implementing each UI change, show a rendered image of the proposed interface inline in the chat and get explicit approval for that image. Text descriptions, ASCII diagrams, and source code do not satisfy the preview requirement. If the design changes, render and show a revised image for approval. After implementation, show a screenshot of the running UI.

# Upstream architecture

- ZotPub ships modified builds of the official Zotero Connector and Zotero Web Library. Use the pinned upstream revisions in `connector/Dockerfile` and `native-ui/build.sh` as the baselines when evaluating either client.
- Preserve the shipped ZotPub features and upstream behavior that each feature relies on. Reuse upstream interfaces and extension points. Keep patches focused on the integration each client needs, and put ZotPub-specific logic in local modules where practical.
- Ship one library backend for the personal NAS deployment. SQLite tracks item identity and the configured bind mount holds ordinary managed source files. The private translation service converts citation input. Use the official Zotero Data Server and its API cases as compatibility references.
- Keep capture and connection handling in the Connector, user interaction in the Web Library, and persistent library rules in the ZotPub server and its workers. Follow Zotero Web API v3 semantics for item keys, parentage, versions, and attachment transfers across these boundaries.
- Use the Web Library folder-import workflow for full Zotero Desktop libraries. Its server-side worker handles the staged files. Preserve the ability to read and safely update records created by earlier releases.
- Route Connector and Web API item mutations through the shared library writer. The Desktop worker uses the same SQLite write operations inside its import transaction. Preserve each protocol’s retries, version checks and child keys.
- Accept regular stored attachments independently of format. Treat a native ZIP-based document (such as DOCX or EPUB) as one file. Use the Zotero transfer metadata to distinguish a transport ZIP. Preserve unknown media types and supplied filenames across upload, download, sync and Desktop export.
- Keep the editable primary and one working copy of each companion on the bind mount. Discover additions within the attachment’s own directory. A missing member cannot authorize an online deletion. Use the same primary filename across downloads, export and sync, and build transport archives from the current files.
- When naming is enabled, give separate same-type source attachments under one reference the citation filename plus their original stems, using attachment keys for colliding stems. Use Zotero item keys and parentage to distinguish an independent attachment from a file inside another attachment, regardless of its extension.
- A vanished disk file is a recovery condition. Restore a missing registered file only from verified bytes paired to the active library and attachment, at its recorded path without overwriting surviving files. Honor explicit item deletions. NAS backups cover unavailable or unsynced bytes.
- Compare local and incoming file contents to their last common baseline. Preserve local edits and report a conflict against the affected attachment when both versions diverge.
- Import a group only after matching its exact numeric Zotero group ID to the configured account and verifying all record and file read/write permissions. Keep its SQLite catalog, bind-mounted files and sync receipts isolated under its own group root. Recheck authorization at publication and send group requests to the group API prefix.
- Verify changes through the affected client-to-server workflow. For storage changes, check the result after reading it back, including child keys and attachment bytes when applicable.
