# Specflow reference

[Product and install](../README.md) · [Onboarding](onboarding.md) · [Lifecycle](how-it-works.md)

The examples below use the current source checkout. Installed release capabilities and retained runtime pins must be checked separately.

## Setup and diagnostics

```sh
node /absolute/path/to/specflow-kit/bin/specflow.js init /absolute/path/to/project --runtime codex
node /absolute/path/to/specflow-kit/bin/specflow.js update /absolute/path/to/project --runtime claude-code
node /absolute/path/to/specflow-kit/bin/specflow.js doctor /absolute/path/to/project
node /absolute/path/to/specflow-kit/bin/specflow.js kit-check [--json] [--root DIR]
node /absolute/path/to/specflow-kit/bin/specflow.js kit-check --stamp /absolute/path/to/copied/Specflow
```

`kit-check` compares the kit's commit with `refs/heads/main` of `https://github.com/Hulupeep/Specflow.git` (`SPECFLOW_KIT_REMOTE` overrides it). The kit's commit comes from, in order: the kit's own git checkout, a `.specflow-kit.json` stamp, the published package `gitHead`, or the `package.commit` that `update` records in `.specflow/duo/runtime-update/installed.json`. A released kit is different: `npm pack` writes a release stamp (`release: true`, `version`, `commit`) into `.specflow-kit.json`, and a duo runtime installed from that kit records `release: true` in `installed.json`. A released kit is compared with the `latest` version on the npm registry (`SPECFLOW_KIT_REGISTRY` overrides the URL), never with origin/main, so unreleased commits on main do not make it stale. Exit 0 means current or ahead, 1 behind, diverged or unidentified, 2 the remote or registry could not be reached. The remote sha or registry version is cached for 6 hours in `$XDG_CACHE_HOME/specflow/kit-check.json` (`SPECFLOW_KIT_CACHE` overrides it). Every `specflow` command and `scripts/duo-build.cjs` run the same check and print at most one stderr line; they never change stdout or the exit code. `SPECFLOW_KIT_CHECK=0` turns the warning off, and it is off under `NODE_ENV=test` unless `SPECFLOW_KIT_CHECK=1`.

Choose the actual host, not a directory-name guess. Read [onboarding](onboarding.md) before changing an existing installation or active run.

## Contracted runner

Run from the target project, with its accepted inputs and installed policy:

```sh
node /absolute/path/to/specflow-kit/bin/specflow.js run spec-build \
  --slug example --goal "Select the next useful slice" --input docs/intent.md
node /absolute/path/to/specflow-kit/bin/specflow.js run feature-build \
  --slug selected-slice --contract .specflow/runs/selected-slice/run-contract.yaml
node /absolute/path/to/specflow-kit/bin/specflow.js run status \
  --contract .specflow/runs/selected-slice/run-contract.yaml
node /absolute/path/to/specflow-kit/bin/specflow.js run trace \
  --run-dir .specflow/runs/selected-slice
```

Feature-build requires the current bound readiness record, relevant contracts and required evidence; these snippets do not create them. The [specification working procedure](../templates/SPECIFICATION.md) owns import, frontier, applicable gates, independent review and promotion. Missing readiness blocks; do not fill a YAML label to bypass it.

## Core artifacts

| Artifact | Role |
|---|---|
| `run-contract.yaml` | Current loop, scope, rails, evidence paths and boundaries |
| `ledger.jsonl` | Attempts, evidence, divergence and gate events |
| `.specflow/STATE.md` | Re-entry context; not an approval authority |
| Verification contract and owning receipts | Accepted checks, independent expected references and current execution |
| Findings and trace | Unresolved concerns and the difference between maker claim and gate result |

## Verify evidence record

```sh
node /absolute/path/to/specflow-kit/bin/specflow.js run verify \
  --run-dir .specflow/runs/selected-slice --configuration-id local --environment ci
```

Every verify removes and rewrites two files in the run dir:

| File | Content |
|---|---|
| `verify-evidence.json` | The verifier stage result as the owning verifier produced it, with `run_id`, `commit_sha` and `worktree` |
| `evidence-record.json` | `record_add` (a HeyStax `record_add` payload: `record_type` `specflow.verify`, `title`, `fields`) and `card_check` (the `record_exists` check that matches it) |

`fields` holds `run_id`, `verdict` (`pass`, `fail` or `blocked`), `failed_checks`, `skipped_checks`, `commit_sha`, `worktree` (`clean`, `dirty` or `unknown`; changes under `.specflow/` do not count), `evidence_path`, `evidence_sha256`, `verified_at` and `reason`. The verdict is `pass` only when the owning stage of that same invocation passed and still revalidates; a crash, a withdrawn acceptance, a failed check or a required skip writes `blocked` or `fail` over any earlier record. The suggested card check matches `run_id`, `verdict: pass`, `commit_sha` and `worktree: clean`, so a record from another run or commit does not satisfy it.

To close a HeyStax card on it, a card owner sets `card_check` with `next_actions_check_set`, and the worker sends the `record_add` object, plus the card's `stax_id`, through the HeyStax `record_add` tool. HeyStax accepts only registered record types, and `specflow.verify` must be registered in HeyStax before that post succeeds.

A stored result cannot recreate an owning verifier handle. Correctness, provenance, consistency, review status and integrated outcome stay separate. See [Gate D](gate-d.md), [the comparison schema](../CONTRACT-SCHEMA.md#independent-value-comparisons-70) and [synthetic corpus scope](outcome-corpus.md).

## Test commands in this repository

```sh
node node_modules/jest/bin/jest.js --no-coverage --maxWorkers=2 --roots tests
npm run test:contracts
npm run test:hooks
npm run test:schema
npm run test:compile
```

Report actual commands, revision, environment, executed, failed and skipped cases. A required skip, stale simulation, failed comparison or missing backend cannot become a pass. Exceptions remain explicitly recorded exceptions.

## Agent instructions

[Loop selector](../skills/specflow-loop-selector/SKILL.md) chooses the work weight. [Audit](../skills/specflow-audit/SKILL.md) preserves the three uplift phases and current loop boundary. [Duo](duo-build.md) documents cross-family review and recovery. Native plugin namespaces and qualified limits are in [native plugin documentation](native-plugin.md); do not assume source adapters imply a published marketplace install.
