#!/usr/bin/env node
// github-pr-toolkit PreToolUse guard.
//
// Steers the plugin's delegation pattern: GitHub I/O belongs with the Haiku
// worker subagents (`github-worker` for general PR work, `critic-worker` for a
// code-critic review's writes), so raw API payloads stay out of the expensive
// model's context. The MAIN agent is not barred from GitHub: its first GitHub
// call in a session is stopped once and redirected to the worker, and after
// that its GitHub calls go through the user's normal permission flow.
//
// Mechanism: exit code 2 + a stderr message BLOCKS the tool call and feeds the
// message back to the model as feedback (per the Claude Code hooks reference);
// the once-per-session stop instead prints a PreToolUse deny as JSON and exits 0
// (see stopOnce).
//
// THREE TIERS, and the distinctions matter:
//
//   ONCE PER SESSION — always on, the same in or out of a review, because the
//   reason for delegating has nothing to do with a review being in progress.
//   The main agent's first call in a session to either transport below is
//   stopped (a deny with a calm message) and pointed at `github-worker`; every
//   later one, including the unchanged re-run, gets no output from this hook
//   and follows the user's own permission rules:
//     - any `mcp__github__*` / `mcp__plugin_github-pr-toolkit_github__*` tool
//     - the `gh` CLI, except local credential diagnostics (see the carve-out
//       below)
//   These two are deliberately symmetric: one rule and one one-shot cover both.
//   Holding the MCP door while leaving the `gh` window open just relocates the
//   same mistake, which is exactly what happened before `gh` was covered: with
//   no review armed, the orchestrator fell back to `gh pr create` and nothing
//   stopped it.
//
//   ARMED ONLY — for the DURATION of a code-critic review, in the SESSION that
//   initiated it:
//     - remote-mutating git: push / pull / commit / worktree
//   These stay lock-scoped on purpose. They are plain git against whatever
//   remote the repo has, not GitHub API access, and an always-on block would
//   stop ordinary committing in every session the plugin is installed in — far
//   past what this plugin has any business governing. During a review they ARE
//   blocked, because `critic-worker` owns the worktree/commit/push sequencing.
//
//   WORKER-SCOPED — always on, for THIS PLUGIN'S OWN subagents only
//   (`critic-worker`, `github-worker`, `code-reviewer-*`):
//     - destructive git (worktree remove/prune, reset --hard, clean, checkout,
//       branch -D, push --force, commit --amend, rebase, stash, gc, reflog …)
//     - recursive/forced `rm`, `rmdir`, `find -delete`
//     - merging a PR (`gh pr merge`, `gh api …/pulls/N/merge`, the GraphQL
//       merge mutations, any merge / auto-merge MCP tool) — see MERGE GATE
//     - `git worktree remove` is allowed ONLY for a path this plugin recorded
//       creating — or one this session's main agent created, when that tree is
//       clean and has nothing unpushed — and NEVER with `--force`.
//
//   WHY THIS TIER EXISTS — read before touching it. The two tiers above gate
//   WHO runs a command, not WHAT it does, and the subagent branch below exits
//   before either of them. So delegation LAUNDERED them: the orchestrator,
//   correctly blocked from `git worktree` by the armed tier, wrote
//   `git worktree remove --force <a worktree it did not create>` into a
//   critic-worker dispatch instead. The target held 8 unpushed commits belonging
//   to unrelated work. Nothing in the hook or the playbook would have stopped it;
//   a human reading the dispatch text did — and only because the dispatch had not
//   been sent yet.
//
//   Do NOT weaken this on the theory that the permission layer would have caught
//   it. Whether a worker's Bash call prompts anybody is version- and
//   session-dependent: `permissionMode: bypassPermissions` in the agent files is
//   NOT honored for plugin-shipped agents today (see the note further down), so
//   the call follows the normal flow — which for a non-interactive subagent
//   auto-denies, and interactively may surface a dialog. A later version honoring
//   the frontmatter would run it silently. "Sometimes something asks" is not an
//   invariant, and a dialog would show the COMMAND anyway, never the consequence
//   (8 unpushed commits) — which is the exact fact that was misjudged here.
//
//   Two invariants follow, and neither is expressible as "who runs git":
//     1. A review may destroy ONLY the worktree it created — the ledger, not a
//        path heuristic, is what distinguishes its own scratch checkout from
//        someone else's work sitting in the same directory. A tree the same
//        session's main agent created counts only while the guard itself can see
//        it holds no work: clean, and HEAD reachable from a remote.
//     2. `--force` is never delegated. Needing force MEANS "there is work here
//        I would destroy", which is the strongest available signal that a human
//        must decide. A failed plain removal is recoverable and reports back;
//        a forced one is not.
//   These workers run a small fixed playbook (fetch, worktree add, commit,
//   push, MCP comment posting) that touches none of the denied surfaces, so the
//   deny list costs the flows nothing. Err toward denial: a false block returns
//   an error the orchestrator must surface, which is the outcome that was
//   missing here.
//
// Scope — SESSION-NAMED lock files. The /code-critic command arms the guard at
// step 0 by touching `<git-common-dir>/code-critic-<session_id>.lock` (using
// $CLAUDE_CODE_SESSION_ID) and removes it on every exit path. The guard blocks
// only when the lock named after the hook input's OWN `session_id` exists —
// other sessions in the same repo are untouched, and two concurrent reviews
// each hold their own lock without clobbering each other. A freshness guard
// ignores a lock older than MAX_AGE_MS so a crashed run can't silently block a
// future session that reuses the ID. `<git-common-dir>` is what
// `git rev-parse --git-common-dir` prints (see marker-dir.mjs): the main repo's
// `.git` even from a linked worktree, where `<cwd>/.git` is a file.
//
// MOD MODE: every hard block (merge gate, destruction gate, outbound git) is
// answered as `{"deny": text}` and every subagent grant as `{"allow": reason}`
// (see block/grant). Besides those, the two one-time nudges (the first-GitHub-call stop and the assessing
// gate's run-code nudge) are delivered by the mod in hooks/register.ts, which runs
// this script as `--mod-nudge` and shows the answer as the tool's result instead
// of a PreToolUse hook error, as `{"nudge": text}`. Each mod run refreshes the
// session's beacon file; the hook entry skips the first-call stop only while the
// beacon is under BEACON_TTL_MS old, so a mod that stopped answering hands it
// back within that window. The assessing nudge never stands down: the mod's cwd
// is the session's, which may differ from the hook payload's after a `cd`, and
// the `.assessing` marker is looked up under that cwd. Whichever side runs first
// records the command's hash in the marker, so the other passes it.
//
// Fallback: a bare `<git-common-dir>/code-critic.lock` (armed when the session-id env
// var was unavailable) blocks ALL sessions — safe-but-blunt legacy behavior.
//
// What stays allowed to the main agent during its own review: read-only git
// (diff/log/status/show) AND `git fetch` — fetch publishes nothing and the
// orchestrator needs it to diff against a fresh `origin/<base>` (diff generation
// is deliberately NOT delegated to Haiku).
//
// ASSESSMENT GATE — a SECOND, narrower marker: `code-critic-<sid>.assessing`
// (armed alongside the lock at step 0, removed once the findings are presented
// and the user has chosen how to proceed at L6/G6). While it exists, the review
// is a STATIC pass over the diff: the main agent must not run tests, execute
// code, or shell out to diagnostic tooling to self-verify whether a finding is
// real — that verification is itself an ACTION and must be presented and
// approved first (the user's hard rule). Mechanism: while assessing, a Bash
// command that runs code (npm/pytest/make/node/python/./script …, see
// RUNNER_HEADS) is blocked ONCE with a nudge to present-and-ask; the identical
// command re-run goes through, so setup the review genuinely needs is not a
// dead end. Everything else passes. The marker is gone by the time the user has
// approved a way to proceed, so post-approval test runs never see the gate.
//
// One carve-out: the peer-agent transport is read-only FOR GATE PURPOSES.
// `hooks/msg.mjs new|list|index|route|global-scope` and `hooks/roster.mjs show|teams` write or
// read files under `.claude/hierarchy/` — the same class as the `touch` the
// orchestrator already uses for its markers — and `herdr agent
// prompt|get|read|wait` drive another pane and execute nothing in this repo.
// Without it, a peer picked as the reviewer is blocked at dispatch AND at reply
// collection, and the only workaround (lift the marker, send, re-arm) leaves
// the gate off during exactly the phase it exists for. Excluded on purpose:
// `herdr agent send-keys` (keystrokes into another agent's permission dialogs
// are laundering), `herdr pane close` (kills), `msg.mjs sweep` (deletes). See
// isPeerTransport for how narrow the match is.

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { markerDir } from './marker-dir.mjs';

// 8h — bounds a stale-lock footgun. DUPLICATED, deliberately, in two prompt files that
// cannot import from here: `commands/code-critic.md` step 0.1 (`find … -mmin +480`,
// which sweeps stale markers when arming) and `commands/doctor.md` step 0.1 (same
// `-mmin +480`, which classifies markers as litter vs. possibly-live). 480 min = 8h.
// Change this and you must change both, or the guard will keep honoring markers the
// other two have already written off as dead.
const MAX_AGE_MS = 8 * 60 * 60 * 1000;

// NOTE ON PLACEMENT: the gates below run at module top level and call helpers
// declared at the BOTTOM of this file, which works only because `function`
// declarations hoist. `const` does not — it sits in the temporal dead zone until
// its line is reached. So any constant a helper closes over MUST be declared up
// here, or the first gate to fire throws ReferenceError and the hook exits 1 —
// which Claude Code does NOT treat as a block, so every rule in this file would
// silently stop enforcing. Do not move these down beside their helpers.

// The only two `gh` invocations the always-on gate permits: local credential
// checks that return no repository data. `gh auth token` is deliberately absent
// — it prints the PAT.
const GH_DIAGNOSTIC = /^(auth\s+status(\s|$)|--version(\s|$)|version(\s|$))/;

// The once-per-session stop (see stopOnce). State lives in the OS temp dir, not
// `<cwd>/.git/`: `gh` runs outside repos too, and the stop is per session, not
// per repo.
const STOP_DIR = join(tmpdir(), 'github-pr-toolkit-nudge');
const STOP_REASON =
  'github-pr-toolkit: held once, nothing is broken. PR work is cheaper through ' +
  'its Haiku worker: Agent tool, subagent_type "github-pr-toolkit:github-worker" ' +
  '(read, list, search, open, update, review-thread replies; it cannot merge). ' +
  'To run this yourself instead, re-run it unchanged; nothing will be held again ' +
  'this session.';
const MOD_MODE = process.argv.includes('--mod-nudge');

// Every hard decision goes through these two, so the hook entry and the mod
// (hooks/register.ts) enforce the same rules. The mod matters on its own:
// organization-managed Claude Code skips a user-installed plugin's classic hook
// entries and runs only its mod. In mod mode a block prints `{"deny": text}` and
// a grant `{"allow": reason}`, which the mod answers from tool.call / tool.check.
function block(message) {
  if (MOD_MODE) {
    process.stdout.write(JSON.stringify({ deny: message }));
    process.exit(0);
  }
  process.stderr.write(message);
  process.exit(2);
}

function grant(reason) {
  process.stdout.write(
    JSON.stringify(
      MOD_MODE
        ? { allow: reason }
        : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: reason } }
    )
  );
  process.exit(0);
}
const BEACON_TTL_MS = 30_000;
const BEACON_DIR = join(tmpdir(), 'github-pr-toolkit-mod-active');
const STOP_NOTICE =
  'github-pr-toolkit: held this one GitHub call to suggest its worker agent. ' +
  'Nothing is broken; re-running it proceeds.';

// Heads that take a command as an ARGUMENT, so the real command is not this
// segment's head. `bash -c "gh pr create"` would otherwise walk past the gate:
// head is `bash`, and the payload is quoted text the tokenizer cannot follow.
// The pre-0.24.0 regex caught these incidentally (it matched any space-preceded
// `gh`), so omitting them would be a REGRESSION dressed up as a refactor.
const WRAPPER_HEADS = new Set([
  'bash', 'sh', 'zsh', 'ksh', 'dash', 'eval', 'exec', 'xargs', 'env',
  'command', 'nohup', 'time', 'timeout', 'sudo', 'doas', 'script', 'nice',
]);

// Heads the assessment gate treats as "running code": test runners, build tools,
// interpreters, and shells (a shell's payload or script file is code). Anything
// not listed passes. Wrapper payloads are scanned via commands(), so
// `timeout 60 pytest` is caught. ponytail: a blocklist leaks by construction —
// `find -exec`, `awk 'BEGIN{system(…)}'`, `git -c alias.x='!…'` get through;
// add a head here when one is seen in the wild.
const RUNNER_HEADS = new Set([
  'node', 'nodejs', 'deno', 'bun', 'npm', 'npx', 'pnpm', 'pnpx', 'yarn',
  'python', 'python2', 'python3', 'pip', 'pip3', 'pytest', 'py.test', 'tox',
  'nox', 'uv', 'uvx', 'poetry', 'pipenv', 'ruby', 'bundle', 'rake', 'rspec',
  'perl', 'php', 'composer', 'go', 'cargo', 'rustc', 'java', 'javac', 'mvn',
  'mvnw', 'gradle', 'gradlew', 'dotnet', 'make', 'cmake', 'ninja', 'bazel',
  'just', 'swift', 'xcodebuild', 'gcc', 'cc', 'clang', 'g++', 'c++', 'jest',
  'vitest', 'mocha', 'tsc', 'ts-node', 'tsx', 'playwright', 'cypress',
  'docker', 'podman', 'godot', 'lua', 'Rscript', 'julia', 'mix', 'elixir',
  'dart', 'flutter', 'herdr', 'bash', 'sh', 'zsh', 'ksh', 'dash', 'fish',
  'eval', 'exec', 'source', '.',
]);
const SCRIPT_FILE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|php)$/;

// WORKER-SCOPED TIER (third tier in the header). Ledger of worktree paths this
// plugin's workers were seen creating, one `<session_id>\t<abs path>` per line in
// the common git dir. A `git worktree remove` is allowed for a path listed here.
// Recorded at PreToolUse, i.e. BEFORE the `add` runs: an add that then fails
// still gets a line, which is harmless — removing a path that was never created
// fails on its own. The reverse default is the dangerous one, so it is not used.
const WORKTREE_LEDGER = 'code-critic-worktrees';
// Second ledger, same format: worktrees the MAIN agent of a session was seen
// creating (outside a review — armed, it cannot run `git worktree` at all). An
// entry here is weaker than one above: it lets a worker remove the path only for
// the SAME session, and only when the tree is clean with nothing unpushed (see
// worktreeDenial). Kept in its own file so it can never satisfy the rule above.
const SESSION_WORKTREE_LEDGER = 'code-critic-session-worktrees';

// Destructive git these workers never need. `true` denies the whole subcommand;
// a RegExp denies only when the argument string matches, so the playbook's plain
// `commit` / `push` stay allowed while `--amend` and `--force` do not.
// `worktree` is absent deliberately — it needs the path check in worktreeDenial.
const WORKER_GIT_DENIED = new Map([
  ['clean', true],
  ['checkout', true],
  ['switch', true],
  ['restore', true],
  ['rebase', true],
  ['stash', true],
  ['gc', true],
  ['prune', true],
  ['reflog', true],
  ['filter-branch', true],
  ['update-ref', true],
  ['reset', /(^|\s)--hard(\s|$)/],
  ['commit', /(^|\s)--amend(\s|$)/],
  ['branch', /(^|\s)(-D|-d|--delete)(\s|$)/],
  ['tag', /(^|\s)(-d|--delete)(\s|$)/],
  ['push', /(^|\s)(-f|--force|--force-with-lease\S*|--delete|-d|\+\S+)(\s|$)/],
  ['remote', /(^|\s)(remove|rm|set-url)(\s|$)/],
]);

// Non-git deletion, denied to the same agents. Without this the whole tier above
// is one word wide: `rm -rf <path>` reaches every worktree `git worktree remove`
// is stopped from touching. No worker playbook contains an `rm` of any kind.
// Same `true` = whole command / RegExp = argument match convention as above.
const WORKER_SHELL_DENIED = new Map([
  ['rm', true],
  ['rmdir', true],
  ['shred', true],
  ['truncate', true],
  ['find', /(^|\s)(-delete|-exec\s+rm|-execdir\s+rm)\b/],
]);

function readInput() {
  try {
    return JSON.parse(readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

// Armed for THIS session (session-named lock), or for everyone (bare legacy
// lock, written when the arming step had no session id)?
function reviewArmed() {
  return (
    (input.session_id &&
      lockActive(input.cwd, `code-critic-${input.session_id}.lock`)) ||
    lockActive(input.cwd, 'code-critic.lock')
  );
}

const MERGE_DENIED =
  'github-pr-toolkit merge gate: merging a pull request is the USER\'s decision. ' +
  'This plugin\'s workers and review agents never merge or enable auto-merge. ' +
  'Do NOT reword this or route it through another tool: return ' +
  '"refused: merge is not a worker operation — surface to the user". If the ' +
  'user wants the PR merged, the main agent does it, not a worker. ';

// True if this call merges a PR (or queues an auto-merge): a GitHub MCP merge
// tool, `gh pr merge`, or `gh api` against the REST merge endpoint or the
// GraphQL merge mutations.
function mergeDenial(toolName, command) {
  if (/^mcp__(plugin_github-pr-toolkit_github|github)__/.test(toolName)) {
    return /merge_pull_request|auto_?merge/i.test(toolName);
  }
  if (toolName !== 'Bash') return false;
  if (/mergePullRequest|enablePullRequestAutoMerge/.test(command)) return true;
  return commands(command).some(
    (c) =>
      c.head === 'gh' &&
      ((c.args[0] === 'pr' && c.args[1] === 'merge') ||
        (c.args[0] === 'api' && c.args.some((a) => /\/pulls\/[^/\s]+\/merge\b/.test(a))))
  );
}

function lockActive(cwd, name) {
  try {
    const st = statSync(join(markerDir(cwd), name));
    return Date.now() - st.mtimeMs < MAX_AGE_MS; // stale → treated as absent.
  } catch {
    return false;
  }
}

const input = readInput();

const tool = input.tool_name || '';
const cmd = (input.tool_input && input.tool_input.command) || '';

const isToolkitMcp = /^mcp__plugin_github-pr-toolkit_github__/.test(tool);

// MERGE GATE — a merge is the user's call, never a delegate's. Denied to this
// plugin's own agents (critic-worker, github-worker, code-reviewer-*), armed or
// not. The main agent is NOT gated: when the user asks for a merge, the main
// agent runs it itself under the user's own permission rules (prose in
// commands/code-critic.md keeps it from merging unasked). It runs first, ahead of
// the subagent grants, which would otherwise allow a merge MCP tool by name.
// It answers in BOTH modes: under organization-managed Claude Code a
// user-installed plugin's classic hook entries are skipped and only the mod
// (hooks/register.ts) runs, so a gate that lived only in the hook entry would
// not exist there. Where both run, the mod answers first and the entry never
// sees the call; denying twice is harmless.
if (
  mergeDenial(tool, cmd) &&
  (/(^|:)(github-worker|critic-worker)$/.test(input.agent_type || '') ||
    isPluginReviewer(input.agent_type))
) {
  block(MERGE_DENIED + `Blocked: \`${tool === 'Bash' ? cmd : tool}\``);
}

// Subagents (they carry agent_id) are the delegates. For THIS PLUGIN'S workers,
// actively GRANT the GitHub MCP tools — plugin agents' `permissionMode:
// bypassPermissions` frontmatter is not supported in plugin-shipped agents (documented
// and deliberate — "for security reasons, hooks, mcpServers, and permissionMode are not
// supported for plugin-shipped agents", plugins-reference; first hit here on 2.1.206), so
// without this grant a non-interactive worker's calls auto-deny. Any other
// subagent falls through to the normal permission flow.
if (input.agent_id) {
  const worker = /(^|:)(github-worker|critic-worker)$/.test(
    input.agent_type || ''
  );

  // WORKER-SCOPED DESTRUCTION GATE — the third tier, and the FIRST thing that
  // runs in this branch. It must precede the grants below and the `exit 0` at
  // the end: everything here is a decision about a command this plugin's own
  // agents are about to run with nothing reliably interposing a human, and the
  // whole point of the tier is that no later line gets to wave it through.
  // (Nor an earlier one, elsewhere: whether the permission layer would prompt
  // for a worker's Bash call is version- and session-dependent, so this tier
  // does not defer to it — see the header.) Applies to the workers AND the
  // review subagents — a reviewer's grant (isReviewerSafeBash) refuses outbound
  // git and redirection, but `git clean -fd` and `git reset --hard` sit inside
  // its allowed heads, which is the same laundering by a different door.
  if (tool === 'Bash' && (worker || isPluginReviewer(input.agent_type))) {
    const denial = destructiveDenial(cmd, input.cwd, input.session_id);
    if (denial) {
      block(
        `github-pr-toolkit destruction gate: ${denial} A dispatched task does ` +
          'not carry authority to destroy state — nothing reliably shows a ' +
          'delegated command to a human before it runs. Do NOT reword this, split ' +
          'it across dispatches, or route it through another tool: return the ' +
          'situation to the USER, say exactly what you wanted to do and what it ' +
          'would destroy, and let them decide. ' +
          `Blocked: \`${cmd}\``
      );
    }
    if (worker) recordWorktreeAdds(cmd, input.cwd, input.session_id);
  }

  // Issue writes: the plugin's MCP endpoint (/x/pull_requests) carries no issue
  // tools, so `gh issue create|comment` is github-worker's only path to them.
  // Granted only as one plain command, nothing chained or substituted.
  if (tool === 'Bash' && input.agent_type === 'github-pr-toolkit:github-worker' && isIssueWriteGh(cmd)) {
    grant('github-pr-toolkit github-worker — gh issue create/comment, which the MCP endpoint does not carry');
  }

  if (isToolkitMcp && worker) {
    grant('github-pr-toolkit worker subagent — GitHub MCP delegation is the intended path');
  }
  // The per-category review subagents (code-critic L4) need the same active
  // grant for their READ-ONLY git Bash — their `permissionMode` frontmatter is
  // not honored either, and a non-interactive subagent's calls auto-deny.
  // Matches ANY code-reviewer-<slug> so user-created categories (the
  // add-review-category wizard installs them to ~/.claude/agents or the
  // project's .claude/agents) get the grant too. That breadth is safe ONLY
  // because the grant is narrower than the orchestrator's assessing gate:
  // isReviewerSafeBash drops the mutating utilities (rm/touch/mkdir/rmdir),
  // sed -i, and output redirection that READ_ONLY_HEADS tolerates for the
  // orchestrator's marker-file management. Anything else falls through to the
  // normal flow (auto-deny), which enforces the static review by construction.
  const reviewer = isPluginReviewer(input.agent_type);
  if (reviewer && tool === 'Bash' && isReviewerSafeBash(cmd)) {
    grant('github-pr-toolkit review subagent — read-only inspection Bash for the static review pass');
  }

  process.exit(0);
}

if (MOD_MODE) writeBeacon(input.session_id);

// A covered call: GitHub I/O by either transport, subject to the once-per-session
// stop.
//
// CARVE-OUT — local credential diagnostics only: `gh auth status` and
// `gh --version` / `gh version`. These read the local keychain/config, return no
// repository data, and are precisely what `/github-pr-toolkit:doctor` and
// resolve-pr-comments step 0.3 need to run WHEN THE MCP PATH IS BROKEN. Blocking
// them would break the diagnostic whose job is diagnosing this. Everything else
// under `gh` — including read-only calls like `gh pr view` — is covered.
const covered =
  isToolkitMcp ||
  /^mcp__github__/.test(tool) ||
  (tool === 'Bash' && isGhBlocked(cmd));

// The Bash rules below apply only during an active code-critic review.
const armed = reviewArmed();

// Assessment gate. Independent of the outbound lock: only while the `.assessing`
// marker is live (step 0 → the user has chosen how to proceed at L6/G6). Before
// that, the review is static. A command that runs code (RUNNER_HEADS) is blocked
// ONCE with a nudge to present-and-ask; re-running the identical command goes
// through. Nudged commands are recorded as hashes inside the marker itself, so
// they reset when the marker is removed at the end of the assessment.
const assessingMarker = [
  input.session_id && `code-critic-${input.session_id}.assessing`,
  'code-critic.assessing',
].find((name) => name && lockActive(input.cwd, name));

if (
  assessingMarker &&
  tool === 'Bash' &&
  runsCode(cmd) &&
  !isPeerTransport(cmd)
) {
  const markerPath = join(markerDir(input.cwd), assessingMarker);
  const hash = createHash('sha1').update(cmd).digest('hex');
  let seen = '';
  try {
    seen = readFileSync(markerPath, 'utf8');
  } catch {}
  if (!seen.split('\n').includes(hash)) {
    try {
      appendFileSync(markerPath, hash + '\n');
    } catch {}
    const message =
      'code-critic assessment gate (one-time nudge): the review is a STATIC pass ' +
      'over the diff, and this command runs code. Verifying a finding by running ' +
      'tests or code is an ACTION the user approves first — surface the finding ' +
      'AS uncertain and ask. If this command is NOT self-verification (setup, ' +
      'config, tooling the review needs), re-run it unchanged and it will go ' +
      `through. Blocked once: \`${cmd}\``;
    if (MOD_MODE) {
      process.stdout.write(JSON.stringify({ nudge: message }));
      process.exit(0);
    }
    process.stderr.write(message);
    process.exit(2);
  }
}

if (!armed) {
  if (tool === 'Bash' && input.session_id) {
    recordWorktreeAdds(cmd, input.cwd, input.session_id, SESSION_WORKTREE_LEDGER);
  }
  if (covered) stopOnce(input.session_id);
  process.exit(0);
}

// Remote-mutating git must be delegated FOR THE DURATION OF A REVIEW —
// `critic-worker` owns worktree/commit/push sequencing. `gh` and the GitHub MCP
// tools are not handled here but by stopOnce at the exit points. `git fetch` and
// read-only git
// (diff/log/status/show) stay allowed so the orchestrator can generate diffs
// itself against a fresh origin/<base>.
const isOutboundGit =
  tool === 'Bash' &&
  /(^|[\s;&|(])git\s+(push|commit|worktree|pull)\b/.test(cmd);

if (isOutboundGit) {
  block( // before the one-time stop, so a blocked call leaves it unspent
    'code-critic guard: the main agent must not run remote-mutating git during a ' +
      'review. Delegate this to the `critic-worker` Haiku subagent via the Task ' +
      'tool — worktree checkout and any commit/push go through the worker. ' +
      '(git fetch/diff/log/status/show are allowed — generate diffs yourself.) ' +
      `Blocked: \`${cmd}\``
  );
}

if (covered) stopOnce(input.session_id);
process.exit(0);

// The once-per-session stop. Called only where the hook would otherwise let the
// call through, so a gate that denies it first leaves the one-shot unspent. The
// exclusive create is the check and the record in one step: the stop is emitted
// only by the call that created the session's file, so the re-run and any
// parallel call find it and pass silently. Every other failure passes silently
// too, because a stop that cannot be recorded would repeat on every call. No
// `"allow"` is ever emitted, so the user's own permission rules still govern.
// ponytail: no cleanup — one zero-byte file per session that was ever stopped,
// until the OS clears its temp dir; prune by mtime here if that ever matters.
function stopOnce(sessionId) {
  if (!sessionId) return;
  if (!MOD_MODE && modActive(sessionId)) return;
  try {
    mkdirSync(STOP_DIR, { recursive: true });
    const name = createHash('sha256').update(String(sessionId)).digest('hex');
    writeFileSync(join(STOP_DIR, name), '', { flag: 'wx' });
  } catch {
    return;
  }
  if (MOD_MODE) {
    process.stdout.write(JSON.stringify({ nudge: STOP_REASON }));
    return;
  }
  process.stdout.write(
    JSON.stringify({
      systemMessage: STOP_NOTICE,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: STOP_REASON,
      },
    })
  );
}

function beaconFile(sessionId) {
  return join(BEACON_DIR, createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32));
}

function writeBeacon(sessionId) {
  if (!sessionId) return;
  try {
    mkdirSync(BEACON_DIR, { recursive: true });
    writeFileSync(beaconFile(sessionId), String(Date.now()));
  } catch {
    // unwritable: the hook entry keeps nudging, which is the safe side
  }
}

function modActive(sessionId) {
  if (!sessionId) return false;
  try {
    return Date.now() - statSync(beaconFile(sessionId)).mtimeMs < BEACON_TTL_MS;
  } catch {
    return false;
  }
}

// True if the command invokes `gh` for anything other than a local credential
// diagnostic. Deliberately detects `gh` only at a COMMAND POSITION — the head of
// a segment, after any `VAR=value` prefixes — plus inside a command
// substitution. A naive `/\bgh\b/` would fire on `grep -n 'gh api' file` and on
// `echo "run gh auth"`, which matter here because working ON this plugin means
// grepping for `gh` constantly; a false block there is pure obstruction and
// teaches the agent to route around the guard.
//
// The allowlist is two forms and no more: `gh auth status` (local keychain
// check, no repository data) and `gh --version` / `gh version`. Any argument may
// follow `auth status` (e.g. `--hostname`, `2>&1`) since none of them reach
// repository data. `gh auth token` is NOT allowed — it prints the PAT.
// Regex scan for `gh` at a plausible command position inside text that CANNOT be
// tokenized reliably — currently a quoted wrapper payload (`bash -c "…"`).
// Quote characters count as delimiters here (that is the whole point: `-c "gh
// …"`), which does mean `bash -c "grep 'gh api' f"` is refused. That asymmetry is
// deliberate: at the top level the tokenizer is precise enough to exempt a grep,
// but inside a wrapper payload the cost of a false allow is a silent bypass and
// the cost of a false block is retyping the command without the wrapper.
function ghTextBlocked(text) {
  const re = /(?:^|[\s;&|(`'"])gh\s+([^;&|)`'"\n]*)/g;
  let m;
  while ((m = re.exec(text))) {
    if (!GH_DIAGNOSTIC.test(m[1].trim())) return true;
  }
  return false;
}

function isGhBlocked(command) {
  // Command substitution — `$(gh …)` / `` `gh …` `` — is a command position the
  // segment walk below cannot see. Treat any gh there as non-diagnostic: a
  // substitution exists to capture output INTO something, which is the payload
  // path this gate is about.
  if (/[$`]\(?\s*gh\s/.test(command)) return true;

  const segments = command.split(/(?:&&|\|\||[;|\n])/);
  for (let seg of segments) {
    seg = seg.trim().replace(/^[({]\s*/, '');
    let tokens = seg.split(/\s+/).filter(Boolean);
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
      tokens.shift();
    }
    if (!tokens.length) continue;
    let head = tokens[0];
    if (head.includes('/')) head = head.slice(head.lastIndexOf('/') + 1);
    if (WRAPPER_HEADS.has(head)) {
      if (ghTextBlocked(tokens.slice(1).join(' '))) return true;
      continue;
    }
    if (head !== 'gh') continue;
    if (!GH_DIAGNOSTIC.test(tokens.slice(1).join(' '))) return true;
  }
  return false;
}

// True if any command in `command` — including substitutions and wrapper
// payloads — is a runner, a shell, or a direct script invocation.
function runsCode(command) {
  return commands(command).some(
    ({ head }) => RUNNER_HEADS.has(head) || SCRIPT_FILE.test(head)
  );
}

// The peer-agent transport is READ-ONLY for gate purposes: `msg.mjs
// new|list|index|route|global-scope` and `roster.mjs show|teams` touch only files under
// `.claude/hierarchy/`; `herdr agent prompt|get|read|wait` drive another pane
// and execute nothing in this repo. Blocking them would leave a peer unusable
// as the reviewer during exactly the phase it was picked for.
//
// The match is deliberately NARROW — exactly ONE invocation on one line, an
// ABSOLUTE literal path ending in `/hooks/msg.mjs` or `/hooks/roster.mjs`
// (the ah root is known from session context, so no discovery idiom, `VAR=`
// prefix, or heredoc is accepted; a relative path would run a repo-controlled
// file, and a `--flag=…/hooks/msg.mjs` token would make the verb node's entry
// script), an allowlisted verb per CLI delimited by a space or end-of-line,
// and hazard-free arguments — because "contains msg.mjs" would be a bypass
// dressed as a carve-out (`npm test # node …/msg.mjs new`). Every other verb
// is refused: `sweep` deletes, `send-keys` answers another agent's dialogs by
// keystroke, `pane close` kills, `spawn` launches. Err toward denial: a false
// block is a retyped command; a false allow is a silent bypass.
function isPeerTransport(command) {
  const head = String(command).trim();
  if (head.includes('<<') || head.includes('\n')) return false;
  const node =
    /^node[ \t]+(?:"\/[^"$`]*\/hooks\/(msg|roster)\.mjs"|'\/[^']*\/hooks\/(msg|roster)\.mjs'|\/[^\s;|&`$()"']*\/hooks\/(msg|roster)\.mjs)[ \t]+([a-z-]+)(?=[ \t]|$)([\s\S]*)$/.exec(
      head
    );
  const herdr = /^herdr[ \t]+agent[ \t]+(prompt|get|read|wait)(?=[ \t]|$)([\s\S]*)$/.exec(head);
  let rest;
  if (node) {
    const cli = node[1] || node[2] || node[3];
    const verbs = cli === 'msg' ? /^(new|list|index|route|global-scope)$/ : /^(show|teams)$/;
    if (!verbs.test(node[4])) return false;
    rest = node[5];
  } else if (herdr) {
    rest = herdr[2];
  } else {
    return false;
  }
  // Remaining args: quoted strings are data — except double quotes holding
  // `$` or a backtick, which still expand, so those stay visible to the scan.
  rest = rest.replace(/"[^"$`]*"/g, '""').replace(/'[^']*'/g, "''");
  return !/[;&|<>`$\n(){}]/.test(rest);
}

// Matches ANY `code-reviewer-<slug>` — including the custom categories the
// add-review-category wizard installs — for both the read-only Bash grant and the
// destruction gate. Breadth is safe in both directions here: the grant is
// inspection-only and the gate is a denial.
function isPluginReviewer(agentType) {
  return /(^|:)code-reviewer-[a-z0-9][a-z0-9-]*$/.test(agentType || '');
}

// Quote-aware tokenizer. The gh gates above get by with regexes because they ask
// one yes/no question about the whole string; this tier has to read an ARGUMENT
// (which worktree path?), and a regex that stops at a quote character cannot —
// `git worktree remove "/Users/me/My Repo/.claude/worktrees/pr-9"` would come
// back with no target at all. So: quotes are stripped, their contents kept as ONE
// token, and unquoted shell operators are emitted as tokens so command
// boundaries stay visible. Backslash escapes the next character.
function tokenize(text) {
  const toks = [];
  let cur = '';
  let quoted = false;
  // Whether the token holds a character the shell expands OUTSIDE quotes (tilde,
  // glob, brace). Decided per character: a token quoted in part still expands
  // its unquoted part.
  let unquotedSpecial = false;
  let q = null;
  const push = () => {
    if (cur !== '' || quoted) toks.push({ v: cur, quoted, unquotedSpecial });
    cur = '';
    quoted = false;
    unquotedSpecial = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === q) q = null;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      quoted = true;
      continue;
    }
    if (c === '\\') {
      if (i + 1 < text.length) cur += text[++i];
      continue;
    }
    if (/\s/.test(c)) {
      push();
      continue;
    }
    if (';&|()`\n'.includes(c)) {
      push();
      toks.push({ v: c, op: true });
      continue;
    }
    // `=` opening a word is zsh's EQUALS expansion (`=cmd` becomes a path).
    if ('~*?[]{}'.includes(c) || (c === '=' && cur === '' && !quoted)) unquotedSpecial = true;
    cur += c;
  }
  push();
  return toks;
}

// Every command in `text`, as `{ head, args }` with `VAR=value` prefixes dropped
// and `head` reduced to its basename. `anywhere` stops requiring command
// position, which is how a wrapper payload gets scanned: after tokenizing
// `bash -c "git worktree remove /x"` the payload is a single token, so it is
// re-tokenized and every token becomes a candidate head. Same tradeoff the gh
// scan documents — inside a wrapper, a false block costs a retyped command and a
// false allow costs the whole tier.
function commands(text, anywhere = false, depth = 0) {
  const out = [];
  const toks = tokenize(text);
  let atHead = true;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.op) {
      atHead = true;
      continue;
    }
    if (!atHead && !anywhere) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.v)) continue; // env prefix — still at head
    let head = t.v;
    if (head.includes('/')) head = head.slice(head.lastIndexOf('/') + 1);
    const args = [];
    let j = i + 1;
    for (; j < toks.length && !toks[j].op; j++) args.push(toks[j]);
    out.push({ head, args: args.map((a) => a.v) });
    if (WRAPPER_HEADS.has(head) && depth < 3) {
      out.push(...commands(args.map((a) => a.v).join(' '), true, depth + 1));
    }
    if (anywhere) atHead = false;
    else {
      atHead = false;
      i = j - 1; // skip the args we just consumed
    }
  }
  return out;
}

// Strip git's global options so args[0] is the subcommand. `-C <path>` and
// `-c <cfg>` take a separate value; `--git-dir=…` and friends do not.
function gitSubcommand(args) {
  const a = args.slice();
  while (a.length && a[0].startsWith('-')) {
    const opt = a.shift();
    if (/^-[Cc]$/.test(opt)) a.shift();
  }
  return a;
}

function normalizeWorktreePath(p) {
  return String(p || '')
    .trim()
    .replace(/\/+$/, '');
}

// `git worktree add [-b <branch>] <path> [<commit-ish>]` — the path is the first
// positional, but `-b`/`-B` take a value that would otherwise be mistaken for it.
function worktreeAddPath(rest) {
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('-')) {
      if (/^(-b|-B|--reason)$/.test(rest[i])) i++;
      continue;
    }
    positional.push(rest[i]);
  }
  return positional[1] || null; // [0] is `add`
}

// `sid` given: the line must also carry that session id.
function isRecordedWorktree(cwd, target, ledgerName = WORKTREE_LEDGER, sid) {
  const want = normalizeWorktreePath(target);
  if (!want.startsWith('/')) return false; // the playbook mandates an ABSOLUTE path
  try {
    const ledger = readFileSync(join(markerDir(cwd), ledgerName), 'utf8');
    return ledger.split('\n').some((l) => {
      if (!l) return false;
      const cols = l.split('\t');
      return (
        normalizeWorktreePath(cols[cols.length - 1]) === want &&
        (sid === undefined || cols[0] === sid)
      );
    });
  } catch {
    return false; // no ledger → this plugin has created nothing → remove nothing
  }
}

// Workers record into WORKTREE_LEDGER and must give an absolute path. The main
// agent records into SESSION_WORKTREE_LEDGER, where a relative path is resolved
// against the hook's cwd. ponytail: that is wrong after `cd x && git worktree
// add rel` and unknowable for `"$VAR"` paths — such a tree goes unrecorded (or
// recorded at a path that does not exist), which costs a removal denial, never
// a wrong allow; `git -C` with a relative path is skipped outright.
function recordWorktreeAdds(command, cwd, sid, ledgerName = WORKTREE_LEDGER) {
  const session = ledgerName === SESSION_WORKTREE_LEDGER;
  for (const c of commands(command)) {
    if (c.head !== 'git') continue;
    const a = gitSubcommand(c.args);
    if (a[0] !== 'worktree') continue;
    const rest = a.slice(1);
    if (!rest.includes('add')) continue;
    let path = normalizeWorktreePath(worktreeAddPath(rest));
    if (session && path && !path.startsWith('/') && !c.args.includes('-C')) {
      path = resolve(cwd || process.cwd(), path);
    }
    if (!path.startsWith('/')) continue;
    if (isRecordedWorktree(cwd, path, ledgerName, session ? sid : undefined)) continue;
    try {
      appendFileSync(join(markerDir(cwd), ledgerName), `${sid || 'unknown'}\t${path}\n`);
    } catch {
      // Best effort. A ledger write that fails costs a later CLEANUP denial (the
      // worktree leaks and the user is told) — never a blocked `add`.
    }
  }
}

// Why removing `target` could lose work, or null when it cannot: uncommitted or
// untracked files, or a HEAD commit no remote ref reaches (`--not --remotes`
// rather than `@{u}..`, which errors on the detached HEAD a review tree has).
// Any git failure counts as "could lose work".
function worktreeHoldsWork(target) {
  const git = (...args) =>
    execFileSync('git', ['-C', target, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
    }).trim();
  try {
    if (git('status', '--porcelain')) return 'it has uncommitted or untracked files';
    if (git('rev-list', '-n', '1', 'HEAD', '--not', '--remotes')) {
      return 'its HEAD has commits that are on no remote';
    }
    return null;
  } catch {
    return 'its state could not be read';
  }
}

// `git worktree …` for this plugin's own agents. Returns a denial sentence or null.
function worktreeDenial(rest, cwd, sid) {
  const positional = rest.filter((t) => !t.startsWith('-'));
  const op = positional[0];
  if (op === 'add' || op === 'list' || op === 'lock' || op === 'unlock') {
    return null;
  }
  if (op !== 'remove') {
    return `\`git worktree ${op || '(no subcommand)'}\` is not part of this plugin's playbook.`;
  }
  if (rest.some((t) => t === '--force' || /^-[a-zA-Z]*f/.test(t))) {
    return (
      '`git worktree remove --force` is never delegated. Force means there is ' +
      'uncommitted or unpushed work at that path that plain removal refuses to ' +
      'destroy — which is precisely when a human has to decide.'
    );
  }
  const target = positional[1];
  if (!target) return '`git worktree remove` with no explicit path.';
  if (isRecordedWorktree(cwd, target)) return null;
  // A tree this session's own main agent created: removable when nothing in it
  // can be lost.
  if (sid && isRecordedWorktree(cwd, target, SESSION_WORKTREE_LEDGER, sid)) {
    const work = worktreeHoldsWork(normalizeWorktreePath(target));
    if (!work) return null;
    return `\`${target}\` was created by this session, but ${work}, so removing it is the user's call.`;
  }
  return (
    `\`${target}\` is not a worktree this plugin or this session recorded creating, so removing ` +
    'it is not this review\'s call — it may be unrelated work (a leftover from a ' +
    'crashed run is still someone\'s branch, possibly with unpushed commits).'
  );
}

// The worker-scoped tier's single decision. Returns a denial sentence or null.
function destructiveDenial(command, cwd, sid) {
  for (const c of commands(command)) {
    const argstr = c.args.join(' ');

    if (c.head === 'git') {
      const a = gitSubcommand(c.args);
      if (!a.length) continue;
      if (a[0] === 'worktree') {
        const denial = worktreeDenial(a.slice(1), cwd, sid);
        if (denial) return denial;
        continue;
      }
      const rule = WORKER_GIT_DENIED.get(a[0]);
      if (rule === true) return `\`git ${a[0]}\` is denied to this plugin's agents.`;
      if (rule && rule.test(a.slice(1).join(' '))) {
        return `\`git ${a[0]}\` with those flags is destructive and is denied to this plugin's agents.`;
      }
      continue;
    }

    const shellRule = WORKER_SHELL_DENIED.get(c.head);
    if (shellRule === true) return `\`${c.head}\` is denied to this plugin's agents.`;
    if (shellRule && shellRule.test(argstr)) {
      return `\`${c.head}\` used to delete files is denied to this plugin's agents.`;
    }
  }
  return null;
}

// Reviewer-subagent Bash grant (stricter than isReadOnlyBash, which exists for
// the ORCHESTRATOR and tolerates rm/touch/mkdir for its marker files). Review
// subagents are auto-granted with no prompt — including user-created custom
// categories — so this set is inspection-only, outbound git/gh is refused, and
// the file-writing escape hatches (sed -i, `>`/`>>` redirection) are refused
// too. A false denial just means the reviewer works from Read/Grep instead;
// a false allow would be silent unprompted mutation. Err toward denial.
// Exactly one `gh issue create` or `gh issue comment` command whose every flag is
// on an allowlist: create takes -R/--repo, -t/--title, -b/--body; comment takes
// one numeric issue plus -R/--repo, -b/--body. Each flag takes its value as the
// next token (no --flag=value), and a value never starts with `-`. No operator,
// substitution, redirection, escape, env prefix or wrapper, and no unquoted
// token that the shell would expand (~ * ? [ {). Anything else is not granted.
// The table lives inside the function: a top-level const down here is in its
// temporal dead zone when the guard body above calls this (see guard.test.sh).
function isIssueWriteGh(command) {
  const ISSUE_FLAGS = {
    create: new Set(['-R', '--repo', '-t', '--title', '-b', '--body']),
    comment: new Set(['-R', '--repo', '-b', '--body']),
  };
  if (/[`$<>\\]/.test(command)) return false;
  // Whitespace other than ASCII splits words here but not in the shell, or the reverse.
  if (/(?![ \t\n\r\f\v])\s/u.test(command)) return false;
  const toks = tokenize(command);
  if (toks.some((t) => t.op || t.unquotedSpecial)) return false;
  if (toks.length < 3 || toks[0].quoted || toks[0].v !== 'gh' || toks[1].v !== 'issue') return false;
  const verb = toks[2].v;
  const flags = ISSUE_FLAGS[verb];
  if (!flags) return false;
  let positionals = 0;
  for (let i = 3; i < toks.length; i++) {
    const t = toks[i].v;
    if (t.startsWith('-')) {
      const value = toks[i + 1];
      if (!flags.has(t) || !value || value.v === '' || value.v.startsWith('-')) return false;
      i++;
    } else if (verb === 'comment' && positionals === 0 && /^[0-9]+$/.test(t)) {
      positionals++;
    } else {
      return false;
    }
  }
  return verb === 'create' || positionals === 1;
}

function isReviewerSafeBash(command) {
  const REVIEWER_HEADS = new Set([
    'git', 'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'rg', 'fd',
    'find', 'wc', 'pwd', 'echo', 'printf', 'true', 'false', 'test', '[',
    'sed', 'awk', 'jq', 'yq', 'cut', 'sort', 'uniq', 'comm', 'diff',
    'basename', 'dirname', 'realpath', 'readlink', 'stat', 'file', 'tree',
    'column', 'which', 'type', ':',
  ]);
  if (/(^|[\s;&|(])(gh(\s|$)|git\s+(push|commit|worktree|pull)\b)/.test(command))
    return false;
  if (/(^|[^>])>{1,2}(?!&)/.test(command)) return false; // no redirection to files
  if (/(^|[\s;&|(])sed\s+[^|;&\n]*-i/.test(command)) return false; // no in-place edits
  const segments = command.split(/(?:&&|\|\||[;|\n])/);
  for (let seg of segments) {
    seg = seg.trim().replace(/^[({]\s*/, '');
    let tokens = seg.split(/\s+/).filter(Boolean);
    while (tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
      tokens.shift();
    }
    if (!tokens.length) continue;
    let head = tokens[0];
    if (head.includes('/')) head = head.slice(head.lastIndexOf('/') + 1);
    if (!REVIEWER_HEADS.has(head)) return false;
  }
  return true;
}
