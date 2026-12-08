# AGENTS.md

`my-pr-links` is a Claude Code mod. It draws a band above the prompt that lists the pull requests (GitHub PRs via `gh`, GitLab merge requests via `glab`) that the session and its subagents created or updated, plus the untracked PRs in their branch chains (stack members, marked `in stack`).
The plugin lives at the repo root. User docs are in `README.md`.

## Layout

| Path                              | Content                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `.claude-plugin/plugin.json`      | Plugin manifest: name, `version`, listing fields, `userConfig`                                      |
| `.claude-plugin/marketplace.json` | Marketplace `my-pr-links` with one plugin, `source: "./"`                                           |
| `.claude-plugin/types/`           | Mod API types that Claude Code generates; git-ignored (see below)                                   |
| `hooks/hooks.json`                | Hook module list                                                                                    |
| `hooks/register.tsx`              | Command, `tool.call` tracking (plus the open-PR lookup of a create whose output lost its URL, `createLookupOf`), fetch, stack-member lookups, band render, link open |
| `hooks/prs.ts`                    | Pure logic: URL parse, `gh`/`glab` JSON to rows, group keys, titles, stack chain search, change toasts, `$BROWSER` argv |
| `hooks/fixtures.ts`               | Test data in the shape of `gh` and `glab api` JSON output                                           |
| `hooks/*.test.ts`                 | Unit tests                                                                                          |
| `types/index.d.ts`                | Types of the plugin's own state (`PluginState`)                                                     |
| `.agents/skills/`                 | Repo skill `myprlinks-verify` (`.claude/skills` links here)                                         |
| `scripts/check.sh`                | The gate: release chain tests, unit tests, manifest check and plugin directory check                |
| `scripts/tag-release.sh`          | Release script that CI runs: next free version, `chore(release)` commit and tag, local only         |
| `scripts/release.test.sh`         | Tests of the tag script (temp bare origin) and guards on the workflow files                         |
| `.github/workflows/ci.yml`        | CI on every PR and `main` push: `check` (the gate), then `release-gate` and `release` on `main`     |
| `.github/workflows/release.yml`   | Called by `ci.yml` only (`workflow_call`): tag, check, push, publish the GitHub Release             |
| `.github/actions/setup-claude/`   | Installs the latest Claude Code CLI for the gate in CI                                              |

Claude Code writes `.claude-plugin/types/` beside the mod when it loads the mod from this folder, and writes it again after a Claude Code update. The folder's own `.gitignore` keeps it out of git. The first line of `claude-code/index.d.ts` names the Claude Code version that wrote it. A fresh clone gets the folder on the first load, such as `claude --plugin-dir .`. Do not edit it.

## Commands

Run from the repo root.

| Task                         | Command                                           |
| ---------------------------- | ------------------------------------------------- |
| Full gate (all four checks)  | `bash scripts/check.sh`                           |
| Release chain tests          | `bash scripts/release.test.sh`                    |
| Unit tests                   | `claude plugin test .`                            |
| Manifest and layout check    | `claude plugin validate . --strict`               |
| Plugin directory check       | `claude plugin validate . --profile directory`    |
| Load this copy for a session | `claude --plugin-dir .`                           |

After a code change in a running session, run `/reload-plugins`, or restart `claude`.

## Release

A merge to `main` is a release; nobody tags or publishes by hand. When the `check` job passes on a `main` push and that commit is still the tip of `main`, CI runs `scripts/tag-release.sh`: it bumps the patch of `version` in `.claude-plugin/plugin.json` past every taken tag, commits `chore(release): vX.Y.Z` as `github-actions[bot]` and makes the annotated tag `my-pr-links--vX.Y.Z` (the `claude plugin tag` format), in the runner's checkout only. `release.yml` then runs the gate on that commit, pushes `main` and the tag in one atomic push, and publishes the GitHub Release with the commit list since the previous tag.

- For new behaviour with the old kept, raise the minor version in `plugin.json` in the pull request; for a removed or changed command, env var or behaviour, raise the major. CI releases that version when its tag is free.
- `main` has no ruleset, so the release job pushes with `GITHUB_TOKEN`. A push made with `GITHUB_TOKEN` starts no workflow, so the release commit does not release again.
- Never add a push or tag trigger to `release.yml`, keep every check job in the `needs` of `release-gate`, and keep the one atomic push between the check and the publish: `scripts/release.test.sh` fails otherwise.

## Group keys

A ticket key matches `[A-Z][A-Z0-9]{1,9}-\d+`. The first rule that matches gives the group key:

1. Branch: a key at the start of a path segment (`feature/ABC-123-retry`, `ABC-123-ui`).
2. Conventional-commit scope is a key, also inside a scope list (`feat(ABC-123): …`, `fix(api,ABC-123): …`).
3. The title, or its text after the commit type, starts with `KEY: ` or `[KEY] ` (`ABC-123: x`, `feat: ABC-123: x`). A bare `ABC-123 x` does not count.
4. A description line that starts with the whole word `Refs|Ref|Closes|Fixes|Resolves|Issue|Ticket|Task|Jira` (any case), an optional `:`, then a `,`/`;` list. The first list item that is a whole key wins; a leading `#` and a trailing `.` are dropped (`Refs: ABC-123.`, `Closes #12, ABC-2` gives `ABC-2`). The match never crosses lines.
5. No key, and 2 or more PRs in the band share a source branch that is not `main`, `master`, `develop`, `dev`, `trunk`, `staging` or `production`: the branch name is the key.

Keys in running text never count. A key whose letter part is `CVE`, `UTF`, `SHA`, `ISO`, `HTTP`, `RFC`, `TLS`, `MD` or `GHSA` never counts in any rule (`STANDARD_PREFIXES` in `hooks/prs.ts`). Lowercase keys (`eng-123`) are not supported. Only a lowercase word is a conventional-commit type.
The description is read for rule 4 in `fromGitlab` / `fromGithub` and is not stored. A change to the stored `Pr` shape bumps the `shape` tag of the `snapshot` atom in `hooks/register.tsx`.
Groups show first. Keyless PRs go under a bare `other` header when a group exists. With no group, the band is a plain list with no header.

## Stack members

- Scope exception: the band shows the session's PRs plus the untracked PRs in the branch chain of a tracked PR. It never searches the user's accounts.
- `stackMembersOf` in `hooks/prs.ts` walks the chain (same repo, both ways) through an injected lookup; `register.tsx` supplies the `gh pr list` / `glab api` lookups. The default branches of rule 5 never link a chain. Forks never count.
- A member carries `stackOf` (the URL of the tracked PR that found it). It is derived on each fetch, never added to `created`, never toasted, and never counted toward rule 5.
- Members are for visibility only: `nextOf` (header next action, "you …" text), the group rank and `needsFastRefresh` read tracked PRs only. A group of members only (a member with its own ticket key) has no next action and sorts after the groups with tracked work. The fold-past-12 count includes members.
- Each lookup runs once per fetch for all tracked PRs (`memoLookup`), and each GitLab member is fetched once. A tracked PR in a chain carries the walk on but is not returned or counted toward the 20-member cap.
- Any failed lookup gives that tracked PR no members on that fetch, with no error line, like a failed approvals call.

## Title command contract

- The `task_title_cmd` option (`userConfig` in `plugin.json`, passed as `register(on, options)`) holds the path to one executable. When it is empty, `MY_PR_LINKS_TASK_TITLE_CMD` gives the path. When neither is set, nothing runs.
- `claude plugin configure my-pr-links@my-pr-links` sets the option for an installed copy only; it cannot reach a `--plugin-dir` session, so use the env var there. Tests set it with `test(name, { options: { task_title_cmd } }, body)`.
- The mod runs `<cmd> <KEY>` with no shell, once per ticket key per fetch, with a 2 s timeout and Claude Code's environment.
- Exit 0 and a non-empty first stdout line: that line is the header title. Any other result: no title.
- The mod never calls it for shared-branch groups (rule 5).

## Rules

- Use made-up names only in examples, fixtures, tests and docs: orgs `acme`, `octo-org`; repos `acme/shop-api`, `acme/web`; users `octo-user`; keys `SHOP-214`, `ABC-123`. Never paste real API output, real org, repo or ticket names, or real user logins. The one exception: the `myprlinks-verify` skill adds public PRs of well-known open-source repos at run time.
- Keep the plugin free of one team's conventions. Behaviour that fits only one setup goes behind a generic extension point, such as the title command.
- Fixtures mirror the real JSON shape of `gh pr view --json` and `glab api`: same field names, same nesting.
- Pure logic goes in `hooks/prs.ts` with unit tests. `hooks/register.tsx` holds only the wiring to Claude Code.
- Every exported function, type and constant has a JSDoc block.

## Definition of done

A change is done when:

- `bash scripts/check.sh` passes.
- New pure logic in `hooks/prs.ts` has unit tests.
- A behaviour change passes the repo skill `myprlinks-verify`.
- CI is green on the pull request.
- The pull request into `main` is merged with a merge commit. The merge is the release: the `release` job of that `main` run publishes `my-pr-links--vX.Y.Z`; nobody tags by hand.

## Skills

- `myprlinks-verify` (`.agents/skills/myprlinks-verify/SKILL.md`): drive a real session with this copy loaded and capture proof per scenario. Run it after a behaviour change, before the merge.
