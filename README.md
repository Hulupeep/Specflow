# Specflow

**Capability does not create authority.** Specflow is a trust harness for coding agents: agents produce changes; declared contracts, independent verification and mechanical gates decide whether the evidence supports acceptance.

## The problem

An agent can build a plausible interface, pass tests over substituted data and call the feature complete. A stronger model can produce more work without making that completion claim reliable. Reviewers need to see what actually ran, against which inputs, and what remains unresolved.

## Evidence: vague specs measurably hurt coding agents

Specflow strengthens intent before building (`spec-build`) because underspecified tasks cost real success. In a pre-registered test ([modulo-lab MOD-3](https://github.com/Hulupeep/modulo-lab/pull/29)) on 648 SWE-bench Verified items with OpenAI's human annotations, 2025 frontier agents resolved underspecified tickets about **12 points less often** than well-specified tickets of the same difficulty (risk difference +0.117, 95% CI [+0.043, +0.193]; same direction in 6 of 6 agent runs). The effect is narrow: about half that size (+0.049) across the full population, and a simple text classifier only weakly detects vagueness (AUC 0.627), so a model-based scorer is needed. Data: [SWE-bench Verified annotations](https://cdn.openai.com/introducing-swe-bench-verified/swe-bench-annotation-results.zip), SWE-bench agent runs; method, checksums and caveats are in the linked PR.

## The product

Specflow carries a selected change from intent to evidence. It keeps the accepted scope, required checks, findings and run history outside the builder's conversation. The builder can be replaced without treating its confidence or remembered summary as proof.

Use the lightest workflow that covers the risk. A copy tweak may need tests and a screenshot; a bounded bug needs a failing regression and relevant contracts. New behavior needs simulation of divergent routes. Database/RPC changes require their replay, rollback, pgTAP and migration-replay checks. Multi-slice work also needs integrated journey acceptance. [Work routing](docs/should-i-use-specflow.md) chooses the parts; it does not waive existing requirements.

| Part | Purpose |
|---|---|
| Contracts and journeys | Define observable acceptance and preserve existing behavior |
| `spec-build` | Strengthen intent and deepen only the next justified slice |
| `feature-build` | Implement a ready slice while preserving its required checks |
| Independent verifier | Exercise the built behavior and compare it with the accepted reference |
| Gates C and D | Consume current slice and integrated outcome evidence |
| Run contract, ledger and trace | Explain decisions, attempts, failures, exceptions and gaps |

A review model is not the mechanical verifier. Fresh same-host advisory review, explicit cross-family Duo review, native execution and customer validation are different claims.

## Install and use

These examples use a checked-out source kit. Source capability and a published npm or marketplace release have separate qualification; do not infer the installed version's behavior from current main.

```sh
git clone https://github.com/Hulupeep/Specflow.git specflow-kit
node specflow-kit/bin/specflow.js init /absolute/path/to/your-project --runtime codex
# Or select --runtime claude-code
```

Fill only missing project context: repository, board/CLI, stack and selected work. Open a new agent session to load the installed instructions. [Onboarding](docs/onboarding.md) covers host selection, diagnostics, retained runs and updates. Installation checks do not establish product readiness.

Give the agent a target and let the installed loop selector assess its risk and existing evidence. Formal specification work follows the [progressive specification procedure](templates/SPECIFICATION.md): future work stays thin; only the selected slice becomes build-ready. A label or an old passing audit is insufficient.

For explicit independent Duo review, authenticate both provider CLIs and `gh` where GitHub reads are needed. In the agent conversation:

| Host | Start | Resume |
|---|---|---|
| Claude Code | `/duo-build #123` | `/duo-build resume <run-id>` |
| Codex | `$duo-build #123` | `$duo-build resume <run-id>` |

The interactive builder continues authorized repairs and asks the peer to inspect frozen artifacts. Ordinary subscription work has no invented repair count or dollar ceiling; repeated non-progress requires diagnosis. Explicit limits and expensive billable-route brakes remain. [Duo details](docs/duo-build.md) explain ownership, evidence and recovery. TypeSafe is optional advice, not an approval path.

For direct runner use, start in the target project with its installed routing and accepted inputs:

```sh
node /absolute/path/to/specflow-kit/bin/specflow.js run spec-build \
  --slug example --goal "Select the next useful slice" --input docs/intent.md
node /absolute/path/to/specflow-kit/bin/specflow.js run trace \
  --run-dir .specflow/runs/example
```

These commands inspect or advance the declared run; they do not manufacture acceptance, required backend access or permission. [How it works](docs/how-it-works.md) and the [command reference](docs/reference.md) explain the verifier lifecycle.

`run verify` also writes `evidence-record.json` in the run dir: the owning verifier's verdict, failed and skipped required checks, commit sha and evidence path, shaped for a HeyStax `record_exists` card check. See [verify evidence record](docs/reference.md#verify-evidence-record).

Check that the kit you run is not behind origin/main, and stamp a kit you copy into another repository:

```sh
node /absolute/path/to/specflow-kit/bin/specflow.js kit-check
node /absolute/path/to/specflow-kit/bin/specflow.js kit-check --stamp /absolute/path/to/copied/Specflow
```

Every `specflow` command and the installed `scripts/duo-build.cjs` print one stderr line when the kit is behind origin/main or cannot be identified. Set `SPECFLOW_KIT_CHECK=0` to turn it off.

## Use as a Claude Code plugin

The full plugin is `specflow`; the separate `specflow-improve` entry is the thin
caller for a configured Improve service. The full plugin uses the same versioned
npm payload as the source kit, including the canonical scripts, agents, skills,
commands and hooks.

Release status: **0.12.1 is published and qualified through public npm and the
registered GitHub marketplace**. The published tarball and fresh npm install
matched all 416 qualified files. The installed plugin passed `/specflow:about`
and four owning-hook journeys from the merged catalog. These installation checks
do not establish customer outcomes or qualify the default UX evidence adapter's
frame capacity; see the [release evidence](https://github.com/Hulupeep/Specflow/pull/308).

```text
/plugin marketplace add Hulupeep/Specflow
/plugin install specflow@specflow-repo
```

The explicit marketplace suffix avoids ambiguity with another catalog's plugin.
In a new Claude Code session, run `/specflow:about` to inspect the installed
identity. `/specflow:run`, `/specflow:trace` and `/specflow:verify` use the existing
runner and owning gates. Loading the plugin does not approve a build or merge.
See [native installation and qualification](docs/native-plugin.md).

## Trust boundaries and limits

- Provider prose, confidence and exit codes cannot become gate verdicts. The owning verifier executes current checks; stale, copied or skipped required evidence cannot pass.
- Correctness compares actual output with an independently accepted expectation. Provenance and consumer consistency are separate facts; agreement between consumers does not establish correctness.
- UI journeys must execute their ordered steps and assertions. Required server-state journeys use the actual auth/API/persistence path on a real seeded test or staging backend. Screenshots and mock-only success do not replace it.
- A compliant ticket, advisory review, Duo agreement, installation check or report lint does not prove an integrated outcome. [Gate D](docs/gate-d.md) keeps report validity and outcome acceptance separate.
- Existing permission, privacy and release boundaries remain authoritative. A model cannot grant itself push, merge, deployment or an exception. Exceptions remain recorded exceptions; they do not turn missing required proof into a pass.
- Runs retain ownership, findings and explicit limits across interruptions and host changes. Missing capability has a concrete limitation and next action; it is not silently treated as success.

These controls cover supported scoped execution paths; they are not a general OS sandbox for arbitrary programs. See the documented adapter/native limits. They are boundaries around declared evidence, not a guarantee against every bug. A weak oracle or incomplete acceptance can still miss the user's problem. Tested, merged, published, deployed and customer-validated are separate states.

## Direction and current scope

The goal is useful, explainable intent-to-evidence development with replaceable research, build and review roles. HeyStax is the intended operational control plane. Repo-local Improve code and controller interfaces exist, and the 0.12.1 npm and registered marketplace installation routes have been qualified. The #219/#215 owner-local release demonstrated a separately granted fixture draft PR and one configured HeyStax action update. Real-product benefit and unattended recurring operation still need their own evidence. No recurring schedule is activated by this documentation.

The intended commercial wedge is an evidence packet an agency or product team can review with a client: accepted scope, current checks, actual outcomes, unresolved findings and authorization. Customer acquisition and measurable benefit are not established by producing more tickets or green checks.

Read the [internal PRD](docs/PRD.md), [commercial narrative](docs/PRD-COMMERCIAL.md), [documentation index](docs/DOC-INDEX.md), [native plugin scope](docs/native-plugin.md) and [Improve operations](docs/ops/improve-service.md).

## Repository checks

```sh
npm ci --ignore-scripts
node node_modules/jest/bin/jest.js --no-coverage --maxWorkers=2 --roots tests
```

[Canonical CI](.github/workflows/canonical-tests.yml) reconciles the native report and rejects missing, failed or skipped checks. Its synthetic outcome corpus tests the declared failure cases; it is not customer or production-backend proof.
