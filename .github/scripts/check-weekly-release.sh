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

# Only the weekly tag naming its exact target marks a published release.
weekly_revisions() {
  local tags tag object peeled commit
  tags=$(git for-each-ref "$1" HEAD --format='%(refname:strip=2) %(objectname) %(*objectname)' 'refs/tags/weekly-*') || return
  while read -r tag object peeled; do
    commit=${peeled:-$object}
    if [[ "$tag" == "weekly-$commit" ]]; then
      echo "$commit"
    fi
  done <<< "$tags"
}

if [[ "${1:-}" == confirm ]]; then
  # A failed publish job may be retried after a newer workflow has finished.
  git merge-base --is-ancestor HEAD refs/remotes/origin/main
  released=$(weekly_revisions --contains)
  if [[ -z "$released" ]]; then
    echo "publish=true" >> "$GITHUB_OUTPUT"
  fi
  exit 0
fi

history=("$revision")
scanned=$(git for-each-ref --format='%(contents:subject)' "$scan_ref")
if [[ -n "$scanned" ]]; then
  history+=("^$scanned")
fi
released=$(weekly_revisions --merged)
for commit in $released; do
  history+=("^$commit")
done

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
  echo "revision=$revision" >> "$GITHUB_OUTPUT"
elif [[ -n "$commits" ]]; then
  save_scan "$revision"
fi
