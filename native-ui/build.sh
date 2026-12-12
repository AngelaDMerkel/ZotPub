#!/bin/sh
# Build the upstream Zotero Web Library and offline citation catalog for a NAS image.
set -eu
tools_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
checkout=${1:?Usage: build.sh CHECKOUT [prepare|bundle]}
phase=${2:-all}
revision=40bc45c280d00115f792b5cc7ea6e3ae274b1ead
styles_revision=92058423c6cc23b030b5de741ac89a3a90194225
styles_hash=2b3ba96fe1c052a8b871702fe3708c3d6f1195809215e5049ceac7bf2cd67f93

# Docker caches the pinned inputs separately. A local one-shot build runs both phases.
case "$phase" in
    all|prepare)
        mkdir -p "$checkout"
        cd "$checkout"
        if [ -n "$(ls -A)" ]; then
            echo "Choose an empty upstream build directory." >&2
            exit 1
        fi
        git init -q
        git remote add origin https://github.com/zotero/web-library.git
        git fetch -q --depth 1 origin "$revision"
        git checkout -q --detach FETCH_HEAD
        test "$(git rev-parse HEAD)" = "$revision"
        git submodule update --init --depth 1 --jobs 4
        git submodule update --init --recursive --depth 1 --jobs 4 modules/web-common
        npm ci --include=dev --no-audit --no-fund

        archive=$(mktemp)
        trap 'rm -f "$archive"' EXIT
        curl -fsSL --retry 3 "https://codeload.github.com/citation-style-language/styles/tar.gz/$styles_revision" -o "$archive"
        python3 "$tools_dir/prepare-styles.py" "$archive" "$PWD" "$styles_hash"
        if [ "$phase" = prepare ]; then
            # The upstream build reuses these modules after checking their Git revisions.
            npm run build:fetch-or-build-modules
            exit 0
        fi
        ;;
    bundle) cd "$checkout" ;;
    *) echo "Expected prepare or bundle." >&2; exit 1 ;;
esac
test "$(git rev-parse HEAD)" = "$revision"
# Each upstream path belongs to one patch. CI checks the same ordered set.
LC_ALL=C git apply "$tools_dir"/*.patch
cp "$tools_dir/features/duplicate-selection.js" src/js/component/nas-duplicate-selection.js
cp "$tools_dir/features/item-list-shortcuts.js" src/js/component/nas-item-list-shortcuts.js
cp -R "$tools_dir/icons/." src/static/icons/
cp "$tools_dir/features/nas-http.js" src/js/component/nas-http.js
cp "$tools_dir/features/snapshot-reader.js" src/js/common/nas-snapshot-reader.js
cp "$tools_dir/features/identifiers.js" src/js/common/nas-identifiers.js
ZOTERO_UTILITIES_PATH="$PWD/modules/web-common/modules/zotero-utilities/utilities.js" \
    node --test "$tools_dir/tests/identifiers.test.mjs"
for feature in library-import pdf-naming item-merge cloud-sync pdf-citation parent-citation; do
    cp -R "$tools_dir/features/$feature" "src/js/component/nas-$feature"
done
cp "$tools_dir/../server/parent-citation-fields.js" src/js/component/nas-parent-citation/
cp "$tools_dir/../server/citation-title.js" src/js/component/nas-pdf-citation/
cp "$tools_dir/../server/merge-fields.js" "$tools_dir/../server/web-schema.json" src/js/component/nas-item-merge/
# Upstream refreshes data/styles.json after 24 hours. Start each bundle with
# the verified catalog even when Docker reuses a much older preparation layer.
mkdir -p data
cp src/static/styles/styles.json data/styles.json
TARGET=zotero NODE_ENV=production npm run build

assets=build/static/web-library
test -s "$assets/zotero-web-library.js"
test -s "$assets/zotero-web-library.css"
test -s "$assets/reader/reader.html"
test -s "$assets/note-editor/editor.html"
test -s "$assets/pdf-worker/worker.js"
test -s "$assets/styles/modern-language-association"
test ! -e "$assets/fonts/36AC02_5_0.woff2"
mkdir -p "$assets/licenses"
cp COPYING "$assets/licenses/web-library-COPYING"
for module in reader pdf-worker web-common note-editor; do
    cp "modules/$module/COPYING" "$assets/licenses/$module-COPYING"
done
cp modules/locales/README.md "$assets/licenses/locales-README.md"
cp modules/zotero-schema/README.md "$assets/licenses/schema-README.md"
cp modules/zotero-schema/schema.json "$assets/schema.json"
printf '%s\n' "https://github.com/zotero/web-library/tree/$revision" "https://github.com/citation-style-language/styles/tree/$styles_revision" > "$assets/licenses/sources.txt"
