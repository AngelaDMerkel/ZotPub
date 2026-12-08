FROM node:24-bookworm AS source
WORKDIR /opt/translation-server
# The server revision pins its translators, schema, utilities, and npm dependencies.
RUN git init -q . && git fetch --depth=1 https://github.com/zotero/translation-server.git 35d54072bf14a5be674640696a20e4e4095b590a && git checkout -q --detach FETCH_HEAD \
    && git submodule update --init --recursive --depth=1 --jobs=4 \
    && git config --global url.https://github.com/.insteadOf ssh://git@github.com/ \
    && npm ci --omit=dev --no-audit --no-fund \
    && find . -name .git -prune -exec rm -rf '{}' +

COPY public-identifiers.cjs ./src/
COPY public-identifiers.patch attachment-links.patch export-dates.patch ads-export-json.patch /tmp/
RUN git apply /tmp/public-identifiers.patch /tmp/attachment-links.patch /tmp/export-dates.patch /tmp/ads-export-json.patch

FROM node:24-bookworm-slim
WORKDIR /opt/translation-server
COPY --from=source /opt/translation-server/ ./
USER node
CMD ["node", "src/server.js"]
