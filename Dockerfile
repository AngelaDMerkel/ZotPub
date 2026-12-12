FROM --platform=$BUILDPLATFORM node:24-bookworm AS native_web_library
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates && rm -rf /var/lib/apt/lists/*
COPY native-ui/ /opt/native-ui/
COPY server/parent-citation-fields.js server/merge-fields.js server/web-schema.json server/citation-title.js /opt/server/
RUN sh /opt/native-ui/build.sh /build

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-fitz ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY LICENSE ./LICENSE
COPY scripts/pdf_citation.py scripts/snapshot_citation.py ./scripts/
COPY server/ ./server/
COPY scripts/fetch_linked_pdf.py scripts/attachment_recovery.py scripts/pdf_bundle.py scripts/desktop_data.py scripts/sync_snapshot.py scripts/zotero_sync_review.py scripts/import_duplicates.py scripts/import_scratch.py scripts/directory_import.py scripts/directory_import_groups.py scripts/pdf_naming.py scripts/export_zotero.py scripts/migrate_library_data.py scripts/desktop_export_data.py scripts/desktop-template.sqlite.gz scripts/desktop-template-COPYING ./scripts/
COPY --from=native_web_library /build/build/static/web-library/ /app/public/static/web-library/
ENV NODE_ENV=production APP_DATA=/data TOKEN_FILE=/run/secrets/library-token BIND_HOST=0.0.0.0
ENV TRANSLATION_SERVER_URL=http://translation:1969
RUN install -d -m 0700 -o node -g node /data
USER node
EXPOSE 8080
CMD ["node", "server/http.ts"]
