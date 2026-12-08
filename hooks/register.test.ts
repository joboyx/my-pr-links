import { expect, mock, test } from 'claude-code/testing';
import type { Engine, FoundElement, MockClock } from 'claude-code/testing';
import type { On, SessionMessage } from 'claude-code';

import {
  GH_AUTH_STATUS,
  GITHUB_88_VIEW,
  GITHUB_LATEST_REVIEWS,
  GITLAB_41_APPROVALS,
  GITLAB_MR_17,
  GITLAB_MR_41,
  GITLAB_MR_42,
  GITLAB_MR_43,
  GITHUB_STACK,
  GITLAB_LIST_CHECKOUT_RETRY,
  GITLAB_LIST_ON_BACKOFF,
  SESSION_CREATE_CALLS,
} from './fixtures';
import type { GithubPrView, GitlabMrItem } from './prs';

const BAND = {
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 160,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const;

const COMPOSER = {
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 160 },
} as const;

const NOW = Date.UTC(2026, 0, 15, 4, 0, 0);

const SHOP_API = 'projects/acme%2Fplatform%2Fshop-api/merge_requests';
const WEB = 'projects/acme%2Fplatform%2Fweb/merge_requests';
const PR_42 = GITLAB_MR_42.web_url;
const PR_88 = GITHUB_88_VIEW.url;
// A private repo: only the `octo-user` account can read it.
const PRIVATE_PR = 'https://github.com/octo-user/notebook/pull/12';
const TITLE_CMD = '/opt/bin/ticket-title';
// The title command the `task_title_cmd` option names.
const OPTION_TITLE_CMD = '/opt/bin/option-title';

/**
 * A finished MR of ticket SHOP-214 in shop-api, based on !41.
 */
function finishedMr(iid: number, state: string, over: Partial<GitlabMrItem> = {}): GitlabMrItem {
  return {
    ...GITLAB_MR_41,
    iid,
    state,
    title: `feat(SHOP-214): finished change ${iid}`,
    source_branch: `feature/SHOP-214-change-${iid}`,
    detailed_merge_status: 'not_open',
    web_url: `https://gitlab.com/acme/platform/shop-api/-/merge_requests/${iid}`,
    references: { full: `acme/platform/shop-api!${iid}` },
    ...over,
  };
}

// !7 was closed with conflicts and a failed pipeline; !28 merged.
const CLOSED_7 = finishedMr(7, 'closed', {
  has_conflicts: true,
  head_pipeline: { status: 'failed' },
});
const MERGED_28 = finishedMr(28, 'merged');

/**
 * How the test hosts answer one command: its output; `'missing'` when its
 * binary cannot start (the call rejects at once); `'slow'` when it runs past
 * its timeout (the call rejects then); `'stays'` when it runs on, as a
 * browser does.
 */
type Answer = { exitCode?: number; stdout?: string; stderr?: string } | 'missing' | 'slow' | 'stays';

/**
 * Per-command overrides of the default host answers. `gh` answers every
 * `gh pr` call (or, as `'missing'` or `'slow'`, every `gh` call); `ghAuth`
 * answers `gh auth status`; `noToken` lists the logins whose
 * `gh auth token` fails; `views` adds `gh pr view` results by URL; `title`
 * answers the title command; `uname` is what `uname -sr` prints (a WSL
 * kernel when unset); `missing` lists the binaries that cannot start;
 * `tools` answers other binaries by name; `env` is the environment the
 * plugin reads; `mrs` adds shop-api MRs, answered by iid; `lists` answers
 * chain lookups and create lookups: a `glab api` path such as
 * `<SHOP_API>?source_branch=…`, `gh pr list` by
 * `<-R value> <--head|--base> <branch>`, or `glab mr list` by its arguments.
 */
type Hosts = {
  lists?: Record<string, unknown>;
  glab?: Answer;
  gh?: Answer;
  ghAuth?: Answer;
  noToken?: string[];
  views?: Record<string, GithubPrView | object>;
  title?: Answer;
  uname?: string;
  missing?: string[];
  tools?: Record<string, Answer>;
  env?: Record<string, string>;
  mrs?: GitlabMrItem[];
};

/**
 * One command the plugin ran, with the variables it set over the host's
 * environment, its timeout and its working directory.
 */
type Run = { argv: string[]; env?: Record<string, string>; timeoutMs?: number; cwd?: string };

/**
 * The fake token `gh auth token --user <login>` prints for a login.
 */
function tokenOf(login: string): string {
  return `gho_fake_${login}`;
}

/**
 * A successful run that prints `value` as JSON.
 */
function ok(value: unknown): Answer {
  return { stdout: JSON.stringify(value) };
}

/**
 * A run that exits 1, as `glab api` or `gh pr view` does for an unknown PR.
 */
const failed: Answer = { exitCode: 1, stderr: 'not found\n' };

/**
 * The fixtures, answered by argv the way `glab`, `gh`, `uname` and the
 * title command would on a WSL host. `gh` runs as the account whose token is
 * in `GH_TOKEN`, else as the active one; a PR it cannot read fails with an
 * error line that names that account.
 */
function answerOf(argv: readonly string[], hosts: Hosts, env?: Record<string, string>): Answer {
  const [tool, sub, path = ''] = argv;
  if (tool && hosts.missing?.includes(tool)) return 'missing';
  const own = tool ? hosts.tools?.[tool] : undefined;
  if (own) return own;
  const listKey =
    tool === 'gh' && sub === 'pr' && path === 'list'
      ? argv.slice(4, 7).join(' ')
      : tool === 'glab' && sub === 'mr' && path === 'list'
        ? argv.slice(3).join(' ')
        : path;
  const list = tool === 'glab' || tool === 'gh' ? hosts.lists?.[listKey] : undefined;
  if (list) return ok(list);
  if (tool === TITLE_CMD) return hosts.title ?? { stdout: 'Checkout retries\nsecond line\n' };
  if (tool === OPTION_TITLE_CMD) return { stdout: 'Checkout retries from the option\n' };
  if (tool === 'glab' && hosts.glab) return hosts.glab;
  if (tool === 'gh' && (hosts.gh === 'missing' || hosts.gh === 'slow')) return hosts.gh;
  if (tool === 'gh' && sub === 'auth' && path === 'status')
    return hosts.ghAuth ?? ok(GH_AUTH_STATUS);
  if (tool === 'gh' && sub === 'auth' && path === 'token') {
    const login = argv[argv.indexOf('--user') + 1] ?? '';
    return hosts.noToken?.includes(login) ? failed : { stdout: `${tokenOf(login)}\n` };
  }
  if (tool === 'gh' && hosts.gh) return hosts.gh;
  if (tool === 'glab' && sub === 'api') {
    if (path === `${SHOP_API}/41`) return ok(GITLAB_MR_41);
    if (path === `${SHOP_API}/41/approvals`) return ok(GITLAB_41_APPROVALS);
    if (path === `${SHOP_API}/42`) return ok(GITLAB_MR_42);
    if (path === `${SHOP_API}/42/approvals`) return ok({ approvals_required: 1, approvals_left: 1 });
    if (path === `${WEB}/17`) return ok(GITLAB_MR_17);
    if (path === `${SHOP_API}/7`) return ok(CLOSED_7);
    if (path === `${SHOP_API}/28`) return ok(MERGED_28);
    const added = hosts.mrs?.find((m) => path === `${SHOP_API}/${m.iid}`);
    if (added) return ok(added);
    return failed;
  }
  const view = hosts.views?.[argv[3] ?? ''];
  if (tool === 'gh' && sub === 'pr' && view) return ok(view);
  if (tool === 'gh' && sub === 'pr' && argv[3] === PR_88) return ok(GITHUB_88_VIEW);
  if (
    tool === 'gh' &&
    sub === 'pr' &&
    argv[3] === PRIVATE_PR &&
    env?.GH_TOKEN === tokenOf('octo-user')
  )
    return ok({ ...GITHUB_88_VIEW, number: 12, url: PRIVATE_PR });
  if (tool === 'gh' && sub === 'pr') {
    const repo = (argv[3] ?? '').split('/').slice(3, 5).join('/');
    const who = env?.GH_TOKEN?.replace(tokenOf(''), '') ?? 'active';
    return {
      exitCode: 1,
      stderr: `GraphQL: Could not resolve to a Repository '${repo}' (as ${who})\n`,
    };
  }
  if (tool === 'gh') return failed;
  if (tool === 'uname') return { stdout: hosts.uname ?? 'Linux 6.6.0-microsoft-standard-WSL2\n' };
  // explorer.exe exits 1 even when it opened the URL; other openers exit 0.
  return tool === 'explorer.exe' ? { exitCode: 1 } : {};
}

// The default timeout of `process.run`.
const RUN_TIMEOUT_MS = 30000;
// How long a command that runs on keeps running: past every wait of the plugin.
const STAYS_MS = 10 * 60 * 1000;

/**
 * Answers `process.run` and `process.spawn` from the fixtures, `$.env.get`
 * from `hosts.env`, and the clock at `NOW`; returns every argv the plugin
 * ran or started, each run with its environment and timeout, and the clock.
 */
function hostsFor(on: On, hosts: Hosts = {}): { ran: string[][]; runs: Run[]; clock: MockClock } {
  engineBandFor(on);
  mock.env(on, hosts.env ?? {});
  const clock = mock.clock(on, { now: NOW });
  const ran: string[][] = [];
  const runs: Run[] = [];
  on('process.spawn', async function* ($, e) {
    ran.push([...e.argv]);
    runs.push({ argv: [...e.argv], env: e.env });
    const answer = answerOf(e.argv, hosts, e.env);
    if (answer === 'missing') return { deny: `${e.argv[0]}: not found` };
    if (answer === 'slow' || answer === 'stays') await clock.sleep(STAYS_MS);
    const exitCode = typeof answer === 'object' ? (answer.exitCode ?? 0) : 0;
    return { value: { code: exitCode, signal: null } };
  });
  on('process.run', async ($, e) => {
    ran.push([...e.argv]);
    runs.push({
      argv: [...e.argv],
      env: e.init?.env,
      timeoutMs: e.init?.timeoutMs,
      cwd: e.init?.cwd,
    });
    const answer = answerOf(e.argv, hosts, e.init?.env);
    if (answer === 'missing') throw new Error(`${e.argv[0]}: not found`);
    if (answer === 'slow' || answer === 'stays') {
      await clock.sleep(e.init?.timeoutMs ?? RUN_TIMEOUT_MS);
      throw new Error(`${e.argv[0]}: timed out`);
    }
    return {
      value: {
        exitCode: answer.exitCode ?? 0,
        stdout: answer.stdout ?? '',
        stderr: answer.stderr ?? '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    };
  });
  return { ran, runs, clock };
}

// The directory `$.session.cwd()` answers inside a tool call.
const SESSION_CWD = '/work/session';

/**
 * Answers every tool call as the shell would: each session command with
 * its result text, `gh pr create` with the PR URL, anything else with no
 * output; and `$.session.cwd()` with `SESSION_CWD`. Returns the agent id
 * each call ran under.
 */
function toolsFor(on: On): { agents: (string | undefined)[] } {
  const agents: (string | undefined)[] = [];
  on('session.cwd', () => ({ value: SESSION_CWD }));
  on('tool.call', ($, e) => {
    agents.push(e.agentId);
    const command = e.tool === 'Bash' ? e.command : '';
    const call = SESSION_CREATE_CALLS.find((c) => c.command === command);
    const text = call?.result ?? (command.startsWith('gh pr create') ? `${PR_88}\n` : '');
    return { result: { stdout: text, stderr: '', interrupted: false }, text };
  });
  return { agents };
}

/**
 * Records the text of every toast the plugin shows, in order.
 */
function toastsFor(on: On): string[] {
  const toasts: string[] = [];
  on('ui.toast', ($, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  return toasts;
}

/**
 * Stands for the engine's own band drawing beneath the plugin's.
 */
function engineBandFor(on: On): void {
  on('ui.render', { component: 'AbovePrompt' }, ($, e) => {
    const { Text } = $.ui.resolve(e);
    return Text({ children: 'engine band' });
  });
}

/**
 * Answers the engine beneath `session.start`: the command registration and
 * the session's own start.
 */
function sessionFor(on: On, messages: Record<string, SessionMessage[]> = {}): void {
  on('command.register', ($, e) => ({ value: { command: e.name } }));
  on('session.start', ($, e) => ({ cwd: e.cwd }));
  on('session.messages', ($, e) => {
    const id = e.agentId ?? 'main';
    const found = messages[id];
    if (found) return { value: found };
    return { value: id === 'main' ? [] : { deny: `no agent ${id}` } };
  });
}

/**
 * An assistant message holding one tool use, answered with `text`.
 */
function toolMessage(
  tool: string,
  input: Record<string, unknown>,
  text: string,
  agentId?: string,
): SessionMessage {
  return {
    role: 'assistant',
    text: '',
    toolUses: [{ tool_use_id: `toolu_${tool}_${text.length}`, tool, input, text, agentId }],
  };
}

/**
 * A main transcript whose `gh pr create` calls created each of `urls`.
 */
function createdTranscript(urls: string[]): Record<string, SessionMessage[]> {
  return { main: urls.map((url) => toolMessage('Bash', { command: 'gh pr create --fill' }, `${url}\n`)) };
}

const START = { cwd: '/tmp', surface: 'terminal', isInteractive: true } as const;

/**
 * Runs the first `glab mr create` call (shop-api !42) through the tool
 * chain, from the main loop or from a subagent's.
 */
async function createShopApiPr($: Engine, agentId?: string): Promise<void> {
  const call = SESSION_CREATE_CALLS[0]!;
  await $.tool.call({ tool: 'Bash', command: call.command, ...(agentId ? { agentId } : {}) });
}

/**
 * The title command runs among `runs`, from the env var or the option.
 */
function titleRunsOf(runs: Run[]): Run[] {
  return runs.filter((r) => r.argv[0] === TITLE_CMD || r.argv[0] === OPTION_TITLE_CMD);
}

test('a main-loop glab mr create adds the PR and the band shows it after the fetch', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);

  await createShopApiPr($);
  await clock.settle();

  expect(ran).toContainEqual(['glab', 'api', `${SHOP_API}/42`]);
  expect(ran).toContainEqual(['glab', 'api', `${SHOP_API}/42/approvals`]);
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'my-pr-links', surface, ...BAND });

    expect((await ui.findAll({ type: 'Text', text: /just now/ })).length).toBe(1);
    expect(await ui.find({ text: /⏳ 0\/1/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: 'SHOP-214' })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: 'back off between checkout retries' })).toBeDefined();
    expect(await ui.find({ text: /review !42/ })).toBeDefined();
    expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
    expect(await ui.find({ text: /\[!41\]/ })).toBeUndefined();
    expect(await ui.find({ text: /⚠/ })).toBeUndefined();
  }
});

test('the band stacks above a band drawn by a hook beneath', async ($, on) => {
  const { clock } = hostsFor(on);
  toolsFor(on);

  await createShopApiPr($);
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
  expect(await ui.find({ text: 'engine band' })).toBeDefined();
});

test('a glab mr create in a subagent loop adds the PR too', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  const { agents } = toolsFor(on);

  await createShopApiPr($, 'agent-1');
  expect(agents).toEqual(['agent-1']);
  await clock.settle();

  expect(ran).toContainEqual(['glab', 'api', `${SHOP_API}/42`]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
});

test('session start backfills PRs from the main transcript and a subagent', async ($, on) => {
  const [shopApi, web] = SESSION_CREATE_CALLS;
  const { ran, clock } = hostsFor(on);
  sessionFor(on, {
    main: [
      toolMessage('Bash', { command: shopApi!.command }, shopApi!.result),
      toolMessage('Agent', { prompt: 'open the web PR' }, 'done', 'agent-1'),
      toolMessage('Bash', { command: 'glab mr view 41' }, GITLAB_MR_41.web_url),
    ],
    'agent-1': [
      toolMessage('Bash', { command: web!.command }, web!.result),
      toolMessage('Bash', { command: 'gh pr create --fill' }, `${PR_88}\n`),
      // A nested agent the session cannot read is skipped.
      toolMessage('Agent', { prompt: 'x' }, 'done', 'agent-gone'),
    ],
  });

  await $.session.start(START);
  await clock.settle();

  expect(ran).toContainEqual(['glab', 'api', `${SHOP_API}/42`]);
  expect(ran).toContainEqual(['glab', 'api', `${WEB}/17`]);
  expect(ran).toContainEqual(['gh', 'pr', 'view', PR_88, '--json', expect.any(String)]);
  expect(ran.some((argv) => argv[2] === `${SHOP_API}/41`)).toBe(false);

  const out = await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });
  expect(out.text).toBe('3 PRs from this session');
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!17\]/ })).toBeDefined();
  expect(await ui.find({ text: /\[#88\]/ })).toBeDefined();
  expect((await ui.findAll({ type: 'Text', text: /just now/ })).length).toBe(1);
  expect((await ui.find({ key: 'group-ticket-SHOP-214' }))?.text).toMatch(/just now/);
  expect((await ui.find({ key: 'group-other-other' }))?.text).toMatch(/\[#88\]/);
});

// A `gh pr create` whose PR URL `| tail -2` cut off, after a cd and a push.
const CUT_GH_CREATE =
  'cd /work/docs && git push -u origin HEAD 2>&1 | tail -2; gh pr create -R octo-org/docs --head docs-build --fill 2>&1 | tail -2';

test('a gh pr create whose output lost the URL tracks the open PR of its repo and head', async ($, on) => {
  const { runs, clock } = hostsFor(on, { lists: { 'octo-org/docs --head docs-build': [{ url: PR_88 }] } });
  toolsFor(on);

  await $.tool.call({ tool: 'Bash', command: CUT_GH_CREATE });
  await clock.settle();

  expect(runs).toContainEqual({
    argv: ['gh', 'pr', 'list', '-R', 'octo-org/docs', '--head', 'docs-build', '--state', 'open', '--json', 'url', '--limit', '1'],
    env: undefined,
    timeoutMs: RUN_TIMEOUT_MS,
    cwd: '/work/docs',
  });
  expect(runs.some((r) => r.argv[0] === 'git')).toBe(false);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[#88\]/ })).toBeDefined();
});

test('session start looks up a glab mr create with no URL from its cd checkout only when it names its branch', async ($, on) => {
  const named = 'cd /work/shop-api && glab mr create -s feature/SHOP-214-backoff --fill --yes > /dev/null';
  // No branch flag: the checkout may be on another branch by now, with an open MR the session did not create.
  const unnamed = 'cd /work/web && glab mr create --fill --yes > /dev/null';
  const { runs, clock } = hostsFor(on, {
    tools: { git: { stdout: 'feature/SHOP-214-jitter\n' } },
    lists: {
      '--source-branch feature/SHOP-214-backoff --output json': [GITLAB_MR_42],
      '--source-branch feature/SHOP-214-jitter --output json': [GITLAB_MR_43],
    },
  });
  sessionFor(on, { main: [toolMessage('Bash', { command: unnamed }, ''), toolMessage('Bash', { command: named }, '')] });

  await $.session.start(START);
  await clock.settle();

  expect(runs.some((r) => r.argv[0] === 'git')).toBe(false);
  const lists = runs.filter((r) => r.argv[2] === 'list');
  expect(lists).toHaveLength(1);
  expect(lists[0]).toMatchObject({
    argv: ['glab', 'mr', 'list', '--source-branch', 'feature/SHOP-214-backoff', '--output', 'json'],
    cwd: '/work/shop-api',
  });
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
  expect(await ui.find({ text: /\[!43\]/ })).toBeUndefined();
});

test('a create lookup that fails or finds no open PR tracks nothing and shows no error', async ($, on) => {
  const { runs, clock } = hostsFor(on, { lists: { 'octo-org/docs --head other': [] } });
  toolsFor(on);

  // No list answer: every account's gh pr list fails.
  await $.tool.call({ tool: 'Bash', command: CUT_GH_CREATE });
  // An empty list, with no cd: the lookup runs in the tool call's directory.
  const other = 'git push -u origin HEAD && gh pr create -R octo-org/docs --head other --fill | tail -2';
  await $.tool.call({ tool: 'Bash', command: other });
  await clock.settle();

  // The lookups run in the background, so their order is not fixed.
  const lists = runs.filter((r) => r.argv[2] === 'list').map((r) => `${r.argv[6]} in ${r.cwd}`);
  expect(lists.sort()).toEqual([
    'docs-build in /work/docs',
    'docs-build in /work/docs',
    `other in ${SESSION_CWD}`,
  ]);
  const out = await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });
  expect(out.text).toBe('No pull requests created or updated in this session yet.');
});

test('a create from a default branch looks up and tracks nothing', async ($, on) => {
  const { runs, clock } = hostsFor(on, {
    tools: { git: { stdout: 'develop\n' } },
    // A fork PR from main and a develop → main release PR are open.
    lists: {
      'octo-org/docs --head main': [{ url: PR_88 }],
      '--head develop --state': [{ url: PR_88 }],
    },
  });
  toolsFor(on);

  // `main` from the flag, `develop` from the checkout.
  const fromMain = 'git push -u origin HEAD && gh pr create -R octo-org/docs --head main --fill 2>&1 | tail -2';
  await $.tool.call({ tool: 'Bash', command: fromMain });
  await $.tool.call({ tool: 'Bash', command: 'cd /work/docs && gh pr create --fill > /dev/null' });
  await clock.settle();

  expect(runs.find((r) => r.argv[0] === 'git')).toMatchObject({ cwd: '/work/docs' });
  expect(runs.some((r) => r.argv[2] === 'list')).toBe(false);
  const out = await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });
  expect(out.text).toBe('No pull requests created or updated in this session yet.');
});

test('a create after a relative cd looks up in that path under the directory the call started in', async ($, on) => {
  const { runs, clock } = hostsFor(on, { lists: { 'octo-org/docs --head docs-build': [{ url: PR_88 }] } });
  // The session's directory after the call differs from the one it started in.
  let cwd = SESSION_CWD;
  on('session.cwd', () => ({ value: cwd }));
  on('tool.call', () => {
    cwd = '/work/elsewhere';
    return { result: { stdout: '', stderr: '', interrupted: false }, text: '' };
  });

  const command = 'cd docs && gh pr create -R octo-org/docs --head docs-build --fill 2>&1 | tail -2';
  await $.tool.call({ tool: 'Bash', command });
  await clock.settle();

  expect(runs.find((r) => r.argv[2] === 'list')).toMatchObject({ cwd: `${SESSION_CWD}/docs` });
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[#88\]/ })).toBeDefined();
});

test('session start does not wait on the lookup of a create with no URL', async ($, on) => {
  const cut = 'glab mr create -R acme/shop-api -s feature/SHOP-214-backoff --fill --yes > /dev/null';
  // Every glab call runs until its 30 s timeout.
  const { runs, clock } = hostsFor(on, { glab: 'stays' });
  sessionFor(on, {
    main: [
      toolMessage('Bash', { command: cut }, ''),
      toolMessage('Bash', { command: 'gh pr create --fill' }, `${PR_88}\n`),
    ],
  });

  let isStarted = false;
  const started = $.session.start(START).then(() => {
    isStarted = true;
  });
  await clock.settle();

  expect(isStarted).toBe(true);
  expect(runs.some((r) => r.argv.slice(0, 3).join(' ') === 'glab mr list')).toBe(true);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[#88\]/ })).toBeDefined();
  await clock.advance(RUN_TIMEOUT_MS);
  await started;
});

test('with nothing created the band is not drawn and nothing is fetched', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);
  sessionFor(on);

  await $.session.start(START);
  await $.tool.call({ tool: 'Bash', command: 'glab mr view 41' });
  await clock.advance(10 * 60 * 1000);

  const out = await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });
  expect(out.text).toBe('No pull requests created or updated in this session yet.');
  expect(ran.filter((argv) => argv[0] === 'glab' || argv[0] === 'gh')).toEqual([]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: 'engine band' })).toBeDefined();
  expect(await ui.find({ text: /\[!/ })).toBeUndefined();
});

test('refresh reports the session PRs and a failing call as an error line', async ($, on) => {
  const { clock } = hostsFor(on, {
    glab: { exitCode: 1, stderr: 'HTTP 401: Unauthorized\nmore\n' },
  });
  toolsFor(on);

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();
  const out = await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });

  expect(out.text).toBe('2 PRs from this session · ⚠ glab: HTTP 401: Unauthorized');
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /⚠ glab: HTTP 401: Unauthorized/ })).toBeDefined();
  expect(await ui.find({ text: 'ci: add a docs build workflow' })).toBeDefined();
});

test('a band with no ticket or branch group shows plain rows with no header', async ($, on) => {
  const { clock } = hostsFor(on);
  toolsFor(on);

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'my-pr-links', surface, ...BAND });
    expect(await ui.find({ text: /\[#88\]/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: 'ci: add a docs build workflow' })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: 'other' })).toBeUndefined();
    expect(await ui.find({ text: /undraft #88/ })).toBeUndefined();
    expect((await ui.findAll({ type: 'Text', text: /just now/ })).length).toBe(1);
  }
});

test('keyless PRs go under a bare other header when a ticket group exists', async ($, on) => {
  const { clock } = hostsFor(on);
  toolsFor(on);

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const other = await ui.find({ key: 'group-other-other' });
  expect(other?.text).toMatch(/^other▸ undraft #88/);
  expect(await ui.find({ type: 'Text', text: 'other' })).toBeDefined();
  // `other` is the last group.
  expect((await ui.find({ text: /SHOP-214[\s\S]*other/ }))).toBeDefined();
});

test('PRs without a key that share a branch group under it, with no title command call', async ($, on) => {
  const branch = 'dependabot/npm_and_yarn/lodash-4.17.21';
  const bump = (repo: string, number: number): GithubPrView => ({
    ...GITHUB_88_VIEW,
    isDraft: false,
    number,
    title: 'Bump lodash from 4.17.20 to 4.17.21',
    body: 'Bumps lodash.',
    headRefName: branch,
    url: `https://github.com/octo-org/${repo}/pull/${number}`,
  });
  const views = { [bump('docs', 5).url]: bump('docs', 5), [bump('site', 9).url]: bump('site', 9) };
  const { runs, clock } = hostsFor(on, { views, env: { MY_PR_LINKS_TASK_TITLE_CMD: TITLE_CMD } });
  sessionFor(on, createdTranscript(Object.keys(views)));

  await $.session.start(START);
  await clock.settle();

  expect(titleRunsOf(runs)).toEqual([]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const group = await ui.find({ key: `group-branch-${branch}` });
  expect(group?.text).toMatch(/\[#5\][\s\S]*\[#9\]/);
  expect(await ui.find({ type: 'Text', text: branch })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: 'Checkout retries' })).toBeUndefined();
});

test('the title command gives the ticket header its title, once per key per fetch', async ($, on) => {
  const { runs, clock } = hostsFor(on, { env: { MY_PR_LINKS_TASK_TITLE_CMD: TITLE_CMD } });
  sessionFor(on, createdTranscript([PR_42, GITLAB_MR_17.web_url, PR_88]));

  await $.session.start(START);
  await clock.settle();

  expect(titleRunsOf(runs)).toEqual([
    { argv: [TITLE_CMD, 'SHOP-214'], env: undefined, timeoutMs: 2000 },
  ]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect((await ui.find({ key: 'group-ticket-SHOP-214' }))?.text).toMatch(
    /^SHOP-214Checkout retries▸ review !42/,
  );
  expect(await ui.find({ text: /second line/ })).toBeUndefined();
  // `other` never has a title.
  expect((await ui.find({ key: 'group-other-other' }))?.text).not.toMatch(/Checkout retries/);

  await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });
  expect(titleRunsOf(runs)).toHaveLength(2);
  const list = await $.command.run({ command: 'my-pr-links', args: 'list', ...COMPOSER });
  expect(list.text?.split('\n')[0]).toBe('**SHOP-214** Checkout retries · fetched just now');
});

test('with the title command unset, nothing runs and the header shows the key alone', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);

  await createShopApiPr($);
  await clock.settle();

  expect(ran.filter((argv) => argv[0] === TITLE_CMD)).toEqual([]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect((await ui.find({ key: 'group-ticket-SHOP-214' }))?.text).toMatch(/^SHOP-214▸ review !42/);
});

test(
  'the task_title_cmd option wins over the env var',
  { options: { task_title_cmd: OPTION_TITLE_CMD } },
  async ($, on) => {
    const { runs, clock } = hostsFor(on, { env: { MY_PR_LINKS_TASK_TITLE_CMD: TITLE_CMD } });
    toolsFor(on);

    await createShopApiPr($);
    await clock.settle();

    expect(titleRunsOf(runs)).toEqual([
      { argv: [OPTION_TITLE_CMD, 'SHOP-214'], env: undefined, timeoutMs: 2000 },
    ]);
    const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
    expect((await ui.find({ key: 'group-ticket-SHOP-214' }))?.text).toMatch(
      /^SHOP-214Checkout retries from the option▸ review !42/,
    );
  },
);

test(
  'an empty task_title_cmd option falls back to the env var',
  { options: { task_title_cmd: '  ' } },
  async ($, on) => {
    const { runs, clock } = hostsFor(on, { env: { MY_PR_LINKS_TASK_TITLE_CMD: TITLE_CMD } });
    toolsFor(on);

    await createShopApiPr($);
    await clock.settle();

    expect(titleRunsOf(runs).map((r) => r.argv)).toEqual([[TITLE_CMD, 'SHOP-214']]);
  },
);

test(
  'with an empty option and no env var, no title command runs',
  { options: { task_title_cmd: '' } },
  async ($, on) => {
    const { runs, clock } = hostsFor(on);
    toolsFor(on);

    await createShopApiPr($);
    await clock.settle();

    expect(titleRunsOf(runs)).toEqual([]);
  },
);

for (const [name, title] of [
  ['exits non-zero',{ exitCode: 1, stdout: 'Checkout retries\n', stderr: 'no such ticket\n' }],
  ['prints nothing', { stdout: '\n  \n' }],
  ['cannot start', 'missing'],
  ['times out', 'slow'],
] as const) {
  test(`a title command that ${name} leaves the header untitled, with no error`, async ($, on) => {
    const { runs, clock } = hostsFor(on, {
      title,
      env: { MY_PR_LINKS_TASK_TITLE_CMD: TITLE_CMD },
    });
    toolsFor(on);

    await createShopApiPr($);
    await clock.settle();
    // The title command may run 2 s.
    await clock.advance(2000);

    expect(titleRunsOf(runs).map((r) => r.argv)).toEqual([[TITLE_CMD, 'SHOP-214']]);
    const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
    expect((await ui.find({ key: 'group-ticket-SHOP-214' }))?.text).toMatch(
      /^SHOP-214▸ review !42/,
    );
    expect(await ui.find({ text: /Checkout retries/ })).toBeUndefined();
    expect(await ui.find({ text: /⚠/ })).toBeUndefined();
  });
}

test('a long row title is cut to 50 characters and no hover detail line is drawn', async ($, on) => {
  const long = 'feat(SHOP-214): add a retry with exponential backoff and jitter to every checkout call';
  const { clock } = hostsFor(on, {
    glab: ok({ ...GITLAB_MR_42, title: long }),
  });
  toolsFor(on);

  await createShopApiPr($);
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const row = await ui.find({ type: 'Text', text: /^add a retry/ });
  expect(row?.text).toBe('add a retry with exponential backoff and jitter t…');
  expect(row?.text.length).toBe(50);
  expect(row?.props).toMatchObject({ wrap: 'truncate-end' });
  // A hover detail line above the band shifted the band down on every hover.
  expect(await ui.find({ key: 'd-pr-ticket-SHOP-214-gitlab-shop-api-42' })).toBeUndefined();
});

/**
 * The width and shrink of every row's title and state cells, by row key.
 */
async function columnsOf(ui: { findAll: (q: { type: string }) => Promise<FoundElement[]> }) {
  const boxes = await ui.findAll({ type: 'Box' });
  const cells = (prefix: string) =>
    boxes
      .filter((b) => b.key?.startsWith(prefix))
      .map((b) => ({
        row: b.key!.slice(prefix.length),
        width: b.props.width,
        shrink: b.props.flexShrink,
      }));
  return { titles: cells('title-'), states: cells('state-') };
}

test('a stacked row keeps the title and state widths of the other rows, grouped or plain', async ($, on) => {
  // A plain list: #90 is stacked on #88; neither has a ticket key.
  const base = { ...GITHUB_88_VIEW, isDraft: false, mergeStateStatus: 'CLEAN' };
  const stacked = {
    ...base,
    number: 90,
    title: 'cache the docs build',
    headRefName: 'octo-user/docs-cache',
    baseRefName: base.headRefName,
    url: 'https://github.com/octo-org/docs/pull/90',
  };
  const { clock } = hostsFor(on, { views: { [base.url]: base, [stacked.url]: stacked } });
  toolsFor(on);
  const add = (url: string) =>
    $.command.run({ command: 'my-pr-links', args: `add ${url}`, ...COMPOSER });

  await add(base.url);
  await add(stacked.url);
  await clock.settle();

  const plain = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  // Dim, not the warning color: a stacked PR waits on its base and asks nothing of the person.
  const stackMark = await plain.find({ type: 'Text', text: '⧗ after #88' });
  expect(stackMark?.props).toMatchObject({ dimColor: true });
  expect(stackMark?.props.color).toBeUndefined();
  const list = await columnsOf(plain);
  expect(list.titles.map((c) => c.row)).toEqual([
    'pr-other-other-github-docs-88',
    'pr-other-other-github-docs-90',
  ]);
  // Both rows: the longest title, and one state width that holds #88's age and #90's ⧗ mark.
  const titleWidth = 'ci: add a docs build workflow'.length;
  const stateWidth = Math.max(
    'ready to merge · just now'.length,
    'ready to merge  ⧗ after #88'.length,
  );
  for (const c of list.titles) expect(c).toMatchObject({ width: titleWidth, shrink: 1 });
  for (const c of list.states) expect(c).toMatchObject({ width: stateWidth, shrink: 0 });

  // A ticket group: !42 is stacked on !41 and has a note; the note only fills the room left.
  await createShopApiPr($);
  await add(GITLAB_MR_41.web_url);
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ type: 'Text', text: '⧗ after !41' })).toBeDefined();
  const grid = await columnsOf(ui);
  expect(grid.titles.length).toBe(4);
  expect(new Set(grid.titles.map((c) => `${c.width}/${c.shrink}`)).size).toBe(1);
  expect(new Set(grid.states.map((c) => `${c.width}/${c.shrink}`))).toEqual(
    new Set([`${'ready to merge  ⧗ after #88'.length}/0`]),
  );
  const note = await ui.find({ key: 'note-pr-ticket-SHOP-214-gitlab-shop-api-42' });
  expect(note?.text).toBe('· unresolved threads');
  expect(note?.props).toMatchObject({ width: 0, flexGrow: 1 });
});

test('a ready GitHub PR nobody approved shows ⏳ 0 in the warning color', async ($, on) => {
  const ready = { ...GITHUB_88_VIEW, isDraft: false, mergeStateStatus: 'CLEAN' };
  const { ran, clock } = hostsFor(on, { gh: ok({ ...ready, latestReviews: [] }) });
  toolsFor(on);

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const view = ran.find((argv) => argv[0] === 'gh' && argv[1] === 'pr');
  expect(view?.[5]?.split(',')).toContain('latestReviews');
  expect(view?.[5]?.split(',')).toContain('body');
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const cell = await ui.find({ type: 'Text', text: '⏳ 0' });
  expect(cell?.props).toMatchObject({ color: 'warning' });
  expect(cell?.props.dimColor).toBeUndefined();
});

test('an approved ready GitHub PR shows its 👍 count dim', async ($, on) => {
  const ready = { ...GITHUB_88_VIEW, isDraft: false, mergeStateStatus: 'CLEAN' };
  const { clock } = hostsFor(on, { gh: ok({ ...ready, latestReviews: GITHUB_LATEST_REVIEWS }) });
  toolsFor(on);

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const cell = await ui.find({ type: 'Text', text: '👍 2' });
  expect(cell?.props).toMatchObject({ dimColor: true });
  expect(cell?.props.color).toBeUndefined();
});

test('a CLI whose binary cannot start skips its PR without an error line', async ($, on) => {
  const { clock } = hostsFor(on, { gh: 'missing' });
  toolsFor(on);

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();
  const out = await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });

  expect(out.text).toBe('2 PRs from this session');
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
  expect(await ui.find({ text: /#88/ })).toBeUndefined();
  expect(await ui.find({ text: /⚠/ })).toBeUndefined();
});

test('a CLI call that times out shows an error line that names the CLI', async ($, on) => {
  const { runs, clock } = hostsFor(on, { gh: 'slow' });
  toolsFor(on);

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();
  // `gh auth status`, then `gh pr view`: each runs to its 30 s timeout.
  await clock.advance(60000);

  expect(runs.find((r) => r.argv[0] === 'gh')?.timeoutMs).toBe(30000);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
  expect(await ui.find({ text: /⚠ gh: timed out after 30 s/ })).toBeDefined();
});

test('a PR whose JSON has an unexpected shape shows an error line; the other PRs stay', async ($, on) => {
  const { state: _state, ...broken } = GITHUB_88_VIEW;
  const { clock } = hostsFor(on, { views: { [PR_88]: broken } });
  toolsFor(on);

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
  expect(await ui.find({ text: /\[#88\]/ })).toBeUndefined();
  expect(await ui.find({ text: /⚠ gh: unexpected JSON for octo-org\/docs#88/ })).toBeDefined();
});

/**
 * The `gh pr view` runs among `runs`, each as its URL and the `GH_TOKEN` it set.
 */
function viewsOf(runs: Run[]): { url: string | undefined; token: string | undefined }[] {
  return runs
    .filter((r) => r.argv[0] === 'gh' && r.argv[1] === 'pr' && r.argv[2] === 'view')
    .map((r) => ({ url: r.argv[3], token: r.env?.GH_TOKEN }));
}

test('a private PR resolves as the account named like the URL owner', async ($, on) => {
  const { ran, runs, clock } = hostsFor(on);
  toolsFor(on);

  await $.command.run({ command: 'my-pr-links', args: `add ${PRIVATE_PR}`, ...COMPOSER });
  await clock.settle();

  expect(ran).toContainEqual([
    'gh',
    'auth',
    'status',
    '--json',
    'hosts',
    '--hostname',
    'github.com',
  ]);
  expect(ran).toContainEqual([
    'gh',
    'auth',
    'token',
    '--hostname',
    'github.com',
    '--user',
    'octo-user',
  ]);
  expect(viewsOf(runs)).toEqual([{ url: PRIVATE_PR, token: tokenOf('octo-user') }]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[#12\]/ })).toBeDefined();
  expect(await ui.find({ text: /⚠/ })).toBeUndefined();
});

test('a PR no account can read shows the first attempt as one error line', async ($, on) => {
  const gone = 'https://github.com/octo-user/gone/pull/3';
  const { ran, runs, clock } = hostsFor(on);
  toolsFor(on);

  await $.command.run({ command: 'my-pr-links', args: `add ${gone}`, ...COMPOSER });
  await clock.settle();

  // The owner's account first, then the active one; the account in error is never tried.
  expect(viewsOf(runs)).toEqual([
    { url: gone, token: tokenOf('octo-user') },
    { url: gone, token: undefined },
  ]);
  expect(ran.some((argv) => argv.includes('octo-retired'))).toBe(false);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const errors = await ui.findAll({ type: 'Text', text: /⚠/ });
  expect(errors.map((t) => t.text)).toEqual([
    "⚠ gh: GraphQL: Could not resolve to a Repository 'octo-user/gone' (as octo-user)",
  ]);
});

test('an account whose token cannot be read is skipped for one plain gh pr view', async ($, on) => {
  // The active login's token is broken; only `octo-user` (inactive) is logged in.
  const accounts = GH_AUTH_STATUS.hosts['github.com'].map((a) =>
    a.active ? { ...a, state: 'error' } : a,
  );
  const { ran, runs, clock } = hostsFor(on, {
    ghAuth: ok({ hosts: { 'github.com': accounts } }),
    noToken: ['octo-user'],
  });
  toolsFor(on);

  await $.command.run({ command: 'my-pr-links', args: `add ${PRIVATE_PR}`, ...COMPOSER });
  await clock.settle();

  expect(ran.filter((argv) => argv[1] === 'auth' && argv[2] === 'token')).toEqual([
    ['gh', 'auth', 'token', '--hostname', 'github.com', '--user', 'octo-user'],
  ]);
  expect(viewsOf(runs)).toEqual([{ url: PRIVATE_PR, token: undefined }]);
});

test('a token is read once per snapshot for all its PRs, and again on refresh', async ($, on) => {
  const otherPrivate = 'https://github.com/octo-user/notebook/pull/13';
  const { ran, runs, clock } = hostsFor(on);
  sessionFor(on, createdTranscript([PRIVATE_PR, otherPrivate]));
  const tokenReads = () =>
    ran.filter((argv) => argv[1] === 'auth' && argv[2] === 'token' && argv.at(-1) === 'octo-user')
      .length;

  await $.session.start(START);
  await clock.settle();

  expect(viewsOf(runs).slice(0, 2)).toEqual([
    { url: PRIVATE_PR, token: tokenOf('octo-user') },
    { url: otherPrivate, token: tokenOf('octo-user') },
  ]);
  expect(tokenReads()).toBe(1);

  await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });
  expect(tokenReads()).toBe(2);
});

test('when gh auth status fails each GitHub PR gets one plain gh pr view', async ($, on) => {
  const { ran, runs, clock } = hostsFor(on, { ghAuth: failed });
  toolsFor(on);

  await $.command.run({ command: 'my-pr-links', args: `add ${PRIVATE_PR}`, ...COMPOSER });
  await clock.settle();

  expect(ran.some((argv) => argv[1] === 'auth' && argv[2] === 'token')).toBe(false);
  expect(viewsOf(runs)).toEqual([{ url: PRIVATE_PR, token: undefined }]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(
    await ui.find({
      text: /⚠ gh: GraphQL: Could not resolve to a Repository 'octo-user\/notebook' \(as active\)/,
    }),
  ).toBeDefined();
});

test('the tick refreshes once the snapshot is 3 minutes old', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);
  sessionFor(on);

  await $.session.start(START);
  // The fetch starts half a second after the tick time.
  await clock.advance(500);
  await createShopApiPr($);
  await clock.settle();
  const fetches = () => ran.filter((argv) => argv[2] === `${SHOP_API}/42`).length;
  expect(fetches()).toBe(1);

  // The ticks at 1 and 2 minutes see an age under 3 minutes less half a tick.
  await clock.advance(2 * 60 * 1000 - 500);
  expect(fetches()).toBe(1);
  await clock.advance(60 * 1000);
  expect(fetches()).toBe(2);
});

const RUNNING_CHECK = 'https://github.com/octo-org/docs/actions/runs/7/job/70';

for (const [state, hosts, create, isFetch] of [
  [
    'GitLab CI running',
    { glab: ok({ ...GITLAB_MR_42, head_pipeline: { status: 'running' } }) },
    createShopApiPr,
    (argv: string[]) => argv[2] === `${SHOP_API}/42`,
  ],
  [
    'GitLab ready to merge',
    // `glab` answers the approvals call with the MR too: no approval left.
    { glab: ok({ ...GITLAB_MR_42, detailed_merge_status: 'mergeable' }) },
    createShopApiPr,
    (argv: string[]) => argv[2] === `${SHOP_API}/42`,
  ],
  [
    'GitHub CI running',
    {
      views: {
        [PR_88]: {
          ...GITHUB_88_VIEW,
          isDraft: false,
          statusCheckRollup: [{ status: 'IN_PROGRESS', detailsUrl: RUNNING_CHECK }],
        },
      },
    },
    ($: Engine) => $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' }),
    (argv: string[]) => argv[1] === 'pr' && argv[3] === PR_88,
  ],
] as const) {
  test(`the next tick refreshes at 59.5 s while a PR is ${state}`, async ($, on) => {
    const { ran, clock } = hostsFor(on, hosts);
    toolsFor(on);
    sessionFor(on);

    await $.session.start(START);
    // The fetch starts half a second after the tick time.
    await clock.advance(500);
    await create($);
    await clock.settle();
    const fetches = () => ran.filter(isFetch).length;
    expect(fetches()).toBe(1);

    await clock.advance(60 * 1000 - 500);
    expect(fetches()).toBe(2);
  });
}

test('a refresh after a PR merged or closed toasts the change once, for both hosts', async ($, on) => {
  const hosts: Hosts = {};
  const { clock } = hostsFor(on, hosts);
  toolsFor(on);
  const toasts = toastsFor(on);
  const refreshNow = () => $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();
  await refreshNow();
  expect(toasts).toEqual([]);

  hosts.glab = ok({ ...GITLAB_MR_42, state: 'merged' });
  hosts.views = { [PR_88]: { ...GITHUB_88_VIEW, isDraft: false, state: 'CLOSED' } };
  await refreshNow();
  await refreshNow();
  expect(toasts).toEqual(['✓ !42 shop-api merged · ⊘ #88 docs closed']);
});

const PIPELINE = 'https://gitlab.com/acme/platform/shop-api/-/pipelines/5003';

test('a press on the CI cell opens the pipeline page; open <ref> ci does it by ref', async ($, on) => {
  const { ran, clock } = hostsFor(on, {
    glab: ok({ ...GITLAB_MR_42, head_pipeline: { status: 'failed', web_url: PIPELINE } }),
  });
  toolsFor(on);
  const toasts = toastsFor(on);
  const run = (args: string) => $.command.run({ command: 'my-pr-links', args, ...COMPOSER });

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const cell = await ui.find({ type: 'Text', text: 'CI ✕' });
  expect(cell?.props).toMatchObject({ color: 'error' });
  await ui.press({ key: 'ci-pr-ticket-SHOP-214-gitlab-shop-api-42' });
  expect(ran).toContainEqual(['explorer.exe', PIPELINE]);
  expect(toasts).toEqual(['⑂ opened CI of shop-api !42 in Windows browser']);

  expect((await run('open !42 ci')).text).toBe('Opened CI of shop-api !42 in Windows browser');
  expect((await run('open 42 CI')).text).toBe('Opened CI of shop-api !42 in Windows browser');
  // #88 has no checks, so no CI page.
  expect((await run('open #88 ci')).text).toBe('No CI page for #88.');
  expect(ran.filter((argv) => argv[0] === 'explorer.exe')).toEqual([
    ['explorer.exe', PIPELINE],
    ['explorer.exe', PIPELINE],
    ['explorer.exe', PIPELINE],
  ]);
});

test('a GitHub CI cell opens the check page with $BROWSER, from a press or open <ref> ci', async ($, on) => {
  const view = {
    ...GITHUB_88_VIEW,
    isDraft: false,
    statusCheckRollup: [{ status: 'IN_PROGRESS', detailsUrl: RUNNING_CHECK }],
  };
  const { ran, clock } = hostsFor(on, {
    views: { [PR_88]: view },
    env: { BROWSER: '/usr/local/bin/web-browser' },
  });
  toolsFor(on);
  const toasts = toastsFor(on);

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect((await ui.find({ type: 'Text', text: 'CI …' }))?.props).toMatchObject({ color: 'warning' });
  await ui.press({ key: 'ci-pr-other-other-github-docs-88' });
  const out = await $.command.run({ command: 'my-pr-links', args: 'open #88 ci', ...COMPOSER });

  expect(toasts).toEqual(['⑂ opened CI of docs #88 in browser']);
  expect(out.text).toBe('Opened CI of docs #88 in browser');
  expect(ran.filter((argv) => argv[0] === '/usr/local/bin/web-browser')).toEqual([
    ['/usr/local/bin/web-browser', RUNNING_CHECK],
    ['/usr/local/bin/web-browser', RUNNING_CHECK],
  ]);
});

test('a CI page that cannot open says why, from the cell and from open <ref> ci', async ($, on) => {
  const { clock } = hostsFor(on, {
    glab: ok({ ...GITLAB_MR_42, head_pipeline: { status: 'failed', web_url: PIPELINE } }),
    env: { BROWSER: 'firefox' },
    missing: ['firefox', 'explorer.exe'],
  });
  toolsFor(on);
  const toasts = toastsFor(on);
  await createShopApiPr($);
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  await ui.press({ key: 'ci-pr-ticket-SHOP-214-gitlab-shop-api-42' });
  await clock.settle();
  const out = await $.command.run({ command: 'my-pr-links', args: 'open !42 ci', ...COMPOSER });

  const reason =
    'my-pr-links: $.process.spawn: firefox: not found; my-pr-links: $.process.spawn: explorer.exe: not found';
  expect(toasts).toEqual([`⑂ could not open ${PIPELINE}: ${reason}`]);
  expect(out.text).toBe(`Could not open ${PIPELINE}: ${reason}`);
});

test('past 12 PRs a finished group shows its header only; open groups keep every row', async ($, on) => {
  const done = Array.from({ length: 12 }, (_, i) =>
    finishedMr(301 + i, 'merged', {
      title: `feat(ABC-7): done change ${301 + i}`,
      source_branch: `feature/ABC-7-done-${301 + i}`,
    }),
  );
  const { clock } = hostsFor(on, { mrs: done });
  toolsFor(on);
  const run = (args: string) => $.command.run({ command: 'my-pr-links', args, ...COMPOSER });
  const mount = () => $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });

  await createShopApiPr($);
  for (const mr of done.slice(0, 11)) await run(`add ${mr.web_url}`);
  await clock.settle();

  // 12 PRs: every row drawn.
  const full = await mount();
  expect(await full.find({ text: /\[!301\]/ })).toBeDefined();
  expect(await full.find({ text: /\[!42\]/ })).toBeDefined();

  await run(`add ${done[11]!.web_url}`);
  await clock.settle();

  // 13 PRs: the finished group keeps its header, the open group keeps its row.
  const folded = await mount();
  expect(await folded.find({ text: /\[!3\d\d\]/ })).toBeUndefined();
  expect((await folded.find({ key: 'group-ticket-ABC-7' }))?.text).toMatch(/all 12 merged/);
  expect(await folded.find({ text: /\[!42\]/ })).toBeDefined();
  expect((await run('list')).text).toMatch(/\[!312\]/);
});

test('past 12 PRs a plain list with no header keeps every row', async ($, on) => {
  const merged = (number: number): GithubPrView => ({
    ...GITHUB_88_VIEW,
    isDraft: false,
    state: 'MERGED',
    number,
    headRefName: `octo-user/change-${number}`,
    url: `https://github.com/octo-org/docs/pull/${number}`,
  });
  const prs = Array.from({ length: 13 }, (_, i) => merged(101 + i));
  const { clock } = hostsFor(on, { views: Object.fromEntries(prs.map((p) => [p.url, p])) });
  sessionFor(on, createdTranscript(prs.map((p) => p.url)));

  await $.session.start(START);
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[#101\]/ })).toBeDefined();
  expect(await ui.find({ text: /\[#113\]/ })).toBeDefined();
});

test('a PR created while a fetch runs gets one more fetch', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);
  const [, web] = SESSION_CREATE_CALLS;

  await Promise.all([createShopApiPr($), $.tool.call({ tool: 'Bash', command: web!.command })]);
  await clock.settle();

  expect(ran).toContainEqual(['glab', 'api', `${WEB}/17`]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
  expect(await ui.find({ text: /\[!17\]/ })).toBeDefined();
});

test('a self-hosted GitLab MR is fetched with --hostname', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  on('session.cwd', () => ({ value: SESSION_CWD }));
  on('tool.call', () => {
    const text = 'https://gitlab.example.com/acme/web/-/merge_requests/7\n';
    return { result: { stdout: text, stderr: '', interrupted: false }, text };
  });

  await $.tool.call({ tool: 'Bash', command: 'glab mr create --fill --yes' });
  await clock.settle();

  expect(ran).toContainEqual([
    'glab',
    'api',
    'projects/acme%2Fweb/merge_requests/7',
    '--hostname',
    'gitlab.example.com',
  ]);
});

test('/my-pr-links open routes 42, !42 and #88 to explorer.exe on WSL', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);
  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const bare = await $.command.run({ command: 'my-pr-links', args: 'open 42', ...COMPOSER });
  const gitlab = await $.command.run({ command: 'my-pr-links', args: 'open !42', ...COMPOSER });
  const github = await $.command.run({ command: 'my-pr-links', args: 'open #88', ...COMPOSER });
  const missing = await $.command.run({ command: 'my-pr-links', args: 'open !41', ...COMPOSER });

  expect(bare.text).toBe('Opened shop-api !42 in Windows browser');
  expect(gitlab.text).toBe('Opened shop-api !42 in Windows browser');
  expect(github.text).toBe('Opened docs #88 in Windows browser');
  expect(missing.text).toBe('No PR !41 in the band.');
  expect(ran).toContainEqual(['explorer.exe', PR_42]);
  expect(ran).toContainEqual(['explorer.exe', PR_88]);
});

test('/my-pr-links open runs $BROWSER with the URL when it is set', async ($, on) => {
  const { ran, clock } = hostsFor(on, { env: { BROWSER: '/usr/local/bin/web-browser' } });
  toolsFor(on);
  await createShopApiPr($);
  await clock.settle();

  const out = await $.command.run({ command: 'my-pr-links', args: 'open !42', ...COMPOSER });

  expect(out.text).toBe('Opened shop-api !42 in browser');
  expect(ran).toContainEqual(['/usr/local/bin/web-browser', PR_42]);
  expect(ran.some((argv) => argv[0] === 'uname' || argv[0] === 'explorer.exe')).toBe(false);
});

test('$BROWSER with arguments runs as argv with the URL last', async ($, on) => {
  const { ran, clock } = hostsFor(on, { env: { BROWSER: 'firefox --new-window' } });
  toolsFor(on);
  await createShopApiPr($);
  await clock.settle();

  const out = await $.command.run({ command: 'my-pr-links', args: 'open !42', ...COMPOSER });

  expect(out.text).toBe('Opened shop-api !42 in browser');
  expect(ran).toContainEqual(['firefox', '--new-window', PR_42]);
  expect(ran.some((argv) => argv[0] === 'uname')).toBe(false);
});

test('a $BROWSER that cannot start falls back to the platform opener', async ($, on) => {
  const { ran, clock } = hostsFor(on, {
    env: { BROWSER: 'firefox --new-window' },
    missing: ['firefox'],
  });
  toolsFor(on);
  await createShopApiPr($);
  await clock.settle();

  const out = await $.command.run({ command: 'my-pr-links', args: 'open !42', ...COMPOSER });

  expect(out.text).toBe('Opened shop-api !42 in Windows browser');
  const opens = ran.filter((argv) => argv.includes(PR_42));
  expect(opens).toEqual([
    ['firefox', '--new-window', PR_42],
    ['explorer.exe', PR_42],
  ]);
});

test('a $BROWSER that runs on opens the URL once, with no wait for its exit', async ($, on) => {
  const { ran, clock } = hostsFor(on, {
    env: { BROWSER: 'firefox' },
    tools: { firefox: 'stays' },
  });
  toolsFor(on);
  await createShopApiPr($);
  await clock.settle();

  const pending = $.command.run({ command: 'my-pr-links', args: 'open !42', ...COMPOSER });
  await clock.advance(500);
  const out = await pending;

  expect(out.text).toBe('Opened shop-api !42 in browser');
  // The browser exits later; nothing opens the URL again.
  await clock.advance(STAYS_MS);
  expect(ran.filter((argv) => argv.includes(PR_42))).toEqual([['firefox', PR_42]]);
});

test('a $BROWSER that exits non-zero reports the failure, with no fallback', async ($, on) => {
  const { ran, clock } = hostsFor(on, {
    env: { BROWSER: 'firefox' },
    tools: { firefox: { exitCode: 3 } },
  });
  toolsFor(on);
  await createShopApiPr($);
  await clock.settle();

  const out = await $.command.run({ command: 'my-pr-links', args: 'open !42', ...COMPOSER });

  expect(out.text).toBe(`Could not open ${PR_42}: firefox exited 3`);
  expect(ran.some((argv) => argv[0] === 'uname' || argv[0] === 'explorer.exe')).toBe(false);
});

test('when $BROWSER and the platform opener both fail, open says why', async ($, on) => {
  const { clock } = hostsFor(on, {
    env: { BROWSER: 'firefox' },
    missing: ['firefox', 'explorer.exe'],
  });
  toolsFor(on);
  const toasts: string[] = [];
  on('ui.toast', ($, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  await createShopApiPr($);
  await clock.settle();

  const out = await $.command.run({ command: 'my-pr-links', args: 'open !42', ...COMPOSER });
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  await ui.press({ key: 'link-pr-ticket-SHOP-214-gitlab-shop-api-42', link: { href: PR_42 } });
  await clock.settle();

  const reason =
    'my-pr-links: $.process.spawn: firefox: not found; my-pr-links: $.process.spawn: explorer.exe: not found';
  expect(out.text).toBe(`Could not open ${PR_42}: ${reason}`);
  expect(toasts).toEqual([`⑂ could not open ${PR_42}: ${reason}`]);
});

for (const [os, kernel, opener, where] of [
  ['macOS', 'Darwin 23.6.0\n', 'open', 'macOS browser'],
  ['plain Linux', 'Linux 6.8.0-45-generic\n', 'xdg-open', 'browser'],
] as const) {
  test(`with $BROWSER unset, open uses ${opener} on ${os}`, async ($, on) => {
    const { ran, clock } = hostsFor(on, { uname: kernel });
    toolsFor(on);
    await createShopApiPr($);
    await clock.settle();

    const out = await $.command.run({ command: 'my-pr-links', args: 'open !42', ...COMPOSER });

    expect(out.text).toBe(`Opened shop-api !42 in ${where}`);
    expect(ran).toContainEqual([opener, PR_42]);
    expect(ran.some((argv) => argv[0] === 'explorer.exe')).toBe(false);
  });
}

test('clicking a ref opens its URL and says which PR it was', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);
  const toasts: string[] = [];
  on('ui.toast', ($, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  await createShopApiPr($);
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  await ui.press({ key: 'link-pr-ticket-SHOP-214-gitlab-shop-api-42', link: { href: PR_42 } });

  expect(ran).toContainEqual(['explorer.exe', PR_42]);
  expect(toasts).toEqual(['⑂ opened shop-api !42 in Windows browser']);
});

test('unparseable gh and glab output shows one error line per CLI', async ($, on) => {
  const { clock } = hostsFor(on, {
    glab: { stdout: '<html>502 Bad Gateway</html>' },
    gh: { stdout: 'not json' },
  });
  toolsFor(on);

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();
  const out = await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });

  expect(out.text).toBe('2 PRs from this session · ⚠ glab: unparseable JSON · gh: unparseable JSON');
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /⚠ glab: unparseable JSON · gh: unparseable JSON/ })).toBeDefined();
  expect(await ui.find({ text: /\[!42\]|\[#88\]/ })).toBeUndefined();
});

test('a description trailer puts PRs from both hosts in the ticket group', async ($, on) => {
  const mr = {
    ...GITLAB_MR_42,
    source_branch: 'fix/backoff',
    title: 'back off between checkout retries',
    description: 'Adds a backoff.\n\nRefs: SHOP-214',
  };
  const pr = {
    ...GITHUB_88_VIEW,
    headRefName: 'octo-user/retry-banner',
    title: 'show a retry banner',
    body: 'Shows a banner.\r\n\r\nCloses SHOP-214\r\n',
  };
  const { clock } = hostsFor(on, { glab: ok(mr), gh: ok(pr) });
  toolsFor(on);

  await createShopApiPr($);
  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect((await ui.find({ key: 'group-ticket-SHOP-214' }))?.text).toMatch(/\[#88\][\s\S]*\[!42\]/);
  expect(await ui.find({ key: 'group-other-other' })).toBeUndefined();
  const list = await $.command.run({ command: 'my-pr-links', args: 'list', ...COMPOSER });
  expect(list.text).not.toMatch(/Adds a backoff|Shows a banner/);
});

test('a ticket PR in a long repo name still draws its row', async ($, on) => {
  const pr = {
    ...GITHUB_88_VIEW,
    number: 198,
    title: 'feat(SHOP-214): retry the storefront checkout',
    headRefName: 'feature/SHOP-214-storefront-retry',
    url: 'https://github.com/acme/shop-api-storefront-checkout-service-v2/pull/198',
  };
  const { clock } = hostsFor(on, { views: { [pr.url]: pr } });
  toolsFor(on);

  await $.command.run({ command: 'my-pr-links', args: `add ${pr.url}`, ...COMPOSER });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const rowId = 'pr-ticket-SHOP-214-github-shop-api-storefront-checkout-service-v2-198';
  expect(rowId.length).toBeGreaterThan(64);
  expect((await ui.find({ key: 'group-ticket-SHOP-214' }))?.text).toMatch(/\[#198\]/);
  // The engine refuses the whole band when a hover scope is past 64 characters.
  expect(await ui.find({ type: 'Text', text: 'retry the storefront checkout' })).toBeDefined();
});

test('/my-pr-links toggles the band', async ($) => {
  const hid = await $.command.run({ command: 'my-pr-links', args: '', ...COMPOSER });
  expect(hid.text).toContain('hidden');

  const shown = await $.command.run({ command: 'my-pr-links', args: '', ...COMPOSER });
  expect(shown.text).toContain('shown');
});

test('an unknown subcommand shows the usage and leaves the band as it was', async ($) => {
  const out = await $.command.run({ command: 'my-pr-links', args: 'lsit', ...COMPOSER });
  expect(out.text).toBe(
    'Unknown subcommand lsit. Usage: /my-pr-links [list | refresh | open <ref> [ci] | add <url>]',
  );

  const hid = await $.command.run({ command: 'my-pr-links', args: '', ...COMPOSER });
  expect(hid.text).toContain('hidden');
});

test('/my-pr-links add adds a PR once and rejects a bad argument', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);
  const run = (args: string) => $.command.run({ command: 'my-pr-links', args, ...COMPOSER });

  const first = await run(`add ${PR_42}`);
  await clock.settle();
  const again = await run(`add ${PR_42}`);
  const none = await run('add');
  const bad = await run('add https://gitlab.com/acme/web/-/merge_requests/new');

  expect(first.text).toBe('Added !42 to the band.');
  expect(again.text).toBe(`${PR_42} is already in the band.`);
  expect(none.text).toContain('Usage: /my-pr-links add <url>');
  expect(bad.text).toContain('Usage: /my-pr-links add <url>');
  expect(ran.filter((argv) => argv[2] === `${SHOP_API}/42`)).toHaveLength(1);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[!42\]/ })).toBeDefined();
});

test('an all-merged ticket still shows each merged PR as a row with its 👍 count', async ($, on) => {
  const merged = {
    ...GITHUB_88_VIEW,
    isDraft: false,
    state: 'MERGED',
    headRefName: 'feature/WEB-7-docs-build',
  };
  const { clock } = hostsFor(on, { gh: ok({ ...merged, latestReviews: GITHUB_LATEST_REVIEWS }) });
  toolsFor(on);

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect((await ui.find({ key: 'group-ticket-WEB-7' }))?.text).toMatch(/all 1 merged/);
  expect(await ui.find({ text: /\[#88\]/ })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: 'ci: add a docs build workflow' })).toBeDefined();
  expect(await ui.find({ type: 'Text', text: /^merged$/ })).toBeDefined();
  expect((await ui.find({ type: 'Text', text: '👍 2' }))?.props).toMatchObject({ dimColor: true });
});

test('a mixed ticket gives its merged and closed PRs their own rows, the closed one dim', async ($, on) => {
  const { clock } = hostsFor(on);
  toolsFor(on);
  const add = (pr: GitlabMrItem) =>
    $.command.run({ command: 'my-pr-links', args: `add ${pr.web_url}`, ...COMPOSER });

  await createShopApiPr($);
  await add(MERGED_28);
  await add(CLOSED_7);
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const group = await ui.find({ key: 'group-ticket-SHOP-214' });
  expect(group?.text).toMatch(/review !42/);
  expect(group?.text).toMatch(/\[!7\][\s\S]*\[!28\][\s\S]*\[!42\]/);

  const merged = await ui.find({ type: 'Text', text: /^merged$/ });
  expect(merged?.props).toMatchObject({ color: 'merged' });
  const mergedRef = await ui.find({ type: 'Markdown', text: /\[!28\]/ });
  expect(mergedRef?.props).toMatchObject({ dimColor: false });
  const mergedTitle = await ui.find({ type: 'Text', text: /^finished change 28$/ });
  expect(mergedTitle?.props).toMatchObject({ dimColor: false });

  const closed = await ui.find({ type: 'Text', text: /^closed$/ });
  expect(closed?.props).toMatchObject({ color: 'inactive' });
  expect(closed?.props.dimColor).toBeUndefined();
  const closedRef = await ui.find({ type: 'Markdown', text: /\[!7\]/ });
  expect(closedRef?.props).toMatchObject({ dimColor: true });
  const closedTitle = await ui.find({ type: 'Text', text: /^finished change 7$/ });
  expect(closedTitle?.props).toMatchObject({ dimColor: true });
  const ci = await ui.find({ type: 'Text', text: /^CI ✕$/ });
  expect(ci?.props).toMatchObject({ dimColor: true });
  expect(ci?.props.color).toBeUndefined();

  // The row note shows on the open PR only.
  const rowRemarks = (await ui.findAll({ type: 'Text', text: /^· / })).filter(
    (t) => t.props.color === 'warning',
  );
  expect(rowRemarks.map((t) => t.text)).toEqual(['· unresolved threads']);
});

test('/my-pr-links list prints the snapshot, even with the band hidden', async ($, on) => {
  const { ran, clock } = hostsFor(on);
  toolsFor(on);
  const run = (args: string) => $.command.run({ command: 'my-pr-links', args, ...COMPOSER });

  const none = await run('list');
  expect(none.text).toBe('No pull requests created or updated in this session yet.');

  await createShopApiPr($);
  await clock.settle();
  await run('');
  await clock.advance(5 * 60 * 1000);
  const fetches = ran.filter((argv) => argv[2] === `${SHOP_API}/42`).length;
  const out = await run('list');

  expect(out.text).toBe(
    [
      '**SHOP-214** · fetched 5m ago',
      `- ○ [!42](${PR_42}) shop-api — feat(SHOP-214): back off between checkout retries · in review · ⏳ 0/1 · unresolved threads`,
    ].join('\n'),
  );
  expect(ran.filter((argv) => argv[2] === `${SHOP_API}/42`)).toHaveLength(fetches);
});

const WEB_REPO = 'github.com/acme/web';

/**
 * The `gh pr list` answers of the acme/web stack (see `GITHUB_STACK`), by
 * `-R`, flag and branch; `leave` drops one, so that lookup fails.
 */
function githubStackLists(leave?: string): Record<string, unknown> {
  const { base, middle, top, fork } = GITHUB_STACK;
  const lists: Record<string, unknown> = {
    [`${WEB_REPO} --head octo-user/cart-api`]: [base],
    [`${WEB_REPO} --base octo-user/cart-api`]: [middle],
    [`${WEB_REPO} --base octo-user/cart-ui`]: [top, fork],
    [`${WEB_REPO} --base octo-user/cart-tests`]: [],
  };
  if (leave) delete lists[leave];
  return lists;
}

/**
 * The `glab api` answers of the shop-api stack: !41 (and a closed !30) under
 * !42, !43 (and a fork's !44) on top of it, nothing on top of !43.
 */
const GITLAB_STACK_LISTS: Record<string, unknown> = {
  [`${SHOP_API}?source_branch=feature%2FSHOP-214-checkout-retry&state=all`]:
    GITLAB_LIST_CHECKOUT_RETRY,
  [`${SHOP_API}?target_branch=feature%2FSHOP-214-backoff&state=opened`]: GITLAB_LIST_ON_BACKOFF,
  [`${SHOP_API}?target_branch=feature%2FSHOP-214-jitter&state=opened`]: [],
};

/**
 * The dim mark text in each drawn row's state column, by row ref, in row order.
 */
async function marksOf(ui: { findAll: (q: { type: string }) => Promise<FoundElement[]> }) {
  const boxes = await ui.findAll({ type: 'Box' });
  return boxes
    .filter((b) => b.key?.startsWith('state-'))
    .map((b) => {
      const ref = b.key!.split('-').at(-1);
      const label = /(?:ready to merge|in review|CI running|CI failed|draft|merged|closed)(?: · just now)?/;
      return `${ref} ${b.text.replace(label, '').trim() || '-'}`;
    });
}

test('a GitHub PR shows its untracked parent and child in chain order, marked in stack', async ($, on) => {
  const { middle } = GITHUB_STACK;
  const { ran, clock } = hostsFor(on, {
    views: { [middle.url]: middle },
    lists: githubStackLists(),
  });
  toolsFor(on);
  const run = (args: string) => $.command.run({ command: 'my-pr-links', args, ...COMPOSER });

  await run(`add ${middle.url}`);
  await clock.settle();

  expect(ran).toContainEqual([
    'gh', 'pr', 'list', '-R', WEB_REPO, '--head', 'octo-user/cart-api', '--state', 'all',
    '--json', `${ran.find((a) => a[2] === 'view')?.[5]},isCrossRepository`,
  ]);
  expect(ran).toContainEqual([
    'gh', 'pr', 'list', '-R', WEB_REPO, '--base', 'octo-user/cart-ui', '--state', 'open',
    '--json', expect.any(String),
  ]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  // The fork's #304 targets the same branch and never shows.
  expect(await marksOf(ui)).toEqual(['301 in stack', '302 ⧗ after #301', '303 ⧗ after #302 · in stack']);
  expect((await ui.find({ type: 'Markdown', text: /\[#301\]/ }))?.props).toMatchObject({ dimColor: true });
  expect((await ui.find({ type: 'Markdown', text: /\[#302\]/ }))?.props).toMatchObject({ dimColor: false });
  expect((await ui.find({ type: 'Text', text: 'add the cart API' }))?.props).toMatchObject({ dimColor: true });
  // A member row carries its own status data.
  expect((await ui.find({ type: 'Text', text: 'CI …' }))?.props).toMatchObject({ color: 'warning' });

  // Members are not session PRs: the count and `created` stay at one.
  expect((await run('refresh')).text).toBe('1 PRs from this session');
  const list = (await run('list')).text ?? '';
  expect(list).toContain(
    '- ◉ [#301](https://github.com/acme/web/pull/301) web — add the cart API · ready to merge · ⏳ 0 · in stack',
  );
  expect(list).toContain('- ○ [#302](https://github.com/acme/web/pull/302) web — add the cart page · in review · ⏳ 0\n');
  expect(list).not.toMatch(/#304/);
});

test('a tracked PR in another tracked PR\'s chain shows once, unmarked', async ($, on) => {
  const { base, middle } = GITHUB_STACK;
  const { clock } = hostsFor(on, {
    views: { [base.url]: base, [middle.url]: middle },
    lists: githubStackLists(),
  });
  toolsFor(on);

  await $.command.run({ command: 'my-pr-links', args: `add ${base.url}`, ...COMPOSER });
  await $.command.run({ command: 'my-pr-links', args: `add ${middle.url}`, ...COMPOSER });
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  // Both tracked PRs find #303; it shows once.
  expect(await marksOf(ui)).toEqual(['301 -', '302 ⧗ after #301', '303 ⧗ after #302 · in stack']);
});

test('a PR on a default branch looks up no parent, and a PR from one no children', async ($, on) => {
  const { ran, clock } = hostsFor(on, {
    views: { [PR_88]: { ...GITHUB_88_VIEW, headRefName: 'develop', baseRefName: 'main' } },
  });
  toolsFor(on);

  await $.tool.call({ tool: 'Bash', command: 'gh pr create --fill' });
  await clock.settle();

  expect(ran.some((argv) => argv[2] === 'list')).toBe(false);
});

test('a failed chain lookup adds no member and no error line; the tracked row stays', async ($, on) => {
  const { middle } = GITHUB_STACK;
  const { ran, clock } = hostsFor(on, {
    views: { [middle.url]: middle },
    lists: githubStackLists(`${WEB_REPO} --base octo-user/cart-tests`),
  });
  toolsFor(on);

  await $.command.run({ command: 'my-pr-links', args: `add ${middle.url}`, ...COMPOSER });
  await clock.settle();

  // The parent lookup worked, the last child lookup failed: no partial chain shows.
  expect(ran.some((argv) => argv.includes('--head'))).toBe(true);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await ui.find({ text: /\[#302\]/ })).toBeDefined();
  expect(await ui.find({ text: /\[#301\]|\[#303\]/ })).toBeUndefined();
  expect(await ui.find({ text: /⚠/ })).toBeUndefined();
});

test('a GitLab MR shows its untracked parent and child in its ticket group, fetched with approvals', async ($, on) => {
  const { ran, clock } = hostsFor(on, { lists: GITLAB_STACK_LISTS, mrs: [GITLAB_MR_43] });
  toolsFor(on);

  await createShopApiPr($);
  await clock.settle();

  expect(ran).toContainEqual(['glab', 'api', `${SHOP_API}/41/approvals`]);
  expect(ran).toContainEqual(['glab', 'api', `${SHOP_API}/43`]);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  const group = await ui.find({ key: 'group-ticket-SHOP-214' });
  expect(group?.text).toMatch(/\[!41\][\s\S]*\[!42\][\s\S]*\[!43\]/);
  // The closed !30 on !41's branch and the fork's !44 never show.
  expect(group?.text).not.toMatch(/\[!30\]|\[!44\]/);
  expect(await marksOf(ui)).toEqual(['41 in stack', '42 ⧗ after !41', '43 ⧗ after !42 · in stack']);
  // !41 is ready to merge, but it is a member: the header names the tracked !42 only.
  expect(group?.text).toMatch(/^SHOP-214▸ review !42/);
  expect(await ui.find({ text: /you merge/ })).toBeUndefined();
  expect(await ui.find({ text: /👍 1\/1/ })).toBeDefined();
  expect((await $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER })).text).toBe(
    '1 PRs from this session',
  );
});

/**
 * How often each argv among `ran` that `pick` selects ran, by its joined text.
 */
function timesOf(ran: string[][], pick: (argv: string[]) => boolean): Record<string, number> {
  const times: Record<string, number> = {};
  for (const argv of ran.filter(pick)) times[argv.join(' ')] = (times[argv.join(' ')] ?? 0) + 1;
  return times;
}

test('two tracked GitHub PRs in one chain run each gh pr list once per fetch', async ($, on) => {
  const { base, middle } = GITHUB_STACK;
  const { ran, clock } = hostsFor(on, {
    views: { [base.url]: base, [middle.url]: middle },
    lists: githubStackLists(),
  });
  sessionFor(on, createdTranscript([base.url, middle.url]));

  await $.session.start(START);
  await clock.settle();

  const lists = timesOf(ran, (argv) => argv[0] === 'gh' && argv[2] === 'list');
  expect(Object.keys(lists).map((argv) => argv.split(' ').slice(5, 7).join(' '))).toEqual(
    expect.arrayContaining([
      '--base octo-user/cart-api',
      '--head octo-user/cart-api',
      '--base octo-user/cart-ui',
      '--base octo-user/cart-tests',
    ]),
  );
  expect(Object.keys(lists)).toHaveLength(4);
  expect(Object.values(lists).every((n) => n === 1)).toBe(true);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await marksOf(ui)).toEqual(['301 -', '302 ⧗ after #301', '303 ⧗ after #302 · in stack']);
});

test('two tracked GitLab MRs in one chain run each lookup and member fetch once per fetch', async ($, on) => {
  const onBackoff = { ...GITLAB_MR_42, source_project_id: 1001, target_project_id: 1001 };
  const { ran, clock } = hostsFor(on, {
    lists: {
      ...GITLAB_STACK_LISTS,
      [`${SHOP_API}?source_branch=feature%2FSHOP-214-backoff&state=all`]: [onBackoff],
    },
    mrs: [GITLAB_MR_43],
  });
  sessionFor(on, createdTranscript([PR_42, GITLAB_MR_43.web_url]));

  await $.session.start(START);
  await clock.settle();

  const calls = timesOf(
    ran,
    (argv) => {
      const path = argv[2] ?? '';
      return argv[0] === 'glab' && (path.includes('?') || path.startsWith(`${SHOP_API}/41`));
    },
  );
  expect(calls).toEqual({
    [`glab api ${SHOP_API}?source_branch=feature%2FSHOP-214-checkout-retry&state=all`]: 1,
    [`glab api ${SHOP_API}?source_branch=feature%2FSHOP-214-backoff&state=all`]: 1,
    [`glab api ${SHOP_API}?target_branch=feature%2FSHOP-214-backoff&state=opened`]: 1,
    [`glab api ${SHOP_API}?target_branch=feature%2FSHOP-214-jitter&state=opened`]: 1,
    [`glab api ${SHOP_API}/41`]: 1,
    [`glab api ${SHOP_API}/41/approvals`]: 1,
  });
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await marksOf(ui)).toEqual(['41 in stack', '42 ⧗ after !41', '43 ⧗ after !42']);
});

test('a failed GitLab chain lookup adds no member and no error line; the tracked row stays', async ($, on) => {
  const { [`${SHOP_API}?target_branch=feature%2FSHOP-214-jitter&state=opened`]: _gone, ...lists } =
    GITLAB_STACK_LISTS;
  const { ran, clock } = hostsFor(on, { lists, mrs: [GITLAB_MR_43] });
  toolsFor(on);

  await createShopApiPr($);
  await clock.settle();

  // The parent lookup worked, the last child lookup failed: no partial chain shows, nothing is fetched.
  expect(ran).toContainEqual([
    'glab',
    'api',
    `${SHOP_API}?source_branch=feature%2FSHOP-214-checkout-retry&state=all`,
  ]);
  expect(ran.some((argv) => argv[2] === `${SHOP_API}/41` || argv[2] === `${SHOP_API}/43`)).toBe(false);
  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await marksOf(ui)).toEqual(['42 -']);
  expect(await ui.find({ text: /⚠/ })).toBeUndefined();
});

test('a GitLab member that cannot be fetched adds no member', async ($, on) => {
  // No answer for !43: its own fetch fails.
  const { clock } = hostsFor(on, { lists: GITLAB_STACK_LISTS });
  toolsFor(on);

  await createShopApiPr($);
  await clock.settle();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  expect(await marksOf(ui)).toEqual(['42 -']);
  expect(await ui.find({ text: /⚠/ })).toBeUndefined();
});

test('a member whose state changes is not toasted', async ($, on) => {
  const hosts: Hosts = { lists: GITLAB_STACK_LISTS, mrs: [GITLAB_MR_43] };
  const { clock } = hostsFor(on, hosts);
  toolsFor(on);
  const toasts = toastsFor(on);
  const refreshNow = () => $.command.run({ command: 'my-pr-links', args: 'refresh', ...COMPOSER });

  await createShopApiPr($);
  await clock.settle();
  await refreshNow();

  hosts.mrs = [{ ...GITLAB_MR_43, head_pipeline: { status: 'failed' } }];
  await refreshNow();

  const ui = await $.ui.mount({ plugin: 'my-pr-links', surface: 'terminal', ...BAND });
  // The member row shows its failed CI; the header still names the tracked PR's next action.
  expect((await ui.findAll({ type: 'Text', text: 'CI failed' })).length).toBe(1);
  expect((await ui.find({ key: 'group-ticket-SHOP-214' }))?.text).toMatch(/^SHOP-214▸ review !42/);
  expect(toasts).toEqual([]);
});

test('a member with CI running does not start the fast refresh', async ($, on) => {
  const { ran, clock } = hostsFor(on, { lists: GITLAB_STACK_LISTS, mrs: [GITLAB_MR_43] });
  toolsFor(on);
  sessionFor(on);

  await $.session.start(START);
  // The fetch starts half a second after the tick time.
  await clock.advance(500);
  await createShopApiPr($);
  await clock.settle();
  const fetches = () => ran.filter((argv) => argv[2] === `${SHOP_API}/42`).length;
  expect(fetches()).toBe(1);

  // !43 (a member) runs CI and !41 (a member) is ready; the tracked !42 is in review.
  await clock.advance(60 * 1000 - 500);
  expect(fetches()).toBe(1);
  await clock.advance(2 * 60 * 1000);
  expect(fetches()).toBe(2);
});
