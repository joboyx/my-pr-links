import { atom, read, update } from 'claude-code';
import type {
  EngineInterface,
  ProcessRunInit,
  Register,
  RenderChildren,
  SessionMessage,
} from 'claude-code';

import {
  ageOf,
  approvalsText,
  browserArgv,
  buildGroups,
  changesOf,
  CI_TEXT,
  createLookupOf,
  trackedUrls,
  fromGithub,
  fromGitlab,
  githubStackCandidates,
  gitlabStackCandidates,
  hasHeaders,
  hoverScopeOf,
  isFinished,
  isReadyUnapproved,
  isWorkBranch,
  listedPrUrlOf,
  listText,
  LOOK,
  memoLookup,
  needsFastRefresh,
  nextOf,
  outcomeOf,
  parsePrUrl,
  rowMarkOf,
  runDirOf,
  stackMembersOf,
} from './prs';
import type {
  Announced,
  CreateLookup,
  GithubPrListItem,
  GithubPrView,
  GitlabMrApprovals,
  GitlabMrItem,
  GitlabMrListItem,
  LookupMemo,
  Pr,
  PrGroup,
  PrLink,
  Next,
  Snapshot,
  StackLookup,
} from './prs';

/**
 * PR band: the pull requests (GitHub PRs and GitLab merge requests) this session
 * (or one of its subagents) created or updated, plus the untracked PRs in
 * their branch chains (marked `in stack`), above the prompt, grouped by
 * ticket key or shared source branch and fetched one by one with `glab` and
 * `gh`. Click a PR to open it in the host browser, or its CI cell to open
 * the pipeline or checks page; `list` prints the full titles. A toast says
 * when a PR merges, closes, fails CI or becomes ready to merge.
 * `/my-pr-links` shows or hides the band, `list` prints every PR of the last
 * fetch, `refresh` fetches now, `open <ref> [ci]` opens a PR or its CI page,
 * `add <url>` adds a PR the session did not touch. The `task_title_cmd`
 * option, else `MY_PR_LINKS_TASK_TITLE_CMD`, names an executable that prints
 * the header title of a ticket key.
 */

const STALE_MS = 3 * 60 * 1000;
// Stale sooner while a PR is about to change: CI running or ready to merge.
const ACTIVE_STALE_MS = 60 * 1000;
// How often the band checks whether its snapshot is stale.
const TICK_MS = 60 * 1000;
// Past this many PRs in the snapshot, a finished group shows its header line only.
const MAX_BAND_ROWS = 12;
// How long the title command may run for one ticket key.
const TITLE_TIMEOUT_MS = 2000;
// How long one `gh` or `glab` call may run.
const CLI_TIMEOUT_MS = 30000;
// How long a browser opener gets to fail before it counts as started.
const START_CHECK_MS = 500;

const ARGUMENT_HINT = '[list | refresh | open <ref> [ci] | add <url>]';

const GITHUB_VIEW_FIELDS =
  'number,title,body,url,isDraft,state,headRefName,baseRefName,reviewDecision,statusCheckRollup,mergeStateStatus,latestReviews';
// The chain lookup also reads whether a PR comes from a fork.
const GITHUB_LIST_FIELDS = `${GITHUB_VIEW_FIELDS},isCrossRepository`;

const isHidden = atom({ plugin: 'my-pr-links', key: 'isHidden' } as const, false);
const snapshot = atom({ plugin: 'my-pr-links', key: 'snapshot' } as const, null, {
  shape: 'prs-6',
});
const created = atom({ plugin: 'my-pr-links', key: 'created' } as const, []);

// One refresh at a time per session; later callers share the running one and
// set `isPending`, so it fetches once more when done.
let inFlight: Promise<Snapshot> | undefined;
let isPending = false;
// The states each PR's toasts announced in this session, by URL.
let announced: Announced = {};

/**
 * What one PR's fetch found: the PR, an error line when its call failed, or
 * neither when its CLI is not installed.
 */
type PrResult = { pr?: Pr; error?: string };

/**
 * What a JSON call returned: its parsed output, or an error line for the band.
 */
type JsonResult = { value: unknown } | { error: string };

/**
 * The part of `gh auth status --json hosts --hostname github.com` the fetch
 * reads: each github.com login, whether its token works, and which is active.
 */
type GhAuthStatus = {
  hosts?: Record<string, { login: string; state: string; active: boolean }[]>;
};

/**
 * The github.com accounts one snapshot can run `gh` as: the logins whose
 * token works, the active one among them, and each other login's token,
 * read on first use and kept only for that snapshot.
 */
type GithubAuth = {
  logins: string[];
  active?: string;
  tokens: Map<string, Promise<string | undefined>>;
};

const NEXT_LOOK: Record<Next['kind'], { color: string; bold: boolean }> = {
  failing: { color: 'error', bold: true },
  you: { color: 'warning', bold: true },
  waiting: { color: 'inactive', bold: false },
  done: { color: 'merged', bold: false },
};

/**
 * Runs a CLI call that prints JSON. Resolves `undefined` when the binary
 * cannot start (a machine without that CLI), an error line when it times
 * out, exits non-zero or prints something other than JSON.
 */
async function jsonCall(
  $: EngineInterface,
  argv: string[],
  init?: ProcessRunInit,
): Promise<JsonResult | undefined> {
  const tool = argv[0] ?? '';
  const timeoutMs = init?.timeoutMs ?? CLI_TIMEOUT_MS;
  const startedAt = await $.clock.now();
  let out;
  try {
    out = await $.process.run(argv, { ...init, timeoutMs });
  } catch {
    // `process.run` rejects when the command cannot start or still runs at its
    // timeout; the time it took tells the two apart.
    if ((await $.clock.now()) - startedAt < timeoutMs) return undefined;
    return { error: `${tool}: timed out after ${timeoutMs / 1000} s` };
  }
  if (out.exitCode !== 0) {
    const line = out.stderr
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean);
    return { error: `${tool}: ${(line ?? `exit ${out.exitCode}`).slice(0, 80)}` };
  }
  try {
    return { value: JSON.parse(out.stdout) as unknown };
  } catch {
    return { error: `${tool}: unparseable JSON` };
  }
}

/**
 * `glab api` arguments for a path on the PR's GitLab host.
 */
function glabApi(link: PrLink, path: string): string[] {
  return link.host === 'gitlab.com'
    ? ['glab', 'api', path]
    : ['glab', 'api', path, '--hostname', link.host];
}

/**
 * Fetches one GitLab MR (with its head pipeline) and its approvals. The
 * approvals are left out when their call fails.
 */
async function fetchGitlab($: EngineInterface, link: PrLink): Promise<PrResult> {
  const path = `projects/${encodeURIComponent(link.projectPath)}/merge_requests/${link.iid}`;
  const [found, approvals] = await Promise.all([
    jsonCall($, glabApi(link, path)),
    jsonCall($, glabApi(link, `${path}/approvals`)),
  ]);
  if (!found) return {};
  if ('error' in found) return { error: found.error };
  const given =
    approvals && 'value' in approvals ? (approvals.value as GitlabMrApprovals) : undefined;
  return mapped('glab', link, () => fromGitlab(found.value as GitlabMrItem, given));
}

/**
 * Maps one PR's JSON with `map`. JSON of a shape the mapping cannot read
 * gives an error line that names the PR, so the other PRs still show.
 */
function mapped(tool: string, link: PrLink, map: () => Pr): PrResult {
  try {
    return { pr: map() };
  } catch {
    return { error: `${tool}: unexpected JSON for ${link.projectPath}${link.ref}` };
  }
}

/**
 * The github.com accounts `gh` is logged in to with a working token, read
 * once per snapshot and only when one of `urls` is a GitHub PR. No logins
 * when `gh auth status` fails or `gh` is missing, so each PR is fetched as
 * the active account alone.
 */
async function githubAuthOf($: EngineInterface, urls: readonly string[]): Promise<GithubAuth> {
  if (!urls.some((url) => parsePrUrl(url)?.provider === 'github'))
    return { logins: [], tokens: new Map() };
  return githubAccounts($);
}

/**
 * The github.com accounts `gh` is logged in to with a working token (see
 * `githubAuthOf`); no logins when `gh auth status` fails or `gh` is missing.
 */
async function githubAccounts($: EngineInterface): Promise<GithubAuth> {
  const none: GithubAuth = { logins: [], tokens: new Map() };
  const found = await jsonCall($, [
    'gh',
    'auth',
    'status',
    '--json',
    'hosts',
    '--hostname',
    'github.com',
  ]);
  if (!found || 'error' in found) return none;
  const accounts = (found.value as GhAuthStatus).hosts?.['github.com'] ?? [];
  const working = accounts.filter((a) => a.state === 'success');
  return {
    logins: working.map((a) => a.login),
    active: working.find((a) => a.active)?.login,
    tokens: new Map(),
  };
}

/**
 * The order to try the accounts in for a PR of `owner`: the login named
 * like the owner (any case), then the active login, then the others.
 */
function githubCandidatesOf(auth: GithubAuth, owner: string): string[] {
  const own = auth.logins.filter((l) => l.toLowerCase() === owner.toLowerCase());
  const active = auth.active ? [auth.active] : [];
  return [...new Set([...own, ...active, ...auth.logins])];
}

/**
 * Reads the token of one github.com login with `gh auth token`; `undefined`
 * when `gh` cannot give it, so that account is skipped.
 */
async function readGithubToken($: EngineInterface, login: string): Promise<string | undefined> {
  try {
    const out = await $.process.run([
      'gh',
      'auth',
      'token',
      '--hostname',
      'github.com',
      '--user',
      login,
    ]);
    const token = out.stdout.trim();
    return out.exitCode === 0 && token ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * How one `gh` call runs as `login`: plainly for the active account, else
 * with that account's token in `GH_TOKEN` (read once per snapshot);
 * `undefined` when the token cannot be read.
 */
async function githubRunAs(
  $: EngineInterface,
  auth: GithubAuth,
  login: string,
): Promise<ProcessRunInit | undefined> {
  if (login === auth.active) return {};
  let token = auth.tokens.get(login);
  if (!token) {
    token = readGithubToken($, login);
    auth.tokens.set(login, token);
  }
  const value = await token;
  return value ? { env: { GH_TOKEN: value } } : undefined;
}

/**
 * Runs one `gh` JSON call about a repo of `owner` (empty when unknown) as
 * each candidate account in turn until one succeeds, each with `init` (its
 * working directory). When every account fails, the first attempt's error
 * line; with no account to try, one plain call as the active account;
 * `undefined` when `gh` cannot start.
 */
async function githubJson(
  $: EngineInterface,
  owner: string,
  auth: GithubAuth,
  argv: string[],
  init: ProcessRunInit = {},
): Promise<JsonResult | undefined> {
  let firstError: string | undefined;
  for (const login of githubCandidatesOf(auth, owner)) {
    const runAs = await githubRunAs($, auth, login);
    if (!runAs) continue;
    const found = await jsonCall($, argv, { ...init, ...runAs });
    if (!found || 'value' in found) return found;
    firstError ??= found.error;
  }
  if (firstError) return { error: firstError };
  return jsonCall($, argv, init);
}

/**
 * The owner part of a PR link's repo, for `githubJson`.
 */
const ownerOf = (link: PrLink) => link.projectPath.split('/')[0] ?? '';

/**
 * Fetches one GitHub pull request with its checks and review decision, as
 * an account that can read it (see `githubJson`).
 */
async function fetchGithub($: EngineInterface, link: PrLink, auth: GithubAuth): Promise<PrResult> {
  const argv = ['gh', 'pr', 'view', link.url, '--json', GITHUB_VIEW_FIELDS];
  const found = await githubJson($, ownerOf(link), auth, argv);
  if (!found) return {};
  if ('error' in found) return { error: found.error };
  return mapped('gh', link, () => fromGithub(found.value as GithubPrView));
}

/**
 * The chain lookup of a GitHub repo (`gh pr list -R`): `--head <branch>
 * --state all` for a parent, `--base <branch> --state open` for children,
 * with the view fields plus `isCrossRepository`.
 */
function githubLookup(
  $: EngineInterface,
  link: PrLink,
  auth: GithubAuth,
): StackLookup<GithubPrListItem> {
  return async ({ by, branch }) => {
    const found = await githubJson($, ownerOf(link), auth, [
      'gh',
      'pr',
      'list',
      '-R',
      `${link.host}/${link.projectPath}`,
      by === 'source' ? '--head' : '--base',
      branch,
      '--state',
      by === 'source' ? 'all' : 'open',
      '--json',
      GITHUB_LIST_FIELDS,
    ]);
    return found && 'value' in found ? githubStackCandidates(found.value) : undefined;
  };
}

/**
 * The chain lookup of a GitLab project (`glab api …/merge_requests?`):
 * `source_branch=<branch>&state=all` for a parent,
 * `target_branch=<branch>&state=opened` for children.
 */
function gitlabLookup($: EngineInterface, link: PrLink): StackLookup<GitlabMrListItem> {
  const path = `projects/${encodeURIComponent(link.projectPath)}/merge_requests`;
  return async ({ by, branch }) => {
    const query =
      by === 'source'
        ? `source_branch=${encodeURIComponent(branch)}&state=all`
        : `target_branch=${encodeURIComponent(branch)}&state=opened`;
    const found = await jsonCall($, glabApi(link, `${path}?${query}`));
    return found && 'value' in found ? gitlabStackCandidates(found.value) : undefined;
  };
}

/**
 * The chain lookups of one fetch, shared by every tracked PR (see
 * `memoLookup`), one memo per provider.
 */
type LookupMemos = {
  github: LookupMemo<GithubPrListItem>;
  gitlab: LookupMemo<GitlabMrListItem>;
};

/**
 * What the chain search of one tracked PR found: GitHub member rows (from
 * the list output), GitLab member URLs (fetched afterwards), or `undefined`
 * when a call failed.
 */
type Chain = { pr: Pr; rows?: Pr[]; gitlabUrls?: string[] };

/**
 * Walks the branch chain of one tracked PR (see `stackMembersOf`) through
 * the fetch's shared lookups. Tracked PRs (`isKnown`) carry the chain on but
 * are never members.
 */
async function chainOf(
  $: EngineInterface,
  pr: Pr,
  auth: GithubAuth,
  memos: LookupMemos,
  isKnown: (url: string) => boolean,
): Promise<Chain> {
  const link = parsePrUrl(pr.url);
  if (!link) return { pr, rows: [] };
  const repo = `${link.host}/${link.projectPath}`;
  if (link.provider === 'github') {
    const lookup = memoLookup(memos.github, repo, githubLookup($, link, auth));
    const found = await stackMembersOf(pr, lookup, isKnown);
    try {
      return { pr, rows: found?.map((c) => fromGithub(c.item)) };
    } catch {
      return { pr };
    }
  }
  const lookup = memoLookup(memos.gitlab, repo, gitlabLookup($, link));
  const found = await stackMembersOf(pr, lookup, isKnown);
  return { pr, gitlabUrls: found?.map((c) => c.url) };
}

/**
 * Fetches each GitLab member once, like a tracked MR (for its pipeline and
 * approvals), by URL; a member whose fetch fails is missing from the map.
 */
async function fetchGitlabMembers($: EngineInterface, urls: string[]): Promise<Map<string, Pr>> {
  const unique = [...new Set(urls)];
  const results = await Promise.all(
    unique.map(async (url) => {
      const link = parsePrUrl(url);
      return link ? (await fetchGitlab($, link)).pr : undefined;
    }),
  );
  const byUrl = new Map<string, Pr>();
  unique.forEach((url, i) => {
    const pr = results[i];
    if (pr) byUrl.set(url, pr);
  });
  return byUrl;
}

/**
 * The stack members of every tracked PR, each once, as rows marked with
 * `stackOf`: a member two tracked PRs share keeps the first finder; a
 * tracked PR is never a member. Each chain lookup runs once per fetch, and
 * each GitLab member is fetched once. Any failed call gives that tracked PR
 * no members and no error line.
 */
async function stackMembers(
  $: EngineInterface,
  tracked: Pr[],
  urls: readonly string[],
  auth: GithubAuth,
): Promise<Pr[]> {
  const known = new Set([...urls, ...tracked.map((m) => m.url)]);
  const memos: LookupMemos = { github: new Map(), gitlab: new Map() };
  const chains = await Promise.all(
    tracked.map((pr) => chainOf($, pr, auth, memos, (url) => known.has(url))),
  );
  const fetched = await fetchGitlabMembers($, chains.flatMap((c) => c.gitlabUrls ?? []));

  const byUrl = new Map<string, Pr>();
  for (const chain of chains) {
    const gitlab = chain.gitlabUrls?.map((url) => fetched.get(url));
    const rows = chain.rows ?? (gitlab?.every(Boolean) ? (gitlab as Pr[]) : []);
    for (const m of rows) if (!byUrl.has(m.url)) byUrl.set(m.url, { ...m, stackOf: chain.pr.url });
  }
  return [...byUrl.values()];
}

/**
 * Fetches one created PR from its provider.
 */
async function fetchPr($: EngineInterface, url: string, auth: GithubAuth): Promise<PrResult> {
  const link = parsePrUrl(url);
  if (!link) return {};
  return link.provider === 'gitlab' ? fetchGitlab($, link) : fetchGithub($, link, auth);
}

/**
 * The header title of one ticket key from the title command: the trimmed
 * first line it prints when it exits 0, else `undefined` (non-zero exit,
 * empty output, timeout or a command that cannot start).
 */
async function titleOf($: EngineInterface, command: string, key: string): Promise<string | undefined> {
  try {
    const out = await $.process.run([command, key], { timeoutMs: TITLE_TIMEOUT_MS });
    const line = out.stdout.split('\n')[0]?.trim();
    return out.exitCode === 0 && line ? line : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The header title of each ticket key, from the title command run as
 * `<cmd> <KEY>` (no shell) once per key. The command is the `task_title_cmd`
 * option (`titleOption`) when it is set, else the executable that
 * `MY_PR_LINKS_TASK_TITLE_CMD` names. No titles when neither is set; a key
 * the command gives no title for stays untitled.
 */
async function ticketTitles(
  $: EngineInterface,
  keys: readonly string[],
  titleOption: string,
): Promise<Record<string, string>> {
  if (keys.length === 0) return {};
  const command = titleOption || (await $.env.get('MY_PR_LINKS_TASK_TITLE_CMD'))?.trim();
  if (!command) return {};
  const found = await Promise.all(keys.map((key) => titleOf($, command, key)));
  const titles: Record<string, string> = {};
  keys.forEach((key, i) => {
    const title = found[i];
    if (title) titles[key] = title;
  });
  return titles;
}

/**
 * Fetches each created PR, then the untracked PRs in their branch chains
 * (stack members), groups them with the stack bases of the previous
 * snapshot, and saves the snapshot to the state the band draws. Toasts the
 * tracked PRs that merged, closed, failed CI or became ready to merge since
 * the previous snapshot. `titleOption` is the `task_title_cmd` option, empty
 * when unset.
 */
async function fetchSnapshot(
  $: EngineInterface,
  urls: readonly string[],
  titleOption: string,
): Promise<Snapshot> {
  const fetchedAt = await $.clock.now();
  const auth = await githubAuthOf($, urls);
  const results = await Promise.all(urls.map((url) => fetchPr($, url, auth)));
  const tracked = results.flatMap((r) => (r.pr ? [r.pr] : []));
  const errors = [...new Set(results.flatMap((r) => (r.error ? [r.error] : [])))];
  const prs = [...tracked, ...(await stackMembers($, tracked, urls, auth))];

  const keys = [...new Set(prs.flatMap((m) => (m.ticket ? [m.ticket] : [])))];
  // The previous snapshot keeps a stacked PR after its base once the base merged.
  const previous = allPrs(await read($, snapshot));
  const groups = buildGroups(prs, await ticketTitles($, keys, titleOption), previous);

  const snap: Snapshot = { fetchedAt, groups, errors };
  await update($, snapshot, () => snap);
  const changes = changesOf(previous, allPrs(snap), announced);
  announced = changes.announced;
  if (changes.text) $.ui.toast(changes.text);
  return snap;
}

/**
 * Fetches the created PRs, then once more when a refresh was asked for while
 * the fetch ran (a PR created meanwhile); several such asks share one fetch.
 */
async function fetchCurrent($: EngineInterface, titleOption: string): Promise<Snapshot> {
  try {
    let snap = await fetchSnapshot($, await read($, created), titleOption);
    while (isPending) {
      isPending = false;
      snap = await fetchSnapshot($, await read($, created), titleOption);
    }
    return snap;
  } finally {
    // Cleared in the same step as the last `isPending` check, so a later ask starts a new fetch.
    inFlight = undefined;
    isPending = false;
  }
}

/**
 * Refreshes the snapshot, or joins the refresh already running and asks it
 * for one more fetch.
 */
function refresh($: EngineInterface, titleOption: string): Promise<Snapshot> {
  if (inFlight) {
    isPending = true;
    return inFlight;
  }
  inFlight = fetchCurrent($, titleOption);
  return inFlight;
}

/**
 * Runs work that nobody awaits (a refresh from a tool call, the tick, the
 * backfill or `add`). A failure shows as an error line in the band.
 */
function inBackground($: EngineInterface, work: Promise<unknown>): void {
  void work.catch(async (error: unknown) => {
    const line = `my-pr-links: ${reasonOf(error)}`.slice(0, 120);
    const now = await $.clock.now();
    await update($, snapshot, (was) => ({
      fetchedAt: was?.fetchedAt ?? now,
      groups: was?.groups ?? [],
      errors: [...new Set([...(was?.errors ?? []), line])],
    }));
  });
}

/**
 * The message of a caught error, for an error line.
 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Adds the URLs not yet tracked to the session's tracked PRs. Resolves
 * whether any was new.
 */
async function track($: EngineInterface, urls: string[]): Promise<boolean> {
  const known = await read($, created);
  const fresh = urls.filter((url) => !known.includes(url));
  if (fresh.length === 0) return false;
  await update($, created, (was) => [...was, ...fresh.filter((url) => !was.includes(url))]);
  return true;
}

/**
 * The current branch of the git checkout `init.cwd` names; `undefined` when
 * git fails or HEAD is detached.
 */
async function currentBranchOf($: EngineInterface, init: ProcessRunInit): Promise<string | undefined> {
  try {
    const out = await $.process.run(['git', 'branch', '--show-current'], init);
    const branch = out.stdout.trim();
    return out.exitCode === 0 && branch ? branch : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The URL of the open PR a create without a printed URL made (see
 * `createLookupOf`), looked up in `target.repo` by source branch:
 * `gh pr list --head <branch> --state open` (as each account in turn) or
 * `glab mr list --source-branch <branch>`. The calls run in `target.dir`
 * joined to `cwd`, the directory the create call started in (`runDirOf`),
 * so a missing repo or branch comes from that checkout.
 * `undefined` when a call fails, no open PR matches, or the branch is a
 * default branch such as `main` (its open PRs are not the session's); no
 * error line.
 */
async function lookupCreated(
  $: EngineInterface,
  target: CreateLookup,
  cwd?: string,
): Promise<string | undefined> {
  const dir = runDirOf(cwd, target.dir);
  const init: ProcessRunInit = dir ? { cwd: dir } : {};
  const branch = target.branch ?? (await currentBranchOf($, init));
  if (!branch || !isWorkBranch(branch)) return undefined;
  const repo = target.repo ? ['-R', target.repo] : [];
  let found: JsonResult | undefined;
  if (target.cli === 'glab') {
    const argv = ['glab', 'mr', 'list', ...repo, '--source-branch', branch, '--output', 'json'];
    found = await jsonCall($, argv, init);
  } else {
    const argv = ['gh', 'pr', 'list', ...repo, '--head', branch, '--state', 'open'];
    // `[HOST/]OWNER/REPO`: the owner picks the account to try first.
    const owner = target.repo?.split('/').at(-2) ?? '';
    const auth = await githubAccounts($);
    found = await githubJson($, owner, auth, [...argv, '--json', 'url', '--limit', '1'], init);
  }
  return found && 'value' in found ? listedPrUrlOf(found.value) : undefined;
}

/**
 * Looks up the PR a create without a printed URL made (`lookupCreated`, from
 * `cwd`, the directory the create call started in; from Claude Code's own
 * directory when `cwd` is unset), then tracks it and fetches when it is new.
 */
async function trackLookedUp(
  $: EngineInterface,
  target: CreateLookup,
  cwd: string | undefined,
  titleOption: string,
): Promise<void> {
  const url = await lookupCreated($, target, cwd);
  if (url && (await track($, [url]))) await refresh($, titleOption);
}

/**
 * What the tool uses of a transcript created or updated: the PR URLs
 * (`trackedUrls`) and, for each `gh pr create` or `glab mr create` whose
 * output printed none, its lookup target (`createLookupOf`). Also those of
 * each agent that an Agent tool use started there, nested agents included.
 * `seen` holds the agent ids already read. An agent that the session cannot
 * read is skipped.
 */
async function createdInTranscript(
  $: EngineInterface,
  messages: readonly SessionMessage[],
  seen: Set<string>,
): Promise<{ urls: string[]; lookups: CreateLookup[] }> {
  const urls: string[] = [];
  const lookups: CreateLookup[] = [];
  for (const use of messages.flatMap((m) => m.toolUses)) {
    const text = use.text ?? '';
    const found = trackedUrls(use.tool, use.input, text);
    urls.push(...found);
    const target = found.length === 0 ? createLookupOf(use.tool, use.input, text) : undefined;
    if (target) lookups.push(target);
    if (!use.agentId || seen.has(use.agentId)) continue;
    seen.add(use.agentId);
    const child = await $.session.messages({ agentId: use.agentId });
    if ('deny' in child) continue;
    const nested = await createdInTranscript($, child, seen);
    urls.push(...nested.urls);
    lookups.push(...nested.lookups);
  }
  return { urls, lookups };
}

/**
 * Tracks the PRs the session created before the band loaded (a restart or
 * resume), then fetches when the session has any. The lookups of creates
 * whose output printed no URL run in the background (`trackLookedUp`), so
 * the session start does not wait on their network calls. Only a create
 * that names its source branch is looked up: the checkout's branch now may
 * be another one, whose open PR the session did not create.
 */
async function backfill($: EngineInterface, titleOption: string): Promise<void> {
  const { urls, lookups } = await createdInTranscript($, await $.session.messages(), new Set());
  await track($, urls);
  if ((await read($, created)).length > 0) inBackground($, refresh($, titleOption));
  for (const target of lookups) {
    if (target.branch === undefined) continue;
    inBackground($, trackLookedUp($, target, undefined, titleOption));
  }
}

/**
 * How old the snapshot may get before a refresh: 1 minute while a tracked PR
 * in it has CI running or is ready to merge (`needsFastRefresh`), else 3
 * minutes.
 */
function staleAfterOf(snap: Snapshot): number {
  return needsFastRefresh(allPrs(snap)) ? ACTIVE_STALE_MS : STALE_MS;
}

/**
 * Refreshes once the snapshot is stale (`staleAfterOf`, less half a tick),
 * while the session has created PRs.
 */
async function refreshWhenStale($: EngineInterface, titleOption: string): Promise<void> {
  const [urls, snap, now] = await Promise.all([read($, created), read($, snapshot), $.clock.now()]);
  if (urls.length === 0) return;
  // Half a tick of slack: the fetch reads its time a little after the tick
  // that started it, so the next tick can see an age just under the limit.
  if (!snap || now - snap.fetchedAt >= staleAfterOf(snap) - TICK_MS / 2)
    await refresh($, titleOption);
}

/**
 * Every PR the snapshot holds, in every state.
 */
function allPrs(snap: Snapshot | null): Pr[] {
  return (snap?.groups ?? []).flatMap((g) => g.prs);
}

/**
 * Finds a PR by `42`, `!42` or `#88`.
 */
function findPr(snap: Snapshot | null, arg: string): Pr | undefined {
  const prs = allPrs(snap);
  return /^[!#]/.test(arg)
    ? prs.find((m) => m.ref === arg)
    : prs.find((m) => m.ref.slice(1) === arg);
}

/**
 * How a launched opener did: it runs or exited well; it exited with a
 * failure; or it could not start. `reason` says what went wrong.
 */
type Launch = { ok: true } | { ok: false; started: boolean; reason: string };

/**
 * Starts `argv` and does not wait for it to exit, since a browser may run
 * on. It counts as a success when it exits 0, or exits at all when
 * `anyExit` is set, or still runs after `START_CHECK_MS`. The rest of its
 * output is read and dropped in the background, until it exits or the mod
 * unloads.
 */
async function launch($: EngineInterface, argv: string[], anyExit = false): Promise<Launch> {
  const tool = argv[0] ?? '';
  const child = $.process.spawn({ argv });
  let early;
  try {
    early = await Promise.race([child.next(), $.clock.sleep(START_CHECK_MS)]);
  } catch (error) {
    // The first pull rejects only when the command cannot start.
    return { ok: false, started: false, reason: reasonOf(error) };
  }
  if (early?.done) {
    const { code, signal } = early.value;
    if (code === 0 || anyExit) return { ok: true };
    const how = signal ? `ended by ${signal}` : `exited ${code ?? 1}`;
    return { ok: false, started: true, reason: `${tool} ${how}` };
  }
  void (async () => {
    // Each piece is dropped; reading it keeps the child from blocking on a full pipe.
    for await (const piece of child) void piece;
  })().catch(() => {
    // The opener started, so how it ends later changes nothing the band shows.
  });
  return { ok: true };
}

/**
 * Opens a URL in the host's browser and says where. It runs the command
 * that `$BROWSER` gives when set (see `browserArgv`; no shell). When
 * `$BROWSER` is unset or cannot start, it runs the platform opener: on WSL
 * explorer.exe (it hands the URL to the Windows default browser and exits 1
 * even when it worked), on macOS `open`, elsewhere `xdg-open`. Rejects with
 * the reason when no opener worked.
 */
async function openUrl($: EngineInterface, url: string): Promise<string> {
  const browser = browserArgv((await $.env.get('BROWSER')) ?? '', url);
  const reasons: string[] = [];
  if (browser.length > 0) {
    const run = await launch($, browser);
    if (run.ok) return 'browser';
    if (run.started) throw new Error(run.reason);
    // `$BROWSER` cannot start: the platform opener below takes over.
    reasons.push(run.reason);
  }
  const kernel = await $.process.run(['uname', '-sr']);
  const os = kernel.stdout.toLowerCase();
  const argv = os.includes('darwin')
    ? ['open', url]
    : os.includes('microsoft')
      ? ['explorer.exe', url]
      : ['xdg-open', url];
  const run = await launch($, argv, argv[0] === 'explorer.exe');
  if (!run.ok) throw new Error([...reasons, run.reason].join('; '));
  return argv[0] === 'explorer.exe'
    ? 'Windows browser'
    : argv[0] === 'open'
      ? 'macOS browser'
      : 'browser';
}

/**
 * Opens a clicked PR link and says in a toast which PR it was, or why it
 * could not open.
 */
async function openPr($: EngineInterface, href: string): Promise<void> {
  let where;
  try {
    where = await openUrl($, href);
  } catch (error) {
    $.ui.toast(`⑂ could not open ${href}: ${reasonOf(error)}`);
    return;
  }
  const pr = allPrs(await read($, snapshot)).find((m) => m.url === href);
  $.ui.toast(`⑂ opened ${pr ? `${pr.repo} ${pr.ref}` : href} in ${where}`);
}

/**
 * Opens the CI page of a PR whose CI cell was pressed and says in a toast
 * which PR it was, or why it could not open.
 */
async function openCi($: EngineInterface, pr: Pr, url: string): Promise<void> {
  let where;
  try {
    where = await openUrl($, url);
  } catch (error) {
    $.ui.toast(`⑂ could not open ${url}: ${reasonOf(error)}`);
    return;
  }
  $.ui.toast(`⑂ opened CI of ${pr.repo} ${pr.ref} in ${where}`);
}

/**
 * `N PRs from this session`, then any fetch errors.
 */
function summaryOf(count: number, snap: Snapshot): string {
  const counts = `${count} PRs from this session`;
  return snap.errors.length > 0 ? `${counts} · ⚠ ${snap.errors.join(' · ')}` : counts;
}

/**
 * Registers the band: at session start, the `/my-pr-links` command, the
 * backfill of PRs created or updated earlier in the session and a one-minute tick that
 * refreshes a stale snapshot; a `tool.call` observer that tracks each PR a
 * call creates or updates, in the main loop or a subagent's (a create whose
 * output printed no URL is looked up by repo and source branch); the command's toggle,
 * `list`, `refresh`, `open <ref> [ci]` and `add <url>`; and the band drawn on
 * `AbovePrompt`. `options.task_title_cmd` is the title command option.
 */
export const register: Register = (on, options) => {
  const option = options.task_title_cmd;
  const titleOption = typeof option === 'string' ? option.trim() : '';

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'my-pr-links',
      description:
        "Show or hide the band of this session's pull requests; list prints them all; refresh fetches now; open <ref> opens one (42, !42, #88), open <ref> ci its CI page; add <url> adds an MR/PR",
      argumentHint: ARGUMENT_HINT,
    });

    await backfill($, titleOption);
    $.clock.every(TICK_MS, () => inBackground($, refreshWhenStale($, titleOption)));

    return next(e);
  });

  on('tool.call', async ($, e, next) => {
    /*
     * The directory the call starts in, read before the call: a `cd` in the
     * command is relative to it, and it can differ from the session's
     * directory after the call (a subagent's shell, a `cd` out of the project).
     * Read only for a create, the one call that can need it.
     */
    const before = createLookupOf(e.tool, e, '') ? await $.session.cwd() : undefined;
    const ran = await next(e);
    const text = ran.text ?? '';
    const urls = trackedUrls(e.tool, e, text);
    if (urls.length > 0 && (await track($, urls))) inBackground($, refresh($, titleOption));
    const target = urls.length === 0 ? createLookupOf(e.tool, e, text) : undefined;
    if (target) inBackground($, trackLookedUp($, target, before, titleOption));
    return ran;
  }).catch(($, e, next) => next(e));

  on('command.run', { command: 'my-pr-links' }, async ($, e) => {
    const [verb, arg, target] = e.args.trim().split(/\s+/);

    if (verb === 'list') {
      if ((await read($, created)).length === 0)
        return { text: 'No pull requests created or updated in this session yet.' };
      const snap = await read($, snapshot);
      if (!snap)
        return {
          text: 'Still fetching the pull requests of this session. Retry in a moment, or run /my-pr-links refresh.',
        };
      return { text: listText(snap, await $.clock.now()) };
    }

    if (verb === 'refresh') {
      const urls = await read($, created);
      if (urls.length === 0)
        return { text: 'No pull requests created or updated in this session yet.' };
      return { text: summaryOf(urls.length, await refresh($, titleOption)) };
    }

    if (verb === 'open') {
      const pr = findPr(await read($, snapshot), arg ?? '');
      if (!pr) return { text: `No PR ${arg ?? ''} in the band.` };
      const isCi = target?.toLowerCase() === 'ci';
      if (isCi && !pr.ciUrl) return { text: `No CI page for ${pr.ref}.` };
      const url = isCi && pr.ciUrl ? pr.ciUrl : pr.url;
      try {
        const where = await openUrl($, url);
        return { text: `Opened ${isCi ? 'CI of ' : ''}${pr.repo} ${pr.ref} in ${where}` };
      } catch (error) {
        return { text: `Could not open ${url}: ${reasonOf(error)}` };
      }
    }

    if (verb === 'add') {
      const link = parsePrUrl(arg ?? '');
      if (!link)
        return {
          text: 'Usage: /my-pr-links add <url> (https://host/group/project/-/merge_requests/<n> or https://host/owner/repo/pull/<n>)',
        };
      if (!(await track($, [link.url]))) return { text: `${link.url} is already in the band.` };
      inBackground($, refresh($, titleOption));
      return { text: `Added ${link.ref} to the band.` };
    }

    if (verb) return { text: `Unknown subcommand ${verb}. Usage: /my-pr-links ${ARGUMENT_HINT}` };

    const hidden = await update($, isHidden, (was) => !was);
    return {
      text: hidden
        ? 'PR band hidden. /my-pr-links shows it again.'
        : 'PR band shown above the prompt.',
    };
  });

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden))) return next(e);
    if ((await read($, created)).length === 0) return next(e);
    const snap = await read($, snapshot);
    if (!snap || (snap.groups.length === 0 && snap.errors.length === 0)) return next(e);

    const { Box, Text, Markdown, Button } = $.ui.resolve(e);

    const age = ageOf(snap.fetchedAt, await $.clock.now());
    const ageText = (first: boolean) => (first ? <Text dimColor> · {age}</Text> : null);

    const { groups } = snap;
    // With no ticket or shared-branch group, the PRs are plain rows with no header.
    const headed = hasHeaders(groups);
    // Every PR has a row, so the column widths stay when a PR merges or closes.
    // Past MAX_BAND_ROWS PRs, every finished group with a header folds to that
    // header line; a plain list has no header to fold to, so it keeps its rows.
    const folds = headed && allPrs(snap).length > MAX_BAND_ROWS;
    const drawnPrsOf = (group: PrGroup) => (folds && isFinished(group) ? [] : group.prs);
    const rowPrs = groups.flatMap(drawnPrsOf);

    const refWidth = Math.max(0, ...rowPrs.map((m) => m.ref.length));
    const repoWidth = Math.max(0, ...rowPrs.map((m) => m.repo.length));
    const titleWidth = Math.max(0, ...rowPrs.map((m) => m.rowTitle.length));
    const approvalsWidth = Math.max(
      0,
      ...rowPrs.map((m) => (m.approvals ? m.approvals.length + 3 : 0)),
    );
    // A plain list shows the age on its first row; a list with headers, on the first header.
    const ageRow = headed ? undefined : rowPrs[0];
    // The state column (label, age, ⧗ and in-stack marks) has one width on every row, and the note
    // only takes the room left over, so neither cuts one row's title shorter than
    // another's: the title, CI, approvals and state columns line up on every row.
    const stateWidth = Math.max(
      0,
      ...rowPrs.map((m) => {
        const mark = rowMarkOf(m);
        return (
          LOOK[m.state].label.length +
          (m === ageRow ? ` · ${age}`.length : 0) +
          (mark ? mark.length + 2 : 0)
        );
      }),
    );

    // The full row identity keys React elements; the hover scope is its short hash (1 to 64 chars).
    const rowIdOf = (group: PrGroup, m: Pr) =>
      `pr-${group.kind}-${group.id}-${m.provider}-${m.repo}-${m.ref.slice(1)}`;

    const prRow = (group: PrGroup, m: Pr, showsAge: boolean) => {
      const look = LOOK[m.state];
      const rowId = rowIdOf(group, m);
      const ci = m.ci ? CI_TEXT[m.ci] : '';
      // A closed row is dim except its icon and label; a finished row hides its stale note.
      const isClosed = m.state === 'closed';
      // A stack member (not touched by the session) has a dim ref and title too.
      const isDim = isClosed || Boolean(m.stackOf);
      const mark = rowMarkOf(m);
      const showsNote = m.state !== 'draft' && m.state !== 'merged' && !isClosed;
      const ciCell = isClosed ? (
        <Text dimColor>{ci.padEnd(4)}</Text>
      ) : (
        <Text color={m.ci === 'fail' ? 'error' : m.ci === 'run' ? 'warning' : 'inactive'}>
          {ci.padEnd(4)}
        </Text>
      );
      // A CI cell with a page opens it on a press, in the cell's own color.
      const ciUrl = ci ? m.ciUrl : undefined;
      return (
        <Box key={rowId} gap={2} paddingLeft={headed ? 2 : 0}>
          <Box gap={1} flexShrink={0}>
            <Text color={look.color}>{look.icon}</Text>
            <Box width={refWidth} flexShrink={0}>
              <Markdown
                key={`link-${rowId}`}
                dimColor={isDim}
                text={`[${m.ref}](${m.url})`}
                onLinkPress={(link) => void openPr($, link.href)}
              />
            </Box>
          </Box>
          <Box width={repoWidth} flexShrink={0}>
            <Text dimColor>{m.repo}</Text>
          </Box>
          <Box key={`title-${rowId}`} width={titleWidth} flexShrink={1}>
            <Text
              wrap="truncate-end"
              dimColor={isDim}
              hover={{ scope: hoverScopeOf(rowId), inverse: true }}
            >
              {m.rowTitle}
            </Text>
          </Box>
          <Box width={4} flexShrink={0}>
            {ciUrl ? (
              <Button key={`ci-${rowId}`} plain onPress={() => void openCi($, m, ciUrl)}>
                {ciCell}
              </Button>
            ) : (
              ciCell
            )}
          </Box>
          {approvalsWidth > 0 && (
            <Box width={approvalsWidth} flexShrink={0}>
              {isReadyUnapproved(m) ? (
                <Text color="warning">{approvalsText(m)}</Text>
              ) : (
                <Text dimColor>{approvalsText(m) ?? ''}</Text>
              )}
            </Box>
          )}
          <Box key={`state-${rowId}`} width={stateWidth} flexShrink={0} gap={2}>
            <Box flexShrink={0}>
              <Text color={look.color}>{look.label}</Text>
              {ageText(showsAge)}
            </Box>
            {mark ? (
              <Box flexShrink={0}>
                <Text dimColor>{mark}</Text>
              </Box>
            ) : null}
          </Box>
          {m.note && showsNote ? (
            // Width 0 and a grow: the note fills the room left and never shrinks the title.
            <Box key={`note-${rowId}`} width={0} flexGrow={1}>
              <Text italic color="warning" wrap="truncate-end">
                · {m.note}
              </Text>
            </Box>
          ) : null}
        </Box>
      );
    };

    const groupOf = (group: PrGroup, first: boolean) => {
      const key = `group-${group.kind}-${group.id}`;
      if (!headed) {
        const rows: RenderChildren[] = drawnPrsOf(group).map((m, i) =>
          prRow(group, m, first && i === 0),
        );
        return (
          <Box key={key} flexDirection="column">
            {rows}
          </Box>
        );
      }

      const rows: RenderChildren[] = drawnPrsOf(group).map((m) => prRow(group, m, false));
      // Both come from tracked PRs: a group of stack members only shows neither.
      const step = nextOf(group);
      const outcome = step && isFinished(group) ? outcomeOf(group) : undefined;

      return (
        <Box key={key} flexDirection="column">
          <Box gap={2}>
            <Box flexShrink={0}>
              <Text bold color="claude">
                {group.id}
              </Text>
            </Box>
            {group.title ? (
              <Box flexShrink={1}>
                <Text wrap="truncate-end">{group.title}</Text>
              </Box>
            ) : null}
            <Box flexShrink={0}>
              {outcome ? (
                <Text color={outcome.color}>{outcome.text}</Text>
              ) : step ? (
                <Text color={NEXT_LOOK[step.kind].color} bold={NEXT_LOOK[step.kind].bold}>
                  ▸ {step.text}
                </Text>
              ) : null}
              {ageText(first)}
            </Box>
          </Box>
          {rows}
        </Box>
      );
    };

    const band = (
      <Box flexDirection="column">
        {snap.errors.length > 0 && <Text dimColor>⚠ {snap.errors.join(' · ')}</Text>}
        {groups.map((group, i) => groupOf(group, i === 0))}
      </Box>
    );

    // A tree from a hook beneath stacks under this band; core's own drawing is not repeated.
    const below = await next(e);
    if (below.type === 'engine') return band;
    return (
      <Box flexDirection="column">
        {band}
        {below}
      </Box>
    );
  });
};
