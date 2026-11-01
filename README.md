# ZotPub

A self-hosted research library built on Zotero. [Export a library to Zotero Desktop](DEPLOY.md#export-to-zotero-desktop).

GitHub Actions checks `main` for merges each Monday at 05:17 UTC. When a build is due, it publishes `ghcr.io/<owner>/<repo>-library:latest`, `ghcr.io/<owner>/<repo>-connector:latest`, and `ghcr.io/<owner>/<repo>-translation:latest`. Use lowercase owner and repository names. The latest GitHub Release also includes the prebuilt Chrome extension, `zotero-connector.zip`. [Connector installation instructions](connector/README.md)

The workflow saves its scan progress in the annotated Git tag `ci/weekly-scanned`. A failed build stays eligible for retry. A completed release has a `weekly-<commit SHA>` tag.
