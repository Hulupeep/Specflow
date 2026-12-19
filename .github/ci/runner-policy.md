# Runner policy

Owner rule (Colm, 19 Dec 2026): CI runs on **Sengi first, then local self-hosted runners** (Minisforum, ThinkCentre). Never on GitHub-hosted runners by default.

## The selector

Every job uses this `runs-on`:

```yaml
runs-on: ${{ (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository) && 'ubuntu-latest' || vars.SENGI_ENABLED == 'false' && 'ubuntu-latest' || fromJSON(vars.SENGI_RUNS_ON || '["sengi-basic-2-ubuntu-2404"]') }}
```

- Same-repository PRs, pushes, schedules and manual runs go to Sengi (`sengi-basic-2-ubuntu-2404`).
- Set the repo variable `SENGI_RUNS_ON` to a JSON label array to move jobs, for example `["self-hosted","linux","x64","light"]` for the local pool.
- GitHub-hosted is only used for a fork PR (untrusted code never reaches Sengi or a local machine) or when an owner sets `SENGI_ENABLED=false` as a kill switch.

Hulupeep/tabstax has the fuller version with local light-pool reservations: see `.github/ci/light-pool.md` there.

## The guard

`.github/ci/check-runners.py` fails when a job's `runs-on` does not name a Sengi or self-hosted label. The `Runner policy` workflow runs it on any PR that touches a workflow, so a builder cannot add a GitHub-hosted job by accident.

    python3 .github/ci/check-runners.py .
