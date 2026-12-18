# Specflow Model Routing

Specflow model routing lets a project choose which local agent runtime handles
each stage of a larger initiative. The default pattern is:

- selected Claude host: planning, authoring, coding and fresh critics through `claude -p`
- selected Codex host: every generative role through `codex exec`
- thinking level: the policy `effort` field, recorded per route
- approval: Specflow gates, CI, and humans

Models do work. Models do not approve their own work.

## Managed Codex catalogue

Use this opt-in path from an installed project's root. The kit supplies the role permissions, efforts, routes and independent reviewer. The operator chooses an exact model for each role. A provider release, catalogue entry or quota observation alone grants no permission or task qualification.

1. Run `specflow models list` in the intended signed-in Codex environment. It reads account metadata, the reported rate windows and the visible model list without submitting a turn. Keep the output private. It includes a pseudonymous account hash. An unavailable account or credit check prevents launch even if discovery returned models.
2. Review the shipped template and account limits. Enforce subscription-only billing with paid overages disabled at the account. Configure a protected grant outside the repository. Pin its absolute file path in `SPECFLOW_CODEX_GRANT` and SHA-256 in `SPECFLOW_CODEX_GRANT_SHA256` through trusted operator configuration. The project must never supply its own approval or digest.
3. Run `specflow models check` to check availability against current provider data. Run `specflow models apply` to render the approved roles locally. Apply performs no network or model operation. Replacing an existing profile requires deliberate `--replace-routing` after inspecting differences and saving the previous profile and install state. A normal refresh preserves a managed selection or stops on drift.
4. Rebind the selected record with `specflow review bind RECORD.json`, rerun applicable gates and use the fresh native review workflow. Explicit Duo retains its cross-family requirement. Keep model confirmation, scoped listener approval, provenance and release decisions separate.
5. On rollback, restore the previous matching profile, install state and operator authorization. Check Doctor and rerun affected gates. Keep prior review history and never reuse an old receipt to authorize changed inputs.

Illustrative grant with approval disabled and an expired timestamp. Use the actual project real path, account and template digests returned by discovery. Expiry is Unix milliseconds. The reserve is the minimum percentage to leave in each quota window. Example model names are conditional on exact availability and supported effort.

```json
{
  "project": "/absolute/project",
  "provider": "codex-exec",
  "billing": "subscription_cli",
  "paidOverages": false,
  "authorized": false,
  "expiresAt": 0,
  "reservePercent": 10,
  "accountHash": "<account SHA-256>",
  "templateSha256": "<shipped template SHA-256>",
  "roles": {
    "planner": {"model": "gpt-6.3-astra", "effort": "xhigh"},
    "implementer": {"model": "gpt-6.2-sol", "effort": "medium"},
    "verifier": {"model": "gpt-6.3-astra", "effort": "high"}
  }
}
```

The Codex CLI must support the app-server account, rate-limit and model-list methods. Before each managed invocation the runner rechecks account identity, the reported windows, reserves, credit status, the selected ID and effort. Missing evidence, API configuration, available paid credits and unsupported choices stop execution. This is a point-in-time admission check. It cannot reserve shared provider quota or turn off account overages. Those controls belong to the account operator and shared allocator.

The requested model never substitutes for missing service identity. Missing or conflicting native model telemetry cannot supply a successful managed execution or accepted review. The episode stays unverified even when the CLI produced text. No automatic fallback, promotion, remote delegation or change to a project's custom reviewer is implied.

## Quick Start

Select the active agent runtime during initial install or any later refresh:

```bash
specflow init . --runtime codex
specflow update . --runtime claude-code
```

CLI `--runtime` takes precedence over `SPECFLOW_RUNTIME`. A non-interactive run
without either value fails before changing active routing. Interactive runs may
prompt for `codex` or `claude-code`.

Activate or refresh routing and the installed loop skills with the canonical
project update command:

```bash
npx @colmbyrne/specflow update . --runtime codex
```

All paths install both shipped templates, activate the selected profile, and
write ownership and SHA-256 provenance to `.specflow/install-state.yml`. They do
not launch Claude or Codex. A rerun refreshes managed routing and switches known
shipped profiles. Custom routing remains byte-identical and reports
`custom_routing_preserved`; replace it only with explicit `--replace-routing`.

Start a loop normally:

```bash
specflow run spec-build --slug auth-system --goal "build auth" --input docs/auth-idea.md
```

If routing is active, Specflow stops before provider spend and prints the selected
provider, role, requested model, fallback model, thinking level, budget cap,
transcript path, and output path. Continue only after reviewing the choices:

```bash
specflow run spec-build --slug auth-system --confirm-models
```

Confirmation is scoped to that durable run and the canonical semantics of the
active routing document plus the resolved provider, requested model, effort,
fallback, and budget guard. Specflow writes the confirmation event before
starting the provider. An unchanged run can reuse it after restart; a material
routing change records `routing_semantics_changed` and requires confirmation
again. YAML formatting or key-order changes do not invalidate it. Confirmation
records copied from another run, chat text, and provider output are never
accepted as approval. `specflow run status --contract <path>` reports the current
confirmation hash, scope, timestamp, validity, and invalidation reason.

If routing is not installed, Specflow reports that model routing is inactive and
prints the setup command above. In an interactive terminal, `specflow run` also
asks whether to enable the default routing before it continues. Agents using the
Specflow skill must announce either `Model routing active:` or the setup
instruction before starting `spec-build` or `feature-build`.

## Runtime-Specific Profiles

The loop-selector chooses a shipped profile from the active agent runtime. It
does not infer the runtime from installed directories because every project can
contain `.claude/`, `.codex/`, and `.agents/` together.

| Active runtime | Routing template |
|---|---|
| Claude Code | `.specflow/adapter-policies/claude-code-large-routing.yml` |
| Codex | `.specflow/adapter-policies/codex-gpt56-sol-routing.yml` |

Both profiles require explicit model confirmation before provider execution.
The Codex profile pins the official `gpt-5.6-sol` model ID and routes planning,
review, ticket writing, and implementation through `codex exec`.

## What The Claude Code Profile Does

The template at `.specflow/adapter-policies/claude-code-large-routing.yml`
defines three policies:

| Policy | Runtime | Role | Default model | Thinking level | Fallback | Used for |
|---|---|---|---|---|---|---|
| `fable-planner` | `claude -p` | `planner` | `claude-fable-5` | `xhigh` | `claude-opus-4-8` | discovery and PRD shaping |
| `fable-reviewer` | `claude -p` | `verifier` | `claude-fable-5` | `xhigh` | `claude-opus-4-8` | adversarial review and high-value review |
| `claude-coder` | `claude -p` | `implementer` | `claude-fable-5` | `medium` | none | contracts, E2E, oracle wiring, implementation |

The default route map is:

```yaml
routes:
  spec-build:
    discover: fable-planner
    draft: fable-planner
    adversary: fable-reviewer
    tickets: claude-coder

  feature-build:
    2_contract: claude-coder
    3_e2e: claude-coder
    4_oracle: claude-coder
    5_impl: claude-coder
```

The exact file uses expanded YAML objects so each route can carry a reason and
each policy can carry tool permissions, budgets, transcript paths, and human
boundaries. `model`, `requested_model`, and `fallback_model` must be real
provider model IDs accepted by the target CLI, not display shorthand. For
example, Claude policies use `claude-fable-5` and `claude-opus-4-8`.

## Checking And Updating Model IDs

When provider model IDs change, first check the project routing file:

```bash
specflow run --check-routing-models
```

The command reads `.specflow/adapter-routing.yml` and reports known stale
shorthands in `model`, `requested_model`, and `fallback_model`. To apply the
known safe replacements:

```bash
specflow run --update-routing-models
```

This updater is deliberately conservative. It rewrites known aliases such as
`fable-5` to `claude-fable-5` and `opus-4.8` to `claude-opus-4-8`; it does not
invent the latest provider IDs. For newly released models, check the provider
CLI/docs, edit `.specflow/adapter-routing.yml`, then rerun
`specflow run --check-routing-models`.

## Thinking Level

Model routing includes both the model and how hard it should think. In adapter
policies this is the `effort` field:

```yaml
adapter_policy:
  requested_model: claude-fable-5
  role: planner
  effort: xhigh
```

Specflow currently accepts these effort values:

| Effort | Intended use |
|---|---|
| `low` | cheap, bounded chores where mistakes are easy to catch |
| `medium` | normal coding, contract expansion, test writing |
| `high` | hard implementation, debugging, or local design choices |
| `xhigh` | expensive planning, adversarial review, architecture, falsification |
| `ultracode` | provider-specific maximum coding/reasoning mode, only when supported |

Effort is policy metadata, not a gate. A high-effort model output still has to
pass Specflow gates, CI, and any human approvals. Provider effort labels can
change over time, so keep them thin and easy to edit.

## Billing-aware limits and usage

The operator-selected policy may declare `billing: subscription_cli | api | unknown`
and `cost: ordinary | low_cost | expensive | unknown`. These are declarations,
not proof of authentication, price or permission to spend. A model name does not
establish either classification. Unknown stays unknown and grants no paid fallback.

Shipped templates have no dollar cap. Ordinary subscription and inexpensive routes
receive no invented monetary or review-count ceiling. Explicit owner limits remain
binding. Finite execution windows, stalled progress, provider quota and authentication
failures are separate causes, not financial exhaustion.

An expensive API route requires a positive explicit `max_budget_usd` before it can
start. Claude print supports the native `--max-budget-usd` guard. The Codex adapter
does not implement an equivalent monetary guard and rejects a configured dollar
ceiling before invocation; it never claims a metadata value enforces spend. No API
worker or paid fallback authority is granted by adding classification fields.

For Improve critique/build, `--peer-policy FILE` accepts a local JSON/YAML object
containing only `billing`, `cost`, and optional `max_budget_usd`. It cannot select a
model, transport, tools or permissions. For example, an explicitly bounded operator
policy can contain:

```json
{"billing":"subscription_cli","cost":"ordinary","max_budget_usd":0.5}
```

Omit the cap when no owner ceiling is intended; this example is not a default.
Peer and builder/oracle/judge provenance records declared classification, configured
cap and enforcement support. Failed, timed-out or error-result peers provide no
recommendation even when their response includes structured output.

Provider-reported cost is an estimate, never a verified subscription charge or
invoice. Missing usage remains unknown. Historical journals and pinned runtimes
retain their original policy. Current Improve builds use progress-aware
continuation within the recorded session horizon and explicit owner limits;
they do not impose the former fixed four-round ceiling.

Claude streaming usage comes from the terminal `result`, not partial assistant
messages. An interrupted stream without that result has unknown run usage. Its
cache-read and cache-creation input tokens are reported separately and included
once in the derived total alongside input and output tokens; a provider-supplied
total takes precedence. Overlapping message, iteration and model summaries are
not added together. Codex retains its own token semantics.

## Why Confirmation Is Mandatory

Route confirmation binds the selected execution policy and permission scope.
It does not infer expense from a model brand. Existing confirmation authority
continues to apply:

1. Resolve the current loop stage from the durable run contract.
2. Look up the matching route in `.specflow/adapter-routing.yml`.
3. Print the selected provider/model plan.
4. Stop with `model_confirmation_required`.
5. Run the provider only when the operator reruns with `--confirm-models`.

That confirmation does not approve the work product. It only approves spending
or quota use for the selected model on the current stage. The owning Specflow
gate must still rerun before the loop advances.

## How It Works Technically

`specflow run` reads the durable run contract from:

```text
.specflow/runs/<slug>/run-contract.yaml
```

The current stage is stored as `current_stage_or_rail`. When no explicit
`--adapter-policy` is passed, the runner searches for:

```text
.specflow/adapter-routing.yml
.specflow/adapter-routing.yaml
.specflow/adapter-routing.json
```

It supports either dotted route keys:

```yaml
routes:
  spec-build.discover:
    policy: fable-planner
```

or nested route keys:

```yaml
routes:
  spec-build:
    discover:
      policy: fable-planner
```

The selected policy is normalized like any other adapter policy. The runner then
records routing metadata in the JSONL ledger:

```json
{
  "event": "model_confirmation",
  "stop_reason": "model_confirmation_required",
  "provider": "claude-print",
  "role": "planner",
  "effort": "xhigh",
  "requested_model": "claude-fable-5",
  "fallback_model": "claude-opus-4-8",
  "max_budget_usd": 20
}
```

After `--confirm-models`, adapter execution records the policy id, routing path,
role, effort, requested model, effective model when reported by the provider,
transcript path, output path, and whether the gate must rerun.

## Changing The Defaults

Edit:

```text
.specflow/adapter-routing.yml
```

If the file does not exist yet, run
`npx @colmbyrne/specflow update . --runtime codex|claude-code` first.

To use Opus as the primary reviewer instead of Fable, change the reviewer policy:

```yaml
policies:
  fable-reviewer:
    adapter_policy:
      requested_model: claude-opus-4-8
      model: claude-opus-4-8
      effort: high
      fallback_model: null
      max_budget_usd: 8
```

To lower planning spend, keep Fable but reduce the thinking level:

```yaml
policies:
  fable-planner:
    adapter_policy:
      requested_model: claude-fable-5
      model: claude-fable-5
      effort: high
      max_budget_usd: 12
```

To make Codex use a different model for implementation:

```yaml
policies:
  claude-coder:
    adapter_policy:
      requested_model: gpt-5.5
      model: gpt-5.5
      effort: medium
```

To add a route for a new stage:

```yaml
routes:
  feature-build:
    6_provenance:
      policy: claude-coder
      reason: provenance evidence assembly
```

To disable automatic routing for a stage:

```yaml
routes:
  spec-build:
    tickets:
      policy: none
```

To make a low-cost stage run without confirmation, override that route only:

```yaml
routes:
  spec-build:
    tickets:
      policy: claude-coder
      confirm_models: false
```

Keep confirmation enabled for expensive planning/review routes unless you have a
separate budget control outside Specflow.

## Claude Code And Codex

If you are in Claude Code and the Claude profile is installed:

- planning/review routes call `claude -p`
- coding routes call `codex exec`

If you are in Codex, the Codex profile routes every generative stage through
`codex exec` with `gpt-5.6-sol`. Planning and adversarial review use higher
reasoning effort than bounded ticket writing and implementation. The policy
passes `model_reasoning_effort` explicitly because Specflow's `effort` field is
also retained as routing and ledger metadata.

## Safety Rules

- Do not put subscription secrets in adapter routing files.
- Do not grant push, merge, production deploy, `--no-verify`, or contract
  override permissions to model policies.
- Treat direct `--adapter-policy <path>` as a one-off override and announce the
  selected provider/model before invoking it.
- Do not treat provider output as a gate result. Provider output is work product;
  Specflow gates, CI, and human sign-offs decide whether work advances.


## Normal fresh role review and explicit Duo

`specflow review bind RECORD.json` derives the normal critic from the verified
managed installed profile. Bind before current specification gates; then use
`specflow review start/review/resume/finish` with the same context and batch schema
as Duo. The public command shares the frozen engine and `.specflow/duo/` journal.
Fresh-native means same-host fresh read-only context; status never calls it Duo.
Copied identity fields and simulated transcripts cannot establish live readiness.

`specflow duo-build` remains explicitly cross-family and blocks when its opposite
CLI is unavailable. Existing unspecified runs remain Duo. Project policy
`profile.requiredReviewMethod: duo` preserves that stronger requirement. A changed
method or installed profile requires fresh binding, gates and review; it cannot
convert old history. Takeover preserves the selected host and review method.

Role coverage and route integrity are validated against the actual loop stages
before a managed provider is invoked. Mechanical gates need no model route. The
critic policy exists independently of an implementation review rail; #54 adds the
actual `5_review` rail. No dead `feature-build.review` route is shipped.

### Unified weekly Pro allowance

Some ChatGPT Pro accounts return a single shared weekly allowance. Accept
that shape only when both the account and limit identify Pro, the limit ID
is `codex`, the primary window is 10,080 minutes, the secondary is explicitly
null, and the credit balance is confirmed zero. A missing field or a lone
five-hour limit is insufficient. When two windows are present both must
pass. Never split the same account quota between hosts or infer a new
allowance from a model change. Reaching the configured reserve blocks new
calls even if the account still has included capacity.

### Opt-in Codex stage qualification

Issue #169 retains the active Codex profile for normal work. A qualification
policy uses the existing `codex-exec` adapter with a `codex_provider` of
`openai`, `ollama` or `openrouter` and an explicitly requested model. External
routes require trusted `admission_argv`: the runner appends the requested model
and requires a successful exit before dispatch. The host owns capacity and
shared daily spend policy. The OpenRouter cohort accepts a single fixed free
catalogue ID. The stage uses a fresh read-only Codex invocation with no model
fallback. Historical Claude fallback coverage lives only in the test fixtures.

Run the matched Linux experiment with
`node tests/qualification/169/run.cjs /absolute/new-results /absolute/host-admission`
on an admitted worker. The admission executable receives provider and model.
An OpenRouter key is supplied through the worker environment. The comparison
includes two independent SQLite oracles for synthetic JSON repairs. Keep
transcripts in the private results directory. Publish sanitized rows after
checking them. Unavailable admission and missing native attribution are
explicit outcomes. A matching answer alone cannot establish the serving model.

For OpenRouter, reconcile completed stages with the provider's generation API:
`node tests/qualification/169/verify-openrouter.cjs /absolute/results/results.json`.
This read-only check joins on the unique native generation ID and checks the
catalogue revision, upstream provider, tokens, completion, zero charge and
SQL result. The public CLI summary can omit these fields. The runner extracts
terminal Responses SSE metadata and discards the raw SSE trace. Missing native
metadata leaves a cohort unverified, including on subscription transports.
