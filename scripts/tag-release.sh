#!/usr/bin/env bash
# Tag the checked-out main commit with the next free plugin version and push it.
#
# Usage: scripts/tag-release.sh [--no-push]   (from a full clone whose origin is the repository)
#
# The script prints the version (X.Y.Z) on stdout and nothing else. It prints
# nothing when it skips. Progress and git output go to stderr.
#
# - The tag is `<name>--vX.Y.Z`, the format of `claude plugin tag`, where
#   <name> is the `name` in .claude-plugin/plugin.json.
# - Skip (exit 0) when HEAD's subject starts with `chore(release):`, or when
#   HEAD already has a `<name>--v*` tag.
# - Start from the `version` in .claude-plugin/plugin.json and bump the patch
#   until its tag is not taken, local or on origin. A pull request that raises
#   the minor or major version gets that version when its tag is free.
# - When the version changes, set it in plugin.json (and in the marketplace
#   entry when that entry has a `version`), in one `chore(release): vX.Y.Z`
#   commit by github-actions[bot].
# - Make the annotated tag with the message `<name> X.Y.Z`. Unless --no-push,
#   push main and the tag with `--atomic`. When origin refuses main (a newer
#   merge landed first), it refuses the tag too.
set -euo pipefail

push=1
case "${1:-}" in
  "") ;;
  --no-push) push=0 ;;
  *)
    echo 'usage: scripts/tag-release.sh [--no-push]' >&2
    exit 2
    ;;
esac

# Keep stdout for the chosen version.
exec 3>&1 1>&2

cd "$(git rev-parse --show-toplevel)"
manifest=.claude-plugin/plugin.json
marketplace=.claude-plugin/marketplace.json

# The first top-level `"<key>": "<value>"` line of a JSON file. The manifests
# keep one key per line, two spaces deep.
field() {
  sed -nE "s/^  \"$1\": \"([^\"]*)\",?\$/\\1/p" "$2" | awk 'NR == 1'
}

name=$(field name "$manifest")
current=$(field version "$manifest")
if [[ -z "$name" ]]; then
  echo "$manifest has no top-level name" >&2
  exit 1
fi
if [[ ! "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "$manifest version is not X.Y.Z: $current" >&2
  exit 1
fi

git fetch --tags origin

msg=$(git log -1 --pretty=%s)
if [[ "$msg" == "chore(release):"* ]]; then
  echo "skip: HEAD is already a chore(release): commit"
  exit 0
fi

head_tags=$(git tag --points-at HEAD --list "${name}--v*")
if [[ -n "$head_tags" ]]; then
  echo "skip: HEAD is already tagged ${head_tags//$'\n'/ }"
  exit 0
fi

version="$current"
while git rev-parse -q --verify "refs/tags/${name}--v${version}" >/dev/null; do
  echo "tag ${name}--v${version} is taken"
  IFS=. read -r major minor patch <<<"$version"
  version="${major}.${minor}.$((patch + 1))"
done

# The bot identity goes on each command, so the clone's config stays as it was.
bot=(-c "user.name=github-actions[bot]" -c "user.email=41898282+github-actions[bot]@users.noreply.github.com")

# Set every `"version": "X.Y.Z"` line of a manifest to the new version. The
# write goes through a temp file, so a failed sed leaves the file unchanged.
set_version() {
  local tmp
  tmp=$(mktemp)
  sed -E "s/^( *\"version\": \")[0-9]+\.[0-9]+\.[0-9]+(\",?)\$/\\1${version}\\2/" "$1" >"$tmp"
  cat "$tmp" >"$1"
  rm -f "$tmp"
}

if [[ "$version" != "$current" ]]; then
  files=("$manifest")
  set_version "$manifest"
  if [[ -f "$marketplace" ]] && grep -qE '^ *"version": ' "$marketplace"; then
    set_version "$marketplace"
    files+=("$marketplace")
  fi
  # Only the version files go in the commit; anything else staged stays staged.
  git "${bot[@]}" commit -m "chore(release): v${version}" -- "${files[@]}"
fi

tag="${name}--v${version}"
git "${bot[@]}" tag -a "$tag" -m "${name} ${version}"
if ((push)); then
  git push --atomic origin HEAD:main "$tag"
fi
echo "$version" >&3
