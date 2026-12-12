#!/usr/bin/env bash
# Sourced by the release selector and the serialized publisher.
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

weekly_release() {
  # The list includes drafts for the release job's write token. A failed
  # request must never be mistaken for an absent release.
  gh api --paginate "repos/$GITHUB_REPOSITORY/releases?per_page=100" |
    jq -cs --arg tag "weekly-$1" '[.[][] | select(.tag_name == $tag)] |
      if length > 1 then error("Multiple releases for " + $tag) else .[0] end'
}

publish_assets() {
  local revision=$1 work=$2 tag="weekly-$1" release asset file sha bytes
  shift 2
  mkdir "$work/tested" "$work/verified"
  cp "$@" "$work/tested/"
  release=$(weekly_release "$revision")
  if [[ $release == null ]]; then
    echo "Download compose.yaml and follow the [Docker Compose instructions]($GITHUB_SERVER_URL/$GITHUB_REPOSITORY/blob/$revision/README.md#docker-compose). For Chrome, download zotero-connector.zip and follow the [Connector guide]($GITHUB_SERVER_URL/$GITHUB_REPOSITORY/blob/$revision/connector/README.md)." > "$work/notes"
    gh release create "$tag" --draft --target "$revision" --title "ZotPub ${revision:0:12}" --notes-file "$work/notes"
  else
    if jq -e --arg sha "$revision" '.draft and .target_commitish != $sha' <<< "$release" >/dev/null; then
      echo "Release draft $tag targets a different commit." >&2
      return 1
    fi
    # Invalidate any old receipt before repairing assets. Keep release notes.
    jq -r '(.body // "") | split("\n") | map(select(startswith("<!-- zotpub-verified-v1 ") | not)) | join("\n")' \
      <<< "$release" > "$work/notes"
    gh release edit "$tag" --notes-file "$work/notes"
  fi
  for file in "$work/tested/"*; do
    asset=${file##*/}
    test -s "$file"
    bytes=$(wc -c < "$file")
    sha=$(sha256sum "$file" | cut -d' ' -f1)
    if ! jq -e --arg name "$asset" --arg digest "sha256:$sha" --argjson bytes "$bytes" \
        'any(.assets[]?; .name == $name and .state == "uploaded" and .size == $bytes and .digest == $digest)' \
        <<< "$release" >/dev/null; then
      gh release upload "$tag" "$file" --clobber
    fi
    gh release download "$tag" --pattern "$asset" --dir "$work/verified"
    cmp "$file" "$work/verified/$asset"
  done
  if [[ $release == null ]] || jq -e '.draft' <<< "$release" >/dev/null; then
    gh release edit "$tag" --draft=false --latest=false
  fi
  weekly_release "$revision" | python3 "$scripts/verify-revision-assets.py" "$revision" "$work/tested" >> "$work/notes"
}
