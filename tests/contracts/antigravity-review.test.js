const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const SOURCE_ROOT = path.resolve(__dirname, '../..');
const runtimeRouting = require('../../scripts/runtime-routing.cjs');
const readonlyReview = require('../../scripts/readonly-review.cjs');
const receipts = require('../../scripts/duo-review-receipts.cjs');
const reviewAssignment = require('../../scripts/review-assignment.cjs');
const specification = require('../../scripts/specflow-specification.cjs');
const duoBuild = require('../../scripts/duo-build.cjs');

const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

function mkRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'specflow-agy-review-'));
  fs.mkdirSync(path.join(dir, '.specflow'), { recursive: true });
  return dir;
}

describe('Antigravity fresh-native reviewer contract', () => {
  test('installs and verifies the managed antigravity routing profile', () => {
    const target = mkRepo();
    try {
      const installed = runtimeRouting.installRuntimeRouting({
        sourceRoot: SOURCE_ROOT,
        targetRoot: target,
        runtime: 'antigravity',
        interactive: false,
      });
      expect(installed.status).toBe('installed');
      expect(installed.runtime).toBe('antigravity');

      const verified = runtimeRouting.verifyRuntimeRouting({
        sourceRoot: SOURCE_ROOT,
        targetRoot: target,
      });
      expect(verified.ok).toBe(true);
      expect(verified.status).toBe('ok');
      expect(verified.runtime).toBe('antigravity');

      const assignment = reviewAssignment.resolve(target, { profile: {} }, SOURCE_ROOT);
      expect(assignment.method).toBe('fresh-native');
      expect(assignment.runtime).toBe('antigravity');
      expect(assignment.policy_id).toBe('agy-reviewer');
      expect(assignment.reviewer_model).toBe('claude-sonnet-5-5-high');
      expect(reviewAssignment.validate(target, assignment)).toEqual(assignment);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  test('readonly-review check and invocation enforce read-only plan/sandbox flags without skip-permissions', () => {
    const calls = [];
    const checked = readonlyReview.check('agy', (exe, args) => {
      calls.push([exe, args]);
      if (args[0] === '--version') return '1.6.0\n';
      return JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } });
    });
    expect(checked).toMatchObject({ peer: 'agy', version: '1.6.0', authenticated: true });
    expect(calls).toEqual([
      ['agy', ['--version']],
      ['agy', ['usage', '--json']],
    ]);

    expect(() => readonlyReview.check('agy', (_exe, args) => (args[0] === '--version' ? '1.6.0' : '{"status":"ERROR"}'))).toThrow(/unavailable/);

    const inv = readonlyReview.invocation('agy', '/tmp/round-1', null, 'claude-sonnet-5-5-high', {
      purpose: 'duo',
      outputSchema: duoBuild.schema,
    });
    expect(inv.exe).toBe('agy');
    expect(inv.args).toContain('--mode');
    expect(inv.args).toContain('plan');
    expect(inv.args).toContain('--sandbox');
    expect(inv.args).toContain('--no-server');
    expect(inv.args).toContain('--output-format');
    expect(inv.args).toContain('stream-json');
    expect(inv.args).toContain('--json-schema');
    expect(inv.args).toContain('/tmp/round-1/schema.json');
    expect(inv.args).toContain('--model');
    expect(inv.args).toContain('claude-sonnet-5-5-high');
    expect(inv.args).not.toContain('--dangerously-skip-permissions');
    expect(inv.args).not.toContain('--disable-slash-commands');

    expect(() => readonlyReview.invocation('agy', '/tmp/round-1', null, 'bad model!', {
      purpose: 'duo',
      outputSchema: duoBuild.schema,
    })).toThrow(/supported model ID/);
  });

  test('duo-review-receipts collects verified agy read_file receipts and rejects forged or escaping reads', () => {
    const round = mkRepo();
    try {
      const reqContent = '{"id":"test"}\n';
      const evContent = 'line1\nline2\n';
      fs.writeFileSync(path.join(round, 'request.json'), reqContent);
      fs.mkdirSync(path.join(round, 'tree'), { recursive: true });
      fs.writeFileSync(path.join(round, 'tree', 'evidence.txt'), evContent);
      fs.writeFileSync(path.join(round, 'secret.txt'), 'nope');

      const events = [
        {
          event: 'step_update',
          step_update: {
            step_index: 2,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: {
              name: 'read_file',
              parameters: { Path: path.join(round, 'request.json') },
              output: `1 lines, ${Buffer.byteLength(reqContent)} bytes`,
            },
          },
        },
        {
          event: 'step_update',
          step_update: {
            step_index: 3,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: {
              name: 'read_file',
              parameters: { Path: path.join(round, 'tree', 'evidence.txt'), StartLine: 1, EndLine: 1 },
              output: '1 lines, 6 bytes',
            },
          },
        },
        // Disallowed path must be ignored
        {
          event: 'step_update',
          step_update: {
            step_index: 4,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: {
              name: 'read_file',
              parameters: { Path: path.join(round, 'secret.txt') },
              output: '1 lines, 4 bytes',
            },
          },
        },
        // Error output must be ignored
        {
          event: 'step_update',
          step_update: {
            step_index: 5,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: {
              name: 'read_file',
              parameters: { Path: path.join(round, 'tree', 'missing.txt') },
              output: 'Error: ENOENT',
            },
          },
        },
        // Oversized forged byte count must be ignored
        {
          event: 'step_update',
          step_update: {
            step_index: 6,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: {
              name: 'read_file',
              parameters: { Path: path.join(round, 'tree', 'evidence.txt') },
              output: '99 lines, 99999 bytes',
            },
          },
        },
      ];

      const collected = receipts.collect(events, round, ['request.json', 'tree/evidence.txt'], { coverage: true });
      expect(collected.inspected).toEqual(['request.json', 'tree/evidence.txt']);
      expect(collected.receipts).toHaveLength(2);
      expect(collected.receipts[0]).toMatchObject({ path: 'request.json', tool: 'read_file', extent: 'full' });
      expect(collected.receipts[1]).toMatchObject({ path: 'tree/evidence.txt', tool: 'read_file', extent: 'partial' });
      expect(collected.coverage['request.json'].complete).toBe(true);
      expect(collected.coverage['tree/evidence.txt'].linesRead).toBe(1);
    } finally {
      fs.rmSync(round, { recursive: true, force: true });
    }
  });

  test('verifyIndependentReviewReceipt accepts valid agy SUCCESS receipt and rejects error or missing read', () => {
    const root = mkRepo();
    try {
      const runId = '1700000000000-abcd1234';
      const roundRel = `.specflow/duo/${runId}/round-001`;
      const roundDir = path.join(root, roundRel);
      fs.mkdirSync(path.join(roundDir, 'tree'), { recursive: true });
      fs.writeFileSync(path.join(roundDir, 'tree', 'spec.md'), '# Spec\n');

      const record = { issue: { number: 1820, title: 'T', body: 'B', labels: [] }, source: { kind: 'local', path: 'spec.md' }, profile: { ui: false, materialSeams: [] } };
      const scope = require('../../scripts/specflow-tier.cjs').inputHash(record);
      const specHash = sha(fs.readFileSync(path.join(roundDir, 'tree', 'spec.md')));
      const request = {
        requiredReads: ['request.json', 'tree/spec.md'],
        batch: { evidence: ['spec.md'] },
        instruction_review: { artifactHashes: { 'tree/spec.md': specHash } },
        specification_review: { record },
      };
      fs.writeFileSync(path.join(roundDir, 'request.json'), JSON.stringify(request));
      const reqSize = fs.statSync(path.join(roundDir, 'request.json')).size;
      const specSize = fs.statSync(path.join(roundDir, 'tree', 'spec.md')).size;

      const peerOutput = { outcome: 'accepted', summary: 'ok', findings: [], unrelated: [], index_complete: true, assessments: [], resolutions: [], diagnostics: [], instruction_assessments: [], direction: { assessment: 'complete', goal_connection: 'ok', next_steps: [], preserve: [] } };
      const stdoutLines = [
        JSON.stringify({ event: 'init', init: { model: 'claude-sonnet-5-5-high' } }),
        JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: path.join(roundDir, 'request.json') }, output: `1 lines, ${reqSize} bytes` } } }),
        JSON.stringify({ event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: path.join(roundDir, 'tree', 'spec.md') }, output: `1 lines, ${specSize} bytes` } } }),
        JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: peerOutput } }),
      ].join('\n') + '\n';
      const stdoutRel = `${roundRel}/stdout.txt`;
      fs.writeFileSync(path.join(root, stdoutRel), stdoutLines);
      const stdoutSha = sha(Buffer.from(stdoutLines));

      const runDir = path.join(root, `.specflow/duo/${runId}`);
      const pinnedRuntime = require('../../scripts/duo-runtime.cjs').pin(root, runDir, 'antigravity');
      fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
        id: runId,
        events: [{ type: 'preparation-scope-repair' }],
        runtime: pinnedRuntime,
      }));
      fs.writeFileSync(path.join(roundDir, 'review.json'), JSON.stringify({
        stage: 'validated',
        outcome: 'accepted',
        scopedReservation: { id: 'res-1', scope },
        scopedReview: { identity: { provider: 'agy', model: 'claude-sonnet-5-5-high', family: 'claude', mode: 'live' } },
      }));
      fs.writeFileSync(path.join(roundDir, 'runtime-execution.json'), JSON.stringify({
        runtimeIdentity: pinnedRuntime.identity,
        runId,
        reservationId: 'res-1',
        stdoutSha256: stdoutSha,
        entrypoint: `.specflow/duo/${runId}/${pinnedRuntime.directory}/scripts/duo-build.cjs`,
      }));

      const review = { id: 'res-1', ownerRun: runId, scope, identity: { mode: 'live' }, evidence: [{ path: stdoutRel, sha256: stdoutSha }] };
      expect(specification.verifyIndependentReviewReceipt(root, review)).toBe(true);

      // Failed Antigravity status must fail closed
      const badStdout = stdoutLines.replace('"status":"SUCCESS"', '"status":"ERROR"');
      fs.writeFileSync(path.join(root, stdoutRel), badStdout);
      const badSha = sha(Buffer.from(badStdout));
      fs.writeFileSync(path.join(roundDir, 'runtime-execution.json'), JSON.stringify({
        runtimeIdentity: pinnedRuntime.identity,
        runId,
        reservationId: 'res-1',
        stdoutSha256: badSha,
        entrypoint: `.specflow/duo/${runId}/${pinnedRuntime.directory}/scripts/duo-build.cjs`,
      }));
      expect(() => specification.verifyIndependentReviewReceipt(root, { ...review, evidence: [{ path: stdoutRel, sha256: badSha }] }))
        .toThrow(/did not produce an accepted review/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('collects 0-byte agy read_file receipt when tool_info.output is omitted, while still rejecting omitted output for non-empty files', () => {
    const round = fs.mkdtempSync(path.join(os.tmpdir(), 'specflow-agy-empty-'));
    try {
      fs.writeFileSync(path.join(round, 'index.patch'), '');
      fs.writeFileSync(path.join(round, 'diff.patch'), 'diff --git a/x b/x\n');
      const events = [
        {
          event: 'step_update',
          step_update: {
            step_index: 1,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: { name: 'read_file', parameters: { Path: path.join(round, 'index.patch') } },
          },
        },
        {
          event: 'step_update',
          step_update: {
            step_index: 2,
            state: 'DONE',
            step_type: 'tool',
            tool_name: 'read_file',
            tool_info: { name: 'read_file', parameters: { Path: path.join(round, 'diff.patch') } },
          },
        },
      ];
      const collected = receipts.collect(events, round, ['index.patch', 'diff.patch'], { coverage: true });
      expect(collected.inspected).toEqual(['index.patch']);
      expect(collected.receipts).toHaveLength(1);
      expect(collected.receipts[0]).toMatchObject({ path: 'index.patch', tool: 'read_file', extent: 'full' });
    } finally {
      fs.rmSync(round, { recursive: true, force: true });
    }
  });

  test('specflow-doctor accepts antigravity runtime without schema errors', () => {
    const doctor = require('../../scripts/specflow-doctor.cjs');
    const root = mkRepo();
    try {
      runtimeRouting.installRuntimeRouting({
        sourceRoot: SOURCE_ROOT,
        targetRoot: root,
        runtime: 'antigravity',
        interactive: false,
      });
      const report = doctor.inspect({ targetRoot: root, sourceRoot: SOURCE_ROOT });
      expect(report.installedRuntime).toBe('antigravity');
      expect(report.requestedRuntime).toBe('antigravity');
      expect(report.activeRoutingProfile).toBe('antigravity-ultra');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('explicit duo-build rejects antigravity without fresh-native assignment', () => {
    const root = mkRepo();
    try {
      expect(() => duoBuild.start(root, '#1820', 'antigravity', {
        goal: 'goal.md', task: 'task.md', objective: 'obj', finish: 'done', criteria: [],
      })).toThrow(/fresh-native review assignment/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
