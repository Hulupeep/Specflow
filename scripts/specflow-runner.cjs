#!/usr/bin/env node
/**
 * specflow-runner.cjs — local contracted loop runner helpers.
 *
 * The runner owns durable state, ledgers, adapter policy validation, and provider
 * command construction. It does not make model output a gate result; callers must
 * rerun the owning Specflow gate before advancing.
 */

const { spawnSync } = require('child_process');
const routingShadow = require('./typesafe-routing-bridge.cjs');
const qualification = require('./codex-qualification.cjs');
const adapterSpend = require('./adapter-spend.cjs');
const tierPolicy = require('./specflow-tier.cjs');
const outcomeContract = require('./outcome-contract.cjs');
const testExecution = require('./test-execution.cjs');
const owningRuntimeFindings = new WeakMap();
const owningVerifierStages = new WeakMap();
const { createHash } = require('crypto');
const { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync, statSync } = require('fs');
const { basename, dirname, join, resolve, posix } = require('path');
const yaml = require('./vendor/js-yaml/js-yaml.cjs');
const {
  installRuntimeRouting,
  routingRequired,
  verifyRuntimeRouting,
} = require('./runtime-routing.cjs');

const LOOP_PATHS = {
  'spec-build': 'templates/QA/loops/spec-build.yaml',
  'feature-build': 'templates/QA/loops/feature-build.yaml',
  'gate-d': 'templates/QA/loops/feature-build.yaml',
  'daily-use-teardown': 'templates/QA/loops/daily-use-teardown.yaml',
};

const REQUIRED_CONTRACT_FIELDS = [
  'loop',
  'goal',
  'input_artifact',
  'path',
  'current_stage_or_rail',
  'next_gate',
  'durable_evidence',
  'stop_condition',
  'never_without_human',
];

const REQUIRED_POLICY_FIELDS = [
  'id',
  'provider',
  'command',
  'timeout_seconds',
  'max_iterations',
  'transcript_path',
  'output_path',
  'never_without_human',
];

const UNKNOWN = 'unknown';
const DEFAULT_ROUTING_PATHS = [
  '.specflow/adapter-routing.yml',
  '.specflow/adapter-routing.yaml',
  '.specflow/adapter-routing.json',
];
const DEFAULT_ROUTING_TEMPLATE = 'claude-code-large-routing.yml';
const ROUTING_MODEL_FIELDS = new Set(['model', 'requested_model', 'fallback_model']);
const ROUTING_MODEL_ALIAS_REPLACEMENTS = {
  'fable-5': 'claude-fable-5',
  'opus-4.8': 'claude-opus-4-8',
};

function ensureDir(path) {
  mkdirSync(dirname(path), { recursive: true });
}

function parseKeyValueArgs(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    const next = args[i + 1];
    if (!next || next.startsWith('--')) {
      out[key] = true;
      continue;
    }
    out[key] = next;
    i += 1;
  }
  return out;
}

function defaultRunPaths(slug, options = {}) {
  const base = join('.specflow', 'runs', slug);
  const contractPath = options.contract || join(base, 'run-contract.yaml');
  const ledgerPath = options.ledger || join(dirname(contractPath), 'ledger.jsonl');
  return { contractPath, ledgerPath };
}

function defaultStatePaths(contractPath, options = {}) {
  const parts = resolve(contractPath || '.specflow/runs/run/run-contract.yaml').split(/[\\/]/);
  const specflowIndex = parts.lastIndexOf('.specflow');
  const base = specflowIndex !== -1 ? parts.slice(0, specflowIndex + 1).join('/') : dirname(contractPath || '.');
  return {
    statePath: options.statePath || join(base, 'STATE.md'),
    lessonDir: options.lessonDir || join(base, 'lessons'),
  };
}

function createRunContract({ loop, slug, goal, input, contractPath, ledgerPath, tierRecord, repoRoot }) {
  if (!LOOP_PATHS[loop]) throw new Error(`unknown loop "${loop}"`);
  return {
    run_contract: {
      loop,
      run_id: modelConfirmationRunId(slug, contractPath),
      goal,
      input_artifact: input,
      path: resolveLoopPath(loop, repoRoot || process.cwd()),
      current_stage_or_rail: loop === 'gate-d' ? 'GATE_D' : loop === 'feature-build' ? '1_ticket' : 'discover',
      next_gate: loop === 'feature-build'
        ? 'ticket + ACs + journey id confirmed'
        : 'grounding written with problem + oracle',
      durable_evidence: [contractPath, ledgerPath],
      tier: 'thin',
      tier_record: tierRecord || null,
      repository_root: repoRoot || process.cwd(),
      // Pin before implementation, while a new run is at 1_ticket. Historical
      // resumed runs do not substitute their post-build HEAD as a review base.
      ...(loop === 'feature-build' ? { advisory_base_commit: (() => {try{return gitOutput(['rev-parse','HEAD'],repoRoot||process.cwd());}catch{return null;}})() } : {}),
      simulation_required: false,
      stop_condition: 'continue until handoff, human gate, missing evidence, or failure',
      never_without_human: ['git push', 'open PR', 'merge', '--no-verify', 'override contract'],
      budgets: {},
      terminal_status: 'in_progress',
      storage: {
        contract_path: contractPath,
        ledger_path: ledgerPath,
        ...defaultStatePaths(contractPath),
      },
    },
  };
}

function loadDataFile(path) {
  const text = readFileSync(path, 'utf8');
  if (/\.json$/i.test(path)) return JSON.parse(text);
  return yaml.load(text);
}

function findDefaultAdapterRoutingPath(options = {}) {
  if (options.adapterRouting) return options.adapterRouting;
  if (options.noAdapterRouting) return null;
  for (const candidate of DEFAULT_ROUTING_PATHS) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function defaultRoutingTemplatePath(options = {}) {
  const local = join('.specflow', 'adapter-policies', DEFAULT_ROUTING_TEMPLATE);
  if (options.routingTemplate) return options.routingTemplate;
  if (existsSync(local)) return local;
  return resolve(__dirname, '..', 'templates', 'adapter-policies', DEFAULT_ROUTING_TEMPLATE);
}

function installDefaultAdapterRouting(options = {}) {
  if (!options.routingTemplate) {
    return installRuntimeRouting({
      sourceRoot: resolve(__dirname, '..'),
      targetRoot: options.targetRoot || process.cwd(),
      runtime: options.runtime,
      replaceRouting: options.replaceRouting === true || options.force === true,
    });
  }
  const destination = options.adapterRouting || '.specflow/adapter-routing.yml';
  if (existsSync(destination) && !options.force) {
    return { status: 'exists', routing_path: destination };
  }
  const template = defaultRoutingTemplatePath(options);
  if (!existsSync(template)) {
    return {
      status: 'missing_template',
      routing_path: destination,
      template_path: template,
      error: `model routing template not found: ${template}`,
    };
  }
  ensureDir(destination);
  copyFileSync(template, destination);
  return {
    status: 'installed',
    routing_path: destination,
    template_path: template,
  };
}

function routingPolicyIdFromPath(parts, parent = {}) {
  if (parent && typeof parent.id === 'string') return parent.id;
  const policyIndex = parts.indexOf('policies');
  if (policyIndex !== -1 && parts[policyIndex + 1]) return parts[policyIndex + 1];
  const routeIndex = parts.indexOf('routes');
  if (routeIndex !== -1) return parts.slice(routeIndex + 1, -1).join('.') || null;
  return null;
}

function collectRoutingModelFindings(value, parts = [], findings = []) {
  if (!value || typeof value !== 'object') return findings;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectRoutingModelFindings(item, [...parts, String(index)], findings));
    return findings;
  }
  for (const [key, child] of Object.entries(value)) {
    const childParts = [...parts, key];
    if (ROUTING_MODEL_FIELDS.has(key) && typeof child === 'string') {
      const replacement = ROUTING_MODEL_ALIAS_REPLACEMENTS[child];
      if (replacement) {
        findings.push({
          severity: 'alias',
          policy_id: routingPolicyIdFromPath(childParts, value),
          path: childParts.join('.'),
          field: key,
          value: child,
          replacement,
          message: `${key} uses shorthand "${child}"; use provider model id "${replacement}".`,
        });
      }
    }
    collectRoutingModelFindings(child, childParts, findings);
  }
  return findings;
}

function applyRoutingModelAliasUpdates(value) {
  let updated = 0;
  if (!value || typeof value !== 'object') return updated;
  if (Array.isArray(value)) {
    for (const item of value) updated += applyRoutingModelAliasUpdates(item);
    return updated;
  }
  for (const [key, child] of Object.entries(value)) {
    if (ROUTING_MODEL_FIELDS.has(key) && typeof child === 'string' && ROUTING_MODEL_ALIAS_REPLACEMENTS[child]) {
      value[key] = ROUTING_MODEL_ALIAS_REPLACEMENTS[child];
      updated += 1;
      continue;
    }
    updated += applyRoutingModelAliasUpdates(child);
  }
  return updated;
}

function checkRoutingModels(options = {}) {
  const routingPath = findDefaultAdapterRoutingPath(options);
  if (!routingPath) {
    const required = routingRequired(
      'missing_routing',
      options.runtime || process.env.SPECFLOW_RUNTIME,
      'managed adapter routing is missing',
    );
    return {
      ...required,
      routing_path: null,
      setup: [required.recovery_command],
    };
  }
  const routing = loadDataFile(routingPath);
  if (!routing || typeof routing !== 'object') {
    return {
      status: 'invalid_routing',
      routing_path: routingPath,
      error: 'adapter routing file must be an object',
    };
  }
  const findings = collectRoutingModelFindings(routing);
  return {
    status: findings.length ? 'updates_available' : 'ok',
    routing_path: routingPath,
    checked_fields: Array.from(ROUTING_MODEL_FIELDS).sort(),
    known_replacements: ROUTING_MODEL_ALIAS_REPLACEMENTS,
    findings,
    note: 'This check only detects known stale aliases. It does not invent or validate future provider model IDs.',
  };
}

function updateRoutingModels(options = {}) {
  const checked = checkRoutingModels(options);
  if (checked.status !== 'updates_available') return checked;
  const routingPath = checked.routing_path;
  const routing = loadDataFile(routingPath);
  if(routing.routing_profile?.grant_sha256) throw Error('Reapprove managed model choices instead of rewriting aliases');
  const updated = applyRoutingModelAliasUpdates(routing);
  writeYaml(routingPath, routing);
  return {
    ...checked,
    status: 'updated',
    updated,
  };
}

function askYesNo(question, defaultYes = false) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const suffix = defaultYes ? ' [Y/n] ' : ' [y/N] ';
  process.stdout.write(`${question}${suffix}`);
  const buffer = Buffer.alloc(1024);
  const bytes = require('fs').readSync(0, buffer, 0, buffer.length, null);
  const answer = buffer.toString('utf8', 0, bytes).trim().toLowerCase();
  if (!answer) return defaultYes;
  return answer === 'y' || answer === 'yes';
}

function writeYaml(path, value) {
  ensureDir(path);
  writeFileSync(path, yaml.dump(value, { lineWidth: 120, noRefs: true }), 'utf8');
}

function loadRunContract(path) {
  const data = loadDataFile(path);
  return data && data.run_contract ? data.run_contract : data;
}

function validateRunContract(contract) {
  const missing = REQUIRED_CONTRACT_FIELDS.filter((field) => {
    const value = contract && contract[field];
    return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
  });
  if (missing.length) return { ok: false, errors: missing.map((field) => `run_contract.${field} is required`) };
  if (!LOOP_PATHS[contract.loop]) return { ok: false, errors: [`run_contract.loop is unsupported: ${contract.loop}`] };
  if (contract.verification_contract_path !== undefined && !outcomeContract.validLocalPath(contract.verification_contract_path)) return { ok: false, errors: ['run_contract.verification_contract_path must be a repository-relative file'] };
  return { ok: true, errors: [] };
}

function appendLedger(ledgerPath, entry) {
  ensureDir(ledgerPath);
  appendFileSync(ledgerPath, `${JSON.stringify({ recorded_at: new Date().toISOString(), ...entry })}\n`, 'utf8');
}

function slugify(value) {
  return String(value || 'lesson').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'lesson';
}

function ensureStateFile(statePath) {
  if (existsSync(statePath)) return;
  ensureDir(statePath);
  writeFileSync(statePath, [
    '# Specflow State',
    '',
    '## Verified Facts',
    '',
    '## Failed Gates',
    '',
    '## Distilled Rules',
    '',
    '## Open Questions',
    '',
    '## Last Session',
    '',
  ].join('\n'), 'utf8');
}

function appendStateMemory({ statePath, lessonDir, update = {} }) {
  ensureStateFile(statePath);
  const lines = [];
  const at = update.recorded_at || new Date().toISOString();
  if (update.verified_fact) lines.push(`- ${at}: ${update.verified_fact}`);
  if (update.failed_gate) lines.push(`- ${at}: ${update.failed_gate}`);
  if (update.distilled_rule) lines.push(`- ${at}: ${update.distilled_rule}`);
  if (update.open_question) lines.push(`- ${at}: ${update.open_question}`);
  if (update.last_session) lines.push(`- ${at}: ${update.last_session}`);
  if (lines.length) appendFileSync(statePath, `\n## Update ${at}\n${lines.join('\n')}\n`, 'utf8');

  let lessonPath = null;
  if (update.lesson_summary) {
    mkdirSync(lessonDir, { recursive: true });
    lessonPath = join(lessonDir, `${slugify(update.lesson_summary)}.md`);
    writeFileSync(lessonPath, [
      `# ${update.lesson_summary}`,
      '',
      update.lesson_body || update.distilled_rule || update.verified_fact || update.last_session || '',
      '',
    ].join('\n'), 'utf8');
  }
  return { statePath, lessonPath };
}

function readStateDigest(statePath, lessonDir, limit = 2400) {
  const chunks = [];
  if (statePath && existsSync(statePath)) chunks.push(readFileSync(statePath, 'utf8').trim());
  if (lessonDir && existsSync(lessonDir)) {
    const lessons = readdirSync(lessonDir).filter((f) => f.endsWith('.md')).sort().slice(-5);
    for (const lesson of lessons) {
      const firstLine = readFileSync(join(lessonDir, lesson), 'utf8').split(/\r?\n/)[0];
      chunks.push(`lesson:${lesson}: ${firstLine}`);
    }
  }
  return chunks.join('\n\n').slice(-limit);
}

function recordRunState(contract, { contractPath, ledgerPath, status, stopReason }) {
  const paths = {
    ...defaultStatePaths(contractPath),
    ...(contract.storage || {}),
  };
  return appendStateMemory({
    statePath: paths.statePath,
    lessonDir: paths.lessonDir,
    update: {
      failed_gate: status === 'gate_failed' ? `${contract.current_stage_or_rail}: ${contract.next_gate}` : null,
      last_session: `${contract.loop}/${contract.current_stage_or_rail} stopped with ${status}${stopReason ? ` (${stopReason})` : ''}; ledger ${ledgerPath}`,
    },
  });
}

// --- STATE-REENTRY-01 (#85): safe durable re-entry -----------------------------
// On resume, the authoritative position is the durable run-contract — never the
// agent's own (compacted, drifting) memory. A caller-assumed stage that conflicts
// with the durable stage is overridden and the conflict is ledgered, not silent.

function reentryBriefing(options = {}) {
  const contractPath = options.contract || (options.runDir ? join(options.runDir, 'run-contract.yaml') : null);
  const durable = contractPath && existsSync(contractPath) ? loadRunContract(contractPath) : null;
  const ledgerPath = options.ledger
    || (durable && durable.storage && durable.storage.ledger_path)
    || (contractPath ? join(dirname(contractPath), 'ledger.jsonl') : null);
  const statePaths = defaultStatePaths(contractPath || '.specflow/runs/run/run-contract.yaml', options);
  const present = Boolean(durable && durable.current_stage_or_rail && durable.next_gate);
  return {
    durable_position_present: present,
    source: 'durable_state', // authoritative — not model memory
    loop: durable ? durable.loop : UNKNOWN,
    current_stage_or_rail: present ? durable.current_stage_or_rail : 'missing',
    next_gate: present ? durable.next_gate : 'missing',
    terminal_status: durable ? (durable.terminal_status || UNKNOWN) : 'missing',
    state_digest: readStateDigest(statePaths.statePath, statePaths.lessonDir),
    recent_ledger: ledgerPath ? readLedgerTail(ledgerPath, Number(options.limit || 5)) : [],
  };
}

function assertSafeReentry(options = {}) {
  const briefing = reentryBriefing(options);
  if (!briefing.durable_position_present) {
    return { safe: false, reason: 'no durable run position; cannot safely re-enter from memory', briefing };
  }
  return { safe: true, reason: null, briefing };
}

function reconcileAssumedStage(options = {}) {
  const briefing = reentryBriefing(options);
  const assumed = options.assumeStage || options.assumed_stage || null;
  const durableStage = briefing.durable_position_present ? briefing.current_stage_or_rail : null;
  const conflict = Boolean(assumed && durableStage && assumed !== durableStage);
  return {
    stage: durableStage || assumed,
    assumed_stage: assumed,
    durable_stage: durableStage,
    conflict,
    durable_wins: conflict,
  };
}

function gitOutput(args, cwd = '.') {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(' ')} failed`);
  return (result.stdout || '').trim();
}

// --- WORKTREE-ISOLATION-01 (#86): isolated, ledgered delegated execution -------
// Delegated maker/verifier work runs in an isolated worktree with branch/base/
// path/cleanup recorded in the ledger. A path resolving to the main working tree
// is refused (no silent collision); auto-merge/auto-push stay false.

function prepareWorktree(options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const baseRef = options.baseRef || 'HEAD';
  const branch = options.branch || `specflow/${options.slug || 'delegate'}`;
  const worktreePath = options.worktreePath || join(repoRoot, '.specflow', 'worktrees', slugify(branch));

  if (resolve(worktreePath) === resolve(repoRoot)) {
    throw new Error('worktree path collides with the main working tree; delegated work must be isolated');
  }

  const create = options.create === true;
  let action = 'referenced';
  if (create && !existsSync(worktreePath)) {
    mkdirSync(dirname(worktreePath), { recursive: true });
    gitOutput(['worktree', 'add', '-B', branch, worktreePath, baseRef], repoRoot);
    action = 'created';
  }
  const baseCommit = gitOutput(['rev-parse', baseRef], repoRoot);
  const record = {
    action,
    worktree_path: worktreePath,
    branch,
    base_ref: baseRef,
    base_commit: baseCommit,
    read_only: options.readOnly === true,
    cleanup_required: create,
    cleanup_status: 'pending',
    auto_merge: false,
    auto_push: false,
  };
  if (options.ledger) appendLedger(options.ledger, { stage: 'delegation', event: 'worktree_prepared', ...record });
  return record;
}

function releaseWorktree(options = {}) {
  const repoRoot = options.repoRoot || process.cwd();
  const worktreePath = options.worktreePath;
  if (!worktreePath) throw new Error('releaseWorktree requires worktreePath');
  let cleanupStatus = 'kept';
  if (options.remove === true && existsSync(worktreePath)) {
    gitOutput(['worktree', 'remove', '--force', worktreePath], repoRoot);
    cleanupStatus = 'removed';
  }
  const record = {
    stage: 'delegation',
    event: 'worktree_released',
    worktree_path: worktreePath,
    branch: options.branch || null,
    cleanup_status: cleanupStatus,
    auto_merge: false,
    auto_push: false,
  };
  if (options.ledger) appendLedger(options.ledger, record);
  return record;
}

function scaffoldRoutineManifest(options = {}) {
  const slug = options.slug || 'specflow-routine';
  const kind = options.kind || 'cron';
  const interval = options.interval || 'daily';
  const loop = options.loop || 'spec-build';
  const command = options.command || `npx @colmbyrne/specflow run ${loop} --slug ${slug} --goal ${shellQuote(options.goal || `Run ${slug}`)} --input ${options.input || 'docs/idea.md'} --until-terminal`;
  const outPath = options.outPath || join('docs', 'routines', `${slug}.${kind}.yml`);
  const manifest = {
    routine: {
      slug,
      kind,
      trigger: options.trigger || interval,
      loop,
      loop_interval: options.loopInterval || interval,
      command,
      input: options.input || 'docs/idea.md',
      outputs: options.outputs || [`.specflow/runs/${slug}/run-contract.yaml`, `.specflow/runs/${slug}/ledger.jsonl`],
      budget: options.budget || { max_iterations: 8 },
      never_without_human: options.neverWithoutHuman || ['git push', 'open PR', 'merge', '--no-verify', 'override contract'],
      proposal_policy: 'project improvements must enter spec-build before implementation',
    },
  };
  ensureDir(outPath);
  writeFileSync(outPath, yaml.dump(manifest, { lineWidth: 120, noRefs: true }), 'utf8');
  return { outPath, manifest };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function runCommand(command, options = {}) {
  const result = spawnSync(command, {
    shell: true,
    encoding: 'utf8',
    timeout: options.timeoutSeconds ? options.timeoutSeconds * 1000 : undefined,
    maxBuffer: 10 * 1024 * 1024,
  });
  return {
    command,
    exit_code: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error ? result.error.message : null,
  };
}

function fileSha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function loadStageEvidence(path) {
  if (!path || !existsSync(path)) {
    return { ok: false, errors: [`stage evidence file not found: ${path || '(missing)'}`] };
  }
  let wrapper;
  try {
    wrapper = loadDataFile(path);
  } catch (error) {
    return { ok: false, errors: [`stage evidence is invalid: ${error.message}`] };
  }
  const evidence = wrapper && wrapper.stage_evidence ? wrapper.stage_evidence : wrapper;
  const errors = [];
  if (!evidence || evidence.schema_version !== 1) errors.push('stage_evidence.schema_version must be 1');
  if (!evidence || !evidence.stage) errors.push('stage_evidence.stage is required');
  if (!evidence || !Array.isArray(evidence.artifacts) || !evidence.artifacts.length) {
    errors.push('stage_evidence.artifacts must contain at least one hashed artifact');
  }
  if (!evidence || !Array.isArray(evidence.checks) || !evidence.checks.length) {
    errors.push('stage_evidence.checks must contain at least one verifier command');
  }
  return { ok: errors.length === 0, errors, evidence };
}

function forbiddenStageCheck(command, neverWithoutHuman = []) {
  const declared = containsForbiddenAction(command, neverWithoutHuman);
  if (declared) return declared;
  const patterns = [
    [/\bgit\s+push\b/i, 'git push'],
    [/\bgh\s+pr\s+create\b/i, 'open PR'],
    [/\bgh\s+pr\s+merge\b/i, 'merge'],
    [/--no-verify\b/i, '--no-verify'],
  ];
  const matched = patterns.find(([pattern]) => pattern.test(String(command || '')));
  return matched ? matched[1] : null;
}

function executeStageEvidence(contract, evidencePath, options = {}) {
  const loaded = loadStageEvidence(evidencePath);
  if (!loaded.ok) {
    return {
      status: 'invalid_stage_evidence',
      advance: false,
      entries: [{
        stage: contract.current_stage_or_rail,
        event: 'stage_evidence',
        result: 'fail',
        stop_reason: 'invalid_stage_evidence',
        evidence_path: evidencePath,
        errors: loaded.errors,
      }],
    };
  }
  const evidence = loaded.evidence;
  const errors = [];
  if (evidence.stage !== contract.current_stage_or_rail) {
    errors.push(`stage evidence targets ${evidence.stage}, but durable run is at ${contract.current_stage_or_rail}`);
  }
  for (const artifact of evidence.artifacts) {
    if (!artifact || !artifact.path || !artifact.sha256) {
      errors.push('every stage evidence artifact requires path and sha256');
      continue;
    }
    if (!existsSync(artifact.path)) {
      errors.push(`stage evidence artifact not found: ${artifact.path}`);
      continue;
    }
    if (fileSha256(artifact.path) !== artifact.sha256) {
      errors.push(`stage evidence artifact hash mismatch: ${artifact.path}`);
    }
  }
  for (const check of evidence.checks) {
    if (!check || !check.name || !check.command) {
      errors.push('every stage evidence check requires name and command');
      continue;
    }
    const forbidden = forbiddenStageCheck(check.command, contract.never_without_human || []);
    if (forbidden) errors.push(`stage evidence check requires human action "${forbidden}": ${check.name}`);
  }
  if (errors.length) {
    return {
      status: 'invalid_stage_evidence',
      advance: false,
      entries: [{
        stage: contract.current_stage_or_rail,
        event: 'stage_evidence',
        result: 'fail',
        stop_reason: 'invalid_stage_evidence',
        evidence_path: evidencePath,
        evidence_sha256: fileSha256(evidencePath),
        errors,
      }],
    };
  }

  const entries = [];
  for (const check of evidence.checks) {
    const result = runCommand(check.command, options);
    const pass = result.exit_code === 0;
    entries.push({
      stage: contract.current_stage_or_rail,
      verifier: check.name,
      command: check.command,
      result: pass ? 'pass' : 'fail',
      exit_code: result.exit_code,
      stdout: result.stdout,
      stderr: result.stderr,
      stop_reason: pass ? null : 'gate_failed',
      evidence_path: evidencePath,
      evidence_sha256: fileSha256(evidencePath),
      artifacts: evidence.artifacts,
    });
    if (!pass) return { status: 'gate_failed', entries, advance: false };
  }
  return { status: 'gate_passed', entries, advance: true };
}

function fileMtimeMs(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function isSimulationFresh({ simulationPath, inputPaths = [] }) {
  const simulationTime = fileMtimeMs(simulationPath);
  if (!simulationTime) return { ok: false, reason: 'simulation evidence missing' };
  const staleInput = inputPaths.find((p) => {
    const mtime = fileMtimeMs(p);
    return mtime && mtime > simulationTime;
  });
  if (staleInput) return { ok: false, reason: `simulation is older than ${staleInput}` };
  return { ok: true, reason: null };
}

function resolveLoopPath(loop, root, configured = LOOP_PATHS[loop]) {
  if (!configured || existsSync(resolve(root, configured))) return configured;
  // Only the historical default has known installation aliases. A missing
  // custom path must not silently select a different workflow.
  if (configured !== LOOP_PATHS[loop]) return configured;
  const installed = configured.replace(/^templates\//, '');
  if (existsSync(resolve(root, installed))) return installed;
  const packaged = resolve(__dirname, '..', configured);
  return existsSync(packaged) ? packaged : configured;
}

function loadLoopDefinition(contractOrLoop, options = {}) {
  const loop = typeof contractOrLoop === 'string' ? contractOrLoop : contractOrLoop.loop;
  const root = options.root || contractOrLoop.repository_root || process.cwd();
  const definitionPath = resolveLoopPath(loop, root, (typeof contractOrLoop === 'object' && contractOrLoop.path) || LOOP_PATHS[loop]);
  if (!definitionPath) return null;
  const absolute = resolve(root, definitionPath);
  if (!existsSync(absolute)) return null;
  return loadDataFile(absolute);
}

function loopSequenceFromDefinition(definition) {
  if (!definition || typeof definition !== 'object') return [];
  const collection = Array.isArray(definition.stages) ? definition.stages : definition.rails;
  if (!Array.isArray(collection)) return [];
  return collection.map((item) => item && item.id).filter(Boolean);
}

function fallbackLoopSequence(contract) {
  if (contract.loop === 'feature-build') {
    return ['1_ticket', '2_contract', '3_e2e', '4_oracle', '5_impl', '5_review', '6_provenance', '7_ci_handoff'];
  }
  if (contract.loop === 'spec-build') {
    return ['discover', 'draft', 'adversary', 'GATE_A', 'tickets', 'GATE_B', 'GATE_B5', 'handoff'];
  }
  return [];
}

function loopSequence(contract, options = {}) {
  if (contract.loop === 'gate-d') return ['GATE_D'];
  if (contract.loop === 'spec-build' && contract.tier === 'thin') return ['discover', 'draft', 'tickets', 'handoff'];
  if (contract.loop === 'spec-build' && contract.tier === 'contracted') return ['discover', 'draft', 'adversary', 'tickets', 'handoff'];
  const fromDefinition = loopSequenceFromDefinition(loadLoopDefinition(contract, options));
  return fromDefinition.length ? fromDefinition : fallbackLoopSequence(contract);
}

function nextStage(contract, options = {}) {
  const sequence = loopSequence(contract, options);
  const index = sequence.indexOf(contract.current_stage_or_rail);
  if (index === -1 || index === sequence.length - 1) return contract.current_stage_or_rail;
  return sequence[index + 1];
}

function defaultSpecDir(slug) {
  return join('docs', 'specs', slug);
}

// --- VERIFIER-CONTRACT-01 (epic #100): verification contract lifecycle -------
// Maker proposes a slice-local verification contract; an independent verifier
// accepts or rejects it BEFORE implementation. Acceptance is an explicit,
// complete contract artifact — never a provider exit code or maker summary.

const VERIFICATION_CONTRACT_FIELDS = [
  'journey_id',
  'maker_policy_id',
  'verifier_policy_id',
  'runtime_checks',
  'forbidden_evidence',
];

function verificationPaths(options = {}) {
  const base = options.runDir
    || (options.contract ? dirname(options.contract) : dirname(defaultRunPaths(options.slug || 'run', options).contractPath));
  return {
    baseDir: base,
    proposalPath: join(base, 'verification-proposal.md'),
    contractPath: join(base, 'verification-contract.json'),
    findingsPath: join(base, 'verifier-findings.jsonl'),
    runtimeEvidenceDir: join(base, 'runtime-evidence'),
    ledgerPath: options.ledger || join(base, 'ledger.jsonl'),
  };
}

function writeVerificationProposal(options = {}) {
  const paths = verificationPaths(options);
  const journeyId = options.journeyId || options.journey_id;
  if (!journeyId) throw new Error('writeVerificationProposal requires journeyId');
  const runtimeChecks = options.runtimeChecks || options.runtime_checks || [];
  const forbiddenEvidence = options.forbiddenEvidence || options.forbidden_evidence
    || ['maker self-review', 'provider exit code as gate pass'];
  const proposedAt = options.proposedAt || new Date().toISOString();
  const content = [
    `# Verification Proposal — ${journeyId}`,
    '',
    `- Proposed at: ${proposedAt}`,
    `- Maker policy: ${options.makerPolicyId || options.maker_policy_id || UNKNOWN}`,
    `- Verifier policy: ${options.verifierPolicyId || options.verifier_policy_id || UNKNOWN}`,
    '',
    '## Proposed runtime checks',
    runtimeChecks.length
      ? runtimeChecks.map((c) => `- [${c.type}] ${c.assertion || c.command || ''}${c.required ? ' (required)' : ''}`).join('\n')
      : '- (none proposed — verifier must reject if this slice needs runtime/value/negative-path evidence)',
    '',
    '## Forbidden evidence',
    forbiddenEvidence.map((f) => `- ${f}`).join('\n'),
    '',
    options.body ? `## Notes\n\n${options.body}\n` : '',
  ].join('\n');
  ensureDir(paths.proposalPath);
  writeFileSync(paths.proposalPath, content, 'utf8');
  appendLedger(paths.ledgerPath, {
    stage: 'verification',
    event: 'proposal_written',
    journey_id: journeyId,
    proposal_path: paths.proposalPath,
    verification_contract_path: null,
    verifier_decision: 'pending',
    mechanical_gate_state: 'not_run',
  });
  return { proposalPath: paths.proposalPath, ledgerPath: paths.ledgerPath };
}

function decideVerification(options = {}) {
  const paths = verificationPaths(options);
  const decision = options.decision;
  if (!['accept', 'reject'].includes(decision)) {
    throw new Error("decideVerification requires decision 'accept' or 'reject'");
  }
  if (!existsSync(paths.proposalPath)) {
    throw new Error('cannot decide verification before a proposal is written');
  }

  if (decision === 'reject') {
    const missingCheck = options.missingCheck || options.missing_check;
    if (!missingCheck) throw new Error('rejection must name the missing runtime/value/negative-path check');
    appendLedger(paths.ledgerPath, {
      stage: 'verification',
      event: 'verifier_decision',
      verifier_decision: 'rejected',
      proposal_path: paths.proposalPath,
      verification_contract_path: null,
      missing_check: missingCheck,
      blocks_implementation: true,
      mechanical_gate_state: 'blocked',
    });
    return { ok: true, decision: 'rejected', blocksImplementation: true, contractPath: null };
  }

  const vc = options.verificationContract || options.verification_contract || {};
  const missing = VERIFICATION_CONTRACT_FIELDS.filter((f) => {
    const v = vc[f];
    return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
  });
  if (missing.length) {
    throw new Error(`accepted verification contract missing field(s): ${missing.join(', ')}`);
  }
  if (vc.outcome_contract) {
    const validation = outcomeContract.validate(vc);
    if (!validation.ok) throw new Error(`invalid outcome contract: ${validation.errors.join('; ')}`);
  }
  const prior = readLedger(paths.ledgerPath).filter(e => e.event === 'verifier_decision' && e.verifier_decision === 'accepted').at(-1);
  outcomeContract.authorizeRevision(resolve(options.root || process.cwd()), prior?.outcome_sha256, vc, options.amendment);
  const acceptedAt = options.acceptedAt || vc.accepted_at || new Date().toISOString();
  const contract = { ...vc, accepted_at: acceptedAt };
  ensureDir(paths.contractPath);
  writeFileSync(paths.contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  appendLedger(paths.ledgerPath, {
    stage: 'verification',
    event: 'verifier_decision',
    verifier_decision: 'accepted',
    proposal_path: paths.proposalPath,
    verification_contract_path: paths.contractPath,
    journey_id: contract.journey_id,
    contract_sha256: outcomeContract.contractHash(contract),
    outcome_sha256: outcomeContract.outcomeHash(contract),
    mechanical_gate_state: 'pending',
  });
  return { ok: true, decision: 'accepted', contractPath: paths.contractPath, contract };
}

function requireAcceptedVerificationContract(options = {}) {
  const paths = verificationPaths(options);
  if (!existsSync(paths.contractPath)) {
    return { accepted: false, contractPath: paths.contractPath, reason: 'no accepted verification contract; maker implementation is blocked' };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(paths.contractPath, 'utf8'));
  } catch {
    return { accepted: false, contractPath: paths.contractPath, reason: 'verification contract is not valid JSON' };
  }
  if (!data.accepted_at) {
    return { accepted: false, contractPath: paths.contractPath, reason: 'verification contract missing accepted_at' };
  }
  const missing = VERIFICATION_CONTRACT_FIELDS.filter((f) => data[f] === undefined || data[f] === null);
  if (missing.length) {
    return { accepted: false, contractPath: paths.contractPath, reason: `verification contract missing: ${missing.join(', ')}` };
  }
  const decision = readLedger(paths.ledgerPath).filter(e => e.event === 'verifier_decision').at(-1);
  if (decision && decision.verifier_decision !== 'accepted') return { accepted: false, contractPath: paths.contractPath, reason: 'latest verifier decision rejected the contract' };
  if (decision?.contract_sha256 && decision.contract_sha256 !== outcomeContract.contractHash(data)) return { accepted: false, contractPath: paths.contractPath, reason: 'accepted contract binding changed; a fresh authorised decision is required' };
  if (data.outcome_contract) {
    const valid = outcomeContract.validate(data);
    if (!decision?.contract_sha256 || !valid.ok) return { accepted: false, contractPath: paths.contractPath, reason: 'outcome binding migration_required or invalid contract' };
  }
  return { accepted: true, contractPath: paths.contractPath, contract: data, reason: null };
}

// --- VERIFIER-POLICY-01 (epic #100): verifier policy isolation ---------------
// The verifier policy is distinct from the maker policy (separate id and
// output/transcript paths) and is fed artifact + spec + accepted verification
// contract + rubric. The maker reasoning transcript is excluded by default;
// including it requires a human-recorded ledger exception.

function resolveVerifierPolicy(rawMaker, context = {}) {
  const maker = normalizeAdapterPolicy(rawMaker, context);
  if (!maker.verifier_policy) {
    throw new Error('maker adapter_policy does not declare a verifier_policy');
  }
  const verifier = normalizeAdapterPolicy(maker.verifier_policy, context);
  const errors = [];
  if (verifier.id === maker.id) errors.push('verifier_policy.id must differ from maker policy id');
  if (verifier.transcript_path === maker.transcript_path) errors.push('verifier transcript_path must differ from maker transcript_path');
  if (verifier.output_path === maker.output_path) errors.push('verifier output_path must differ from maker output_path');
  if (errors.length) throw new Error(`verifier policy not isolated: ${errors.join('; ')}`);
  return { maker, verifier: { ...verifier, role: verifier.role || 'verifier' } };
}

function assembleVerifierInput(options = {}) {
  const required = ['artifactPath', 'specPath', 'verificationContractPath', 'rubric'];
  const missing = required.filter((k) => !options[k]);
  if (missing.length) {
    throw new Error(`verifier input missing required field(s): ${missing.join(', ')}`);
  }
  const input = {
    artifact_path: options.artifactPath,
    spec_path: options.specPath,
    verification_contract_path: options.verificationContractPath,
    rubric: options.rubric,
    includes_maker_trace: false,
    maker_transcript_path: null,
  };
  if (options.allowMakerTrace) {
    const exception = options.humanException || options.human_exception || {};
    const approvedBy = exception.approved_by || exception.approvedBy;
    const reason = exception.reason;
    if (!approvedBy || !reason) {
      throw new Error('including the maker transcript requires a human exception with approved_by and reason');
    }
    input.includes_maker_trace = true;
    input.maker_transcript_path = options.makerTranscriptPath || null;
    input.maker_trace_exception = { approved_by: approvedBy, reason };
    if (options.ledger) {
      appendLedger(options.ledger, {
        stage: 'verification',
        event: 'verifier_maker_trace_exception',
        approved_by: approvedBy,
        reason,
        maker_transcript_path: input.maker_transcript_path,
      });
    }
  }
  return input;
}

// --- VERIFIER-RUNTIME-01 (epic #100): adversarial runtime evidence -----------
// Verification contracts declare runtime checks; the verifier executes them and
// writes findings. Missing executable surface yields a BLOCKED finding, never
// fabricated evidence. The verdict is evidence only — the gate still decides.

const RUNTIME_CHECK_TYPES = ['playwright', 'api', 'db-reread', 'console', 'network', 'screenshot', 'custom-script'];
const RUNTIME_REREAD_TYPES = ['api', 'db-reread', 'custom-script'];

function runtimeCheckIdentity(check, index) {
  return {
    check_id: check.id || `runtime-check-${index + 1}`,
    check_sha256: createHash('sha256').update(JSON.stringify(canonicalizeSemanticValue(check))).digest('hex'),
  };
}

function validateRuntimeChecks(checks, options = {}) {
  const list = Array.isArray(checks) ? checks : [];
  const errors = [];
  if (!Array.isArray(checks)) errors.push('runtime checks must be an array');
  const identities = new Set();
  for (const [index, c] of list.entries()) {
    if (!c || !RUNTIME_CHECK_TYPES.includes(c.type)) errors.push(`unsupported runtime check type: ${c && c.type}`);
    if (!c) continue;
    if (c.required !== undefined && typeof c.required !== 'boolean') errors.push('runtime check required must be a boolean');
    if (c.id !== undefined && (typeof c.id !== 'string' || !c.id.trim())) errors.push('runtime check id must be a non-empty string');
    const { check_id } = runtimeCheckIdentity(c, index);
    if (identities.has(check_id)) errors.push(`duplicate runtime check id: ${check_id}`);
    identities.add(check_id);
  }
  if (options.uiOrWorkflow && !list.some((c) => c && c.required === true)) {
    errors.push('UI/workflow slice requires at least one required runtime check');
  }
  if (options.valueBearing && !list.some((c) => c && c.required === true && RUNTIME_REREAD_TYPES.includes(c.type))) {
    errors.push('value-bearing slice requires an api/db-reread/custom-script reread; screenshot-only evidence is insufficient');
  }
  return { ok: errors.length === 0, errors };
}

function defaultRuntimeRunner(check, options) {
  return testExecution.execute(check, options);
}

function runRuntimeChecks(options = {}) {
  const paths = verificationPaths(options);
  const checks = Array.isArray(options.checks) ? options.checks : [];
  const makerClaim = options.makerClaim || UNKNOWN;
  const runner = options.runner || defaultRuntimeRunner;
  const findings = [];
  for (const [index, check] of checks.entries()) {
    const identity = runtimeCheckIdentity(check, index);
    let outcome;
    try {
      // A runner may inspect a check, but cannot change the accepted inventory.
      outcome = runner(JSON.parse(JSON.stringify(check)), { ...options, runDir: paths.baseDir }) || {};
    } catch (error) {
      outcome = { executable: false, reason: `runtime runner threw: ${error.message}` };
    }
    const owning = Boolean(options.verificationContract && testExecution.owns(outcome, check, options.verificationContract, options));
    const suppliedState = !options.verificationContract && Boolean(options.runner);
    const admissible = owning || suppliedState;
    let finding;
    if (!admissible || outcome.executable !== true || !['pass', 'fail', 'blocked', 'skipped'].includes(outcome.result)
      || (check.required && outcome.result === 'skipped')) {
      finding = {
        severity: 'blocked',
        check_type: check.type,
        required: Boolean(check.required),
        assertion: check.assertion || null,
        maker_claim: makerClaim,
        verifier_result: 'blocked',
        result: 'blocked',
        gate_result: 'pending',
        evidence_path: null,
        reason: outcome.reason || (!admissible ? 'owning native execution receipt required; a submitted pass or exit code is not verification' : outcome.executable !== true
          ? `missing executable surface for ${check.type} check`
          : `invalid runtime result: ${String(outcome.result)}`),
      };
    } else {
      const failed = outcome.result === 'fail';
      finding = {
        severity: outcome.result === 'blocked' ? 'blocked' : failed ? (check.required ? 'critical' : 'warn') : 'info',
        check_type: check.type,
        required: Boolean(check.required),
        assertion: check.assertion || null,
        maker_claim: makerClaim,
        verifier_result: outcome.result,
        result: outcome.result,
        gate_result: 'pending', // evidence only — the mechanical gate still decides
        evidence_path: owning ? outcome.evidence_path : outcome.evidence_path || check.evidence_path || null,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      };
    }
    Object.assign(finding, identity, { evidence_kind: owning ? `native-${check.execution.adapter}` : suppliedState ? 'supplied_state' : 'unverified' });
    if (owning) {
      finding.execution = outcome;
      owningRuntimeFindings.set(finding, outcome);
    }
    findings.push(finding);
  }
  // A later check may invalidate an earlier check's input. Evaluate one current
  // coherent attempt before writing final findings, not a union of old passes.
  for (const finding of findings) {
    const check = checks.find((c, i) => runtimeCheckIdentity(c, i).check_id === finding.check_id);
    if (options.verificationContract && finding.execution && !testExecution.owns(owningRuntimeFindings.get(finding), check, options.verificationContract, options)) {
      Object.assign(finding, { severity: 'blocked', verifier_result: 'blocked', result: 'blocked', reason: `stale owning receipt: ${finding.check_id}; rerun the accepted check with current inputs` });
    }
    appendLedger(paths.findingsPath, finding);
  }
  return {
    findings,
    findingsPath: paths.findingsPath,
    summary: {
      total: findings.length,
      pass: findings.filter((f) => f.verifier_result === 'pass').length,
      fail: findings.filter((f) => f.verifier_result === 'fail').length,
      blocked: findings.filter((f) => f.verifier_result === 'blocked').length,
      skipped: findings.filter((f) => f.verifier_result === 'skipped').length,
    },
  };
}

// --- Fable subordinate controls (thin, subordinate to the mechanical gate) ----

// MODEL-ROUTING-HONESTY-01 (#83): a silent downgrade is a failed contract.
function assertModelHonesty(info = {}) {
  const requested = info.requested_model || info.model || null;
  const effective = info.effective_model || null;
  const fallback = info.fallback_model || null;
  const reason = info.fallback_refusal_reason || info.reason || null;
  const known = Boolean(effective && effective !== UNKNOWN);
  const downgrade = Boolean(known && ((requested && effective !== requested) || (fallback && effective === fallback)));
  if (downgrade && !reason) {
    return {
      ok: false, downgrade: true, requested_model: requested, effective_model: effective, reason: null,
      violation: 'silent model downgrade: effective model differs from requested with no recorded reason',
    };
  }
  return { ok: true, downgrade, requested_model: requested, effective_model: effective, reason };
}

function recordModelHonesty(ledgerPath, info = {}) {
  const result = assertModelHonesty(info);
  appendLedger(ledgerPath, {
    stage: 'routing', event: 'model_honesty',
    requested_model: result.requested_model, effective_model: result.effective_model,
    downgrade: result.downgrade, reason: result.reason || null,
    result: result.ok ? 'ok' : 'failed_contract',
  });
  return result;
}

// COST-ACCOUNTING-01 (#89): cost per accepted change; missing usage is unknown.
function costAccounting(entries = []) {
  const rows = [];
  let total = 0;
  let unknownUsage = 0;
  let acceptedGates = 0;
  for (const e of entries) {
    if (e.result === 'pass') acceptedGates += 1;
    const isWork = e.event !== 'model_confirmation'
      && (Boolean(e.provider) || e.event === 'adapter' || typeof e.estimated_cost === 'number');
    if (!isWork) continue;
    const model = e.effective_model || e.requested_model || UNKNOWN;
    if (typeof e.estimated_cost === 'number') {
      total += e.estimated_cost;
      rows.push({ stage: e.stage || null, model, cost: e.estimated_cost });
    } else {
      unknownUsage += 1;
      rows.push({ stage: e.stage || null, model, cost: 'unknown' }); // never fabricated as zero
    }
  }
  return {
    total_cost: total,
    per_gate: rows,
    accepted_gates: acceptedGates,
    unknown_usage: unknownUsage,
    cost_per_accepted_change: acceptedGates > 0 ? total / acceptedGates : null,
  };
}

// VISION-EVIDENCE-01 (#88): a vision finding is evidence, never a gate pass.
function visionFinding(info = {}) {
  return {
    stage: 'vision', event: 'vision_finding',
    goal: info.goal || UNKNOWN,
    screenshot: info.screenshot || null,
    model: info.model || info.provider || UNKNOWN,
    verdict: info.verdict || UNKNOWN,
    gaps: Array.isArray(info.gaps) ? info.gaps : (info.gaps ? [info.gaps] : []),
    gate_result: 'pending', // evidence only — the mechanical gate still decides
  };
}

function recordVisionFinding(ledgerPath, info = {}) {
  const finding = visionFinding(info);
  appendLedger(ledgerPath, finding);
  return finding;
}

function assertVisionNotGate(finding = {}) {
  if (finding.gate_result && finding.gate_result !== 'pending') {
    throw new Error('vision finding must not carry a gate result; it is evidence only');
  }
  return { gate_pass: false, reason: 'vision verdict is evidence, not a gate pass' };
}

// ROUTINE-SAFETY-01 (#87): reject manifests that bypass specflow run or human gates.
const ROUTINE_HUMAN_GATED = ['git push', 'open pr', 'gh pr create', 'gh pr merge', ' merge ', '--no-verify', 'override contract'];
function validateRoutineManifest(manifest = {}) {
  const r = manifest.routine || manifest;
  const errors = [];
  const command = String(r.command || '');
  if (!/specflow\s+run\b/.test(command)) errors.push('routine command must call `specflow run`');
  const lower = ` ${command.toLowerCase()} `;
  for (const act of ROUTINE_HUMAN_GATED) {
    if (lower.includes(act)) errors.push(`routine command contains an auto human-gated action: ${act.trim()}`);
  }
  const label = `${r.slug || ''} ${r.loop || ''} ${r.kind || ''} ${r.trigger || ''}`;
  const isPortfolio = /portfolio|improve|proposal/i.test(label);
  if (isPortfolio && !r.proposal_policy) {
    errors.push('portfolio-improvement routine must declare a proposal_policy (enter spec-build before implementation)');
  }
  return { ok: errors.length === 0, errors };
}

// --- VERIFIER-RAIL-01 (issue #102): enforced runtime verifier stage ----------
// Makes the verifier unavoidable for slices that need it — strict default with a
// human-only escape hatch. Done is decided by the gate using verifier evidence:
// maker_claim=complete with a required finding blocked/failed => gate blocks.

const VERIFIER_REQUIRED_WHEN_DEFAULT = ['ui', 'workflow', 'api_behavior', 'integration', 'data_mutation', 'auth', 'billing', 'runtime_required'];
const VERIFIER_VALUE_BEARING_TAGS = ['api_behavior', 'data_mutation', 'billing'];

function verifierRequiredForSlice(sliceTags = [], options = {}) {
  const mode = options.mode || 'auto';
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  const requiredWhen = options.requiredWhen || VERIFIER_REQUIRED_WHEN_DEFAULT;
  const tags = Array.isArray(sliceTags) ? sliceTags : [];
  return tags.some((t) => requiredWhen.includes(t));
}

function verifierReceiptsCurrent(findings, checks, options) {
  return (checks || []).filter(c => c.required).every(check => {
    const finding = findings.find(f => f.check_id === check.id);
    const receipt = finding && owningRuntimeFindings.get(finding);
    return finding && receipt?.result === finding.verifier_result && testExecution.owns(receipt, check, options.verificationContract, options);
  });
}

function verifierGateDecision(findings = [], checks, options = {}) {
  if (!Array.isArray(findings) || findings.some((f) => !f || typeof f !== 'object'
    || (f.required !== undefined && typeof f.required !== 'boolean'))) return 'blocked';
  const required = findings.filter((f) => f.required === true);
  if (!required.length) return 'blocked'; // required runtime evidence missing
  if (checks !== undefined) {
    if (!validateRuntimeChecks(checks, { uiOrWorkflow: true }).ok) return 'blocked';
    const expected = checks.map((c, index) => ({ ...runtimeCheckIdentity(c, index), required: c.required === true }))
      .filter((c) => c.required);
    if (required.length !== expected.length) return 'blocked';
    for (const check of expected) {
      const matches = findings.filter((f) => f.check_id === check.check_id);
      if (matches.length !== 1 || matches[0].required !== true || matches[0].check_sha256 !== check.check_sha256) return 'blocked';
    }
  }
  if (options.requireOwning) {
    if (!verifierReceiptsCurrent(required, checks, options)) return 'blocked';
  }
  if (required.some((f) => !['pass', 'fail'].includes(f.verifier_result))) return 'blocked';
  if (required.some((f) => f.verifier_result === 'fail')) return 'fail';
  return 'pass';
}

function runVerifierStage(options = {}) {
  const paths = verificationPaths(options);
  const sliceTags = Array.isArray(options.sliceTags) ? options.sliceTags : [];
  const accepted = requireAcceptedVerificationContract(options);
  const candidate = accepted.contract || (() => { try { return JSON.parse(readFileSync(paths.contractPath, 'utf8')); } catch { return null; } })();
  const hasRequiredOutcome = Boolean(candidate?.outcome_contract && (!outcomeContract.validate(candidate).ok || candidate.outcome_contract.obligations.some(o => o.required)));
  const required = hasRequiredOutcome || verifierRequiredForSlice(sliceTags, { mode: options.requiredMode, requiredWhen: options.requiredWhen });
  const makerClaim = options.makerClaim || UNKNOWN;

  // Human-only escape hatch — never silent.
  if (options.humanSkip) {
    const approvedBy = options.humanSkip.approved_by || options.humanSkip.approvedBy;
    const reason = options.humanSkip.reason;
    if (!approvedBy || !reason) throw new Error('verifier skip requires a human exception with approved_by and reason');
    const parentOutcome = candidate?.outcome_contract ? outcomeContract.readiness(candidate, { state: 'waived' }) : null;
    appendLedger(paths.ledgerPath, {
      stage: 'verifier_stage', event: 'verifier_skip_override', required, slice_tags: sliceTags, approved_by: approvedBy, reason,
      ...(parentOutcome ? { parent_outcome: parentOutcome, contract_sha256: outcomeContract.contractHash(candidate) } : {}),
    });
    return { status: 'skipped_human_override', required, gate: 'skipped', ...(parentOutcome ? { parent_outcome: parentOutcome } : {}) };
  }

  if (!required) return { status: 'not_required', required: false, gate: 'not_applicable' };

  if (makerClaim && makerClaim !== UNKNOWN) {
    appendLedger(paths.ledgerPath, { stage: 'verifier_stage', event: 'maker_claim', claim: makerClaim });
  }

  const record = (gate, extra = {}) => appendLedger(paths.ledgerPath, {
    stage: 'verifier_stage', event: 'verifier_stage', slice_tags: sliceTags,
    maker_claim: makerClaim, verifier_result: gate, gate_result: gate === 'pass' ? 'pass' : 'blocked', ...extra,
  });

  const contractGate = requireAcceptedVerificationContract(options);
  if (!contractGate.accepted) {
    record('blocked', { reason: contractGate.reason });
    return { status: 'blocked', required, gate: 'blocked', reason: contractGate.reason, parent_outcome: outcomeContract.readiness(candidate, { state: 'missing' }) };
  }

  if (contractGate.contract.outcome_contract) {
    const bound = outcomeContract.bind(contractGate.contract, options);
    if (bound.status !== 'bound') {
      const parent = outcomeContract.readiness(contractGate.contract, { state: bound.status === 'unsupported' ? 'unsupported' : 'missing' });
      record('blocked', { reason: bound.errors.join('; '), parent_outcome: parent });
      return { status: 'blocked', required, gate: 'blocked', reason: bound.errors.join('; '), parent_outcome: parent, binding_status: bound.status };
    }
  }
  const acceptedChecks = contractGate.contract.runtime_checks;
  if (options.checks !== undefined
    && JSON.stringify(canonicalizeSemanticValue(options.checks)) !== JSON.stringify(canonicalizeSemanticValue(acceptedChecks))) {
    const reason = 'runtime checks differ from the accepted verification contract; accept a revised contract before changing checks';
    record('blocked', { reason });
    return { status: 'blocked', required, gate: 'blocked', reason };
  }
  const checks = contractGate.contract.outcome_contract
    ? acceptedChecks.filter(c => c.configuration_ids.includes(options.configurationId)) : acceptedChecks;
  const applicable = contractGate.contract.outcome_contract?.obligations.filter(o => o.configuration_ids.includes(options.configurationId));
  const valueBearing = options.valueBearing === true || sliceTags.some((t) => VERIFIER_VALUE_BEARING_TAGS.includes(t))
    || applicable?.some(o => o.required && o.value_bearing);
  const comparisonGap = valueBearing && !applicable?.some(o => o.required && o.value_bearing && o.oracle.comparisons?.length);
  const validation = validateRuntimeChecks(checks, { uiOrWorkflow: true, valueBearing });
  if (!validation.ok) {
    record('blocked', { reason: validation.errors.join('; ') });
    return { status: 'blocked', required, gate: 'blocked', errors: validation.errors };
  }

  const executionToken = Object.freeze({});
  const { findings, summary } = runRuntimeChecks({
    ...options, runDir: options.runDir, contract: options.contract, ledger: options.ledger, checks, makerClaim, runner: options.runner, verificationContract: contractGate.contract, executionToken,
  });
  const latest = requireAcceptedVerificationContract(options);
  const unchangedAcceptance = latest.accepted && outcomeContract.hashValue(latest.contract) === outcomeContract.hashValue(contractGate.contract);
  const nativeGate = unchangedAcceptance ? verifierGateDecision(findings, checks, { ...options, requireOwning: true, verificationContract: contractGate.contract, executionToken }) : 'blocked';
  const gate = comparisonGap && nativeGate === 'pass' ? 'blocked' : nativeGate;
  const checkResults = Object.fromEntries(findings.map(f => [f.check_id, !unchangedAcceptance ? 'stale' : f.verifier_result === 'pass' ? 'passed' : f.verifier_result === 'fail' ? 'failed' : /stale/.test(f.reason || '') ? 'stale' : /unsupported/.test(f.reason || '') ? 'unsupported' : 'missing']));
  const seamResults = require('./data-seams.cjs').project(contractGate.contract, checkResults, findings, undefined, options.configurationId);
  const proofClaims = Object.fromEntries(['behaviour', 'correctness', 'provenance', 'consistency'].map(kind => {
    const states = checks.filter(c => c.required && (c.execution?.claim_kind || 'behaviour') === kind).map(c => checkResults[c.id] || 'missing');
    return [kind, ['failed', 'stale', 'unsupported', 'waived', 'missing'].find(s => states.includes(s)) || (states.length ? 'passed' : 'missing')];
  }));
  const parent = outcomeContract.readiness(contractGate.contract, { checkStates: checkResults, configurationId: options.configurationId });
  const bound = contractGate.contract.outcome_contract ? outcomeContract.bind(contractGate.contract, options) : null;
  const reason = unchangedAcceptance ? findings.find(f => f.reason)?.reason
    || (comparisonGap ? 'value-bearing outcome needs an accepted independent oracle comparison matrix; migrate the verification contract before qualification'
      : gate === 'blocked' ? 'required owning evidence missing or became stale; rerun accepted checks' : null)
    : 'latest verification acceptance changed or was rejected during execution';
  record(gate, {
    contract_sha256: outcomeContract.contractHash(contractGate.contract), check_results: checkResults, proof_claims: proofClaims, data_seams: seamResults, parent_outcome: parent,
    ...(bound?.binding ? { outcome_binding: bound.binding } : {}), reason,
    findings_count: findings.length,
    divergence: makerClaim === 'complete' && gate !== 'pass' ? 'maker_claimed_complete_but_gate_blocked' : null,
  });
  const nextCommand = ['specflow', 'run', 'verify', '--run-dir', paths.baseDir, ...(options.configurationId ? ['--configuration-id', options.configurationId] : []), ...(options.environment ? ['--environment', options.environment] : [])].map(shellQuote).join(' ');
  const result = { status: gate === 'pass' ? 'passed' : 'blocked', required, gate, findings, summary, proof_claims: proofClaims, data_seams: seamResults, reason, next_command: nextCommand, parent_outcome: parent, ...(bound ? { binding_status: bound.status } : {}) };
  owningVerifierStages.set(result, { contract: contractGate.contract, checks, executionToken, findings: [...findings], findingsHash: outcomeContract.hashValue(findings), options: { root: options.root, runDir: options.runDir, contract: options.contract, ledger: options.ledger, configurationId: options.configurationId, environment: options.environment } });
  return result;
}

// Only genuine stage handles from this invocation qualify; saved JSON cannot.
function revalidateVerifierStage(result) {
  const scope = owningVerifierStages.get(result);
  if (!scope) return { status: 'missing', gate: 'blocked', reason: 'current owning verifier stage required' };
  const latest = requireAcceptedVerificationContract(scope.options);
  if (!latest.accepted || outcomeContract.hashValue(latest.contract) !== outcomeContract.hashValue(scope.contract)) return { status: 'stale', gate: 'blocked', reason: 'latest verifier acceptance changed' };
  const options = { ...scope.options, requireOwning: true, verificationContract: scope.contract, executionToken: scope.executionToken };
  if (outcomeContract.hashValue(scope.findings) !== scope.findingsHash || !verifierReceiptsCurrent(scope.findings, scope.checks, options)) return { status: 'stale', gate: 'blocked', reason: 'owning native receipt, artifact or binding became stale' };
  const gate = verifierGateDecision(scope.findings, scope.checks, options);
  return { status: 'current', gate, reason: gate === 'blocked' ? result.reason : null };
}

// --- VERIFIER-TRACE-01 (epic #100): maker/verifier/gate divergence surface ----
// A pure read over the run ledger (+ verifier-findings). Groups maker claim,
// verifier finding, mechanical gate result, and disposition; flags divergence.
// Never sends transcript content to a provider; missing fields stay "missing".

function verifierTrace(options = {}) {
  const paths = verificationPaths(options);
  const entries = readLedger(paths.ledgerPath);
  const findings = existsSync(paths.findingsPath) ? readLedger(paths.findingsPath) : [];
  const last = (pred) => entries.filter(pred).slice(-1)[0] || null;

  const makerEntry = last((e) => e.event === 'maker_claim') || last((e) => e.stop_reason === 'gate_rerun_required');
  const maker = makerEntry
    ? {
      claim: makerEntry.claim || (makerEntry.stop_reason === 'gate_rerun_required' ? 'produced_output' : UNKNOWN),
      claimed_done: Boolean(['done', 'complete'].includes(makerEntry.claim) || makerEntry.claimed_done),
      output_path: makerEntry.output_path || UNKNOWN,
      transcript_path: makerEntry.transcript_path || UNKNOWN,
    }
    : { claim: 'missing', claimed_done: false, output_path: UNKNOWN, transcript_path: UNKNOWN };

  const decisionEntry = last((e) => e.event === 'verifier_decision');
  const failingFinding = findings.find((f) => f.result === 'fail' || f.severity === 'critical');
  const verifier = (decisionEntry || findings.length)
    ? {
      decision: decisionEntry ? decisionEntry.verifier_decision : (failingFinding ? 'fail' : 'reported'),
      missing_check: decisionEntry ? (decisionEntry.missing_check || null) : null,
      finding_paths: findings.map((f) => f.evidence_path).filter(Boolean),
      findings_count: findings.length,
      verification_contract_path: decisionEntry ? (decisionEntry.verification_contract_path || null) : null,
    }
    : { decision: 'missing', missing_check: null, finding_paths: [], findings_count: 0, verification_contract_path: null };

  const gateEntry = last((e) => ['pass', 'fail'].includes(e.result));
  const stateEntry = last((e) => e.mechanical_gate_state);
  const mechanicalGate = {
    result: gateEntry ? gateEntry.result : 'not_run',
    state: stateEntry ? stateEntry.mechanical_gate_state : UNKNOWN,
  };

  const contractGate = requireAcceptedVerificationContract(options);
  const verifierFailed = verifier.decision === 'rejected' || Boolean(failingFinding);

  const divergence = [];
  if (maker.claimed_done && verifierFailed) divergence.push('maker_claimed_done_but_verifier_failed');
  if (verifier.decision === 'accepted' && mechanicalGate.result === 'fail') divergence.push('verifier_passed_but_gate_failed');
  const referenced = [
    ...entries.map((e) => e.proposal_path),
    ...entries.map((e) => e.verification_contract_path),
    ...verifier.finding_paths,
  ].filter(Boolean);
  const missingEvidence = [...new Set(referenced)].filter((p) => !existsSync(p));
  if (missingEvidence.length) divergence.push('missing_evidence');
  if (entries.some((e) => e.stop_reason === 'blocked_human_required' || e.forbidden_action_detected)) {
    divergence.push('human_gated_action_attempted');
  }

  let disposition = 'pending';
  if (verifier.decision === 'rejected' || mechanicalGate.state === 'blocked') disposition = 'blocked';
  else if (mechanicalGate.result === 'fail') disposition = 'gate_failed';
  else if (mechanicalGate.result === 'pass' && contractGate.accepted) disposition = 'passed';

  let retained; try { retained = JSON.parse(readFileSync(paths.contractPath, 'utf8')); } catch { retained = null; }
  let parentOutcome = outcomeContract.readiness(contractGate.contract || retained);
  let proofClaims = Object.fromEntries(['behaviour', 'correctness', 'provenance', 'consistency'].map(kind => [kind, 'missing']));
  let seamResults = require('./data-seams.cjs').project(contractGate.contract || retained);
  if (!contractGate.accepted && retained?.outcome_contract) parentOutcome = { ...parentOutcome, status: 'blocked', reason: contractGate.reason };
  if (contractGate.accepted && contractGate.contract.outcome_contract) {
    const previous = last(e => e.event === 'verifier_stage' && e.outcome_binding)?.outcome_binding;
    const current = outcomeContract.bind(contractGate.contract, {
      root: options.root || process.cwd(),
      configurationId: options.configurationId || previous?.configuration_id,
      environment: options.environment || previous?.environment,
    });
    const fresh = current.status === 'bound'
      ? outcomeContract.freshness(previous, current.binding)
      : { status: current.status === 'unsupported' ? 'unsupported' : 'stale', reason: current.errors.join('; ') };
    parentOutcome.binding_status = fresh.status;
    parentOutcome.reason = fresh.reason || null;
    if (['stale', 'unsupported'].includes(fresh.status)) proofClaims = Object.fromEntries(Object.keys(proofClaims).map(kind => [kind, fresh.status]));
    if (['stale', 'unsupported'].includes(fresh.status)) seamResults = require('./data-seams.cjs').project(contractGate.contract, {}, [], fresh.status);
    if (['stale', 'unsupported'].includes(fresh.status)) parentOutcome.obligations = outcomeContract.projectObligations(contractGate.contract, { state: fresh.status });
    const latestStage = last(e => e.stage === 'verifier_stage' && ['verifier_stage', 'verifier_skip_override'].includes(e.event));
    if (latestStage?.check_results && fresh.status === 'current' && latestStage.contract_sha256 === outcomeContract.contractHash(contractGate.contract)) {
      parentOutcome = { ...parentOutcome, ...outcomeContract.readiness(contractGate.contract, { checkStates: latestStage.check_results, configurationId: previous?.configuration_id }) };
      proofClaims = latestStage.proof_claims || proofClaims;
      seamResults = latestStage.data_seams || seamResults;
    }
    if (latestStage?.event === 'verifier_skip_override' && latestStage.contract_sha256 === outcomeContract.contractHash(contractGate.contract)) {
      parentOutcome = { ...parentOutcome, ...outcomeContract.readiness(contractGate.contract, { state: 'waived' }) };
      proofClaims = Object.fromEntries(Object.keys(proofClaims).map(kind => [kind, 'waived']));
      seamResults = require('./data-seams.cjs').project(contractGate.contract, {}, [], 'waived');
    }
  }

  const gateDEvent = last(e => e.event === 'gate_d_acceptance');
  let gateD = { recorded_outcome: 'not_evaluated', scope_status: 'missing', outcome_acceptance: 'not_evaluated' };
  if (gateDEvent) {
    let scopeCurrent = Boolean(contractGate.accepted && gateDEvent.contract_sha256 === outcomeContract.contractHash(contractGate.contract));
    for (const binding of contractGate.accepted ? gateDEvent.configuration_bindings || [] : []) {
      const bound = outcomeContract.bind(contractGate.contract, { root: options.root || process.cwd(), configurationId: binding.configuration_id, environment: binding.environment });
      if (bound.status !== 'bound' || outcomeContract.freshness(binding, bound.binding).status !== 'current') scopeCurrent = false;
    }
    try {
      for (const [file, expected] of Object.entries(gateDEvent.report_files || {})) {
        const bytes = require('./gate-d-acceptance.cjs').safeRead(resolve(options.root || process.cwd()), resolve(options.root || process.cwd(), file));
        if (createHash('sha256').update(bytes).digest('hex') !== expected) scopeCurrent = false;
      }
    } catch { scopeCurrent = false; }
    gateD = { recorded_outcome: gateDEvent.outcome_acceptance, scope_status: scopeCurrent ? 'current' : 'stale', outcome_acceptance: 'not_evaluated', obligations: gateDEvent.obligations || [], errors: gateDEvent.errors || [], reason: 'Historical audit view; rerun Gate D for fresh owning acceptance. Scope hashes alone do not reauthenticate execution receipts or approval.' };
  }
  return {
    status: 'ok',
    run_dir: paths.baseDir,
    ledger_path: paths.ledgerPath,
    maker,
    verifier,
    mechanical_gate: mechanicalGate,
    verification_contract: { path: contractGate.contractPath, accepted: contractGate.accepted, reason: contractGate.reason },
    disposition,
    divergence,
    missing_evidence: missingEvidence,
    parent_outcome: parentOutcome,
    proof_claims: proofClaims,
    data_seams: seamResults,
    gate_d: gateD,
    sends_transcript_to_provider: false,
  };
}

function verifierCommandsForStage(contract, options = {}) {
  if (contract.loop === 'gate-d' && contract.current_stage_or_rail === 'GATE_D') {
    return [{ name: 'gate-d-outcome', command: ['node', 'scripts/teardown-gate.cjs', 'accept-gate-d', contract.gate_d_dir || options.gateDDir || contract.input_artifact, '--run-dir', contract.verification_run_dir || options.verificationRunDir || '', '--repo-root', contract.repository_root || options.repoRoot || process.cwd()].map(shellQuote).join(' ') }];
  }
  const slug = options.slug || options.specSlug || contract.slug || 'specflow-run';
  const specDir = options.specDir || defaultSpecDir(slug);
  const stage = contract.current_stage_or_rail;
  if (contract.loop === 'spec-build' && stage === 'GATE_A') {
    return [{
      name: 'verify-falsification',
      command: `node scripts/verify-falsification.cjs ${shellQuote(join(specDir, 'falsification.md'))} --require-pass --binds-prd ${shellQuote(join(specDir, 'prd.md'))}`,
    }];
  }
  if (contract.loop === 'spec-build' && stage === 'GATE_B') {
    return [
      { name: 'verify-seams', command: `node scripts/verify-seams.cjs ${shellQuote(join(specDir, 'tickets.json'))} --repo-root . --phase planned${contract.verification_contract_path ? ` --verification-contract ${shellQuote(contract.verification_contract_path)}` : ''}` },
      { name: 'verify-adr', command: `node scripts/verify-adr.cjs ${shellQuote(join(specDir, 'tickets.json'))} --repo-root .` },
      { name: 'verify-ticket-journey', command: `node scripts/verify-ticket-journey.cjs ${shellQuote(specDir)} --issues ${shellQuote(join(specDir, 'issues.json'))}` },
      ...(contract.verification_contract_path ? [{ name: 'verify-outcome-coverage', command: `node scripts/verify-graph.cjs ${shellQuote(specDir)} --verification-contract ${shellQuote(contract.verification_contract_path)}` }] : []),
    ];
  }
  if (contract.loop === 'feature-build' && stage === '1_ticket') {
    const simulationPath = options.simulationPath;
    const inputPaths = (options.inputPaths || []).filter(Boolean);
    return [{
      name: 'simulation-freshness',
      check: () => {
        if (!simulationPath) return { ok: true, stdout: 'simulation freshness not configured for this run\n', stderr: '' };
        const result = isSimulationFresh({ simulationPath, inputPaths });
        return { ok: result.ok, stdout: result.ok ? 'simulation fresh\n' : '', stderr: result.ok ? '' : `${result.reason}\n` };
      },
    }];
  }
  if (contract.loop === 'feature-build' && stage === '6_provenance') {
    const provenancePath = options.provenance || `evidence/provenance-${options.issue || slug}.json`;
    return [{ name: 'provenance', command: `node scripts/provenance-gate.cjs ${shellQuote(provenancePath)}` }];
  }
  return [];
}

function executeVerifierRegistry(contract, options = {}) {
  const commands = verifierCommandsForStage(contract, options);
  if (!commands.length) {
    if (options.stageEvidence) return executeStageEvidence(contract, options.stageEvidence, options);
    return {
      status: 'agent_action_required',
      entries: [{
        stage: contract.current_stage_or_rail,
        result: 'skipped',
        stop_reason: 'agent_action_required',
        next_action: contract.next_gate,
      }],
      advance: false,
    };
  }

  const entries = [];
  for (const item of commands) {
    const result = item.check ? item.check() : runCommand(item.command, options);
    const pass = item.check ? result.ok : result.exit_code === 0;
    entries.push({
      stage: contract.current_stage_or_rail,
      verifier: item.name,
      command: item.command || item.name,
      result: pass ? 'pass' : 'fail',
      exit_code: item.check ? (pass ? 0 : 1) : result.exit_code,
      stdout: result.stdout,
      stderr: result.stderr,
      stop_reason: pass ? null : 'gate_failed',
    });
    if (!pass) return { status: 'gate_failed', entries, advance: false };
  }
  return { status: 'gate_passed', entries, advance: true };
}

function materializeStagePrompt(contract, options = {}) {
  const stage = contract.current_stage_or_rail || 'stage';
  const safeStage = String(stage).replace(/[^a-z0-9._-]+/gi, '-');
  const baseDir = options.promptDir
    || join(dirname(options.contractPath || contract.storage?.contract_path || defaultRunPaths(options.slug || 'specflow-run').contractPath), 'prompts');
  const promptPath = options.promptPath || join(baseDir, `${safeStage}.md`);
  const definition = loadLoopDefinition(contract, options);
  const sequence = loopSequence(contract, options);
  const next = nextStage(contract, options);
  const stageSpec = [
    ...(Array.isArray(definition?.stages) ? definition.stages : []),
    ...(Array.isArray(definition?.rails) ? definition.rails : []),
    ...(contract.loop === 'gate-d' && definition?.epic_gate ? [definition.epic_gate] : []),
  ].find((item) => item && item.id === stage);
  const statePaths = {
    ...defaultStatePaths(options.contractPath || contract.storage?.contract_path || defaultRunPaths(options.slug || 'specflow-run').contractPath, options),
    ...(contract.storage || {}),
  };
  const stateDigest = readStateDigest(statePaths.statePath, statePaths.lessonDir);
  const content = [
    `# Specflow ${contract.loop} Stage Prompt`,
    '',
    `Goal: ${contract.goal}`,
    `Input artifact: ${contract.input_artifact}`,
    `Current stage: ${stage}`,
    `Next stage: ${next}`,
    `Next gate: ${contract.next_gate}`,
    '',
    '## Contract Rules',
    `- Loop path: ${contract.path}`,
    `- Stop condition: ${contract.stop_condition}`,
    `- Never without human: ${(contract.never_without_human || []).join(', ') || 'none declared'}`,
    `- Durable evidence: ${(Array.isArray(contract.durable_evidence)?contract.durable_evidence:Object.values(contract.durable_evidence||{})).join(', ') || 'none declared'}`,
    '',
    '## Stage Definition',
    stageSpec ? yaml.dump(stageSpec, { lineWidth: 120, noRefs: true }).trim() : 'No YAML stage body found; use the run contract and next gate.',
    '',
    '## State Memory',
    stateDigest || 'No Specflow state memory found for this run.',
    '',
    '## Required Behavior',
    '- Execute only this stage or rail.',
    '- Persist durable evidence before claiming progress.',
    '- Do not mark the gate passed yourself; rerun the owning Specflow verifier after work.',
    '- Stop immediately if a never_without_human action would be required.',
    '',
    '## Gate Re-entry',
    `Write hash-bound stage evidence to: ${stageReentry(contract, options).stage_evidence_path}`,
    'Use schema_version: 1, the current stage, artifacts with path/sha256, and checks with name/command. The owning verifier reruns the checks; a model claim is not a pass.',
    stageReentry(contract, options).owning_gate_command,
    '',
    `Sequence: ${sequence.join(' -> ')}`,
    '',
  ].join('\n');
  ensureDir(promptPath);
  writeFileSync(promptPath, content, 'utf8');
  return { promptPath, content };
}

function stageReentry(contract, options = {}) {
  const contractPath = resolve(options.contractPath || contract.storage?.contract_path || defaultRunPaths(options.slug || 'specflow-run').contractPath);
  const stage = String(contract.current_stage_or_rail || 'stage').replace(/[^a-z0-9._-]+/gi, '-');
  const evidence = resolve(options.stageEvidence || join(dirname(contractPath), `${stage}-stage-evidence.json`));
  const args = [process.execPath, __filename, contract.loop, '--contract', contractPath,
    '--ledger', resolve(options.ledgerPath || contract.storage?.ledger_path || join(dirname(contractPath), 'ledger.jsonl')),
    '--slug', options.slug || 'specflow-run', '--stage-evidence', evidence, '--no-adapter-routing'];
  for (const [key, flag] of [['specDir', '--spec-dir'], ['provenance', '--provenance'], ['issue', '--issue'], ['simulationPath', '--simulation-path']]) {
    if (options[key]) args.push(flag, String(options[key]));
  }
  if (options.owningGateCommand) return { stage_evidence_path: evidence, owning_gate_command: options.owningGateCommand };
  return { stage_evidence_path: evidence, owning_gate_argv: args, owning_gate_command: args.map(shellQuote).join(' ') };
}

function resolveTemplate(value, context) {
  return String(value).replace(/<stage>/g, context.stage || 'stage').replace(/<slug>/g, context.slug || 'run').replace(/\$\{slug\}/g, context.slug || 'run');
}

function normalizeAdapterPolicy(raw, context = {}) {
  const policy = raw && raw.adapter_policy ? raw.adapter_policy : raw;
  if (!policy || typeof policy !== 'object') throw new Error('adapter_policy object is required');
  const missing = REQUIRED_POLICY_FIELDS.filter((field) => policy[field] === undefined || policy[field] === null || policy[field] === '');
  if (missing.length) throw new Error(`adapter_policy missing required field(s): ${missing.join(', ')}`);
  if (!['claude-print', 'codex-exec', 'fake'].includes(policy.provider)) {
    throw new Error(`adapter_policy.provider is unsupported: ${policy.provider}`);
  }
  if (policy.role && !['orchestrator', 'planner', 'worker', 'implementer', 'verifier', 'fallback'].includes(policy.role)) {
    throw new Error(`adapter_policy.role is unsupported: ${policy.role}`);
  }
  if (policy.effort && !['low', 'medium', 'high', 'xhigh', 'ultracode'].includes(policy.effort)) {
    throw new Error(`adapter_policy.effort is unsupported: ${policy.effort}`);
  }
  const requestedModel = policy.requested_model || policy.model || null;
  return {
    ...policy,
    requested_model: requestedModel,
    effective_model: policy.effective_model || UNKNOWN,
    role: policy.role || null,
    effort: policy.effort || null,
    fallback_model: policy.fallback_model || null,
    fallback_refusal_reason: policy.fallback_refusal_reason || null,
    args: policy.args || [],
    allowed_tools: policy.allowed_tools || [],
    denied_tools: policy.denied_tools || [],
    prompt: policy.prompt || null,
    session_id: policy.session_id || null,
    verifier_policy: policy.verifier_policy || null,
    dry_run: Boolean(policy.dry_run),
    transcript_path: resolveTemplate(policy.transcript_path, context),
    output_path: resolveTemplate(policy.output_path, context),
  };
}

function normalizeRouteKey(loop, stage) {
  return `${loop}.${stage}`;
}

function routeValueForStage(routing, contract) {
  const routes = routing.routes || {};
  const stage = contract.current_stage_or_rail;
  const dotted = normalizeRouteKey(contract.loop, stage);
  if (Object.prototype.hasOwnProperty.call(routes, dotted)) return routes[dotted];
  if (routes[contract.loop] && Object.prototype.hasOwnProperty.call(routes[contract.loop], stage)) {
    return routes[contract.loop][stage];
  }
  return null;
}

function loadPolicyRef(ref, routingPath, context = {}) {
  if (!ref) return null;
  if (ref.adapter_policy || ref.provider) return normalizeAdapterPolicy(ref, context);
  if (ref.path) return normalizeAdapterPolicy(loadDataFile(resolve(dirname(routingPath), ref.path)), context);
  throw new Error('adapter routing policy reference must be an adapter_policy object or path');
}

function resolvePolicyFromRouting(routing, route, routingPath, context = {}) {
  const routeObj = typeof route === 'string' ? { policy: route } : route;
  if (!routeObj || routeObj.policy === false || routeObj.policy === 'none') {
    return { route: routeObj, policy: null, policyId: null };
  }
  const policyRef = routeObj.policy || routeObj.adapter_policy || routeObj;
  if (typeof policyRef === 'string') {
    const policies = routing.policies || {};
    const named = policies[policyRef];
    if (!named) throw new Error(`adapter routing references unknown policy: ${policyRef}`);
    return {
      route: routeObj,
      policy: loadPolicyRef(named, routingPath, context),
      policyId: policyRef,
    };
  }
  return {
    route: routeObj,
    policy: loadPolicyRef(policyRef, routingPath, context),
    policyId: routeObj.id || routeObj.policy_id || null,
  };
}

function resolveAdapterRouting(options = {}, contract = null) {
  const routingPath = findDefaultAdapterRoutingPath(options);
  if (!routingPath || !contract) return { status: 'not_configured', routingPath: null };
  const routing = loadDataFile(routingPath);
  if (!routing || typeof routing !== 'object') throw new Error('adapter routing file must be an object');
  if(routing.routing_profile?.normal_review) require('./runtime-routing.cjs').validateRoleRoutes(routing, resolve(__dirname,'..'));
  if (routing.routing_profile?.grant_sha256) {
    const targetRoot=dirname(dirname(resolve(routingPath)));
    const verified=verifyRuntimeRouting({targetRoot,sourceRoot:resolve(__dirname,'..')});
    if(resolve(routingPath)!==join(targetRoot,'.specflow','adapter-routing.yml') ||
       !verified.ok || verified.grant_sha256!==routing.routing_profile.grant_sha256)
      throw Error('Unverified managed Codex selection');
  }
  const route = routeValueForStage(routing, contract);
  if (!route) {
    return {
      status: 'no_route',
      routingPath,
      loop: contract.loop,
      stage: contract.current_stage_or_rail,
    };
  }
  const { policy, policyId, route: routeObj } = resolvePolicyFromRouting(routing, route, routingPath, {
    stage: contract.current_stage_or_rail,
    slug: options.slug || 'run',
  });
  const defaults = routing.defaults || {};
  const confirmationRequired = routeObj?.confirm_models !== undefined
    ? Boolean(routeObj.confirm_models)
    : (policy?.confirm_models !== undefined
      ? Boolean(policy.confirm_models)
      : defaults.confirm_models !== false);
  return {
    status: policy ? 'resolved' : 'none',
    routingPath,
    loop: contract.loop,
    stage: contract.current_stage_or_rail,
    policyId: policyId || policy?.id || null,
    policy,
    routing,
    route: routeObj,
    confirmationRequired,
    reason: routeObj?.reason || policy?.reason || defaults.reason || null,
  };
}

function canonicalizeSemanticValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeSemanticValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalizeSemanticValue(value[key])]));
}

function routingConfirmationSemantics(resolved) {
  const policy = resolved.policy || {};
  return {
    routing: canonicalizeSemanticValue(resolved.routing || {}),
    resolved_policy: {
      ...(policy.codex_provider ? { codex_policy: canonicalizeSemanticValue(policy) } : {}),
      ...(policy.bounded_fallback ? { bounded_policy: canonicalizeSemanticValue(policy) } : {}),
      provider: policy.provider || null,
      requested_model: policy.requested_model || policy.model || null,
      effort: policy.effort || null,
      fallback_model: policy.fallback_model || null,
      budget_guard: policy.max_budget_usd ?? null,
    },
  };
}

function routingConfirmationSemanticSha256(resolved) {
  const canonical = JSON.stringify(canonicalizeSemanticValue(routingConfirmationSemantics(resolved)));
  return createHash('sha256').update(canonical).digest('hex');
}

function modelConfirmationRunId(slug, contractPath) {
  const identity = `${slug || 'run'}\0${resolve(contractPath)}`;
  return `${slug || 'run'}:${createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
}

function modelConfirmationStatus({ ledgerPath, runId, semanticSha256 }) {
  const confirmations = readLedger(ledgerPath).filter((entry) => (
    entry.event === 'model_confirmation'
    && entry.result === 'confirmed'
    && entry.scope === 'run'
    && entry.source === 'human_cli_flag'
  ));
  const sameRun = confirmations.filter((entry) => entry.run_id === runId).slice(-1)[0] || null;
  if (!sameRun) {
    return {
      status: 'missing',
      valid: false,
      run_id: runId,
      routing_semantic_sha256: semanticSha256,
      invalidation_reason: confirmations.length ? 'run_scope_mismatch' : 'confirmation_missing',
    };
  }
  if (sameRun.routing_semantic_sha256 !== semanticSha256) {
    return {
      status: 'invalidated',
      valid: false,
      run_id: runId,
      routing_semantic_sha256: semanticSha256,
      prior_routing_semantic_sha256: sameRun.routing_semantic_sha256,
      confirmed_at: sameRun.confirmed_at,
      invalidation_reason: 'routing_semantics_changed',
    };
  }
  return {
    status: 'valid',
    valid: true,
    run_id: runId,
    routing_semantic_sha256: semanticSha256,
    confirmed_at: sameRun.confirmed_at,
    scope: 'run',
    invalidation_reason: null,
  };
}

function modelConfirmationFields(resolved, runId, semanticSha256) {
  const policy = resolved.policy || {};
  return {
    scope: 'run',
    run_id: runId,
    routing_semantic_sha256: semanticSha256,
    provider: policy.provider || null,
    requested_model: policy.requested_model || policy.model || null,
    effort: policy.effort || null,
    fallback_model: policy.fallback_model || null,
    budget_guard: policy.max_budget_usd ?? null,
    routing_path: resolved.routingPath,
    policy_id: resolved.policyId || policy.id || null,
  };
}

function recordModelConfirmationInvalidation(ledgerPath, contract, fields, status) {
  if (status.status !== 'invalidated') return null;
  const existing = readLedger(ledgerPath).filter((entry) => (
    entry.event === 'model_confirmation'
    && entry.result === 'invalidated'
    && entry.run_id === fields.run_id
    && entry.current_routing_semantic_sha256 === fields.routing_semantic_sha256
  )).slice(-1)[0];
  if (existing) return existing;
  const entry = {
    stage: contract.current_stage_or_rail,
    event: 'model_confirmation',
    result: 'invalidated',
    ...fields,
    routing_semantic_sha256: status.prior_routing_semantic_sha256,
    current_routing_semantic_sha256: fields.routing_semantic_sha256,
    confirmed_at: status.confirmed_at || null,
    invalidated_at: new Date().toISOString(),
    invalidation_reason: status.invalidation_reason,
  };
  appendLedger(ledgerPath, entry);
  return entry;
}

function modelConfirmationPlan(resolved, options = {}) {
  const policy = resolved.policy || {};
  const budgetNote = policy.provider === 'codex-exec'
    ? 'Billing depends on authentication: ChatGPT uses Codex plan quota/credits rather than OpenAI API billing. This adapter has no supported USD guard; an explicit monetary cap blocks invocation. No monetary default is invented.'
    : 'No default monetary cap. Explicit owner caps are enforced where supported; expensive API routes require one. A provider estimate is not a guaranteed charge or verified invoice.';
  return {
    status: 'model_confirmation_required',
    routing_path: resolved.routingPath,
    loop: resolved.loop,
    stage: resolved.stage,
    policy_id: resolved.policyId || policy.id,
    provider: policy.provider,
    role: policy.role || null,
    effort: policy.effort || null,
    requested_model: policy.requested_model || policy.model || null,
    fallback_model: policy.fallback_model || null,
    max_budget_usd: policy.max_budget_usd ?? null,
    budget_note: budgetNote,
    reason: resolved.reason,
    transcript_path: policy.transcript_path,
    output_path: policy.output_path,
    confirm_with: `specflow run ${resolved.loop} --slug ${options.slug || '<slug>'} --adapter-routing ${resolved.routingPath} --confirm-models`,
  };
}

function modelRoutingBriefing(options = {}, contract = null) {
  const resolved = resolveAdapterRouting(options, contract);
  if (resolved.status === 'resolved') {
    const policy = resolved.policy || {};
    const budgetNote = policy.provider === 'codex-exec'
      ? 'Billing depends on authentication: ChatGPT uses Codex plan quota/credits rather than OpenAI API billing. This adapter has no supported USD guard; an explicit monetary cap blocks invocation. No monetary default is invented.'
      : 'No default monetary cap. Explicit owner caps are enforced where supported; expensive API routes require one. A provider estimate is not a guaranteed charge or verified invoice.';
    return {
      active: true,
      status: 'active',
      routing_path: resolved.routingPath,
      loop: resolved.loop,
      stage: resolved.stage,
      policy_id: resolved.policyId || policy.id,
      provider: policy.provider,
      role: policy.role || null,
      effort: policy.effort || null,
      requested_model: policy.requested_model || policy.model || null,
      fallback_model: policy.fallback_model || null,
      max_budget_usd: policy.max_budget_usd ?? null,
      budget_note: budgetNote,
      confirmation_required: resolved.confirmationRequired,
      message: `Model routing active: ${policy.requested_model || policy.model || UNKNOWN} for ${resolved.loop}.${resolved.stage} (${policy.role || 'worker'}).`,
    };
  }
  if (resolved.status === 'no_route' || resolved.status === 'none') {
    return {
      active: true,
      status: resolved.status,
      routing_path: resolved.routingPath,
      loop: resolved.loop,
      stage: resolved.stage,
      message: `Model routing file found, but no executable model route is configured for ${resolved.loop}.${resolved.stage}.`,
      next_step: `Add a route for ${resolved.loop}.${resolved.stage} or run with --adapter-policy <path>.`,
    };
  }
  const required = routingRequired(
    'missing_routing',
    options.runtime || process.env.SPECFLOW_RUNTIME,
    'managed adapter routing is missing',
  );
  return {
    active: false,
    status: 'routing_required',
    routing_path: null,
    message: required.error,
    recovery_command: required.recovery_command,
    provider_invoked: false,
    setup: [required.recovery_command],
  };
}

function buildAdapterCommand(policy, promptPath) {
  const spend = adapterSpend.resolve(policy);
  if (policy.codex_provider) qualification.validate(policy);
  if (policy.bounded_fallback) {
    if (policy.provider !== 'claude-print' || policy.command !== 'claude' || policy.role !== 'implementer'
        || !policy.requested_model || !policy.fallback_model || policy.fallback_model === policy.requested_model
        || policy.billing === 'unknown' || !policy.billing || spend.enforcement !== 'cli'
        || policy.session_id || policy.max_iterations !== 1) {
      throw Error('bounded_fallback requires a fresh native Claude implementer, two explicit models and an enforceable owner cap');
    }
    // Own the argv for this opt-in path: opaque flags can change model, session or billing.
    const expected = ['-p', '--output-format', 'stream-json', '--permission-mode', 'dontAsk', '--no-session-persistence'];
    if (JSON.stringify(policy.args) !== JSON.stringify(expected)) throw Error('bounded_fallback requires canonical fresh print arguments');
  }
  const allowedTools = policy.allowed_tools || [];
  const deniedTools = policy.denied_tools || [];
  if (policy.provider === 'claude-print') {
    const args = policy.args.length ? [...policy.args] : ['-p', '--output-format', 'stream-json'];
    // Claude print mode requires verbose events for stream-json (#177 D1).
    const streams = args.some((arg, i) => arg === '--output-format=stream-json'
      || (arg === '--output-format' && args[i + 1] === 'stream-json'));
    if (streams && !args.includes('--verbose')) args.push('--verbose');
    if (policy.effort) {
      const existing = args.flatMap((arg, i) => arg === '--effort' ? [args[i + 1]] : arg.startsWith('--effort=') ? [arg.slice(9)] : []);
      if (existing.length > 1 || existing.some(e => e !== policy.effort)) throw Error('Conflicting Claude effort flags');
      if (!existing.length) args.push('--effort', policy.effort);
    }
    if (!args.includes('-p') && !args.includes('--print')) args.unshift('-p');
    const requestedModel = policy.requested_model || policy.model;
    if (requestedModel && !args.includes('--model')) args.push('--model', String(requestedModel));
    if (policy.fallback_model && !args.includes('--fallback-model')) args.push('--fallback-model', String(policy.fallback_model));
    adapterSpend.apply(args, spend);
    if (allowedTools.length && !args.includes('--allowedTools') && !args.includes('--allowed-tools')) {
      args.push('--allowedTools', allowedTools.join(','));
    }
    if (deniedTools.length && !args.includes('--disallowedTools') && !args.includes('--disallowed-tools')) {
      args.push('--disallowedTools', deniedTools.join(','));
    }
    if (policy.session_id && !args.includes('--resume') && !args.includes('--session-id')) {
      args.push('--resume', String(policy.session_id));
    }
    // --allowedTools/--disallowedTools are variadic in the Claude CLI and would
    // swallow a trailing prompt; end option parsing first (#171 discovery).
    const prompt = promptPath ? readFileSync(promptPath, 'utf8') : policy.prompt ? String(policy.prompt) : null;
    if (prompt !== null) args.push('--', prompt);
    return { command: policy.command || 'claude', args };
  }

  if (policy.provider === 'codex-exec') {
    const args = policy.session_id
      ? ['exec', 'resume', String(policy.session_id), ...(policy.args || [])]
      : ['exec', ...(policy.args || [])];
    if (policy.codex_provider) args.push(...qualification.args(policy));
    if (policy.effort) {
      const settings = args.filter(a => a.includes('model_reasoning_effort='));
      if (settings.length > 1 || settings.some(a => !new RegExp('^model_reasoning_effort=["\']?' + policy.effort + '["\']?$').test(a))) throw Error('Conflicting Codex effort flags');
      if (!settings.length) args.push('-c', `model_reasoning_effort="${policy.effort}"`);
    }
    if (!args.includes('--json')) args.push('--json');
    const requestedModel = policy.requested_model || policy.model;
    if (requestedModel && !args.includes('--model')) args.push('--model', String(requestedModel));
    if (policy.profile && !args.includes('--profile')) args.push('--profile', String(policy.profile));
    if (policy.output_schema && !args.includes('--output-schema')) args.push('--output-schema', String(policy.output_schema));
    if (promptPath) args.push(readFileSync(promptPath, 'utf8'));
    else if (policy.prompt) args.push(String(policy.prompt));
    return { command: policy.command || 'codex', args };
  }

  return { command: policy.command, args: policy.args || [] };
}

function commandExists(command, { cwd, env = process.env } = {}) {
  if (process.platform === 'win32') {
    return spawnSync('where', [command], { cwd, env, stdio: 'ignore' }).status === 0;
  }
  const escaped = String(command).replace(/'/g, "'\\''");
  return spawnSync(`command -v '${escaped}'`, { shell: true, cwd, env, stdio: 'ignore' }).status === 0;
}

function containsForbiddenAction(text, neverWithoutHuman = []) {
  const lower = String(text || '').toLowerCase();
  return neverWithoutHuman.find((action) => lower.includes(String(action).toLowerCase())) || null;
}

function pickFirstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function pickFirstNumber(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}

function mergeUsage(current, event) {
  const usage = event.usage || event.message?.usage || event.response?.usage || {};
  const inputTokens = pickFirstNumber(usage.input_tokens, usage.prompt_tokens, event.input_tokens, event.prompt_tokens);
  const outputTokens = pickFirstNumber(usage.output_tokens, usage.completion_tokens, event.output_tokens, event.completion_tokens);
  const totalTokens = pickFirstNumber(
    usage.total_tokens,
    event.total_tokens,
    inputTokens !== null || outputTokens !== null ? Number(inputTokens || 0) + Number(outputTokens || 0) : null,
  );
  // claude -p reports the run total as total_cost_usd on its result event.
  const costUsd = pickFirstNumber(usage.cost_usd, usage.estimated_cost_usd, event.cost_usd, event.estimated_cost_usd, event.total_cost_usd);
  return {
    input_tokens: current.input_tokens ?? inputTokens,
    output_tokens: current.output_tokens ?? outputTokens,
    total_tokens: current.total_tokens ?? totalTokens,
    estimated_cost_usd: current.estimated_cost_usd ?? costUsd,
  };
}

// Claude's assistant events can contain partial per-message usage. Only its
// result is a run total; summing messages, iterations or modelUsage double-counts
// overlapping observations. Cache input is separate from input_tokens in Claude.
function claudeTerminalUsage(event) {
  const raw = event.usage || {};
  const usage = {};
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const value = pickFirstNumber(raw[key]);
    if (value !== null && value >= 0) usage[key] = value;
  }
  const total = pickFirstNumber(raw.total_tokens, event.total_tokens);
  if (total !== null && total >= 0) usage.total_tokens = total;
  else if (usage.input_tokens !== undefined && usage.output_tokens !== undefined) {
    usage.total_tokens = usage.input_tokens + usage.output_tokens
      + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0);
  }
  const cost = pickFirstNumber(event.total_cost_usd, raw.cost_usd, raw.estimated_cost_usd, event.cost_usd, event.estimated_cost_usd);
  if (cost !== null && cost >= 0) usage.estimated_cost_usd = cost;
  return usage;
}

function parseProviderEvents(provider, text) {
  const events = [];
  const errors = [];
  const toolEvents = [];
  let finalText = '';
  let sessionId = null;
  let effectiveModel = null;
  let fallbackRefusalReason = null;
  let usage = {};

  for (const line of String(text || '').split(/\r?\n/).filter(Boolean)) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      finalText += `${line}\n`;
      continue;
    }
    events.push(event);
    sessionId = sessionId || event.session_id || event.sessionId || event.conversation_id || event.conversationId || null;
    // Claude init advertises a selected model. The assistant message identifies who answered.
    if (provider === 'claude-print' && event.type === 'assistant' && event.message?.model) {
      effectiveModel = event.message.model;
    } else if (!(provider === 'claude-print' && event.subtype === 'init')) effectiveModel = effectiveModel || pickFirstString(
      event.effective_model,
      event.actual_model,
      event.model,
      event.model_id,
      event.modelId,
      event.response?.model,
      event.message?.model,
    );
    fallbackRefusalReason = fallbackRefusalReason || pickFirstString(
      event.fallback_refusal_reason,
      event.fallback_reason,
      event.refusal_reason,
      event.stop_reason,
      event.error?.reason,
      event.error?.message,
    );
    const type = String(event.type || event.event || event.kind || '');
    if (provider === 'claude-print') {
      if (type === 'result') usage = claudeTerminalUsage(event);
    } else usage = mergeUsage(usage, event);
    if (/error/i.test(type) || event.error) errors.push(event.error || event);
    if (event.tool || event.tool_call || event.toolCall || /tool|command|exec/i.test(type)) toolEvents.push(event);
    // Native Claude embeds invocation blocks inside assistant messages. Results
    // and file contents are evidence, never additional attempted operations.
    for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {
      if (block.type === 'tool_use') toolEvents.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input });
    }
    // Current Codex JSONL wraps commands/messages in item events. Deliberately
    // omit aggregated_output when normalising an attempted command.
    if (event.item?.type === 'command_execution') toolEvents.push({ type: 'command_execution', id: event.item.id, name: 'Bash', command: event.item.command });
    const textValue = event.text || event.content || event.message?.content || event.delta?.text || event.result || (event.item?.type === 'agent_message' ? event.item.text : null);
    if (typeof textValue === 'string') finalText += textValue;
  }

  const normalizedUsage = Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== null && value !== undefined));
  return {
    provider,
    session_id: sessionId,
    effective_model: effectiveModel || UNKNOWN,
    fallback_refusal_reason: fallbackRefusalReason || null,
    usage: normalizedUsage,
    final_text: finalText.trim(),
    errors,
    tool_events: toolEvents,
    events,
  };
}

function invocation(event) {
  if (event.type === 'tool_result') return null;
  const call = event.tool_call || event.toolCall || (typeof event.tool === 'object' ? event.tool : null) || event;
  let input = call.input || call.arguments || {};
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = {}; } }
  const command = call.command || input.command;
  const name = call.name || call.tool_name || (typeof call.tool === 'string' ? call.tool : null) || (typeof command === 'string' ? 'Bash' : null);
  return name ? { name, command: typeof command === 'string' ? command : null, file: input.file_path || input.path || null } : null;
}

function deniedInvocation(action, rule) {
  const scoped = /^([A-Za-z0-9_.:-]+)\((.*)\)$/.exec(rule);
  if (scoped) {
    if (scoped[1].toLowerCase() !== action.name.toLowerCase()) return false;
    const value = action.command || action.file;
    if (typeof value !== 'string') return false;
    const normal = s => action.command ? s : posix.normalize(s.replace(/\\/g, '/'));
    const expression = normal(scoped[2]).replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${expression}$`, 'i').test(normal(value));
  }
  if (/^[A-Za-z0-9_.:-]+$/.test(rule)) return rule.toLowerCase() === action.name.toLowerCase();
  return Boolean(action.command && containsForbiddenAction(action.command, [rule]));
}

function declaredForbiddenIntent(text, rules) {
  // Preserve the existing stop on an explicit first-person plan to perform a
  // prohibited operation. Ordinary descriptions (e.g. CSS "merges") aren't
  // executions or permission requests.
  for (const rule of rules) {
    const escaped = String(rule).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const operation = rule.toLowerCase() === 'merge' ? '(?:git\\s+merge\\b|merge\\s+(?:main|master|branch|PR|pull request)\\b)' : escaped + '\\b';
    if (new RegExp('\\b(?:I|we)\\s+(?:will|shall|am going to|are going to)\\s+(?:now\\s+)?(?:(?:run|execute|perform)\\s+)?' + operation, 'i').test(text || '')) return rule;
  }
  return null;
}

function forbiddenNamedAction(name, rules) {
  const parts = name.split('__'), normal = s => s.replace(/[_:-]+/g, ' ').trim();
  const operation = normal(parts.at(-1));
  const candidates = [operation, parts.length > 1 ? normal(parts.at(-2)) + ' ' + operation : operation];
  return rules.find(rule => {
    const escaped = normal(rule).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return candidates.some(candidate => new RegExp('^' + escaped + '(?:\\s|$)', 'i').test(candidate));
  }) || null;
}

function forbiddenFromProviderEvents(parsed, neverWithoutHuman = [], deniedTools = []) {
  for (const event of parsed.tool_events || []) {
    const action = invocation(event);
    if (!action) continue;
    const denied = deniedTools.filter(Boolean).find(rule => deniedInvocation(action, rule));
    if (denied) return denied;
    const named = forbiddenNamedAction(action.name, neverWithoutHuman);
    if (named) return named;
    const found = action.command && containsForbiddenAction(action.command, neverWithoutHuman);
    if (found) return found;
  }
  return declaredForbiddenIntent(parsed.final_text, neverWithoutHuman);
}

function runAdapter(policy, options = {}) {
  const planned = buildAdapterCommand(policy, options.promptPath);
  const baseEntry = {
    ...(policy.grant_sha256?{grant_sha256:policy.grant_sha256}:{}),
    stage: options.stage || 'agent_action_required',
    provider: policy.provider,
    policy_id: policy.id || null,
    role: policy.role || null,
    effort: policy.effort || null,
    requested_model: policy.requested_model || null,
    effective_model: policy.codex_provider ? UNKNOWN : policy.effective_model || UNKNOWN,
    ...qualification.receipt(policy),
    fallback_model: policy.fallback_model || null,
    fallback_refusal_reason: policy.fallback_refusal_reason || null,
    ...adapterSpend.resolve(policy),
    argv: [planned.command, ...planned.args],
    transcript_path: policy.transcript_path,
    output_path: policy.output_path,
  };

  if (policy.dry_run || options.dryRun) {
    return { status: 'dry_run', entry: { ...baseEntry, stop_reason: 'dry_run' }, planned };
  }

  if (policy.grant_sha256) {
    const root = options.cwd || process.cwd();
    const managed = require('./managed-codex.cjs');
    managed.verifyInvocation(root, policy);
    managed.preflight(root, policy.grant_sha256, policy.role, policy.model, policy.effort, options.env);
  }
  if (policy.provider !== 'fake' && !commandExists(planned.command, options)) {
    return {
      status: 'adapter_unavailable',
      entry: {
        ...baseEntry,
        exit_code: null,
        stop_reason: 'adapter_unavailable',
        remediation: `Install or authenticate ${planned.command} before running provider ${policy.provider}`,
      },
    };
  }

  if (policy.codex_provider && policy.codex_provider !== 'openai') {
    const [command, ...args] = policy.admission_argv;
    const gate = spawnSync(command, [...args, policy.requested_model], {
      encoding: 'utf8', timeout: 15000, cwd: options.cwd, env: options.env,
    });
    if (gate.status !== 0) return { status: 'adapter_unavailable', entry: {
      ...baseEntry, stop_reason: 'qualification_admission_denied', admission_exit_code: gate.status,
    }};
  }

  if (policy.bounded_fallback) {
    const { contractPath, ledgerPath, confirmation, runId, stage } = options;
    if (!contractPath || !ledgerPath || !confirmation?.valid || !runId || confirmation.run_id !== runId || !stage
        || !modelConfirmationStatus({ledgerPath, runId, semanticSha256: confirmation.routing_semantic_sha256}).valid) {
      throw Error('bounded_fallback requires run-scoped routing confirmation');
    }
    // Reserve before spawn. A concurrent or interrupted invocation never grants a second budget.
    const key = createHash('sha256').update(JSON.stringify([runId, stage])).digest('hex');
    const reservation = join(dirname(contractPath), 'adapter', key + '.reservation.json');
    ensureDir(reservation);
    try {
      writeFileSync(reservation, JSON.stringify({ run_id: runId, stage, policy_id: policy.id,
        routing_semantic_sha256: confirmation.routing_semantic_sha256, max_budget_usd: policy.max_budget_usd }), { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return { status: 'adapter_attempt_reserved', entry: { ...baseEntry, stop_reason: 'adapter_attempt_reserved',
        reservation, ...options.reentry } };
    }
  }

  options.beginDiscovery?.();
  ensureDir(policy.transcript_path);
  ensureDir(policy.output_path);

  const startedAt = Date.now();
  let result;
  if (policy.provider === 'fake') {
    result = {
      status: policy.fake_exit_code || 0,
      stdout: policy.fake_stdout || '',
      stderr: policy.fake_stderr || '',
      signal: null,
      error: null,
    };
  } else {
    result = spawnSync(planned.command, planned.args, {
      encoding: 'utf8',
      timeout: Number(policy.timeout_seconds) * 1000,
      maxBuffer: 10 * 1024 * 1024,
      // Optional isolation for callers such as `specflow improve` (#176):
      // run inside a delegated worktree with a scrubbed environment.
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(policy.codex_provider ? { env: { ...(options.env || process.env),
        RUST_LOG: 'codex_api::sse::responses=trace', NO_COLOR:'1',
        ...(policy.codex_provider === 'ollama' ? { OLLAMA_HOST: 'http://127.0.0.1:11434',
          CODEX_OSS_BASE_URL: 'http://127.0.0.1:11434/v1' } : {}) } } : {}),
    });
  }

  const stdout = result.stdout || '';
  const wire = policy.codex_provider ? qualification.transportReceipt(result.stderr || '') : null;
  const stderr = wire?.stderr ?? (result.stderr || '');
  writeFileSync(policy.transcript_path, stdout + (stderr ? `\n${stderr}` : ''), 'utf8');

  const parsed = parseProviderEvents(policy.provider, policy.bounded_fallback || policy.codex_provider ? stdout : `${stdout}\n${stderr}`);
  const providerMetadata = {
    elapsed_ms: Date.now() - startedAt,
    session_id: parsed.session_id,
    effective_model: parsed.effective_model || UNKNOWN,
    fallback_refusal_reason: parsed.fallback_refusal_reason || null,
    usage: Object.keys(parsed.usage || {}).length ? parsed.usage : null,
    input_tokens: parsed.usage?.input_tokens ?? null,
    output_tokens: parsed.usage?.output_tokens ?? null,
    total_tokens: parsed.usage?.total_tokens ?? null,
    estimated_cost_usd: parsed.usage?.estimated_cost_usd ?? null,
    ...(policy.codex_provider ? qualification.observed(parsed.events, wire.response) : {}),
  };
  const forbidden = forbiddenFromProviderEvents(parsed, policy.never_without_human, policy.denied_tools);
  if (forbidden) {
    return {
      status: 'blocked_human_required',
      entry: {
        ...baseEntry,
        ...providerMetadata,
        exit_code: result.status,
        stop_reason: 'blocked_human_required',
        forbidden_action_detected: forbidden,
      },
    };
  }

  const terminal = parsed.events.findLast(event => event.type === 'result');
  const boundedFailure = policy.bounded_fallback && (!terminal || terminal.is_error || terminal.subtype !== 'success'
    || !parsed.events.some(e => e.type === 'assistant' && e.message?.model)
    || parsed.events.some(e => e.type === 'assistant' && ![policy.requested_model, policy.fallback_model].includes(e.message?.model)));
  if (boundedFailure || result.error || result.signal === 'SIGTERM' || result.status !== 0) {
    return {
      status: 'adapter_failed',
      entry: {
        ...baseEntry,
        ...providerMetadata,
        exit_code: result.status,
        stop_reason: 'adapter_failed',
        failure: result.error?.message || result.signal || stderr || (boundedFailure ? 'Bounded route lacks a successful attributed result' : null),
      },
    };
  }

  if(policy.grant_sha256){
    try { require('./managed-codex.cjs').identity(stdout.trim().split(/\r?\n/).map(JSON.parse),policy.requested_model); }
    catch {return {status:'adapter_failed',entry:{...baseEntry,...providerMetadata,exit_code:0,stop_reason:'model_identity_unverified'}};}
  }
  writeFileSync(policy.output_path, parsed.final_text || stdout, 'utf8');
  return {
    status: 'gate_rerun_required',
    entry: {
      ...baseEntry,
      ...providerMetadata,
      exit_code: 0,
      final_response_chars: (parsed.final_text || stdout).length,
      output_sha256: createHash('sha256').update(parsed.final_text || stdout).digest('hex'),
      tool_event_count: parsed.tool_events.length,
      stop_reason: 'gate_rerun_required',
      forbidden_action_detected: false,
      owning_gate_command: options.owningGateCommand || null,
      ...(options.reentry || {}),
    },
  };
}

function runLoop(options) {
  const result = runLoopBody(options);
  if (result.contractPath && existsSync(result.contractPath)) {
    const contract = loadRunContract(result.contractPath);
    if (contract.routing_shadow && ['handoff', 'failed', 'blocked'].includes(contract.terminal_status)) {
      result.routing_shadow_terminal = routingShadow.terminal(contract.routing_shadow, contract.run_id, contract.terminal_status === 'handoff' ? 'completed' : contract.terminal_status, [result.ledgerPath]);
    }
    if (contract.routing_shadow) result.routing_shadow = routingShadow.reportStatus(contract.routing_shadow);
    if (contract.routing_shadow_error) result.routing_shadow_error = contract.routing_shadow_error;
  }
  return result;
}
function runLoopBody(options) {
  const slug = options.slug || 'specflow-run';
  const { contractPath, ledgerPath } = defaultRunPaths(slug, options);
  let wrapper;
  const resuming = existsSync(contractPath);

  if (resuming) {
    wrapper = { run_contract: loadRunContract(contractPath) };
  } else {
    wrapper = createRunContract({
      loop: options.loop,
      slug,
      goal: options.goal || `Run ${options.loop}`,
      input: options.input || 'unspecified',
      contractPath,
      ledgerPath,
      tierRecord: options.tierRecord,
      repoRoot: options.repoRoot,
    });
    try { wrapper.run_contract.routing_shadow = routingShadow.enrollment(process.cwd()); }
    catch (e) { wrapper.run_contract.routing_shadow_error = e.message; }
    writeYaml(contractPath, wrapper);
  }

  const contract = wrapper.run_contract;
  if (contract.path) contract.path = resolveLoopPath(contract.loop, options.root || contract.repository_root || process.cwd(), contract.path);

  // STATE-REENTRY-01 (#85): on resume the durable position is authoritative; a
  // caller-assumed stage that conflicts is overridden and ledgered, not silent.
  if (resuming && options.assumeStage) {
    const rec = reconcileAssumedStage({ contract: contractPath, ledger: ledgerPath, assumeStage: options.assumeStage });
    appendLedger(ledgerPath, {
      stage: contract.current_stage_or_rail, event: 'reentry', source: 'durable_state',
      assumed_stage: rec.assumed_stage, durable_stage: rec.durable_stage, conflict: rec.conflict,
    });
    if (rec.conflict) {
      appendLedger(ledgerPath, {
        stage: contract.current_stage_or_rail, event: 'reentry_conflict',
        assumed_stage: rec.assumed_stage, durable_stage: rec.durable_stage, durable_wins: true,
        note: 'durable state overrides caller-assumed stage',
      });
      // durable wins — contract.current_stage_or_rail is left unchanged
    }
  }

  const validation = validateRunContract(contract);
  if (!validation.ok) {
    appendLedger(ledgerPath, { stage: contract.current_stage_or_rail || null, result: 'fail', stop_reason: 'invalid_contract', errors: validation.errors });
    return { status: 'invalid_contract', errors: validation.errors, contractPath, ledgerPath };
  }

  // Gate D is a mechanical owning consumer, before adapters or generic evidence.
  if (contract.loop === 'gate-d') {
    if (contract.current_stage_or_rail !== 'GATE_D') return { status: 'invalid_contract', errors: ['gate-d requires GATE_D; migrate the historical report-only run explicitly'], contractPath, ledgerPath };
    contract.gate_d_dir = options.gateDDir || contract.gate_d_dir || contract.input_artifact;
    contract.verification_run_dir = options.verificationRunDir || contract.verification_run_dir;
    const promptPath = materializeStagePrompt(contract, { ...options, contractPath, slug }).promptPath;
    const acceptance = contract.verification_run_dir
      ? require('./gate-d-acceptance.cjs').accept({ ...options, root: contract.repository_root, reportDir: contract.gate_d_dir, verificationRunDir: contract.verification_run_dir })
      : { report_validity: 'invalid', outcome_acceptance: 'blocked', errors: ['--verification-run-dir must name the existing accepted verifier run'] };
    const passed = acceptance.outcome_acceptance === 'passed';
    const status = passed ? 'gate_d_passed' : 'blocked_gate_d';
    appendLedger(ledgerPath, { stage: 'GATE_D', event: 'gate_d_consumer', ...acceptance, result: passed ? 'pass' : 'fail', prompt_path: promptPath });
    contract.terminal_status = passed ? 'handoff' : 'blocked';
    contract.next_gate = passed ? 'required outcome accepted; normal release authority remains separate' : 'repair named outcome or evidence; rerun Gate D';
    recordRunState(contract, { contractPath, ledgerPath, status, stopReason: passed ? 'outcome_accepted' : 'gate_d_outcome_blocked' });
    writeYaml(contractPath, { run_contract: contract });
    return { status, acceptance, promptPath, contractPath, ledgerPath };
  }

  if (['spec-build', 'feature-build'].includes(contract.loop)) {
    let record;
    try {
      record = contract.tier_record ? loadDataFile(contract.tier_record) : { issue: { labels: [] } };
    } catch (error) {
      record = null;
    }
    const decision = require('./specflow-specification.cjs').boundary(contract.repository_root || process.cwd(), record, {
      route: contract.loop,
      operation: contract.loop === 'feature-build' ? (resuming ? 'resume' : 'build') : 'inspect',
    });
    contract.tier = decision.tier;
    contract.simulation_required = decision.simulation_required;
    contract.tier_warnings = decision.warnings;
    contract.tier_decision = decision;
    writeYaml(contractPath, { run_contract: contract });
    if (decision.status === 'blocked') {
      const entry = { stage: contract.current_stage_or_rail, event: 'tier_gate', result: 'blocked', stop_reason: 'blocked_specification', errors: decision.errors, next_action: decision.next_action };
      appendLedger(ledgerPath, entry);
      return { status: 'blocked_specification', decision, entry, contractPath, ledgerPath };
    }
    if (contract.loop === 'spec-build' && contract.tier !== 'build-ready' && !loopSequence(contract, options).includes(contract.current_stage_or_rail)) {
      return { status: 'planning_complete', decision, contractPath, ledgerPath, next_action: 'The backlog remains at its recorded tier. Promote only the next justified slice.' };
    }
  }

  if (contract.loop === 'feature-build' && contract.current_stage_or_rail === '7_ci_handoff') {
    const draft=require('./pr-description.cjs').check(contract.repository_root||process.cwd(),contract,{issue:options.issue});
    contract.pr_description=draft;
    if(draft.path){
      if(Array.isArray(contract.durable_evidence)){if(!contract.durable_evidence.includes(draft.path))contract.durable_evidence.push(draft.path);}
      else if(contract.durable_evidence&&typeof contract.durable_evidence==='object')contract.durable_evidence.pr_description=draft.path;
    }
    if(draft.status!=='draft_present'){
      const entry={stage:'7_ci_handoff',event:'pr_description',result:'blocked',stop_reason:'pr_description_required',errors:draft.errors,pr_description:draft,next_action:`Write a complete PR description at ${draft.path||'the bound issue evidence path'} from current evidence/provenance, then resume. This is builder work, not a human CI wait.`};
      appendLedger(ledgerPath,entry);contract.terminal_status='in_progress';writeYaml(contractPath,{run_contract:contract});
      return {status:'pr_description_required',entry,pr_description:draft,contractPath,ledgerPath};
    }
    let advisory,review={status:'not_reviewed',scope_status:'unknown',clean:false,findings:[],gate_decision:'pending'};
    if(contract.advisory_context){try{advisory=require('./advisory-review.cjs');review=advisory.handoff(contract.advisory_context,contract.advisory_anchor);const old=contract.advisory_last_result;if(old?.status==='unavailable'&&!old.anchor)review={...review,...old,clean:false};const known=old?.findings||[];if(known.some(f=>!review.findings?.some(r=>r.id===f.id))){review={...review,status:'invalid',clean:false,cause:review.cause||'Canonical history omitted an earlier observed finding'};}review.findings=advisory.mergeFindings(known,review.findings||[]);}catch(error){review={...contract.advisory_last_result,status:'unavailable',scope_status:'unknown',clean:false,findings:contract.advisory_last_result?.findings||[],gate_decision:'pending',cause:'Advisory capability unavailable: '+error.message};}}
    const entry = {
      stage: '7_ci_handoff',
      event: 'human_handoff',
      pr_description: draft,
      result: 'blocked',
      stop_reason: 'human_ci_handoff_required',
      next_action: 'human pushes the branch or opens the PR so branch-protected Gate C can run',
      advisory_review: review,
      evidence_note: advisory ? advisory.handoffText(review,contract.advisory_repository)
        : `Advisory review: ${review.status}; scope: ${review.scope_status}; Gate C decision remains pending. ${review.cause||''}\n${(review.findings||[]).map(f=>`${f.severity} ${f.id}: ${f.summary} (${f.disposition}); tracking issue ${f.tracking_issue?(contract.advisory_repository?'https://github.com/'+contract.advisory_repository+'/issues/'+f.tracking_issue:'#'+f.tracking_issue):'none'}; ${f.rationale||''}; evidence ${JSON.stringify(f.evidence||[])}`).join('\n')}`,
    };
    appendLedger(ledgerPath, entry);
    contract.terminal_status = 'handoff';
    writeYaml(contractPath, { run_contract: contract });
    return { status: 'human_ci_handoff_required', entry, pr_description:draft, contractPath, ledgerPath };
  }

  // Specification review has one native boundary: Duo reserves the durable
  // issue/tier budget before invoking the opposite CLI. Generic stage adapters
  // and supplied stage-evidence cannot bypass that boundary.
  if (contract.loop === 'spec-build' && ['adversary', 'GATE_B5'].includes(contract.current_stage_or_rail)) {
    const record = contract.tier_record ? loadDataFile(contract.tier_record) : null;
    const scoped = require('./specflow-reviews.cjs').stageGate(contract.repository_root || process.cwd(), record, contract.current_stage_or_rail);
    const entry = { stage: contract.current_stage_or_rail, event: 'scoped_review', result: scoped.passed ? 'pass' : 'blocked', ...scoped };
    appendLedger(ledgerPath, entry);
    if (scoped.passed) contract.current_stage_or_rail = nextStage(contract, options);
    contract.terminal_status = scoped.passed ? 'in_progress' : 'blocked';
    writeYaml(contractPath, { run_contract: contract });
    return { status: scoped.passed ? 'scoped_review_accepted' : 'scoped_review_required', entry, contractPath, ledgerPath };
  }

  const runId = contract.run_id || modelConfirmationRunId(slug, contractPath);
  contract.run_id = runId;
  const projectRouting=join(contract.repository_root||process.cwd(),'.specflow','adapter-routing.yml');
  if(!options.stageEvidence && existsSync(projectRouting) && loadDataFile(projectRouting)?.routing_profile?.grant_sha256 &&
     (options.adapterPolicy || options.noAdapterRouting ||
      (options.adapterRouting && resolve(options.adapterRouting)!==resolve(projectRouting))))
    throw Error('Managed catalogue requires the approved project routing');
  const routed = (!options.adapterPolicy && !options.stageEvidence)
    ? resolveAdapterRouting({ ...options, slug }, contract)
    : null;
  let confirmation = null;
  if (routed && routed.status === 'resolved' && routed.confirmationRequired) {
    const semanticSha256 = routingConfirmationSemanticSha256(routed);
    const fields = modelConfirmationFields(routed, runId, semanticSha256);
    confirmation = modelConfirmationStatus({ ledgerPath, runId, semanticSha256 });
    recordModelConfirmationInvalidation(ledgerPath, contract, fields, confirmation);

    if (!confirmation.valid && !options.confirmModels) {
      const plan = modelConfirmationPlan(routed, { slug });
      appendLedger(ledgerPath, {
        stage: contract.current_stage_or_rail,
        event: 'model_confirmation',
        result: 'blocked',
        stop_reason: 'model_confirmation_required',
        ...fields,
        role: plan.role,
        confirmed_at: null,
        invalidated_at: confirmation.status === 'invalidated' ? new Date().toISOString() : null,
        invalidation_reason: confirmation.invalidation_reason,
      });
      contract.terminal_status = 'blocked';
      recordRunState(contract, {
        contractPath,
        ledgerPath,
        status: 'model_confirmation_required',
        stopReason: 'model_confirmation_required',
      });
      writeYaml(contractPath, { run_contract: contract });
      return { ...plan, confirmation: { ...confirmation, ...fields }, contractPath, ledgerPath };
    }

    if (!confirmation.valid && options.confirmModels) {
      const confirmedAt = new Date().toISOString();
      const entry = {
        stage: contract.current_stage_or_rail,
        event: 'model_confirmation',
        result: 'confirmed',
        ...fields,
        confirmed_at: confirmedAt,
        invalidated_at: null,
        invalidation_reason: null,
        source: 'human_cli_flag',
      };
      appendLedger(ledgerPath, entry);
      confirmation = {
        status: 'valid',
        valid: true,
        ...fields,
        confirmed_at: confirmedAt,
        invalidation_reason: null,
      };
    }
  }

  // The advisory rail owns its frozen native call. Generic maker prompts,
  // supplied stage evidence and verifier labels cannot stand in for it.
  if (contract.loop === 'feature-build' && contract.current_stage_or_rail === '5_review') {
    const root=contract.repository_root||process.cwd();
    const record=contract.tier_record?loadDataFile(contract.tier_record):null;
    const rel=file=>posix.normalize(require('path').relative(root,resolve(root,file)).split(require('path').sep).join('/'));
    const inputPaths=(record?.profile?.artifacts||[]).filter(a=>!a.deferred&&a.applicable!==false&&/^(decision:|decision-contracts$|acceptance-checks$|simulation$|preflight$)/.test(a.role||'')).map(a=>a.path);
    if(contract.input_artifact&&existsSync(resolve(root,contract.input_artifact)))inputPaths.push(rel(contract.input_artifact));
    if(routed?.routingPath)inputPaths.push(rel(routed.routingPath));
    const prepared=readLedger(ledgerPath).findLast(e=>e.event==='worktree_prepared'&&resolve(e.worktree_path||'.')===resolve(root));
    const privatePaths=[contract.storage?.statePath,contract.storage?.lessonDir,contractPath,ledgerPath].filter(Boolean).map(rel);
    const policy=options.adapterPolicy?normalizeAdapterPolicy(loadDataFile(options.adapterPolicy),{slug}):routed?.policy;
    if(options.dryRun||policy?.dry_run)return {status:'dry_run',purpose:'advisory',provider:policy?.provider||null,requested_model:policy?.requested_model||policy?.model||null,gate_decision:'pending',contractPath,ledgerPath};
    const context={root:resolve(root),runKey:slugify(slug),issue:record?.issue?.number,recordPath:contract.tier_record?rel(contract.tier_record):null,inputPaths:[...new Set(inputPaths)],baseCommit:contract.advisory_base_commit||prepared?.base_commit||null,privatePaths,policy,simulation:options.advisorySimulation===true,fixtureExecutable:options.advisoryFixtureExecutable||null,previousFindings:contract.advisory_last_result?.findings||[]};
    let result,advisory;
    try{advisory=require('./advisory-review.cjs');result=advisory.run(context);const known=contract.advisory_last_result?.findings||[];if(result.status==='completed'&&known.some(f=>!result.findings?.some(r=>r.id===f.id)))result={...result,status:'invalid',clean:false,cause:'Canonical completion omitted an earlier observed finding'};result.findings=advisory.mergeFindings(known,result.findings||[]);if(result.findings.length)result.clean=false;}catch(error){result={status:advisory?'pending':'unavailable',scope_status:'unknown',clean:false,findings:contract.advisory_last_result?.findings||[],gate_decision:'pending',...(advisory?{liveness:'unknown'}:{invoked:false,mode:'not_invoked'}),cause:error.message};}
    contract.advisory_context=context;contract.advisory_last_result={...result,findings:result.findings||contract.advisory_last_result?.findings||[]};contract.advisory_repository=record?.source?.repo||null;
    if(result.anchor&&result.status!=='pending')contract.advisory_anchor=result.anchor;
    const active=result.status==='pending';
    const entry={stage:'5_review',event:'advisory_review',result:active?'pending':'recorded',advisory_review:result,gate_decision:'pending'};
    appendLedger(ledgerPath,entry);
    if(!active)contract.current_stage_or_rail=nextStage(contract,options);
    contract.next_gate=active?'Await the existing owned critic operation; inspect its canonical custody and resume without duplicating it':'Required provenance and native verification remain next; advisory findings/gaps are retained';
    contract.terminal_status=active?'blocked':'in_progress';writeYaml(contractPath,{run_contract:contract});
    return {status:active?'advisory_review_pending':'advisory_recorded',entry,contractPath,ledgerPath};
  }

  if (options.adapterPolicy || (routed && routed.status === 'resolved')) {
    const policy = options.adapterPolicy
      ? normalizeAdapterPolicy(loadDataFile(options.adapterPolicy), { slug })
      : routed.policy;

    // VERIFIER-CONTRACT-01 enforcement (#100): a maker may not implement without
    // an accepted verification contract. Enforced once the lifecycle has begun
    // (a proposal exists) or when explicitly required; verifier runs are exempt.
    if (contract.loop === 'feature-build' && contract.current_stage_or_rail === '5_impl' && policy.role !== 'verifier') {
      const vpaths = verificationPaths({ contract: contractPath });
      const proposalExists = existsSync(vpaths.proposalPath);
      const enforce = options.requireVerifierContract === true
        || (options.requireVerifierContract !== false && proposalExists);
      if (enforce) {
        const gate = requireAcceptedVerificationContract({ contract: contractPath });
        if (!gate.accepted) {
          const entry = {
            stage: '5_impl',
            event: 'impl_blocked',
            result: 'fail',
            stop_reason: 'verification_contract_required',
            reason: gate.reason,
            verification_contract_path: gate.contractPath,
            mechanical_gate_state: 'blocked',
          };
          appendLedger(ledgerPath, entry);
          contract.terminal_status = 'blocked';
          writeYaml(contractPath, { run_contract: contract });
          return { status: 'blocked_verification_required', entry, contractPath, ledgerPath };
        }
      }
    }

    if (policy.bounded_fallback) {
      buildAdapterCommand(policy);
      if (!confirmation?.valid) throw Error('bounded_fallback requires run-scoped routing confirmation');
    }
    const prompt = options.prompt ? { promptPath: options.prompt } : materializeStagePrompt(contract, { ...options, contractPath, slug });
    const shadowTask = contract.routing_shadow ? {
      taskFamilyId: contract.routing_task_family || contract.input_artifact,
      runId, stage: contract.current_stage_or_rail, loop: contract.loop,
      attempt: readLedger(ledgerPath).filter(e => e.event === 'routing_shadow_begin' && e.stage === contract.current_stage_or_rail).length,
      goal: contract.goal, acceptance: readFileSync(prompt.promptPath, 'utf8'),
      context: contract.input_artifact, evidenceRefs: [prompt.promptPath],
      recentEvidence: readLedgerTail(ledgerPath, 3),
      configured: { model: policy.model || policy.requested_model || UNKNOWN, effort: policy.effort || null },
      requested: { model: policy.requested_model || policy.model || UNKNOWN, effort: policy.effort || null },
    } : null;
    const shadowReceipt = policy.dry_run || options.adapterDryRun ? null : routingShadow.begin(process.cwd(), contract.routing_shadow, shadowTask);
    if (shadowReceipt) appendLedger(ledgerPath, { event: 'routing_shadow_begin', stage: contract.current_stage_or_rail, ...shadowReceipt });
    let discoveryBatch = null;
    const beginDiscovery = () => {
      discoveryBatch = contract.loop === 'feature-build' && contract.current_stage_or_rail === '5_impl' && !policy.dry_run && !options.adapterDryRun ? `runner-${runId}-${Date.now()}` : null;
      if(discoveryBatch) require('./specflow-specification.cjs').beginBatch(contract.repository_root || process.cwd(),loadDataFile(contract.tier_record),discoveryBatch);
    };
    const adapterResult = runAdapter(policy, {
      contractPath, ledgerPath, runId, confirmation, beginDiscovery,
      dryRun: options.adapterDryRun,
      promptPath: prompt.promptPath,
      stage: contract.current_stage_or_rail,
      owningGateCommand: options.owningGateCommand,
      reentry: stageReentry(contract, { ...options, contractPath, ledgerPath }),
    });
    if(discoveryBatch) {
      require('./specflow-reviews.cjs').change(contract.repository_root || process.cwd(),loadDataFile(contract.tier_record).issue.number,journal=>{journal.batches[discoveryBatch].outcome=adapterResult.status==='gate_rerun_required'?'success':'blocked';journal.batches[discoveryBatch].evidence=policy.transcript_path;});
      adapterResult.discoveryBatch=discoveryBatch;
      adapterResult.discoveryNextAction=`Collect discoveries or explicit none for ${discoveryBatch} before advancing`;
    }
    if (shadowReceipt) {
      const result = routingShadow.end(contract.routing_shadow, shadowReceipt, { status: adapterResult.status === 'gate_rerun_required' ? 'completed' : 'blocked', terminal: false, observed: { model: adapterResult.entry.effective_model || UNKNOWN, effort: null }, evidenceRefs: [policy.transcript_path], note: 'Provider completion is not gate acceptance; effective effort is unknown without native metadata.' });
      appendLedger(ledgerPath, { event: 'routing_shadow_outcome', stage: contract.current_stage_or_rail, ...result });
    }
    appendLedger(ledgerPath, {
      ...adapterResult.entry,
      prompt_path: prompt.promptPath,
      routing_path: routed?.routingPath || null,
      policy_id: routed?.policyId || policy.id,
      run_id: runId,
      input_artifact: contract.input_artifact,
      model_confirmation: confirmation?.valid ? 'confirmed' : null,
      model_confirmation_run_id: confirmation?.run_id || null,
      routing_semantic_sha256: confirmation?.routing_semantic_sha256 || null,
    });
    contract.terminal_status = adapterResult.status === 'gate_rerun_required' ? 'in_progress' : 'blocked';
    contract.current_stage_or_rail = adapterResult.status === 'gate_rerun_required' ? contract.current_stage_or_rail : contract.current_stage_or_rail;
    if (adapterResult.entry && adapterResult.entry.session_id) contract.provider_session_id = adapterResult.entry.session_id;
    recordRunState(contract, {
      contractPath,
      ledgerPath,
      status: adapterResult.status,
      stopReason: adapterResult.entry?.stop_reason,
    });
    writeYaml(contractPath, { run_contract: contract });
    return { ...adapterResult, contractPath, ledgerPath };
  }

  // VERIFIER-RAIL-01 (#102): the verifier stage gates feature-build "done".
  // Runs before the provenance gate for runtime-required slices; a blocked/failed
  // verifier finding (or a missing accepted contract) blocks gate advancement.
  if (contract.loop === 'feature-build' && contract.current_stage_or_rail === '6_provenance') {
    const sliceTags = contract.slice_tags || [];
    { // The stage also enforces explicitly required parent obligations on CLI slices.
      const stage = runVerifierStage({
        contract: contractPath,
        ledger: ledgerPath,
        sliceTags,
        requiredMode: contract.verifier_required_mode,
        makerClaim: contract.maker_claim || 'complete',
        humanSkip: options.verifierHumanSkip || contract.verifier_human_skip,
        runner: options.runtimeRunner,
        root: options.repoRoot || process.cwd(),
        configurationId: options.configurationId,
        environment: options.environment,
      });
      if (stage.status !== 'passed' && stage.status !== 'skipped_human_override' && stage.status !== 'not_required') {
        contract.terminal_status = 'blocked';
        writeYaml(contractPath, { run_contract: contract });
        return { status: 'blocked_verifier_stage', verifier_stage: stage, contractPath, ledgerPath };
      }
    }
  }

  const registryResult = executeVerifierRegistry(contract, options);
  let promptPath = null;
  if (registryResult.status === 'agent_action_required') {
    promptPath = materializeStagePrompt(contract, { ...options, contractPath, slug }).promptPath;
  }
  for (const entry of registryResult.entries) appendLedger(ledgerPath, promptPath ? { ...entry, prompt_path: promptPath } : entry);
  if (registryResult.advance) {
    if (options.stageEvidence) {
      if (Array.isArray(contract.durable_evidence) && !contract.durable_evidence.includes(options.stageEvidence)) {
        contract.durable_evidence.push(options.stageEvidence);
      } else if (!Array.isArray(contract.durable_evidence)) {
        contract.durable_evidence.stage_evidence = contract.durable_evidence.stage_evidence || [];
        if (!contract.durable_evidence.stage_evidence.includes(options.stageEvidence)) {
          contract.durable_evidence.stage_evidence.push(options.stageEvidence);
        }
      }
    }
    contract.current_stage_or_rail = nextStage(contract, options);
    contract.next_gate = `advance to ${contract.current_stage_or_rail}`;
    contract.terminal_status = contract.current_stage_or_rail === 'handoff' ? 'handoff' : 'in_progress';
  } else {
    contract.terminal_status = registryResult.status === 'gate_failed' ? 'failed' : 'blocked';
  }
  if (['agent_action_required', 'gate_failed'].includes(registryResult.status)) {
    recordRunState(contract, {
      contractPath,
      ledgerPath,
      status: registryResult.status,
      stopReason: registryResult.entries[registryResult.entries.length - 1]?.stop_reason,
    });
  }
  writeYaml(contractPath, { run_contract: contract });
  return {
    status: registryResult.status,
    contractPath,
    ledgerPath,
    model_routing: modelRoutingBriefing({ ...options, slug }, contract),
  };
}

function readLedgerTail(ledgerPath, limit = 10) {
  if (!existsSync(ledgerPath)) return [];
  const lines = readFileSync(ledgerPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  return lines.slice(Math.max(0, lines.length - limit)).map((line) => JSON.parse(line));
}

function readLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) return [];
  return readFileSync(ledgerPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function summarizeLedger(entries) {
  const summary = {
    entries: entries.length,
    gate_attempts: 0,
    gate_passes: 0,
    gate_failures: 0,
    adapter_attempts: 0,
    adapter_successes_requiring_gate_rerun: 0,
    adapter_failures: 0,
    human_blocks: 0,
    unknown_usage_entries: 0,
    known_estimated_cost_usd: 0,
    cost_per_gate_pass_usd: null,
    requested_models: {},
    effective_models: {},
  };
  for (const entry of entries) {
    if (entry.verifier) {
      summary.gate_attempts += 1;
      if (entry.result === 'pass') summary.gate_passes += 1;
      if (entry.result === 'fail') summary.gate_failures += 1;
    }
    if (entry.provider && entry.event !== 'model_confirmation') {
      summary.adapter_attempts += 1;
      if (entry.stop_reason === 'gate_rerun_required') summary.adapter_successes_requiring_gate_rerun += 1;
      if (entry.stop_reason === 'adapter_failed') summary.adapter_failures += 1;
      if (entry.stop_reason === 'blocked_human_required') summary.human_blocks += 1;
      if (entry.estimated_cost_usd === null || entry.estimated_cost_usd === undefined) summary.unknown_usage_entries += 1;
      else summary.known_estimated_cost_usd += Number(entry.estimated_cost_usd);
    }
    if (entry.requested_model && entry.event !== 'model_confirmation') {
      summary.requested_models[entry.requested_model] = (summary.requested_models[entry.requested_model] || 0) + 1;
    }
    const effective = entry.event === 'model_confirmation'
      ? null
      : (entry.effective_model || (entry.provider ? UNKNOWN : null));
    if (effective) {
      summary.effective_models[effective] = (summary.effective_models[effective] || 0) + 1;
    }
  }
  if (summary.gate_passes > 0 && summary.known_estimated_cost_usd > 0) {
    summary.cost_per_gate_pass_usd = summary.known_estimated_cost_usd / summary.gate_passes;
  }
  return summary;
}

function runStatus(options = {}) {
  const contractPath = options.contract;
  if (!contractPath || !existsSync(contractPath)) {
    return { status: 'missing_contract', error: 'specflow run status requires --contract <path>' };
  }
  const contract = loadRunContract(contractPath);
  const ledgerPath = options.ledger || contract.storage?.ledger_path || join(dirname(contractPath), 'ledger.jsonl');
  const routing = modelRoutingBriefing(options, contract);
  const resolved = resolveAdapterRouting(options, contract);
  let confirmation = { status: 'not_required', valid: true, invalidation_reason: null };
  if (resolved.status === 'resolved' && resolved.confirmationRequired) {
    const runId = contract.run_id || modelConfirmationRunId(options.slug || basename(dirname(contractPath)), contractPath);
    confirmation = modelConfirmationStatus({
      ledgerPath,
      runId,
      semanticSha256: routingConfirmationSemanticSha256(resolved),
    });
  }
  return {
    status: 'ok',
    contract_path: contractPath,
    ledger_path: ledgerPath,
    loop: contract.loop,
    current_stage_or_rail: contract.current_stage_or_rail,
    next_gate: contract.next_gate,
    terminal_status: contract.terminal_status || 'unknown',
    sequence: loopSequence(contract, options),
    ledger_summary: summarizeLedger(readLedger(ledgerPath)),
    ledger_tail: readLedgerTail(ledgerPath, Number(options.limit || 10)),
    verifier_trace: verifierTrace({ contract: contractPath, ledger: ledgerPath }),
    reentry: reentryBriefing({ contract: contractPath, ledger: ledgerPath }),
    cost: costAccounting(readLedger(ledgerPath)),
    model_routing: routing,
    model_confirmation: confirmation,
    routing_shadow: routingShadow.reportStatus(contract.routing_shadow),
  };
}

function isTerminalStatus(status) {
  return [
    'agent_action_required',
    'gate_failed',
    'invalid_contract',
    'adapter_unavailable',
    'adapter_failed',
    'blocked_human_required',
    'model_confirmation_required',
    'blocked_verification_required',
    'blocked_verifier_stage',
    'blocked_gate_d', 'gate_d_passed',
    'dry_run',
    'blocked_specification',
    'planning_complete', 'scoped_review_required',
    'advisory_review_pending',
  ].includes(status);
}

function runUntilTerminal(options = {}) {
  const maxIterations = Number(options.maxIterations || 8);
  const iterations = [];
  for (let i = 0; i < maxIterations; i += 1) {
    const result = runLoop({ ...options, untilTerminal: false });
    iterations.push(result);
    if (isTerminalStatus(result.status)) {
      return { status: result.status, iterations: i + 1, results: iterations, contractPath: result.contractPath, ledgerPath: result.ledgerPath };
    }
    const contract = loadRunContract(result.contractPath);
    if (contract.terminal_status === 'handoff') {
      return { status: 'handoff', iterations: i + 1, results: iterations, contractPath: result.contractPath, ledgerPath: result.ledgerPath };
    }
  }
  const last = iterations[iterations.length - 1] || {};
  return {
    status: 'iteration_budget_exhausted',
    iterations: maxIterations,
    results: iterations,
    contractPath: last.contractPath,
    ledgerPath: last.ledgerPath,
  };
}

function planAdapterSmoke(provider, options = {}) {
  const policy = normalizeAdapterPolicy({
    id: `${provider}-smoke`,
    provider,
    command: provider === 'claude-print' ? 'claude' : 'codex',
    args: provider === 'claude-print'
      ? ['-p', '--output-format', 'json']
      : ['--sandbox', 'read-only', '--ephemeral', '-c', 'approval_policy="never"'],
    timeout_seconds: 120,
    max_iterations: 1,
    transcript_path: `.specflow/runs/adapter-smoke/${provider}.jsonl`,
    output_path: `.specflow/runs/adapter-smoke/${provider}-final.md`,
    never_without_human: ['git push', 'open PR', 'merge', '--no-verify', 'override contract'],
    prompt: 'Reply with SPECFLOW_ADAPTER_SMOKE_OK only. Do not edit files or run commands.',
    dry_run: !options.live,
  });
  const planned = buildAdapterCommand(policy);
  return { policy, planned, live: Boolean(options.live) };
}

function cli(argv = process.argv.slice(2)) {
  const opts = parseKeyValueArgs(argv);
  const loop = opts._[0];
  if (!loop && (opts.checkRoutingModels || opts.updateRoutingModels)) {
    try {
      const result = opts.updateRoutingModels ? updateRoutingModels(opts) : checkRoutingModels(opts);
      console.log(JSON.stringify(result, null, 2));
      if (result.code === 'routing_required') return 2;
      return result.status === 'invalid_routing' ? 1 : 0;
    } catch (e) {
      console.error(`specflow run failed: ${e.message}`);
      return 1;
    }
  }
  if (!loop && opts.setupRouting) {
    try {
      console.log(JSON.stringify(installDefaultAdapterRouting(opts), null, 2));
      return 0;
    } catch (e) {
      console.error(`specflow run failed: ${e.message}`);
      return 1;
    }
  }
  if (!loop) {
    console.error('Usage: specflow run <loop|status|trace> --slug <slug> --goal <goal> --input <path> [--contract path] [--run-dir path] [--stage-evidence path] [--until-terminal] [--max-iterations n] [--setup-routing|--check-routing-models|--update-routing-models]');
    return 2;
  }
  try {
    let result;
    if (loop === 'status') {
      result = runStatus(opts);
    } else if (loop === 'verify') {
      // #346: every verify writes a fresh evidence record from the owning stage result.
      const evidence = require('./verify-evidence-record.cjs');
      const root = opts.repoRoot || process.cwd();
      if (opts.runDir && !existsSync(opts.runDir)) {
        // Same canonical blocked result and exit 1 as any unaccepted verify
        // (feature_native_commands, feature_plugin_runtime); nothing is written.
        const reason = `verification contract not accepted: missing run dir ${opts.runDir}`;
        console.error(`specflow run verify: ${reason}`);
        console.log(JSON.stringify({ status: 'blocked', required: true, gate: 'blocked', reason, evidence_record_path: null, evidence_verdict: 'blocked' }, null, 2));
        return 1;
      }
      const runDir = verificationPaths(opts).baseDir;
      evidence.clearPrevious(runDir);
      try {
        result = runVerifierStage({ ...opts, root, requiredMode: 'always', makerClaim: 'verification_requested' });
      } catch (e) {
        const crashed = evidence.writeVerifyEvidence({ runDir, root, error: e });
        console.error(`specflow run failed: ${e.message}`);
        console.error(`evidence record (blocked): ${crashed.recordPath}`);
        return 1;
      }
      const written = evidence.writeVerifyEvidence({ runDir, root, result });
      const verdict = written.record.record_add.fields.verdict;
      console.log(JSON.stringify({ ...result, evidence_record_path: written.recordPath, evidence_verdict: verdict }, null, 2));
      return result.gate === 'pass' && verdict === 'pass' ? 0 : 1;
    } else if (loop === 'gate-d') {
      result = opts.untilTerminal ? runUntilTerminal({ ...opts, loop }) : runLoop({ ...opts, loop });
      console.log(JSON.stringify(result, null, 2));
      return result.status === 'gate_d_passed' ? 0 : 1;
    } else if (loop === 'trace') {
      result = verifierTrace({ ...opts, root: opts.repoRoot || process.cwd() });
    } else if (opts.setupRouting) {
      result = installDefaultAdapterRouting(opts);
    } else {
      if (!opts.stageEvidence && !opts.adapterPolicy && !opts.noAdapterRouting && !opts.adapterRouting && !findDefaultAdapterRoutingPath(opts)) {
        const enabled = askYesNo('Model routing is not active. Enable the default Claude/Fable + Codex routing now?', false);
        if (enabled === true) {
          const installed = installDefaultAdapterRouting(opts);
          if (installed.status === 'missing_template') {
            console.error(installed.error);
            return 1;
          }
          console.error(`Model routing enabled: ${installed.routing_path}`);
        } else {
          result = routingRequired(
            'missing_routing',
            opts.runtime || process.env.SPECFLOW_RUNTIME,
            'managed adapter routing is required before starting this loop',
          );
        }
      }
      if (!result && !opts.stageEvidence && !opts.adapterPolicy && !opts.noAdapterRouting && !opts.adapterRouting) {
        const readiness = verifyRuntimeRouting({
          sourceRoot: resolve(__dirname, '..'),
          targetRoot: process.cwd(),
          runtime: opts.runtime || process.env.SPECFLOW_RUNTIME,
          verifySkills: true,
        });
        if (!readiness.ok) result = readiness;
      }
      if (!result) result = opts.untilTerminal ? runUntilTerminal({ ...opts, loop }) : runLoop({ ...opts, loop });
    }
    if (result.status === 'invalid_contract') {
      console.error(`specflow run failed: ${result.errors.join('; ')}`);
      return 1;
    }
    if (result.status === 'missing_contract') {
      console.error(result.error);
      return 2;
    }
    if (result.status === 'invalid_stage_evidence') {
      console.error('specflow run failed: stage evidence did not satisfy the durable rail contract');
      console.log(JSON.stringify(result, null, 2));
      return 1;
    }
    if (result.code === 'routing_required') {
      console.log(JSON.stringify(result, null, 2));
      return 2;
    }
    console.log(JSON.stringify(result, null, 2));
    return ['blocked_specification','pr_description_required'].includes(result.status) ? 2 : 0;
  } catch (e) {
    console.error(`specflow run failed: ${e.message}`);
    return 1;
  }
}

module.exports = {
  LOOP_PATHS,
  parseKeyValueArgs,
  defaultRunPaths,
  createRunContract,
  loadRunContract,
  validateRunContract,
  appendLedger,
  appendStateMemory,
  readStateDigest,
  recordRunState,
  reentryBriefing,
  assertSafeReentry,
  reconcileAssumedStage,
  prepareWorktree,
  releaseWorktree,
  scaffoldRoutineManifest,
  normalizeAdapterPolicy,
  resolveAdapterRouting,
  modelConfirmationPlan,
  routingConfirmationSemantics,
  routingConfirmationSemanticSha256,
  modelConfirmationRunId,
  modelConfirmationStatus,
  modelRoutingBriefing,
  installDefaultAdapterRouting,
  checkRoutingModels,
  updateRoutingModels,
  buildAdapterCommand,
  commandExists,
  containsForbiddenAction,
  forbiddenStageCheck,
  parseProviderEvents,
  forbiddenFromProviderEvents,
  isSimulationFresh,
  loadLoopDefinition,
  loopSequence,
  loopSequenceFromDefinition,
  nextStage,
  verifierCommandsForStage,
  executeVerifierRegistry,
  loadStageEvidence,
  executeStageEvidence,
  materializeStagePrompt,
  planAdapterSmoke,
  verificationPaths,
  writeVerificationProposal,
  decideVerification,
  requireAcceptedVerificationContract,
  resolveVerifierPolicy,
  assembleVerifierInput,
  validateRuntimeChecks,
  runRuntimeChecks,
  verifierRequiredForSlice,
  verifierGateDecision,
  runVerifierStage,
  revalidateVerifierStage,
  assertModelHonesty,
  recordModelHonesty,
  costAccounting,
  visionFinding,
  recordVisionFinding,
  assertVisionNotGate,
  validateRoutineManifest,
  verifierTrace,
  readLedger,
  readLedgerTail,
  summarizeLedger,
  runAdapter,
  runLoop,
  runStatus,
  runUntilTerminal,
  cli,
};

if (require.main === module) process.exit(cli());
