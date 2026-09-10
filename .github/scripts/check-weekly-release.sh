#!/usr/bin/env bash
set -euo pipefail

revision=$(git rev-parse HEAD)
scan_tag=ci/weekly-scanned
scan_ref=refs/tags/$scan_tag
# The tag points to the main revision being checked. Its annotation records how
# far the scan completed, including the lower bound saved before the first run.
save_scan() {
  local previous
  previous=$(git for-each-ref --format='%(objectname)' "$scan_ref")
  git -c user.name=github-actions -c user.email=github-actions@users.noreply.github.com \
    tag --force --annotate "$scan_tag" "$revision" --message "$1"
  git push --force-with-lease="$scan_ref:$previous" origin "$scan_ref"
}

history=("$revision")
scanned=$(git for-each-ref --format='%(contents:subject)' "$scan_ref")
if [[ -n "$scanned" ]]; then
  history+=("^$scanned")
fi
# A release tag names its exact commit. Other weekly tags may be used by maintainers.
release_tags=$(git for-each-ref --merged HEAD --format='%(refname:strip=2) %(objectname) %(*objectname)' 'refs/tags/weekly-*')
while read -r tag object peeled; do
  commit=${peeled:-$object}
  if [[ "$tag" == "weekly-$commit" ]]; then
    history+=("^$commit")
  fi
done <<< "$release_tags"

if (( ${#history[@]} == 1 )); then
  base=$(git rev-list --first-parent -1 --before='7 days ago' HEAD)
  if [[ -z "$base" ]]; then
    base=$(git rev-list --first-parent HEAD | tail -1)
  fi
  save_scan "$base"
  history+=("^$base")
fi

merge=$(git rev-list --first-parent --merges -1 "${history[@]}")
if [[ -z "$merge" ]]; then
  # Squash and rebase merges have one parent. Only inspect commits since the checkpoint.
  commits=$(git rev-list --first-parent "${history[@]}")
  for commit in $commits; do
    merge=$(gh api --paginate "repos/$GITHUB_REPOSITORY/commits/$commit/pulls" \
      --jq '.[] | select(.merged_at != null and .base.ref == "main") | .number')
    if [[ -n "$merge" ]]; then
      break
    fi
  done
fi

if [[ -n "$merge" ]]; then
  echo "publish=true" >> "$GITHUB_OUTPUT"
  echo "REVISION=$revision" >> "$GITHUB_ENV"
elif [[ -n "$commits" ]]; then
  save_scan "$revision"
fi
