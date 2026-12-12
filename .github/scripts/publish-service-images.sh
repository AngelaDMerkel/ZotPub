#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/weekly-release-assets.sh"

prefix=${1:?Set the image repository prefix}
revision=${2:?Set the tested revision}
compose=${3:?Set the release Compose output path}
archive=${4:?Set the tested Connector ZIP path}
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
services=(library translation)
architectures=(amd64 arm64)
connector="$prefix-connector:$revision"
test "$(git rev-parse HEAD)" = "$revision"
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$connector")" = "$revision"
test -s "$archive"

# A release archive must contain both tested variants of both services.
for service in "${services[@]}"; do
  for arch in "${architectures[@]}"; do
    tag="$prefix-$service:$revision-$arch"
    identity=$(docker image inspect --format '{{.Os}}/{{.Architecture}} {{index .Config.Labels "org.opencontainers.image.revision"}}' "$tag")
    if [[ "$identity" != "linux/$arch $revision" ]]; then
      echo "Unexpected platform or revision for $tag: $identity" >&2
      exit 1
    fi
  done
done

for service in "${services[@]}"; do
  repo="$prefix-$service"
  leaves=()
  for arch in "${architectures[@]}"; do
    tag="$repo:$revision-$arch"
    docker push "$tag"
    leaf=$(docker image inspect --format '{{json .RepoDigests}}' "$tag" |
      jq -er --arg repo "$repo" 'map(select(startswith($repo + "@sha256:"))) | unique | select(length == 1) | .[0]')
    leaves+=("$leaf")
  done
  # Pin the index digest returned by this write. Each descriptor must point
  # to the exact leaf that passed the release suite for its platform.
  docker buildx imagetools create --tag "$repo:$revision" --metadata-file "$scratch/index.json" "${leaves[@]}"
  digest=$(jq -er '."containerimage.descriptor".digest | select(test("^sha256:[0-9a-f]{64}$"))' "$scratch/index.json")
  ref="$repo@$digest"
  docker buildx imagetools inspect --raw "$ref" |
    jq -e --arg amd64 "${leaves[0]#*@}" --arg arm64 "${leaves[1]#*@}" '
      (.manifests | map([.platform.os, .platform.architecture, .digest]) | sort)
      == [["linux", "amd64", $amd64], ["linux", "arm64", $arm64]]' >/dev/null
  echo "$ref" > "$scratch/$service"
done

library=$(cat "$scratch/library")
translation=$(cat "$scratch/translation")
sed -e "s|ghcr.io/angeladmerkel/zotpub-library:latest|$library|g" \
    -e "s|ghcr.io/angeladmerkel/zotpub-translation:latest|$translation|g" compose.yaml > "$compose"
grep -Fq "$library" "$compose"
grep -Fq "$translation" "$compose"
docker push "$connector"
publish_assets "$revision" "$scratch" "$compose" compose.volume.yaml "$archive"

# All three revision assets have been downloaded and matched byte-for-byte.
# Save the completion receipt only once every mutable tag has been promoted.
for service in "${services[@]}"; do
  docker buildx imagetools create --tag "$prefix-$service:latest" "$(cat "$scratch/$service")"
done
docker tag "$connector" "$prefix-connector:latest"
docker push "$prefix-connector:latest"
gh release edit "weekly-$revision" --latest --notes-file "$scratch/notes"
