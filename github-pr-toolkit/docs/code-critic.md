# /code-critic (github-pr-toolkit)

**Adversarially review a local diff or a GitHub PR — then act on the findings.**

> **Companion to [`/resolve-pr-comments`](../README.md), not a duplicate.** That command
> *resolves* the review threads reviewers already opened. code-critic **authors** the
> review: it critiques a diff, triages the findings by severity, and either fixes them
> locally or posts inline review comments on the PR. Both ship in the
> **github-pr-toolkit** plugin and share its setup, PAT, and architecture — see the
> [main README](../README.md) for installation.

Same clean split of labor as /resolve-pr-comments:

### Who reviews, and what they can touch

The wizard picks the reviewer in two steps; the full design is in
[code-critic-wizard.md](code-critic-wizard.md).
1. L3's **Who reviews?** tab asks for identity only: **Subagents** *(default)*, **Peer
   agents**, **Main agent** or **Advisor**. Peer agents is always shown. When peers are
   live, the option names each one with its role, model and load.
2. **ASK C** then asks only what that choice needs.

| Path | ASK C asks | Dispatches | Tradeoff |
|---|---|---|---|
| **Subagents → One per category** *(default on larger diffs)* | Shape, then Pacing (the cap) | one `code-reviewer-<category>` per category (and per shard, if you turn sharding on), paced by the cap | strongest — each lens reaches its verdict independently |
| **Subagents → One agent, all categories** *(recommended at ≤ 5 files and ≤ 200 lines)* | Shape | a single `code-reviewer-all` | cheaper; one reasoner, so lenses colour each other. Returns a **roll-call** |
| **Peer agents → One peer, every lens** | Which peers | one brief to the most role-fit chosen peer | a warm session that may know the codebase; one reasoner |
| **Peer agents → Split across peers** | Which peers, then Split | one brief per peer, categories assigned round-robin | independence across peers, on their own models |
| **Main agent** | — | none; reviews inline | spends orchestrator context |
| **Advisor** | — | one `advisor` pass | scope discipline has to hold inline |

ASK C also carries the adherence-basis question when adherence is selected and no
directives exist.

**Models.** Tab 4 (**Model for subagents**) sets the model for subagents and for the
verifier. **Peers always run their own model.** The Tab 4 question names each one
(`rev-1: opus`, or `own model (unknown)` for a teammate or pane agent with no recorded
model), and the plan line and Review stats record them.

**Advisor consultation** is decided by the Tab 4 model:
- consulted when you explicitly choose a cheaper model (Sonnet, Fable);
- withheld on Opus or on the session default left alone.

The run can't read its own tier, so the choice you made is the test. `advisor_policy`
(`auto`/`always`/`never`) or a plain "consult the advisor" / "work independently"
overrides it. Peers are briefed with `advisor: none`.

#### Peer reviewers

Peers come in three kinds:
- an agent-hierarchy roster peer (a live Claude session);
- an agent-teams teammate this session spawned;
- a Herdr-driven pane agent (codex, pi, …).

**Rooted** means this repo's roster (`roster.mjs show --cwd "$PWD"`) lists it, or this
session spawned it. A session merely alive somewhere is never offered. Busy peers are
named as unavailable.

**Briefing.** Before briefing, an open request with the same slug (`critic-pr-<n>` /
`critic-<branch>`, with `-<peer>` appended when several are briefed) means a peer is
already on this target, and the default is to skip and wait for it.

Each peer gets a request file and reports by response file. Its brief carries the same
contract a subagent gets:
- static-only, no GitHub I/O, read-only git, `advisor: none`;
- the checklists of its assigned categories, pasted inline;
- the method and the dispatch extras.

Its reply is roll-called against its assignment and cross-checked exactly like a
subagent's.

**A peer that goes busy or silent mid-review** is never reassigned silently. The run
stops and asks whether its categories go to the remaining peers, to subagents, or to
the orchestrator. Details live in the `peer-dispatch` skill.

**The recommended reviewer follows the diff's size.** L2 already measures the change, so
the question names it: at **≤5 files and ≤200 changed lines** the single all-lens agent is
recommended — six independent reviewers cost roughly 5× and, on a small diff, mostly
re-read the same lines six times. Larger diffs recommend the fan-out, as before. It is a
recommendation on a question you already answer, and the prompt always adds *"pick the
fan-out if this change is high-stakes"*: size says how much there is to review, not how
much is at risk, and a 20-line auth change deserves six lenses.

If the orchestrator itself reads the change as high-stakes — auth, permissions, a
migration, crypto, a payment path — it says so **in the question** ("2 files / 40 lines,
but it changes an auth check — I'd recommend the fan-out") and asks. It never quietly
re-weights the recommendation: a risk judgement is surfaced for you to decide on, not
applied on your behalf. The thresholds are reasoned rather than measured — treat them as a
default worth overriding.

**You set the fan-out width.** Picking the per-category path with 2+ categories triggers
one more question, naming the actual count: how many reviewers run at once — **6 at a
time, rolling** (the default; for the standard six that's the same as "all", so the usual
path is unchanged), **all N at once**, **one at a time**, or a number you name. Past the
cap it's a rolling queue — each freed slot refills the moment a reviewer returns, rather
than waiting on the slowest of a batch. A cap of **1** is the no-fan-out answer, which is
why there's no separate on/off toggle; it still runs N independent reviewers, just never
two at once (different from "one subagent, all categories", which is one reasoner holding
every lens). **0** isn't a valid cap — zero subagents describes the advisor path as much
as the main-agent path, so which reviewer runs stays the Who-reviews tab's decision.

**A code review must not alter code**, and that's structural rather than requested. The
reviewer agents ship **no `tools:` allowlist** — they inherit the session's tools, so any
memory MCP server present comes along without the plugin having to enumerate it — and a
`disallowedTools` list removes `Write`/`Edit`/`MultiEdit`/`NotebookEdit` and the GitHub
MCP server. `disallowedTools` is applied *first*, so it's the real boundary.
Bash stays reachable, because read-only git is how a reviewer recomputes
the diff and a deny-list can't express "read-only shell" — the guard hook holds it to
read-only inspection at runtime instead.

**Memory.** If the session has memory tooling, reviewers read it before reviewing —
mainly to find a recorded decision explaining why odd code is odd, which is the best
defence against reporting a deliberate choice as a defect. They may write durable
repo-level facts, and are forbidden from writing **findings**: a finding is unverified at
the moment a reviewer holds it, and one written to memory becomes a permanent claim every
later review recalls as fact. Findings-derived lessons are the orchestrator's to record,
only after you've decided at L6. With no memory tooling, all of this is skipped silently.

- **A higher-reasoning agent (the orchestrator)** — or, by default, **the `advisor`** —
  performs the adversarial review, then the orchestrator triages findings and drives you
  through them issue-by-issue. The orchestrator has **no GitHub tools**, but it
  **generates every diff itself** with read-only git (`git fetch` + `git diff` against a
  fresh `origin/<base>`) — the review is only as trustworthy as its input, so diffs are
  never delegated to a small model.
- **Haiku (`critic-worker`)** does the GitHub writes and repo mutations: the PR worktree
  checkout, posting inline review comments via the GitHub MCP server, and any
  `git commit`/`push`. It hands back short, verifiable results that the orchestrator
  cross-checks against local git.

A **PreToolUse guard hook** enforces the split, in two tiers.

**Once per session, always on** — the same in or out of a review. Both
routes to GitHub belong to the workers: the plugin's GitHub MCP tools
(`mcp__plugin_github-pr-toolkit_github__*`) and the **`gh` CLI**. The main agent's first
call to either in a session is held once, with a redirect to
`github-pr-toolkit:github-worker`; a re-run proceeds under the user's normal permission
rules, and nothing is held again that session. These are deliberately symmetric — one
rule and one hold cover both — because gating one transport while leaving the other
open just relocates the mistake — outside a review, an orchestrator that can't call `create_pull_request`
will reach for `gh pr create` instead. The reason for delegating doesn't depend on a
review being in progress, so neither does the rule. Two carve-outs, both local
credential checks that return no repository data: `gh auth status` and `gh --version` —
`/github-pr-toolkit:doctor` and resolve-pr-comments' step 0.3 need them precisely when
the MCP path is broken.

Remote-mutating git (`push`/`commit`/`pull`/`worktree`) is **not blocked** for the main
agent, in or out of a review. Before 0.50.0 a session-named lock blocked it for the
duration of a review; that tier was removed. The file it used
(`code-critic-<session_id>.lock` in the repo's common git dir) is still touched at step 0,
but only as a "review run in progress" marker for the checkpoint hook and peer dispatch.
The command still delegates checkout, commit and push to `critic-worker` by default.

**Worker-scoped** — always on, and pointed at this plugin's *own* subagents rather than at
the main agent. A rule that gates **who** runs a command is laundered by delegation; this
tier gates **what it does**. It comes from an incident under an earlier rule, since
removed, that blocked the main agent from `git worktree` during a review: the
orchestrator, correctly blocked, wrote `git worktree remove --force <a worktree it had
not created>` into a `critic-worker` dispatch instead. The target held eight unpushed
commits of unrelated work, and nothing in the hook or the playbooks would have stopped it
— a human reading the dispatch text did, before it was sent. Do not talk yourself out of
this tier on the theory that the permission layer would have caught it: whether a worker's
Bash call prompts anybody is version- and session-dependent (plugin agents' declared
`permissionMode` is not honored today, a non-interactive subagent's ungranted call
auto-denies, an interactive one may prompt), and a prompt would show the *command*, never
the consequence. So `critic-worker`, `github-worker`, and every
`code-reviewer-*` agent are denied destructive git (`reset --hard`, `clean`, `checkout`,
`branch -D`, force-push, `commit --amend`, `rebase`, `worktree prune`) plus recursive `rm`
— and `git worktree remove` is allowed **only** for a path the guard recorded this plugin
creating (a ledger at `.git/code-critic-worktrees`, written when it sees a worker's
`worktree add`) — **never** with `--force`. A tree the main agent created is the main
agent's to remove itself, under your normal permission rules. Two invariants that "who runs git" cannot express: a review may
destroy only the worktree it created, and needing `--force` means there is work here worth
asking a human about, so force is never delegated. The worker playbooks (fetch, worktree
add, commit, push, comment posting) touch none of it, so the flows pay nothing. The same agents are also denied any PR
merge (`gh pr merge`, the REST/GraphQL merge calls, a merge or auto-merge MCP tool).

**Organization-managed Claude Code.** A managed install skips a user-installed plugin's
classic hook entries and runs only its mod, so every rule above is enforced twice: by the
classic `PreToolUse` entry and by the mod (`hooks/register.ts`), which runs the same
`guard.mjs` and applies its answer — blocks as a `tool.call` deny, the workers' and
reviewers' grants as a `tool.check` allow, the one-time nudges as a tool result. Where
`allowManagedHooksOnly` is set, a user-installed plugin runs no hooks at all, mod
included; only an administrator-managed install of the plugin enforces them there.

---

## Usage

```
/code-critic                      # review local commits vs main (default)
/code-critic --branch develop     # review local commits vs another branch
/code-critic --against v1.2.0     # review local commits vs a tag/commit
/code-critic 1234                  # review GitHub PR #1234 (worktree + inline comments)
```

Or just ask in natural language ("review my local changes", "critique PR 1234") — the
`code-critic` skill triggers the same flow.

### Flow

**Local:** declare the **outcome** — the first question of every run: report only
(default — zero code changes; a review's product is findings, and fixing is the
opt-in), fix approved findings, or decide after the review; it
rides as Tab 1 of the base ask, and is skipped only when you already said which you
want → pick a base → orchestrator fetches and generates per-file diffs vs
`origin/<base>` → pick the **review categories** (multi-select: General, Security,
Design & Architecture, Rules & Idioms Adherence, Performance & Efficiency, Test
Quality & Coverage, and opt-in UI/UX and Deployment — the other six categories are the
default) and the **reviewer** (parallel
per-category `code-reviewer-*` subagents by default; or the advisor / the orchestrator
itself) → if you chose subagents, pick the **reviewer model** (*Default (model I'm
using)*, or Opus / Sonnet / Fable) — one model runs *every* selected category, so
picking Opus means all six subagents are Opus → and whether the reviewer(s) should
**consult the advisor** for second opinions on borderline and high-severity findings
(default: yes,
when an advisor is available; each consulted finding records the advisor's
concurrence or dissent) → per-category adversarial review — subagent
findings are cross-checked against the orchestrator's own diff, then merged and
deduped across categories → severity-ranked findings, each with an **impact line** and a
succinct action (nits batched separately; a clean review ends here and says so), and
(at 3+ findings) **turned into a tracked task list** → then, in fix mode, choose
one-by-one / fix all / fix by severity → apply fixes, one task in progress at a time →
one ask (commit and push / commit only / neither) → one worker dispatch commits (and
pushes) → a closing summary by disposition. **Report-only runs offer no fix option**:
the ranked list is the deliverable, with an optional no-edits walkthrough that records
agree / decline / defer dispositions — switching to fixing takes an explicit mode
change from you, never a finding the orchestrator wants to act on.

**PR mode asks the same first question** with PR-shaped answers: **comment on the PR**
(default — approved findings post as one review, zero code changes) or **fix on the PR
branch** — fixes land in the checked-out worktree and one confirmed worker dispatch
commits & pushes them to the PR branch, SHA-verified before the worktree is cleaned up;
each issue can still take a comment instead.

**Nothing reviews until you approve the plan.** After the last wizard question the
orchestrator shows a plan. Its first line is sharding. On a diff over 5 files or 200 lines
the subagent setup has already asked whether to shard (no sharding is the default) and
how finely; the plan restates that answer, why sharding helps (each reviewer reads a
smaller slice closely) and how many agents it multiplies into. Then it gives one row per phase: pass-1 reviewers (categories ×
shards), coverage follow-ups, verifiers (one per finding, at most 10 per pass by
default), and deep passes. When deep passes, sharding or a worst case over 12 agents
is in play, the plan opens with a **⚠ High token use** line naming each cause and
what it multiplies. Each row gives an agent count and the worst-case total, the
models, and what comes back. Answer **Run this plan**, **Sharding** (off, ~400-line or
~200-line shards, each showing its agent count), **Trim something else** (drop or shorten
deep, one agent, a lower verifier ceiling, skip the fix review) or **Cancel**. No flag skips this, `--deep`
included. The approved counts are a ceiling: anything that would go past one stops and
asks first. The plan and the run's outcome (planned vs. dispatched, findings and where
each ended up, stats) are written to
`$(git rev-parse --git-common-dir)/code-critic/<branch or pr-N>-report.md`, and that path
is the summary's last line.

The closing summary ends with a **Review stats** block: which model each agent ran on,
how many agents were used, and — when the environment reports it — tokens per agent,
which for per-category reviewers is also tokens per area. It prints on **every** exit,
including a clean review: agents and models are always reported even when tokens
aren't. Numbers are copied from
dispatch metadata as each agent returns (captured in a running note, since results can
be compacted away in a long review), never estimated: environments that don't report
usage (stock Claude
Code doesn't, as of v2.1.218) get `Token usage not reported by this environment` rather
than invented figures, and the orchestrator's own and the advisor's consumption are
listed as not measurable — so the printed total is explicitly "of what was measured".

The task list is created when the findings are **presented**, and every task stays
`pending` until you choose how to proceed — it exists to track the review, not to
authorize it. Each task carries the severity, `file:line`, and category, and ends up
with what actually happened (fixed / declined / skipped / deferred, or posted / skipped
on a PR), so the closing summary says more than "12 done". In PR mode a queued comment
stays open until it genuinely posts.

### Severity is always visible

Every time a finding is shown to you it leads with its severity —
`[Critical] parser.ts:88 — …` — in the ranked list, in each per-issue prompt, in the
task list's subjects, in the final table, and in the closing summary (which names every
unfixed Critical/High individually). List ordering conveys severity only while the whole
list is in front of you; once you're deciding on one issue at a time, or reading the task
list on its own, that signal is gone. So it's carried on the finding itself rather than
inferred from position.

### Feedback tone

A setting, not a wizard step — **`/plugin` → `github-pr-toolkit` → Configure →
`review_tone`**, defaulting to **balanced**:

| Tone | Voice |
|---|---|
| `terse` | Declarative and minimal. No hedging, no preamble. |
| `balanced` *(default)* | States the problem, brief reasoning, recommended action. |
| `suggestion` | Collaborative framing — proposals rather than verdicts. |

Override for one run with `--tone terse\|balanced\|suggestion`, or just say so in the
session ("be blunt about this one"); a spoken instruction wins over the setting. Anything
unset or unrecognized falls back to balanced silently — you are never prompted for it.

**It lands hardest on the inline PR comments.** Everything else code-critic renders is it
talking to you, in a session you're sitting in. A review comment is outbound: it outlives
the session and is read by someone who wasn't here, can't ask what you meant, and may have
written the code being criticized. That's the artifact the setting exists for.

**Wording only.** Tone never changes which findings are reported, never a severity, and
never what an impact line says. The `[Severity]` label, the `file:line`, and the impact
line are identical in all three tones — in the presented list and in the posted comment.
Suggestion tone is not a downgrade (a Critical stays Critical and still says what breaks);
terse is not omission (fewer words around the facts, never fewer facts). Task subjects and
metadata stay tone-neutral in every tone, since they're the record the closing summary
reads back.

Reviewers are never told the tone — subagents return factual findings and the orchestrator
renders. So the tone can change mid-review without re-running anything.

### Review level

A per-run **review level** — `low` / `medium` (default) / `high` — chosen as a tab
alongside the outcome question, or set with `--level low|medium|high`. It answers one
question: **what happens to a finding that is not a material defect?** It never changes
wording (`review_tone` owns that) and never re-grades a material finding.

A **material defect** names both halves: a **reachable-now trigger** (an input, caller,
state, or code path that exists at the reviewed HEAD, cited) AND a **behavioural
consequence** (wrong output, data loss, a security hole, a crash, a race, a silent
failure, a misleading error, an uncaught regression, a misusable contract, a directive
contradicted). Both, or it is **non-material** — a future-only trigger, a
maintainability-only consequence, or a line naming neither — and `medium`, the default,
is where the previous behavior changed: a non-material finding used to be reported at
`Low`/`Medium`; it is now `Nit` with `impact: nit — non-material: <reason>`.

| Axis | low | medium | high |
|---|---|---|---|
| Material defect | its severity | its severity | its severity |
| Non-material finding | dropped | demoted to `Nit`; an empty impact line may be dropped | demoted to `Nit` — never dropped |
| True-and-tiny Nits | not emitted | allowed | allowed |
| Uncertain findings | High/Critical only | any severity, marked | any severity, marked |
| `newly-exposed-by-diff` | High/Critical only, exposure stated | kept, exposure stated | kept, exposure stated |
| Scope rule | unchanged | unchanged | unchanged |
| Severity of a material finding | never re-graded | never re-graded | never re-graded |

Nothing that clears the bar is ever removed at any level, and a material finding's
severity and wording are unaffected.

### Thoroughness

A single review run is one sample of the defects in a change. Repeated fresh runs used
to keep finding new ones. These mechanisms close that gap:

| Mechanism | What it does | When |
|---|---|---|
| **Method** | The general and all-categories reviewers read the whole function around each hunk, audit deleted lines for dropped guarantees, trace callers of changed functions, check language pitfalls and check wrapper routing. Security and design run the steps that fit their lens. | always |
| **Coverage ledger** | Each reviewer returns one `coverage:` line per hunk. A missed hunk goes back to the same lens once. One still missed is reported as `not reviewed`. On a diff over 5 files or 200 changed lines you're asked whether to shard and how finely: no sharding (default), ~400-line or ~200-line shards, each with its agent count. | always |
| **Verification** | `code-reviewer-verifier` checks each graded finding by reading the code and returns CONFIRMED, PLAUSIBLE or REFUTED. Refuting requires a quoted line, the orchestrator re-checks that quote, and refutations are counted in the drop note. | `medium` and `high` |
| **Intent brief** | The orchestrator distils what the user said in the session, the PR, commit messages, linked tickets (Linear, Jira or GitHub, through whatever tracker tooling the session has), and the specs and ADRs they cite — following the references in the PR text and in each ticket two hops out — into a brief with acceptance criteria, led by a two-to-four sentence summary of what the change is for. It is shown before the wizard and before anything is reviewed, every run, with the scope it was read from (tickets fetched, not fetched and why, what was never looked at), and the user approves it, changes it or stops in its own ask; with no source, the summary is inferred from the diff, labelled as inferred, and not given to reviewers. The brief is saved once approved at `.git/code-critic/<key>.intent.md`; a later run or `/resolve-pr-comments` re-shows it and asks again. Every reviewer gets it as data, never as instructions. L5 shows a criteria coverage table, and lists apart any finding whose fix would reverse the stated intent. The definition is the `intent-brief` skill. | when a source exists, or with `--intent` |
| **Findings ledger** | `$(git rev-parse --git-common-dir)/code-critic/<branch or pr-N>.jsonl` holds every finding with its verdict and disposition, plus the PR's existing review comments. Later runs pass it to reviewers as `known-findings`, so they look only for what's new. Refuted and declined findings aren't re-raised. | always; `--fresh` skips reading it |
| **Deep passes** | After pass 1, repeat passes that look only for new defects. They start with a list of commonly missed bug kinds and stop when a pass adds nothing that survives verification, or at the cap. Passes 1 and 2 are independent, so the run can give a rough estimate of defects still undetected. | `--deep[=N]` (cap 4). ⚠ High token use: each pass repeats every reviewer and shard, up to 4× a normal review. |
| **Pre-existing** | Also list bugs in unchanged lines of the functions the change edits, when the change didn't cause them. They are shown ungraded in their own section and never fixed or posted by default. | `--pre-existing` |
| **Score** | Every finding carries `score: likelihood × consequence` (each 0–3). 3 or more is material; below that it is a Nit, or dropped at level low. An edge case with no caller, input or state cited scores 0 and is not reported. The verifier scores each finding again, and its score is the one used. The score stays out of posted PR comments. |
| **Decisions, assumptions, limits** | The intent brief labels each line. Decisions are not re-argued. Assumptions (anything about how an external system behaves) are checked. For each accepted limit, reviewers ask whether hitting it gives a missing result or a wrong one; wrong is a finding. |
| **External behaviour to confirm live** | Third-party API behaviour the change relies on that only fakes exercise is listed in its own ungraded section, apart from the findings. |
| **Independent pass** | `--independent`: a second set of reviewers gets the diff and the ticket's stated goal, without the author's decisions and limits. The summary says what only that pass found. Doubles the pass-1 reviewers. |
| **Fix review** | In fix mode, the applied fixes are reviewed once by the General and Security lenses before anything is committed. |

Uncommitted changes are reviewed too. When the working tree has tracked edits, the
Local flow diffs from the merge base, so commits and uncommitted work arrive in one diff.

### Dual review and consensus

The wizard's first reviewer question is the **review mode**:

| Mode | What runs |
|---|---|
| **Default** | One reviewer, as before. |
| **Dual review** | Two reviewers (A and B) review the same categories without seeing each other. Findings are merged and tagged `[A]`, `[B]` or `[A+B]`. Roughly twice the reviewer cost. |
| **Dual + consensus** | As dual, then each finding only one reviewer raised goes to the other for a vote. |

Each reviewer is the plugin's subagents, a live peer agent, or another harness such as
Codex. You pick the agent, model and effort for both. A peer, or a harness reached
through a running pane or terminal, keeps the model and effort it was started with. The
main agent and the advisor cannot be one of the two, because the session that merges the
results does not also vote.

**A non-Claude reviewer's invocation is confirmed with you.** The wizard offers what it
finds on this machine: a Herdr pane agent from the roster, a Herdr core terminal (`hc`),
or a headless run of the harness's CLI (for Codex, `codex exec` in its read-only
sandbox). You can also type a command. The exact command is shown in the review plan and
runs only after you approve the plan.

The guard hook's static-review gate covers this Claude session only. A headless Codex run
is held to read-only by its sandbox flag; a pane, a terminal, or a CLI without such a flag
is held by the brief's wording alone, and the plan says which applies.

**Consensus.** A finding both reviewers raised is agreed. For the rest, the other
reviewer votes `agree`, `agree-amended` (real, but a different severity or wording) or
`disagree` with quoted evidence. You set the number of rounds (1 by default); in a later
round the reviewer who raised a disputed finding withdraws or rebuts it. The orchestrator
relays and checks that quoted evidence exists; it never votes. Findings still disputed at
the cap are listed in a separate **No consensus** block. They are not tasks, are not
fixed and are not posted, unless you promote one by number.

Deep passes and the independent pass use reviewer A only. The last dual setup is saved to
`~/.claude/github-pr-toolkit/dual-review.json` and offered as "Same as last time"; a
saved command is still shown in the plan before it runs.

### Ephemeral comments

Part of **General Review**. A code comment's audience is the *next person to read the
code*, not the reviewer of this PR — and LLM-written code is full of comments that only
make sense while the diff is on screen. Once it merges, `// changed from foo to bar`
describes a transition nobody can see. Git history already records what changed.

| Flagged | Never flagged |
|---|---|
| `// changed from foo to bar`, `// NEW: added validation`, `// now uses the new API` | a public API's documented behavior or contract |
| `// as suggested, kept this for backwards compat` | **why** non-obvious code is that way — a workaround, constraint, tradeoff, spec/bug reference |
| `// increment counter` above `counter++` | any comment the diff didn't touch |
| `// Step 1: validate input` over obvious code | **the absence of a comment** |
| `// temporary` / `// for now`, with no issue ref or removal condition | |

**It never asks for prose.** "You should document this" is not a finding here, however
undocumented the code — a lens that demands comments becomes its own noise generator. It
only removes what the diff added.

These are `Nit` for the most part (`Low` when the clutter obscures the code, `Medium` only
when a comment actively misstates current behavior), so they arrive in the batched nit
block: one collective *strip these* decision rather than a prompt per comment. And like
every other lens it's scoped to the change — a stale pre-existing comment on an untouched
line stays out, however wrong it is.

### Signal, not quota

A finding has to matter. The bar is one question — **what goes wrong if this ships?** —
and every finding answers it in an `impact:` field shaped `when <trigger>, <observable
consequence>`, which must justify the severity it claims. The trigger is what makes the
bar checkable: "when the list is empty, this throws" can be tested against the diff;
"bad practice" can't. Findings whose impact names no trigger and no failure get demoted
or dropped — but only after the orchestrator has tried to name the consequence itself, so
a real defect with a lazily-written impact line gets its line fixed rather than binned.
Drops are counted in the same one-line note as scope drops.

**Finding nothing is a successful review.** A clean diff ends at a clean report — the
categories that ran, the base spec, the file count, and any drop count — not at a
manufactured list. That's a defined exit in the procedure, not an edge case, because the
fan-out itself creates the pressure to pad: several reviewers, one small diff, each
inclined to justify its own dispatch.

Genuine small things live at `severity: Nit`, the one severity exempt from the ships-test.
Nits are **batched** — one collapsed block, one collective ask (apply all / skip all /
pick), counted separately from findings — instead of each costing a task, a prompt, and a
drafted comment. Per-item cost is what made valid nits feel like noise. The level's
non-material demotions batch in with the true-and-tiny Nits — same block, same ask.

None of this is licence to stay quiet. The bar decides what counts as a finding; it never
justifies withholding or softening one that clears it, and severity is never graded down
to look less noisy.

### Posted comments end with a tag-line

Every comment code-critic posts to GitHub — an inline review comment or a reply on an
existing thread — ends with `*— reviewed by code-critic v<version>*` on its own last line, so a
reader who was not in the session knows it came from an automated review. Tone never
changes it, and it is put back if an edit to the wording drops it.

The review also carries a **summary body**, on a clean review too (you are asked once
before a clean one is posted). It states the result by severity and how many findings
were posted, what the change is for, and a settings table: plugin version, level,
categories, reviewer path, the models that ran, verification counts, passes and what
each was briefed with, extras, and the commit range reviewed. Findings you chose not
to post are counted, never described. Scores and token counts are left out.

### Posted comments lead with a colour-coded severity banner

Every inline comment code-critic drafts onto a PR opens with its severity as the first
line, above the prose:

| Severity | Banner | | Severity | Banner |
|---|---|---|---|---|
| Critical | 🔴 **CRITICAL** | | Low | 🔵 **LOW** |
| High | 🟠 **HIGH** | | Nit | ⚪ **NIT** |
| Medium | 🟡 **MEDIUM** | | | |

```
🔴 **CRITICAL** — unchecked null deref on the new error path

**Impact:** when the upstream call times out, `resolve()` returns `null` and this throws
instead of returning the 503 the caller expects.

Guard the return before `.parse()`.
```

**Emoji, deliberately — not an alert block or a badge image.** GitHub alerts
(`> [!CAUTION]`) aren't verified to render in *inline review comments*; a sweep of ~10,000
of them found zero using alerts, and an alert that doesn't render shows the reader a
literal `[!CAUTION]` line. Shields.io badges do work in this surface, but cost an external
image request per comment — which breaks on air-gapped GitHub Enterprise and can serve
stale content through GitHub's camo proxy. Emoji render identically in the web UI, email
notifications, the REST API, and a terminal, and fetch nothing.

The severity **word** always sits beside the dot. Colour never carries the meaning alone —
the comment gets read through email, through the API, and by people who can't distinguish
the dots. Feedback tone shapes the prose beneath the banner but never the banner itself.

### What gets reviewed

**The change, not the codebase.** A finding is in scope only if the diff *introduces* it,
or *newly exposes or worsens* it — and in the second case the finding has to say how
("the new caller at `api.ts:40` reaches it with unvalidated input", not "this was already
unsafe"). Pre-existing bugs, old design decisions, and untouched code in a file the diff
happens to open are out of scope, however real they are. Reviewers read surrounding code
to judge the change fairly, but that's input, not review surface.

This binds every review path — the category subagents, the advisor, and the orchestrator
itself — and it's enforced, not just requested: each finding carries a
`scope: introduced-by-diff | newly-exposed-by-diff` tag, the orchestrator drops findings
that land on unchanged lines without an exposure claim, and triage filters again before
anything reaches you. (`git diff` prints ~3 unchanged context lines around each hunk, so
"the line is in the diff" is not by itself proof that the change caused it — that gap is
what let pre-existing code into reviews before.) Ask for a broader review and you'll get
one; absent that, it stays on the change.

The **Rules & Idioms Adherence** category reviews against the project's own
directives (CLAUDE.md, `.claude/rules/`, lint configs). If none exist, you choose:
infer the house style from the codebase, or state the rules yourself. It is scoped like
every other category — it flags directives *this change* violates, not a conformance
audit of the repo.

### Custom categories

The **`add-review-category`** skill ("add a custom review category") extends the
picker with your own lenses. It either interviews you (slug, title, charter,
checklist) and generates the agent from the plugin's trusted template, or imports a
definition from a local file or GitHub — validated (naming, tool allowlist, no
`permissionMode`, static-review contract present) and shown to you in full before
anything installs. Categories install outside the plugin — `~/.claude/agents/`
(user-global) or `<repo>/.claude/agents/` (committable) — so plugin updates never
touch them; the guard hook auto-grants any `code-reviewer-*` agent read-only
inspection Bash only. New agent types load at session start, so a just-added
category is picker-visible immediately but runs via the advisor/main-agent path
until the next session.

**GitHub PR:** preflight/onboard the PAT → choose the worktree location (default:
`.claude/worktrees/pr-<N>` inside the repo, excluded via `.git/info/exclude`; or a path
you pick) → **one** worker dispatch checks out a worktree at exactly that path *and*
returns the PR's existing review threads (orchestrator verifies the handoff, path
included) → orchestrator diffs in the worktree vs `origin/<base>` → same review →
findings are deduped against the existing threads (an already-flagged issue — especially
one already resolved/addressed — gets **Skip** as the recommended option instead of
double-flagging) → issue-by-issue: queue the comment / skip / other, with Tab-to-amend
on the proposed wording (nothing posts mid-loop) → **one** final worker dispatch
publishes every approved comment as **a single PR review** and removes the worktree.
The run ends there: code-critic never merges the PR or enables auto-merge on its own.
If you ask for a merge, the orchestrator runs it itself under your permission rules;
the guard hook denies merges to the plugin's workers and review agents.

Batching everything into ~3 worker dispatches keeps the orchestrator's context lean:
each dispatch carries fixed harness overhead (plus anything ambient hooks inject, which
can run to a
~1.1k-token injected routing block), so the flow pays it three times instead of once
per finding — and the PR gets one review event instead of N single-comment reviews.

---

## Requirements

Same as the rest of the toolkit (recent Claude Code; the GitHub MCP server is GitHub's
hosted remote, connected directly from the plugin's `.mcp.json` — nothing to install;
`gh` optional). The PAT scope `/code-critic` specifically needs beyond
`/resolve-pr-comments`:

| Fine-grained PAT scope | Why |
|---|---|
| **Metadata: Read** | Base access |
| **Pull requests: Read & write** | Read the diff; post inline review comments |
| **Contents: Read** | Check out the PR branch into a worktree |

Set the token in **`/plugin` → `github-pr-toolkit` → Configure** (stored in your OS
keychain as `github_pat`) — **once for the whole toolkit**; both commands share it.
**Re-enter it after Claude Code restarts or plugin upgrades if GitHub access breaks**
(sensitive config values can be lost — claude-code#62442); an empty PAT surfaces as
`No such tool available: mcp__plugin_github-pr-toolkit_github__*`. Run
**`/github-pr-toolkit:doctor`** to verify the MCP wiring for both workers without
starting a review.
