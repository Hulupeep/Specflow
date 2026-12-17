#!/usr/bin/env node
'use strict';
// META: {"module":"duo-citation-repair-1071-test","type":"test","exports":[],"purpose":"A citation technicality downgrades one row instead of voiding a peer response; a missing citation never counts (#1071, Hulupeep/Specflow#341)","tests":"self","complexity":"small"}
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), crypto = require('node:crypto'), assert = require('node:assert/strict'), { execFileSync } = require('node:child_process');
const duo = require('./duo-build.cjs'), reviews = require('./specflow-reviews.cjs');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
let executed = 0;

// Unit: instruction rows.
{
  const request = { batch: { evidence: ['raw.txt'] }, instruction_review: { artifactHashes: { 'tree/raw.txt': 'h', 'tree/PRDs/spec.md': 'h', 'tree/unread.md': 'h' } } };
  const result = { inspected: ['tree/raw.txt', 'tree/PRDs/spec.md'], instruction_assessments: [
    { instructionId: 'I-1', outcome: 'satisfied', reason: 'done', inspected: ['PRDs/spec.md'], evidence: ['raw.txt'] },
    { instructionId: 'I-2', outcome: 'replaced_with_justification', replacementId: 'I-9', reason: 'replaced', inspected: ['tree/unread.md'], evidence: ['raw.txt'] }] };
  const repairs = duo.instructionCitationRepair(result, request);
  assert.equal(result.instruction_assessments[0].outcome, 'satisfied'); assert.deepEqual(result.instruction_assessments[0].inspected, ['tree/PRDs/spec.md']);
  assert.equal(result.instruction_assessments[1].outcome, 'unproven'); assert.deepEqual(result.instruction_assessments[1].inspected, []);
  assert.equal(result.instruction_assessments[1].replacementId, undefined);
  assert.deepEqual(repairs.map(r => [r.id, r.repair]), [['I-1', 'normalized'], ['I-2', 'downgraded']]); executed++;
}
// Unit: assessments and scoped/generic resolutions.
{
  const request = { batch: { evidence: ['raw.txt'] } }, access = { inspected: ['tree/raw.txt'] };
  const result = { assessments: [{ id: 'A', status: 'verified', reason: 'x', evidence: [] }, { id: 'B', status: 'verified', reason: 'x', evidence: ['tree/raw.txt'] }, { id: 'C', status: 'verified', reason: 'x', evidence: ['invented.txt'] }],
    resolutions: [{ id: 'F', status: 'closed', reason: 'x', evidence: ['raw.txt'] }],
    specification_resolutions: [{ id: 'F', status: 'resolved', reason: 'x', evidence: [] }] };
  const repairs = duo.citationRepair(result, request, access);
  assert.deepEqual(result.assessments.map(a => a.status), ['unverified', 'verified', 'unverified']);
  assert.deepEqual(result.assessments[1].evidence, ['raw.txt']);
  assert.match(result.assessments[0].reason, /^\[helper citation repair: verified without a batch\.evidence citation\]/);
  assert.equal(result.specification_resolutions[0].status, 'open'); assert.equal(result.resolutions[0].status, 'open');
  assert.deepEqual(repairs.filter(r => r.repair === 'downgraded').map(r => `${r.kind}:${r.id}`).sort(), ['assessment:A', 'assessment:C', 'resolution:F', 'specification_resolution:F']); executed++;
  // A peer's own explicit contradiction is not "repaired" away.
  const contradiction = { assessments: [], resolutions: [{ id: 'F', status: 'closed', reason: 'x', evidence: ['raw.txt'] }], specification_resolutions: [{ id: 'F', status: 'open', reason: 'x', evidence: ['raw.txt'] }] };
  duo.citationRepair(contradiction, request, access);
  assert.equal(contradiction.resolutions[0].status, 'closed'); executed++;
}
// Integration: a scoped native review whose only defect is an uncited verified row is kept, not voided.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'duo-citation-1071-'));
const write = (f, s) => { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
try {
  execFileSync('git', ['init', '-q', root]);
  write('goal.md', 'Review the design.\n'); write('task.md', 'AC-1: Review the design.\nAC-2: Second row.\n');
  write('record.json', JSON.stringify({ issue: { number: 1071, title: 'Synthetic', body: 'Scoped review', labels: ['spec:thin'] }, profile: { ui: false, materialSeams: [], artifacts: [] } }));
  execFileSync('git', ['-C', root, 'add', '.']); execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'fixture']);
  const context = { workKind: 'preparation', specification: { record: 'record.json', targetTier: 'contracted' }, preparationCriteria: ['AC-1', 'AC-2'], goal: 'goal.md', task: 'task.md', references: [], objective: 'Review design', finish: 'Independent review',
    criteria: [{ id: 'AC-1', source: 'task.md', anchor: 'AC-1: Review the design.', kind: 'acceptance' }, { id: 'AC-2', source: 'task.md', anchor: 'AC-2: Second row.', kind: 'acceptance' }] };
  const started = duo.start(root, 'synthetic', 'codex', context), session = started.owner.session;
  const captured = duo.capture(root, started.id, session, [process.execPath, '-e', 'process.stdout.write("fixture passed")']);
  const evidence = [captured.lastCapture.path];
  const batch = { id: 'native-review', scope: 'design', criteria: ['AC-1', 'AC-2'], claims: ['Review design'], assumptions: [], resolutions: [], evidence };
  let calls = 0;
  const peer = cite => (exe, args, options) => {
    if (args[0] === '--version') return 'fixture version';
    if (args[0] === 'auth') return '{"loggedIn":true}';
    calls++;
    const round = options.cwd, request = JSON.parse(fs.readFileSync(path.join(round, 'request.json'), 'utf8'));
    const files = [...new Set([...request.requiredReads, ...Object.keys(request.instruction_review.artifactHashes), 'request.json'])];
    const events = [];
    files.forEach((file, i) => {
      events.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `read-${i}`, name: 'Read', input: { file_path: file } }] } });
      events.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `read-${i}`, content: fs.readFileSync(path.join(round, file), 'utf8') || '\n' }] } });
    });
    const response = { outcome: 'accepted', summary: 'Synthetic peer output', findings: [], unrelated: [], inspected: [], index_complete: true,
      assessments: [{ id: 'AC-1', status: 'verified', reason: 'Gate B specifies it.', evidence: cite ? evidence : [] }, { id: 'AC-2', status: 'verified', reason: 'Specified.', evidence }],
      resolutions: [], specification_resolutions: [], specification_findings: [], specification_nonblocking: [], diagnostics: [],
      // Normal protocol: disposition every outstanding instruction (here, the helper's citation-repair step).
      instruction_assessments: (request.instruction_review.instructions || []).map(s => ({ instructionId: s.id, outcome: cite ? 'satisfied' : 'unproven', reason: 'Rows re-assessed with read citations', snapshotHash: request.instruction_review.snapshotHash, inspected: evidence.map(e => `tree/${e}`), evidence, dependencyOwner: null, missingDependency: null, replacementId: null })),
      direction: { assessment: 'complete', goal_connection: 'fixture', next_steps: [], preserve: [] } };
    events.push({ type: 'result', structured_output: response });
    return events.map(x => JSON.stringify(x)).join('\n');
  };
  const after = duo.review(root, started.id, batch, peer(false), session);
  const last = after.history.at(-1);
  assert.equal(last.stage, 'validated', last.summary);
  assert.equal(after.outcome, 'blocked');
  assert.deepEqual(last.citationRepairs.map(r => [r.kind, r.id, r.repair]), [['assessment', 'AC-1', 'downgraded']]);
  assert.equal(after.criteria['AC-1'].status, 'unverified'); assert.equal(after.criteria['AC-2'].status, 'verified');
  assert.match(after.next, /^Citation repair: the helper downgraded assessment AC-1/);
  const journalRound = reviews.load(root, 1071).reviews.contracted.at(-1);
  assert.equal(journalRound.status, 'complete'); assert.deepEqual(journalRound.citationRepair.map(r => r.id), ['AC-1']); executed++;
  // The repair review reuses the same evidence and is not refused as "No new evidence".
  const repaired = duo.review(root, started.id, batch, peer(true), session);
  assert.equal(calls, 2, repaired.history.at(-1).summary);
  // Past the citation layer, the simulated peer stops only at the live-peer boundary (as in the 1065 harness).
  const second = repaired.history.at(-1);
  assert.equal(second.citationRepairs, undefined);
  assert.equal(second.stage, 'scoped_blocked', second.summary);
  assert.match(second.summary, /requires a live independent peer/); executed++;
  console.log(JSON.stringify({ executed, failed: 0, skipped: 0 }));
} finally { fs.rmSync(root, { recursive: true, force: true }); }
