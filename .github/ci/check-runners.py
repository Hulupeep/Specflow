#!/usr/bin/env python3
"""Fail when a workflow job can run on a GitHub-hosted runner by default.

Owner rule (Colm, 19 Dec 2026): PR CI runs on Sengi first, then local
self-hosted runners. GitHub-hosted runners are only an explicit fallback
inside a selector (fork PRs or SENGI_ENABLED=false), never a job's default.

A job passes when its runs-on value names a Sengi or self-hosted label,
or reads matrix labels that do. Reusable-workflow jobs (job-level uses:)
are skipped because the called workflow is checked on its own.
Standard library only, so it runs on any runner image.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".")
WORKFLOWS = sorted(
    p for p in (ROOT / ".github" / "workflows").glob("*.y*ml") if p.is_file()
)
LOCAL = re.compile(r"sengi|self-hosted", re.I)


def jobs(text):
    lines = text.splitlines()
    try:
        start = next(i for i, l in enumerate(lines) if re.match(r"^jobs:\s*$", l))
    except StopIteration:
        return
    name, block = None, []
    for line in lines[start + 1:]:
        if line and not line.startswith((" ", "#")):
            break
        m = re.match(r"^  ([A-Za-z0-9_-]+):\s*$", line)
        if m:
            if name:
                yield name, block
            name, block = m.group(1), []
        elif name:
            block.append(line)
    if name:
        yield name, block


def runs_on(block):
    for i, line in enumerate(block):
        m = re.match(r"^    runs-on:(.*)$", line)
        if not m:
            continue
        value = [m.group(1)]
        for nxt in block[i + 1:]:
            if re.match(r"^    \S", nxt):
                break
            value.append(nxt)
        return " ".join(v.strip() for v in value)
    return None


def main():
    failures = []
    for wf in WORKFLOWS:
        for name, block in jobs(wf.read_text()):
            body = "\n".join(block)
            if re.search(r"^    uses:", body, re.M):
                continue
            value = runs_on(block)
            if value is None:
                failures.append(f"{wf.name}:{name}: no runs-on")
            elif LOCAL.search(value):
                continue
            elif "matrix." in value and LOCAL.search(body):
                continue
            else:
                failures.append(f"{wf.name}:{name}: runs-on {value!r} defaults to a GitHub-hosted runner")
    for f in failures:
        print(f"::error::{f}")
    if failures:
        print(f"{len(failures)} job(s) would run on GitHub-hosted runners. "
              "Use the Sengi selector (see .github/ci/runner-policy.md).")
        return 1
    print(f"Runner policy OK: {len(WORKFLOWS)} workflow file(s), every job routes to Sengi or self-hosted.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
