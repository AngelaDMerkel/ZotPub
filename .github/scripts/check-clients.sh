#!/usr/bin/env bash
# Check the exact client sources without fetching reader modules or installing npm packages.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/../.."
root=$PWD
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

check_client() {
  local client=$1 repo=$2 revision=$3 source="$work/$1" repeated
  local patches=("$root/$client"/*.patch)
  [[ $revision =~ ^[0-9a-f]{40}$ ]] || { echo "Missing $client commit pin." >&2; exit 1; }
  # The builders use this same glob. Independent patches should never need
  # a second edit to an upstream path modified by another patch.
  repeated=$(git apply --numstat "${patches[@]}" | cut -f3 | sort | uniq -d)
  if [[ -n $repeated ]]; then
    printf 'Combine overlapping %s patches for\n%s\n' "$client" "$repeated" >&2
    exit 1
  fi
  git init -q "$source"
  git -C "$source" remote add origin "https://github.com/zotero/$repo.git"
  git -C "$source" fetch -q --depth=1 origin "$revision"
  git -C "$source" checkout -q --detach FETCH_HEAD
  test "$(git -C "$source" rev-parse HEAD)" = "$revision"
  git -C "$source" apply --check --whitespace=error "${patches[@]}"
}

check_client native-ui web-library "$(sed -n 's/^revision=//p' native-ui/build.sh)"
git -C "$work/native-ui" submodule update --init --depth=1 modules/zotero-schema
python3 scripts/update-web-schema.py --check "$work/native-ui/modules/zotero-schema"
check_client connector zotero-connectors "$(sed -n 's/.*zotero-connectors\.git .*origin \([a-f0-9]*\) .*/\1/p' connector/Dockerfile)"
