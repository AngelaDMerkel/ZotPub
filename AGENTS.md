# Project workflow

- Use a dedicated Git branch and a separate worktree for each new chat. Give both a name that describes the work, such as `feat/library-themes`. Avoid including `codex` anywhere in the branch name unless the user requests it.
- Before creating a branch or worktree, show the base branch, proposed branch name, and worktree path together in a diagram or tree. Wait for the user's explicit approval of both the branch and the worktree.
- Make a semantic commit for each completed change. Use Conventional Commit subjects such as `feat: add a collection filter` or `fix: preserve attachment keys`.
- Keep discussions, plans, and design previews outside the repository.
- Before implementing each UI change, show a visual preview in the chat and get explicit approval for that design. Show the implemented result in a screenshot. If the design changes, present the revised preview for approval.

# Upstream architecture

- ZotPub ships modified builds of the official Zotero Connector and Zotero Web Library. Use the pinned upstream revisions in `connector/Dockerfile` and `native-ui/build.sh` as the baselines when evaluating either client.
- Preserve the shipped ZotPub features and upstream behavior that each feature relies on. Reuse upstream interfaces and extension points. Keep patches focused on the integration each client needs, and put ZotPub-specific logic in local modules where practical.
- Ship one library backend for the personal NAS deployment. SQLite tracks item identity and the configured bind mount holds ordinary managed source files. The private translation service converts citation input. Use the official Zotero Data Server and its API cases as compatibility references.
- Keep capture and connection handling in the Connector, user interaction in the Web Library, and persistent library rules in the ZotPub server and its workers. Follow Zotero Web API v3 semantics for item keys, parentage, versions, and attachment transfers across these boundaries.
- Use the Web Library folder-import workflow for full Zotero Desktop libraries. Its server-side worker handles the staged files. Preserve the ability to read and safely update records created by earlier releases.
- For multi-file PDF attachments, keep one editable primary and one editable copy of each registered companion on the bind mount. Preserve their Zotero attachment key and logical filenames across import, merge, export and sync. Build transport archives from the current working files when required.
- Verify changes through the affected client-to-server workflow. For storage changes, check the result after reading it back, including child keys and attachment bytes when applicable.
