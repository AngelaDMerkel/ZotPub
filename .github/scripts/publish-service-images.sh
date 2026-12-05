#!/usr/bin/env bash
set -euo pipefail

prefix=${1:?Set the image repository prefix}
revision=${2:?Set the tested revision}
compose=${3:?Set the release Compose output path}
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
services=(library translation)
architectures=(amd64 arm64)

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
for service in "${services[@]}"; do
  docker buildx imagetools create --tag "$prefix-$service:latest" "$(cat "$scratch/$service")"
done
