# More Eyes Action

A GitHub Action that reviews a pull request's diff with multiple LLMs via
[OpenRouter](https://openrouter.ai) and reports grouped findings with
agreement counts — the same consensus engine the More Eyes web UI and
`mcp-server` use, in CI.

**Bring-your-own-key (BYOK):** the consuming repo sets `OPENROUTER_API_KEY`
in its own secrets. Nothing runs on a hosted key, and there is no hosted
component at all — the Action runs entirely in your runner.

## Status

Walking skeleton (M2 of the design in `../docs/pr-action-design.md`): fetch
the PR diff, filter/chunk it, run the consensus review, and write a job
summary. Gating (`fail_on_severity` / `min_agreement`) is implemented.
**Sticky PR comments and inline review comments are not built yet** — that's
M3. `comment_mode` is accepted as an input for forward compatibility but has
no effect yet; every run writes to the job summary only.

## Usage

```yaml
name: Consensus Review

on:
  pull_request:

permissions:
  contents: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: A-Liminal-Company/more-eyes/action@v1
        env:
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        with:
          openrouter_api_key: ${{ secrets.OPENROUTER_API_KEY }}
```

`GITHUB_TOKEN` is read from the environment (not a declared input) — the
Action uses it via Octokit to fetch the PR diff, so the step must pass it
through `env:` as shown above.

## Inputs

| input | default | notes |
|---|---|---|
| `openrouter_api_key` | *(none)* | Your own OpenRouter key, from a repo secret. Leave unset on fork PRs — see below. |
| `models` | `claude-sonnet-5,gpt-5.5,gemini-3.5-flash` | Comma-separated model ids. |
| `max_chars` | `30000` | Per-batch character budget for diff chunking. |
| `include` | *(empty = all files)* | Comma-separated glob(s) of files to review. |
| `exclude` | `package-lock.json,*.lock,dist/**,*.min.*,vendor/**,vendored/**,node_modules/**` | Comma-separated glob(s) of files to skip. |
| `comment_mode` | `both` | `summary` \| `inline` \| `both`. Reserved for M3 — no effect yet. |
| `fail_on_severity` | `none` | `none` \| `high` \| `medium`. The run is advisory (never fails) by default. |
| `min_agreement` | `2` | How many models must independently agree before a finding can fail the run. A single-model finding never breaks the build, however severe — it's surfaced and labeled instead. |
| `diff_path` | *(empty = the PR's own diff)* | Path to a unified diff file on the runner. When set, that diff is reviewed instead of the PR's, on any event, and `GITHUB_TOKEN` isn't needed. See **Release vetting** below. |
| `review_title` / `review_description` | *(PR number / PR title)* | Context handed to the models. |
| `max_batches` | `0` (no cap) | Cap on diff batches reviewed, since each costs one call per model. Anything dropped is reported in the summary and the `truncated` output, never silently. |
| `fail_on_truncation` | `false` | `true` fails the run when `max_batches` left part of the diff unreviewed. |
| `require_review` | `true` | Fail the run ("not reviewed") when the review didn't really happen: no key on a same-repo PR, or fewer than `min_models` models returned a review for some batch. `false` restores the old advisory behaviour where those cases pass with a note. |
| `min_models` | `2` | Models that must return a review for every batch before "no findings" counts as reviewed. Clamped to the number of models run. |
| `redteam_model` | *(empty = off)* | Model id that independently checks each reported finding, labeling it exploit demonstrated, needs context, or refuted by the code. Costs one extra call per reported finding. Never fails the run — see below. |
| `redteam_categories` | `security,bug,reliability` | Which categories are worth an exploit attempt. Widening to `performance,style` mostly buys calls with no exploit to find. |
| `redteam_max_findings` | `10` | Ceiling on exploit attempts for the whole run. A large diff is reviewed in batches; this budget is shared across them, so it bounds the run's cost regardless of how many batches the diff splits into. |

### Context, risk tiers and comments

- **Context** (`context: files`, the default): with `actions/checkout` of the
  PR head (`ref: ${{ github.event.pull_request.head.sha }}`, so line numbers
  match the diff) before the step, each batch also carries the full current text of the files it
  changes (line-numbered, `context_max_chars` per batch) and the repo's review
  rules (`REVIEW.md`, `.github/REVIEW.md`, `CLAUDE.md`, `AGENTS.md`, up to
  `rules_max_chars`). Rules are read from the **base** branch, so a PR cannot
  rewrite them to steer its own review. Symlinks and paths outside the checkout are never read.
  Expect roughly 2-3x the input tokens. Set `context: none` for diff only.
- **Risk tiers**: set `high_risk_paths` (globs) and `high_risk_models` /
  `high_risk_redteam_model`. A change touching those paths gets the bigger
  roster and the red-team pass; everything else runs `models` alone.
- **Comments** (`comment_mode: both`, the default, needs
  `permissions: pull-requests: write`): one summary comment updated in place
  on each push, and line comments for findings at least `min_agreement` models
  share. Model-written text is escaped so it cannot restructure either.

### Demonstrability

With `redteam_model` set, each reported finding gets one adversarial follow-up
call from a model that tries to refute it first. The job summary then labels it
**exploit demonstrated** (with the concrete exploit), **needs context** (with
the one fact the diff doesn't show that would settle it), or **refuted by the
code**, with the reasoning in a collapsed block. A verdict that can't back
itself up shows as **not demonstrated**. See the main README's
Demonstrability section for the method.

It is **static analysis only**: the model gets no execution tool and nothing is
ever run in your runner. And it is **advisory** — `evaluateGate` ignores
demonstrability entirely, so an undemonstrated finding can't fail a build and a
demonstrated one can't newly break it. A model failing to write an exploit is a
hint the finding may be a false positive, not proof of one.

## Outputs

| output | notes |
|---|---|
| `findings_count` | Total number of grouped findings reported. |
| `skipped` | `"true"` when the review was skipped: a fork PR with no key, `require_review: false` with no key, or the triggering event isn't a pull request. |
| `reviewed` | `"true"` when enough models reviewed every batch; `"false"` when the review did not really happen (the run fails unless `require_review` is off). |
| `report_path` | Path of the JSON report, when `report_path` was set. Its `coverage` block says how many models succeeded per batch. |

## BYOK

Same model as `mcp-server`: this Action never touches a key that isn't
yours. Set a spend limit on the OpenRouter key you use here — every push to
every reviewed PR re-runs the full filtered diff through every configured
model.

## Fork PRs and missing keys

Repository secrets are not forwarded to `pull_request` workflow runs
triggered from a fork — that's a GitHub security boundary, not something
this Action can bypass. On a fork PR an empty `openrouter_api_key` makes the
Action **exit successfully** (`skipped: "true"`) with a note in the job summary.

Anywhere else an empty key **fails the run** as "not reviewed". A missing or
dead secret used to pass green, and in late 2026 a dead key went unnoticed
for seven weeks that way. The same goes for a key that is present but rejected:
if fewer than `min_models` models return a review, the run fails instead of
reporting zero findings. Set `require_review: false` to go back to advisory
passes.

Dependabot PRs read **Dependabot secrets**, not Actions secrets. To review
them, add the key under Settings > Secrets and variables > Dependabot (give it
its own spend cap); otherwise they fail as "not reviewed".

## Release vetting

A dependency bump PR's own diff is one line in a pin file, which tells a reviewer
nothing about what changed upstream. For that case the workflow builds the upstream
diff itself and passes it in:

```yaml
- run: git -C upstream diff v1.2.0 v1.3.0 > upstream.diff
- uses: A-Liminal-Company/more-eyes/action@<sha>
  with:
    openrouter_api_key: ${{ secrets.OPENROUTER_API_KEY }}
    diff_path: upstream.diff
    review_title: "Upstream release: example v1.2.0 -> v1.3.0"
    review_description: "Vet this upstream release before we install it. Focus on security and supply-chain risk."
    max_batches: "8"
    fail_on_truncation: "true"
    fail_on_severity: high
```

The review is still advisory in the sense that matters: a clean run isn't evidence the
release is safe. Use it alongside deterministic checks, not instead of them.

