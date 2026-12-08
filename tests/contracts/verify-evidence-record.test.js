// Acceptance tests for #346: `specflow run verify` writes a structured evidence
// record that a HeyStax record_exists card check can match.
// Contract: docs/contracts/feature_verify_evidence.yml (I-VEVID-001..004).
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const runner = require('../../scripts/specflow-runner.cjs');
const evidence = require('../../scripts/verify-evidence-record.cjs');
const { fixture } = require('../helpers/native-execution');

const BIN = path.resolve(__dirname, '../../bin/specflow.js');
const RECORD_ADD_KEYS = ['fields', 'record_type', 'title'];
const RECORD_EXISTS_KEYS = ['type', 'record_type', 'match', 'title', 'since'];

let env;
afterEach(() => env?.remove());

const verify = (e, runDir = e.runDir) => cp.spawnSync(process.execPath,
  [BIN, 'run', 'verify', '--run-dir', runDir, '--configuration-id', 'local', '--environment', 'isolated-node'],
  { cwd: e.root, encoding: 'utf8', timeout: 60000 });
const recordPath = e => path.join(e.runDir, 'evidence-record.json');
const readRecord = e => JSON.parse(fs.readFileSync(recordPath(e), 'utf8'));
const head = e => cp.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: e.root, encoding: 'utf8' }).trim();
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const expectedRunId = e => runner.modelConfirmationRunId(path.basename(e.runDir), path.join(e.runDir, 'run-contract.yaml'));

describe('J-VERIFY-EVIDENCE-PASS', () => {
  test('AC-1 / I-VEVID-001 / I-VEVID-004: an owning pass writes a pass record bound to run, commit and evidence bytes', () => {
    env = fixture(); env.accept();
    const r = verify(env);
    expect({ exit: r.status, stderr: r.stderr }).toMatchObject({ exit: 0 });
    const report = JSON.parse(r.stdout);
    expect(report.gate).toBe('pass');
    expect(report.evidence_record_path).toBe(recordPath(env));

    const rec = readRecord(env);
    const f = rec.record_add.fields;
    expect(rec.schema).toBe('specflow.evidence_record/v1');
    expect(rec.record_add.record_type).toBe('specflow.verify');
    expect(f).toMatchObject({
      run_id: expectedRunId(env), verdict: 'pass', failed_checks: [], skipped_checks: [],
      commit_sha: head(env), worktree: 'clean', reason: null,
    });
    expect(Number.isNaN(Date.parse(f.verified_at))).toBe(false);

    const evidenceFile = path.join(env.root, f.evidence_path);
    expect(path.isAbsolute(f.evidence_path)).toBe(false);
    expect(f.evidence_sha256).toBe(sha256(evidenceFile));
    const full = JSON.parse(fs.readFileSync(evidenceFile, 'utf8'));
    expect(full).toMatchObject({ schema: 'specflow.verify_evidence/v1', run_id: f.run_id, commit_sha: f.commit_sha });
    expect(full.result.gate).toBe('pass');
    expect(full.result.findings.map(x => x.check_id)).toEqual(['C-workflow']);

    expect(rec.card_check).toEqual({
      type: 'record_exists', record_type: 'specflow.verify',
      match: { run_id: f.run_id, verdict: 'pass', commit_sha: f.commit_sha, worktree: 'clean' },
    });
  });

  test('AC-6: the record is exactly a HeyStax record_add payload and the card check only uses record_exists keys', () => {
    env = fixture(); env.accept();
    expect(verify(env).status).toBe(0);
    const rec = readRecord(env);
    expect(Object.keys(rec.record_add).sort()).toEqual(RECORD_ADD_KEYS);
    expect(typeof rec.record_add.title).toBe('string');
    expect(rec.record_add.title.length).toBeLessThanOrEqual(200);
    for (const key of Object.keys(rec.card_check)) expect(RECORD_EXISTS_KEYS).toContain(key);
    for (const [key, value] of Object.entries(rec.record_add.fields)) {
      const ok = value === null || typeof value === 'string' || (Array.isArray(value) && value.every(v => typeof v === 'string'));
      expect({ key, ok }).toEqual({ key, ok: true });
    }
    // HeyStax matches with jsonb containment (fields @> match), so every match value must equal the field.
    for (const [key, value] of Object.entries(rec.card_check.match)) expect(rec.record_add.fields[key]).toEqual(value);
  });

  test('I-VEVID-004: uncommitted source changes outside .specflow mark the worktree dirty so a clean-only check cannot match', () => {
    env = fixture(); env.accept();
    fs.appendFileSync(path.join(env.root, 'cli.test.js'), '\n// local edit\n');
    verify(env);
    expect(readRecord(env).record_add.fields.worktree).toBe('dirty');
  });
});

describe('J-VERIFY-EVIDENCE-FAIL', () => {
  test('AC-2 / I-VEVID-002: a failed required check never yields a pass record and names the check', () => {
    env = fixture({ broken: true }); env.accept();
    const r = verify(env);
    expect(r.status).toBe(1);
    const gate = JSON.parse(r.stdout).gate;
    const f = readRecord(env).record_add.fields;
    expect(f.verdict).not.toBe('pass');
    expect(f.verdict).toBe(gate === 'fail' ? 'fail' : 'blocked');
    expect([...f.failed_checks, ...f.skipped_checks]).toContain('C-workflow');
    expect(typeof f.reason).toBe('string');
    expect(readRecord(env).card_check.match.verdict).toBe('pass'); // the suggested check still demands a pass
  });

  test('AC-3 / I-VEVID-002: a required skip is blocked and listed in skipped_checks', () => {
    env = fixture({ requiredSkip: true }); env.accept();
    const r = verify(env);
    expect(r.status).toBe(1);
    const f = readRecord(env).record_add.fields;
    expect(f.verdict).toBe('blocked');
    expect(f.skipped_checks).toContain('C-workflow');
    expect(f.failed_checks).not.toContain('C-workflow');
  });
});

describe('J-VERIFY-EVIDENCE-RESUME and replacement', () => {
  test('rerunning verify on the same run dir after a fix replaces the record and keeps the run id', () => {
    env = fixture({ broken: true }); env.accept();
    verify(env);
    const first = readRecord(env).record_add.fields;
    expect(first.verdict).not.toBe('pass');
    fs.writeFileSync(path.join(env.root, 'transform.cjs'), "process.stdout.write(require('fs').readFileSync(process.argv[2],'utf8').toUpperCase());");
    cp.execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qam', 'fix'], { cwd: env.root });
    const r = verify(env);
    expect(r.status).toBe(0);
    const second = readRecord(env).record_add.fields;
    expect(second).toMatchObject({ verdict: 'pass', run_id: first.run_id, commit_sha: head(env) });
    expect(second.commit_sha).not.toBe(first.commit_sha);
  });

  test('AC-4 / I-VEVID-003: a pass record is replaced by blocked when acceptance is withdrawn', () => {
    env = fixture(); env.accept();
    expect(verify(env).status).toBe(0);
    runner.decideVerification({ runDir: env.runDir, decision: 'reject', missingCheck: 'reviewer withdrew acceptance' });
    expect(verify(env).status).toBe(1);
    const f = readRecord(env).record_add.fields;
    expect(f.verdict).toBe('blocked');
    expect(f.reason).toEqual(expect.any(String));
  });

  test('AC-4 / I-VEVID-003: a verifier crash replaces an earlier pass with a blocked record', () => {
    env = fixture(); env.accept();
    expect(verify(env).status).toBe(0);
    const ledger = path.join(env.runDir, 'ledger.jsonl');
    fs.rmSync(ledger, { force: true });
    fs.mkdirSync(ledger); // appendLedger now throws EISDIR inside the verifier stage
    const r = verify(env);
    expect(r.status).toBe(1);
    const f = readRecord(env).record_add.fields;
    expect(f.verdict).toBe('blocked');
    expect(f.reason).toMatch(/^verifier_crashed: /);
    expect(fs.existsSync(path.join(env.runDir, 'verify-evidence.json'))).toBe(true);
    expect(f.evidence_sha256).toBe(sha256(path.join(env.root, f.evidence_path)));
  });
});

describe('failure cases', () => {
  test('AC-5: a missing run dir exits 1 (like any blocked verify, per feature_plugin_runtime) and writes nothing', () => {
    env = fixture(); env.accept();
    const missing = path.join(env.root, '.specflow/runs/does-not-exist');
    const r = verify(env, missing);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/missing run dir/);
    expect(JSON.parse(r.stdout)).toMatchObject({ gate: 'blocked', evidence_record_path: null });
    expect(fs.existsSync(missing)).toBe(false);
  });

  test('I-VEVID-001: a saved or forged pass result object cannot produce a pass record', () => {
    env = fixture(); env.accept();
    const real = runner.runVerifierStage({ root: env.root, runDir: env.runDir, sliceTags: ['integration'], configurationId: 'local', environment: 'isolated-node', requiredMode: 'always' });
    expect(real.gate).toBe('pass');
    const forged = JSON.parse(JSON.stringify(real)); // same bytes, not the owning stage handle
    const built = evidence.buildEvidenceRecord(forged, { runId: 'native:x', commitSha: null, worktree: 'unknown', evidencePath: 'e.json', evidenceSha256: 'a'.repeat(64), now: new Date(0) });
    expect(built.record_add.fields.verdict).toBe('blocked');
    const owning = evidence.buildEvidenceRecord(real, { runId: 'native:x', commitSha: null, worktree: 'unknown', evidencePath: 'e.json', evidenceSha256: 'a'.repeat(64), now: new Date(0) });
    expect(owning.record_add.fields.verdict).toBe('pass');
  });

  test('outside a git repo commit_sha is null and worktree unknown, verdict unchanged', () => {
    env = fixture(); env.accept();
    fs.rmSync(path.join(env.root, '.git'), { recursive: true, force: true });
    verify(env);
    const f = readRecord(env).record_add.fields;
    expect(f.commit_sha).toBeNull();
    expect(f.worktree).toBe('unknown');
    expect(['pass', 'blocked']).toContain(f.verdict);
  });
});
