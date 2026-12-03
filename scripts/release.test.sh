#!/usr/bin/env bash
# Tests of the release chain: scripts/tag-release.sh against a temp bare
# origin, and guards on the workflow files.
#
# The workflow guards fail when a check job of ci.yml is missing from the
# needs of release-gate, when the release job stops needing the gate, when a
# job sets continue-on-error, when CI stops running the gate, when release.yml
# gets a trigger of its own, when its push is not one atomic push after the
# check and before the publish, or when the tag prefix in release.yml no longer
# matches the plugin name.
#
# Usage: bash scripts/release.test.sh   (exits non-zero when a test fails)
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# Git reads an empty global config and no system config, so the host git config
# is never used or changed. The test's own commits name a test author; the
# script's release commit must not inherit it. useConfigOnly stops git from
# making up an identity from the host and user name, as on a CI runner, so a
# commit or tag with no explicit identity fails here too.
export GIT_CONFIG_GLOBAL="$tmp/gitconfig" GIT_CONFIG_NOSYSTEM=1
printf '[user]\n\tuseConfigOnly = true\n' >"$GIT_CONFIG_GLOBAL"
unset GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL GIT_DIR GIT_WORK_TREE
author=(-c user.name=Test -c user.email=test@example.com)
bot='github-actions[bot]'

failures=0
current_test=''

fail() {
  echo "  FAIL: $current_test: $*" >&2
  failures=$((failures + 1))
}

# expect_eq <actual> <expected> <what>
expect_eq() {
  if [[ "$1" != "$2" ]]; then
    fail "$3: expected [$2], got [$1]"
  fi
}

# A plugin manifest in the layout of .claude-plugin/plugin.json.
write_manifest() {
  cat >"$1/.claude-plugin/plugin.json" <<JSON
{
  "name": "acme-tool",
  "displayName": "Acme tool",
  "version": "$2",
  "description": "A made-up plugin.",
  "keywords": ["acme", "mod"]
}
JSON
}

# A marketplace manifest; with a second argument its plugin entry has a version.
write_marketplace() {
  local version_line=''
  if [[ -n "${2:-}" ]]; then
    version_line=$'\n'"      \"version\": \"$2\","
  fi
  cat >"$1/.claude-plugin/marketplace.json" <<JSON
{
  "name": "acme-tool",
  "plugins": [
    {
      "name": "acme-tool",${version_line}
      "source": "./"
    }
  ]
}
JSON
}

# new_repo <name> [marketplace version]: a bare origin and a clone `work` on
# main at plugin version 1.4.0, with the tag script committed and pushed.
new_repo() {
  dir="$tmp/$1"
  origin="$dir/origin.git"
  work="$dir/work"
  mkdir -p "$dir"
  git init -q --bare -b main "$origin"
  git init -q -b main "$work"
  mkdir -p "$work/.claude-plugin" "$work/scripts"
  cp "$root/scripts/tag-release.sh" "$work/scripts/"
  write_manifest "$work" 1.4.0
  write_marketplace "$work" "${2:-}"
  git -C "$work" add .
  git -C "$work" "${author[@]}" commit -q -m 'feat: first'
  git -C "$work" remote add origin "$origin"
  git -C "$work" push -q origin main
}

# Run the tag script in the clone; stdout to $dir/out, stderr to $dir/err.
tag_release() {
  status=0
  (cd "$work" && bash scripts/tag-release.sh "$@") >"$dir/out" 2>"$dir/err" || status=$?
  out=$(cat "$dir/out")
}

commit_change() {
  echo "$1" >"$work/change.txt"
  git -C "$work" add change.txt
  git -C "$work" "${author[@]}" commit -q -m "$1"
}

# The commit a ref points at on origin (tags peeled), or '' when it has none.
remote_ref() {
  git -C "$origin" rev-parse -q --verify "$1^{commit}" 2>/dev/null || true
}

manifest_version() {
  sed -nE 's/^ *"version": "([^"]*)",?$/\1/p' "$1"
}

run() {
  current_test=$1
  echo "test: $1"
  "$2"
}

# --- tag-release.sh ---

first_run_tags_without_commit() {
  new_repo first
  local head
  head=$(git -C "$work" rev-parse HEAD)
  tag_release
  expect_eq "$status" 0 "exit status ($(cat "$dir/err"))"
  expect_eq "$out" 1.4.0 stdout
  expect_eq "$(git -C "$work" rev-parse HEAD)" "$head" HEAD
  expect_eq "$(git -C "$work" cat-file -t acme-tool--v1.4.0)" tag "tag object type"
  expect_eq "$(git -C "$work" tag -l --format='%(contents:subject)' acme-tool--v1.4.0)" "acme-tool 1.4.0" "tag message"
  expect_eq "$(remote_ref refs/tags/acme-tool--v1.4.0)" '' "tag on origin (the script never pushes)"
}

later_commit_bumps_patch() {
  new_repo bump
  tag_release
  commit_change 'feat: second'
  local feature before
  feature=$(git -C "$work" rev-parse HEAD)
  before=$(remote_ref refs/heads/main)
  tag_release
  expect_eq "$status" 0 "exit status ($(cat "$dir/err"))"
  expect_eq "$out" 1.4.1 stdout
  expect_eq "$(git -C "$work" log -1 --pretty=%s)" 'chore(release): v1.4.1' subject
  expect_eq "$(git -C "$work" log -1 --pretty='%an|%cn')" "$bot|$bot" "author and committer"
  expect_eq "$(git -C "$work" rev-parse HEAD^)" "$feature" parent
  expect_eq "$(git -C "$work" config --local user.name || true)" '' "local user.name"
  expect_eq "$(manifest_version "$work/.claude-plugin/plugin.json")" 1.4.1 "plugin.json version"
  expect_eq "$(git -C "$work" show --name-only --pretty= HEAD)" .claude-plugin/plugin.json "files in the release commit"
  expect_eq "$(git -C "$work" status --porcelain)" '' "clean tree"
  expect_eq "$(git -C "$work" rev-parse 'acme-tool--v1.4.1^{commit}')" "$(git -C "$work" rev-parse HEAD)" "tag on the release commit"
  expect_eq "$(remote_ref refs/heads/main)" "$before" "main on origin (the script never pushes)"
  expect_eq "$(remote_ref refs/tags/acme-tool--v1.4.1)" '' "tag on origin (the script never pushes)"
}

marketplace_version_moves_with_the_manifest() {
  new_repo market 1.4.0
  tag_release
  commit_change 'fix: second'
  tag_release
  expect_eq "$out" 1.4.1 stdout
  expect_eq "$(manifest_version "$work/.claude-plugin/marketplace.json")" 1.4.1 "marketplace version"
  expect_eq "$(git -C "$work" show --name-only --pretty= HEAD | tr '\n' ' ')" \
    '.claude-plugin/marketplace.json .claude-plugin/plugin.json ' "files in the release commit"
}

raised_minor_is_released_as_is() {
  new_repo minor
  tag_release
  write_manifest "$work" 1.5.0
  git -C "$work" add .claude-plugin/plugin.json
  git -C "$work" "${author[@]}" commit -q -m 'feat: raise the minor version'
  local head
  head=$(git -C "$work" rev-parse HEAD)
  tag_release
  expect_eq "$out" 1.5.0 stdout
  expect_eq "$(git -C "$work" rev-parse HEAD)" "$head" "no release commit"
  expect_eq "$(git -C "$work" tag --points-at HEAD)" acme-tool--v1.5.0 tag
}

skips_a_release_commit() {
  new_repo loop
  commit_change 'chore(release): v1.4.0'
  tag_release
  expect_eq "$status" 0 "exit status"
  expect_eq "$out" '' stdout
  grep -q 'skip: HEAD is already a chore(release): commit' "$dir/err" || fail "no skip message"
  expect_eq "$(git -C "$work" tag -l)" '' tags
}

skips_a_tagged_head() {
  new_repo tagged
  git -C "$work" "${author[@]}" tag -a build-7 -m 'build 7'
  git -C "$work" tag acme-tool--v1.4.0
  tag_release
  expect_eq "$status" 0 "exit status"
  expect_eq "$out" '' stdout
  grep -q 'skip: HEAD is already tagged acme-tool--v1.4.0' "$dir/err" || fail "no skip message"
}

releases_a_head_with_only_another_tag() {
  new_repo foreign
  git -C "$work" "${author[@]}" tag -a build-7 -m 'build 7'
  tag_release
  expect_eq "$status" 0 "exit status ($(cat "$dir/err"))"
  expect_eq "$out" 1.4.0 stdout
  expect_eq "$(git -C "$work" tag --points-at HEAD | sort | tr '\n' ' ')" 'acme-tool--v1.4.0 build-7 ' tags
}

skips_a_tag_taken_only_on_origin() {
  new_repo taken
  git -C "$work" checkout -q -b side
  commit_change 'feat: side'
  local side
  side=$(git -C "$work" rev-parse HEAD)
  git -C "$work" "${author[@]}" tag -a acme-tool--v1.4.0 -m 'acme-tool 1.4.0'
  git -C "$work" push -q origin acme-tool--v1.4.0
  git -C "$work" tag -d acme-tool--v1.4.0 >/dev/null
  git -C "$work" checkout -q main
  git -C "$work" branch -q -D side
  tag_release
  expect_eq "$status" 0 "exit status ($(cat "$dir/err"))"
  expect_eq "$out" 1.4.1 stdout
  expect_eq "$(remote_ref refs/tags/acme-tool--v1.4.0)" "$side" "taken tag unchanged"
  expect_eq "$(git -C "$work" tag --points-at HEAD)" acme-tool--v1.4.1 "new tag"
}

rejects_an_argument() {
  new_repo usage
  tag_release --push
  expect_eq "$status" 2 "exit status"
  expect_eq "$(git -C "$work" tag -l)" '' tags
}

reads_the_real_manifest() {
  new_repo real
  cp "$root/.claude-plugin/plugin.json" "$root/.claude-plugin/marketplace.json" "$work/.claude-plugin/"
  git -C "$work" add .
  git -C "$work" "${author[@]}" commit -q -m 'feat: real manifest'
  local name version
  name=$(sed -nE 's/^  "name": "([^"]*)",?$/\1/p' "$root/.claude-plugin/plugin.json")
  version=$(manifest_version "$root/.claude-plugin/plugin.json")
  tag_release
  expect_eq "$status" 0 "exit status ($(cat "$dir/err"))"
  expect_eq "$out" "$version" stdout
  expect_eq "$(git -C "$work" tag --points-at HEAD)" "${name}--v${version}" tag
}

# --- workflow guards ---

ci="$root/.github/workflows/ci.yml"
release="$root/.github/workflows/release.yml"

# Top-level job names of a workflow: two-space `<name>:` lines under `jobs:`.
jobs_of() {
  awk '
    /^[^ #]/ { in_jobs = ($0 == "jobs:"); next }
    in_jobs && /^  [^ #][^ ]*:$/ { sub(/^  /, ""); sub(/:$/, ""); print }
  ' "$1"
}

# The body lines of one job of a workflow.
job_body() {
  awk -v job="  $2:" '
    /^[^ #]/ { in_job = 0 }
    /^  [^ #][^ ]*:$/ { in_job = ($0 == job); next }
    in_job { print }
  ' "$1"
}

gate_needs_every_check_job() {
  local needs job
  needs=$(job_body "$ci" release-gate | sed -nE 's/^ *needs: *\[(.*)\] *$/\1/p' | tr -d ' ' | tr ',' '\n' | sort)
  [[ -n "$needs" ]] || fail "release-gate has no needs: [..] line"
  for job in $(jobs_of "$ci"); do
    [[ "$job" == release-gate || "$job" == release ]] && continue
    grep -qx "$job" <<<"$needs" || fail "check job $job is missing from the needs of release-gate"
  done
  job_body "$ci" release-gate | grep -q "if: github.event_name == 'push' && github.ref == 'refs/heads/main'" ||
    fail "release-gate must run only on a push to main"
  job_body "$ci" release | grep -q 'uses: ./.github/workflows/release.yml' || fail "release must call release.yml"
  job_body "$ci" release | grep -qx '    needs: release-gate' || fail "release must need release-gate"
  job_body "$ci" release | grep -qx "    if: needs.release-gate.outputs.current == 'true'" ||
    fail "release must run only when release-gate found the commit at the tip of main"
}

no_job_continues_on_error() {
  local file job
  for file in "$ci" "$release"; do
    for job in $(jobs_of "$file"); do
      if job_body "$file" "$job" | grep -v '^ *#' | grep -q 'continue-on-error:'; then
        fail "job $job of ${file##*/} sets continue-on-error"
      fi
    done
  done
}

# The line number of a step name in release.yml, or 0 when it is missing.
step_line() {
  awk -v want="$1" '$0 ~ "^ *(- )?name: " { sub(/^ *(- )?name: /, ""); if ($0 == want) { print NR; found = 1; exit } }
    END { if (!found) print 0 }' "$release"
}

release_pushes_atomically_after_the_check() {
  grep -qx '        run: git push --atomic origin HEAD:main "$TAG"' "$release" ||
    fail 'release.yml must push with: git push --atomic origin HEAD:main "$TAG"'
  [[ $(grep -v '^ *#' "$release" | grep -c 'git push') == 1 ]] || fail "release.yml must push in one step only"
  local tag check push publish
  tag=$(step_line 'Tag the release locally')
  check=$(step_line 'Check the release commit')
  push=$(step_line 'Push main and the tag')
  publish=$(step_line 'Publish the GitHub Release')
  ((tag > 0 && check > tag && push > check && publish > push)) ||
    fail "release.yml steps must run in this order: tag, check, push, publish (lines $tag $check $push $publish)"
  if grep -v '^ *#' "$root/scripts/tag-release.sh" | grep -q 'git push'; then
    fail "tag-release.sh must not push; release.yml owns the push"
  fi
}

ci_runs_the_gate() {
  job_body "$ci" check | grep -q 'run: bash scripts/check.sh' || fail "the check job must run bash scripts/check.sh"
  grep -q 'bash scripts/release.test.sh' "$root/scripts/check.sh" || fail "scripts/check.sh must run the release tests"
}

release_has_no_trigger_of_its_own() {
  local triggers
  triggers=$(awk '
    /^[^ #]/ { in_on = ($0 == "on:"); next }
    in_on && /^  [^ #]/ { sub(/^  /, ""); print }
  ' "$release")
  expect_eq "$triggers" 'workflow_call:' "triggers of release.yml"
}

release_tag_matches_the_plugin_name() {
  local name
  name=$(sed -nE 's/^  "name": "([^"]*)",?$/\1/p' "$root/.claude-plugin/plugin.json")
  grep -q "tag=${name}--v\${version}" "$release" || fail "release.yml must name the tag ${name}--v<version>"
  grep -q -- "--match '${name}--v\*'" "$release" || fail "release notes must start at the previous ${name}--v tag"
}

run 'tag-release: first run tags the current version with no commit' first_run_tags_without_commit
run 'tag-release: a later commit bumps the patch as github-actions[bot]' later_commit_bumps_patch
run 'tag-release: a marketplace version moves with the manifest' marketplace_version_moves_with_the_manifest
run 'tag-release: a raised minor version is released as is' raised_minor_is_released_as_is
run 'tag-release: skips a chore(release) HEAD' skips_a_release_commit
run 'tag-release: skips a HEAD that has a release tag' skips_a_tagged_head
run 'tag-release: releases a HEAD that has only another tag' releases_a_head_with_only_another_tag
run 'tag-release: skips a tag taken only on origin' skips_a_tag_taken_only_on_origin
run 'tag-release: rejects any argument' rejects_an_argument
run 'tag-release: reads the real plugin manifest' reads_the_real_manifest
run 'ci.yml: release-gate needs every check job; release needs the gate' gate_needs_every_check_job
run 'ci.yml, release.yml: no job sets continue-on-error' no_job_continues_on_error
run 'ci.yml: the check job runs the gate' ci_runs_the_gate
run 'release.yml: workflow_call is its only trigger' release_has_no_trigger_of_its_own
run 'release.yml: one atomic push, after the check and before the publish' release_pushes_atomically_after_the_check
run 'release.yml: the tag matches the plugin name' release_tag_matches_the_plugin_name

if ((failures)); then
  echo "release tests: $failures failure(s)" >&2
  exit 1
fi
echo "release tests: all passed"
