'use strict';
// #346: structured evidence for `specflow run verify`.
// Writes two files in the run dir after the owning verifier stage:
//   verify-evidence.json  the verifier stage result exactly as the owning verifier produced it
//   evidence-record.json  a HeyStax record_add payload plus the record_exists card check that matches it
// Contract: docs/contracts/feature_verify_evidence.yml (I-VEVID-001..004).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const RECORD_TYPE = 'specflow.verify';
const RECORD_FILE = 'evidence-record.json';
const EVIDENCE_FILE = 'verify-evidence.json';
const SHA = /^[0-9a-f]{40}$/;

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[key];
  return env;
}

function git(args, cwd) {
  try {
    return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: cleanGitEnv() }).trim();
  } catch {
    return null;
  }
}

// Commit and worktree state of the code that was verified. Run artifacts under
// .specflow/ and the run dir itself never count as source changes.
function sourceState(root, runDir) {
  const top = git(['rev-parse', '--show-toplevel'], root);
  const sha = top ? git(['rev-parse', 'HEAD'], root) : null;
  if (!top || !SHA.test(sha || '')) return { commitSha: null, worktree: 'unknown' };
  const excludes = [':(exclude).specflow'];
  const relRun = path.relative(top, path.resolve(runDir));
  if (relRun && !relRun.startsWith('..') && !path.isAbsolute(relRun)) excludes.push(`:(exclude)${relRun.split(path.sep).join('/')}`);
  const status = git(['status', '--porcelain', '--untracked-files=normal', '--', '.', ...excludes], top);
  return { commitSha: sha, worktree: status === null ? 'unknown' : status === '' ? 'clean' : 'dirty' };
}

function runIdFor(runDir) {
  const runner = require('./specflow-runner.cjs');
  const contractPath = path.join(runDir, 'run-contract.yaml');
  if (fs.existsSync(contractPath)) {
    try {
      const contract = runner.loadRunContract(contractPath);
      if (contract && typeof contract.run_id === 'string' && contract.run_id) return contract.run_id;
    } catch { /* fall through to the derived id */ }
  }
  return runner.modelConfirmationRunId(path.basename(path.resolve(runDir)), contractPath);
}

function checkLists(result) {
  const findings = Array.isArray(result?.findings) ? result.findings : [];
  const required = findings.filter(f => f && f.required === true);
  const ids = list => [...new Set(list.map(f => String(f.check_id)))];
  return {
    failed: ids(required.filter(f => f.verifier_result === 'fail')),
    skipped: ids(required.filter(f => !['pass', 'fail'].includes(f.verifier_result))),
  };
}

// I-VEVID-001/002: pass only when the owning stage handle from this invocation
// still revalidates as pass and no required check failed or went unexecuted.
function verdictFor(result, revalidate) {
  const { failed, skipped } = checkLists(result);
  if (result?.gate === 'pass') {
    let current;
    try { current = revalidate(result); } catch (e) { current = { gate: 'blocked', reason: e.message }; }
    if (current?.gate === 'pass' && !failed.length && !skipped.length) return { verdict: 'pass', reason: null, failed, skipped };
    return { verdict: 'blocked', reason: current?.reason || 'owning verifier result is not current', failed, skipped };
  }
  const verdict = result?.gate === 'fail' ? 'fail' : 'blocked';
  const errors = Array.isArray(result?.errors) ? result.errors.join('; ') : '';
  return { verdict, reason: result?.reason || errors || `verifier gate ${result?.gate || 'missing'}`, failed, skipped };
}

function buildEvidenceRecord(result, options) {
  const { runId, commitSha, worktree, evidencePath, evidenceSha256, now = new Date() } = options;
  const revalidate = options.revalidate || require('./specflow-runner.cjs').revalidateVerifierStage;
  const outcome = options.crash
    ? { verdict: 'blocked', reason: `verifier_crashed: ${options.crash}`, failed: [], skipped: [] }
    : verdictFor(result, revalidate);
  const fields = {
    run_id: runId,
    verdict: outcome.verdict,
    failed_checks: outcome.failed,
    skipped_checks: outcome.skipped,
    commit_sha: commitSha,
    worktree,
    evidence_path: evidencePath,
    evidence_sha256: evidenceSha256,
    verified_at: now.toISOString(),
    reason: outcome.reason,
  };
  const match = { run_id: runId, verdict: 'pass' };
  if (commitSha) match.commit_sha = commitSha;
  if (worktree !== 'unknown') match.worktree = 'clean';
  return {
    schema: 'specflow.evidence_record/v1',
    record_add: { record_type: RECORD_TYPE, title: `specflow verify ${runId}: ${outcome.verdict}`.slice(0, 200), fields },
    card_check: { type: 'record_exists', record_type: RECORD_TYPE, match },
  };
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// I-VEVID-003: a verify invocation never inherits an earlier record.
function clearPrevious(runDir) {
  for (const name of [RECORD_FILE, EVIDENCE_FILE]) fs.rmSync(path.join(runDir, name), { force: true });
}

function serializable(value) {
  try { return JSON.parse(JSON.stringify(value)); } catch (e) { return { unserializable: e.message }; }
}

function writeVerifyEvidence({ runDir, root, result = null, error = null, now = new Date(), revalidate }) {
  fs.mkdirSync(runDir, { recursive: true });
  const runId = runIdFor(runDir);
  const { commitSha, worktree } = sourceState(root, runDir);
  const evidenceFile = path.join(runDir, EVIDENCE_FILE);
  const evidenceText = `${JSON.stringify({
    schema: 'specflow.verify_evidence/v1',
    run_id: runId,
    commit_sha: commitSha,
    worktree,
    generated_at: now.toISOString(),
    result: result ? serializable(result) : null,
    error: error ? { message: String(error.message || error) } : null,
  }, null, 2)}\n`;
  writeAtomic(evidenceFile, evidenceText);
  const rel = path.relative(path.resolve(root), evidenceFile);
  const evidencePath = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : evidenceFile;
  const evidenceSha256 = crypto.createHash('sha256').update(evidenceText).digest('hex');
  const record = buildEvidenceRecord(result, {
    runId, commitSha, worktree, evidencePath, evidenceSha256, now, revalidate,
    crash: error ? String(error.message || error) : null,
  });
  const recordPath = path.join(runDir, RECORD_FILE);
  writeAtomic(recordPath, `${JSON.stringify(record, null, 2)}\n`);
  return { recordPath, evidencePath: evidenceFile, record };
}

module.exports = { RECORD_TYPE, RECORD_FILE, EVIDENCE_FILE, buildEvidenceRecord, writeVerifyEvidence, clearPrevious, sourceState, runIdFor };
