FROM node:24-bookworm AS build
ENV PUPPETEER_SKIP_DOWNLOAD=true
RUN apt-get update && apt-get install -y --no-install-recommends jq librsvg2-bin rsync && rm -rf /var/lib/apt/lists/*
WORKDIR /source
RUN git init -q && git remote add origin https://github.com/zotero/zotero-connectors.git && git fetch --depth=1 origin 27ec478f25542a51b2091a388448ccbb407a9308 && git checkout --detach FETCH_HEAD && git submodule update --init --depth=1 --jobs=5
RUN npm ci --no-audit --no-fund
RUN git init -q /translators && git -C /translators remote add origin https://github.com/zotero/translators.git && git -C /translators fetch --depth=1 origin b8ffbf0fae5f4017ecf6250b95072e25ca7f6d5d && git -C /translators checkout --detach FETCH_HEAD
COPY nas.patch settings.patch page-pdf.patch linked-pdfs.patch library-page.patch open-access-pdf.patch /tmp/
COPY page-pdf.js src/common/
RUN git apply /tmp/nas.patch /tmp/settings.patch && git apply /tmp/page-pdf.patch /tmp/linked-pdfs.patch && git apply /tmp/library-page.patch && git apply /tmp/open-access-pdf.patch && ./build.sh -p b -v 6.0.0
COPY bundle-translators.py /tmp/
RUN python3 /tmp/bundle-translators.py /translators /source/build/manifestv3
FROM scratch
COPY --from=build /source/build/manifestv3 /
COPY settings/ /nas-settings/
COPY pair.py /pair.py
COPY vendor/ /vendor/
