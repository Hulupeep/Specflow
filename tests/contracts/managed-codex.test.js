const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { snapshot } = require('../../scripts/codex-catalogue.cjs');
const managed = require('../../scripts/managed-codex.cjs');
const runtime = require('../../scripts/runtime-routing.cjs');
const runner = require('../../scripts/specflow-runner.cjs');
const assignment = require('../../scripts/review-assignment.cjs');
const yaml = require('js-yaml');
const sol = 'gpt-6.2-sol',
  astra = 'gpt-6.3-astra';
const sourceRoot = path.resolve(__dirname, '../..');
const template = path.join(sourceRoot, 'templates/adapter-policies', runtime.RUNTIMES.codex);
const model = (id) => ({
  model: id,
  hidden: false,
  supportedReasoningEfforts: ['medium', 'high', 'xhigh'].map((reasoningEffort) => ({ reasoningEffort })),
});
const window = { usedPercent: 91, resetsAt: Math.floor(Date.now() / 1000) + 3600 };
const account = { account: { type: 'chatgpt', email: 'synthetic@example.invalid', planType: 'plus' } };
const limits = {
  rateLimits: { primary: window, secondary: window, credits: { hasCredits: false, unlimited: false } },
};
let parent, targetRoot, file, active, grant, live;
const original = process.env;
function pin() {
  const bytes = JSON.stringify(grant);
  fs.writeFileSync(file, bytes);
  process.env.SPECFLOW_CODEX_GRANT = file;
  process.env.SPECFLOW_CODEX_GRANT_SHA256 = runtime.sha256(bytes);
}
const install = (options) =>
  runtime.installRuntimeRouting({ targetRoot, sourceRoot, runtime: 'codex', catalogue: true, ...options });
const verify = () => runtime.verifyRuntimeRouting({ targetRoot, sourceRoot });
const route = (loop, stage) =>
  runner.resolveAdapterRouting({ adapterRouting: active }, { loop, current_stage_or_rail: stage });
beforeEach(() => {
  process.env = { ...original };
  parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-')));
  targetRoot = path.join(parent, 'repo');
  fs.mkdirSync(targetRoot);
  file = path.join(parent, 'approval.json');
  active = path.join(targetRoot, '.specflow/adapter-routing.yml');
  live = snapshot(account, limits, [model(sol), model(astra)]);
  grant = {
    project: targetRoot,
    provider: 'codex-exec',
    billing: 'subscription_cli',
    authorized: true,
    paidOverages: false,
    expiresAt: Date.now() + 3600000,
    templateSha256: runtime.sha256(fs.readFileSync(template)),
    reservePercent: 8,
    accountHash: live.accountHash,
    roles: {
      planner: { model: astra, effort: 'xhigh' },
      verifier: { model: astra, effort: 'high' },
      implementer: { model: sol, effort: 'medium' },
    },
  };
  pin();
});
afterEach(() => {
  process.env = original;
  fs.rmSync(parent, { recursive: true, force: true });
});
test('mixed exact models flow through stage selection and fresh-native binding without weakening permissions', () => {
  install();
  expect(verify().status).toBe('ok');
  const planner = route('spec-build', 'discover'),
    implementation = route('feature-build', '5_impl'),
    review = route('feature-build', '5_review');
  expect(planner.policy.requested_model).toBe(astra);
  expect(implementation.policy.requested_model).toBe(sol);
  expect(review.policy.requested_model).toBe(astra);
  expect(review.policy.args).toContain('read-only');
  expect(review.policy.args).not.toContain('workspace-write');
  expect(review.policy.args).toContain('--ephemeral');
  for (const r of [planner, implementation, review]) {
    expect(r.confirmationRequired).toBe(true);
    expect(r.policy.billing).toBe('subscription_cli');
    const dry = runner.runAdapter(r.policy, { dryRun: true });
    expect(dry.planned.args).toContain('forced_login_method="chatgpt"');
    expect(dry.planned.args).toContain(r.policy.requested_model);
    managed.checkLive(grant, r.policy.role, r.policy.model, r.policy.effort, live);
  }
  const a = assignment.resolve(targetRoot, {}, sourceRoot);
  expect(a.reviewer_model).toBe(astra);
  expect(a.reviewer_effort).toBe('high');
  expect(assignment.restore(targetRoot, a).grant_sha256).toBe(process.env.SPECFLOW_CODEX_GRANT_SHA256);
  expect(() => assignment.restore(targetRoot, { ...a, reviewer_model: sol })).toThrow();
  expect(() =>
    assignment.resolve(targetRoot, { profile: { requiredReviewMethod: 'duo' } }, sourceRoot),
  ).toThrow(/requires Duo/);
  const args = ['exec', '--ephemeral', '-'];
  managed.reviewArgs(args, a);
  expect(args).toContain('model_reasoning_effort="high"');
  expect(args.at(-1)).toBe('-');
  install({ catalogue: false });
  expect(route('feature-build', '5_review').policy.model).toBe(astra);
});
test('custom profile cannot silently become managed and a changed sandbox cannot be blessed by local install state', () => {
  fs.mkdirSync(path.dirname(active));
  fs.writeFileSync(active, 'custom: true');
  expect(() => install()).toThrow(/replace-routing/);
  expect(fs.readFileSync(active, 'utf8')).toBe('custom: true');
  install({ replaceRouting: true });
  const text = fs.readFileSync(active, 'utf8').replace('read-only', 'workspace-write');
  fs.writeFileSync(active, text);
  const f = path.join(targetRoot, '.specflow/install-state.yml'),
    s = yaml.load(fs.readFileSync(f, 'utf8'));
  s.routing.installed_sha256 = runtime.sha256(text);
  fs.writeFileSync(f, yaml.dump(s));
  expect(verify().ok).toBe(false);
  expect(() => assignment.resolve(targetRoot, {}, sourceRoot)).toThrow();
});
test.each([
  { authorized: false },
  { provider: 'openrouter' },
  { billing: 'api' },
  { expiresAt: 0 },
  { paidOverages: true },
  { project: 'other' },
  { templateSha256: 'untrusted' },
  { roles: {} },
])('reject invalid selection %j before writing', (change) => {
  Object.assign(grant, change);
  pin();
  expect(() => install()).toThrow();
  expect(fs.existsSync(active)).toBe(false);
});
test('never downgrade a missing, hidden or duplicate account model', () => {
  const hidden = snapshot(account, limits, [
    model(sol),
    { ...model(astra), hidden: true },
    model('gpt-6.2-astra'),
  ]);
  expect(() => managed.checkLive(grant, 'verifier', astra, 'high', hidden)).toThrow(/unavailable/);
  expect(() => snapshot(account, limits, [model(sol), model(sol)])).toThrow(/duplicate/);
  expect(() => managed.checkLive(grant, 'verifier', sol, 'high', live)).toThrow();
  expect(() => managed.checkLive(grant, 'verifier', astra, 'medium', live)).toThrow();
  expect(() =>
    managed.checkLive(grant, 'verifier', astra, 'high', {
      ...live,
      catalogue: [{ id: astra, efforts: ['low'] }],
    }),
  ).toThrow();
});
test('account, billing, both reset windows and reserves fail closed', () => {
  for (const bad of [
    { accountHash: null },
    { creditsDisabled: false },
    { limited: true },
    { windows: [] },
    { windows: [null, null] },
    { windows: [live.windows[0], { used: 92, reset: window.resetsAt }] },
    { windows: [{ used: 0, reset: 1 }, live.windows[1]] },
  ]) {
    expect(() => managed.checkLive(grant, 'verifier', astra, 'high', { ...live, ...bad })).toThrow();
  }
  expect(snapshot({ account: { type: 'apiKey' } }, limits, [model(sol)]).accountHash).toBeNull();
  expect(snapshot(account, {}, [model(sol)]).creditsDisabled).toBeNull();
  expect(() =>
    managed.preflight(targetRoot, process.env.SPECFLOW_CODEX_GRANT_SHA256, 'planner', astra, 'xhigh', {
      OPENAI_API_KEY: 'synthetic',
    }),
  ).toThrow(/API/);
});
test('unknown or changed served model cannot become acceptance evidence', () => {
  expect(managed.identity([{ type: 'turn.completed', effective_model: astra }], astra)).toBe(astra);
  for (const rows of [
    [],
    [{ type: 'turn.failed', model: astra }],
    [{ model: astra, fallback_reason: 'limit' }],
    [{ requested_model: astra }],
    [{ model: sol }],
    [{ model: astra }, { message: { model: sol } }],
  ])
    expect(() => managed.identity(rows, astra)).toThrow(/identity/);
});
test('request and session metadata alone cannot prove a served model', () => {
  for (const event of [
    { type: 'session.configured', model: astra },
    { type: 'turn.started', model_id: astra },
    { type: 'thread.started', modelId: astra },
    { type: 'turn_context', model: astra },
    { type: 'item.completed', message: { model: astra } },
  ]) {
    expect(() => managed.identity([event, { type: 'turn.completed' }], astra)).toThrow(/identity/);
  }
});
test('completed provider responses must agree with the requested model', () => {
  const response = { type: 'response.completed', response: { status: 'completed', model: astra } };
  expect(managed.identity([response], astra)).toBe(astra);
  expect(() => managed.identity([
    { method: 'model/rerouted', params: { fromModel: astra, toModel: sol } }, response,
  ], astra)).toThrow(/identity/);
  expect(() => managed.identity([response], sol)).toThrow(/identity/);
  expect(() => managed.identity([{...response, response: {status: 'failed', model: astra}}], astra)).toThrow(/identity/);
});
test('stale grant and tampering stop re-entry', () => {
  install();
  const prior = fs.readFileSync(active, 'utf8');
  fs.appendFileSync(file, ' ');
  expect(verify().ok).toBe(false);
  expect(() => install()).toThrow(/digest/);
  expect(fs.readFileSync(active, 'utf8')).toBe(prior);
  grant.roles.verifier.model = sol;
  pin();
  expect(verify().ok).toBe(false);
  expect(() => install()).toThrow(/replace-routing/);
});

test('a pinned grant cannot originate inside the repository', () => {
  file = path.join(targetRoot, 'grant.json');
  pin();
  expect(() => install()).toThrow(/External/);
});
test('public CLI installs only with explicit replacement and never starts a model', () => {
  const cp = require('node:child_process');
  const app = path.join(sourceRoot, 'bin/specflow.js');
  const exec = (args) =>
    cp.spawnSync(process.execPath, [app, 'models', ...args], {
      cwd: targetRoot,
      env: process.env,
      encoding: 'utf8',
    });
  fs.mkdirSync(path.dirname(active));
  fs.writeFileSync(active, 'custom: true');
  expect(exec(['apply']).status).toBe(2);
  const r = exec(['apply', '--replace-routing']);
  expect(r.status).toBe(0);
  expect(JSON.parse(r.stdout).provider_invoked).toBe(false);
  expect(verify().ok).toBe(true);
});
test('provider listing and dispatch verify the same account and never accept a substituted model', () => {
  install();
  const policy = route('feature-build', '5_impl').policy;
  const fake = path.join(parent, 'codex'),
    called = path.join(parent, 'calls');
  // Synthetic transport with no real token, network or provider. The metadata
  // child runs the same protocol as the actual preflight.
  fs.writeFileSync(
    fake,
    `#!/usr/bin/env node
 const fs=require('fs');
 if(process.argv[2]==='app-server'){
  const rl=require('readline').createInterface({input:process.stdin});
  rl.on('line',line=>{
   const {method,id}=JSON.parse(line);
   if(!id)return;
   const reply={'initialize':{},'account/read':${JSON.stringify(account)},'account/rateLimits/read':${JSON.stringify(limits)},
     'model/list':{data:process.env.NO_SOL?[]:[${JSON.stringify(model(sol))}]}};
   console.log(JSON.stringify({id,result:reply[method]}));
  });
 }else if(process.argv[2]==='exec'){
  fs.appendFileSync(${JSON.stringify(called)},'call\\n');
  if(process.env.USAGE_ONLY){
    console.log(JSON.stringify({type:'thread.started',thread_id:'test-thread'}));
    console.log(JSON.stringify({type:'turn.started'}));
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:700,cached_input_tokens:600,output_tokens:45,reasoning_output_tokens:20}}));
    console.error(JSON.stringify({model:'gpt-6.2-sol'}));
    process.exitCode=Number(process.env.EXIT_CODE||0);
  }else console.log(JSON.stringify({type:'turn.completed',model:process.env.DRIFT?'gpt-6.3-astra':'gpt-6.2-sol'}));
 }else process.exit(3);`,
    { mode: 0o700 },
  );
  process.env.PATH = parent + path.delimiter + process.env.PATH;
  policy.transcript_path = path.join(parent, 'raw');
  policy.output_path = path.join(parent, 'result');
  const env = { PATH: process.env.PATH };
  const dry = runner.runAdapter({ ...policy, effective_model: sol }, { cwd: targetRoot, env, dryRun: true });
  expect(dry.entry.effective_model).toBe('unknown');
  const run = (extra) => runner.runAdapter(policy, { cwd: targetRoot, env: { ...env, ...extra } });
  expect(() =>
    runner.runAdapter({ ...policy, args: [...policy.args, '--model', 'other'] }, { cwd: targetRoot, env }),
  ).toThrow(/Invalid managed/);
  expect(() => run({ NO_SOL: '1' })).toThrow(/unavailable/);
  expect(fs.existsSync(called)).toBe(false);
  for (const [EXIT_CODE, stop_reason] of [['0', 'model_identity_unverified'], ['1', 'adapter_failed']]) {
    expect(run({ USAGE_ONLY: '1', EXIT_CODE }).entry).toMatchObject({
      requested_model: sol, effective_model: 'unknown', stop_reason, input_tokens: 700, output_tokens: 45,
    });
    expect(fs.existsSync(policy.output_path)).toBe(false);
  }
  expect(run({ DRIFT: '1' }).entry).toMatchObject({
    stop_reason: 'model_identity_unverified', effective_model: 'unknown',
  });
  expect(fs.existsSync(policy.output_path)).toBe(false);
  const result = run({});
  expect(result.status).toBe('gate_rerun_required');
  expect(result.entry).toMatchObject({
    effective_model: sol,
    requested_model: sol,
    billing: 'subscription_cli',
    grant_sha256: process.env.SPECFLOW_CODEX_GRANT_SHA256,
  });
  expect(fs.readFileSync(called, 'utf8')).toBe('call\n'.repeat(4));
});

test('copied runtime verifies the managed template from its embedded kit and rejects drift', () => {
  install();
  const embedded = path.join(targetRoot, 'scripts/runtime-resources');
  fs.mkdirSync(embedded, { recursive: true });
  fs.copyFileSync(path.join(sourceRoot, 'package.json'), path.join(embedded, 'package.json'));
  for (const dir of ['loops', 'adapter-policies']) {
    fs.cpSync(path.join(sourceRoot, 'templates', dir), path.join(embedded, 'templates', dir), {
      recursive: true,
    });
  }
  expect(runtime.verifyRuntimeRouting({ sourceRoot: targetRoot, targetRoot }).ok).toBe(true);
  fs.appendFileSync(path.join(embedded, 'templates/adapter-policies', runtime.RUNTIMES.codex), ' ');
  expect(runtime.verifyRuntimeRouting({ sourceRoot: targetRoot, targetRoot }).ok).toBe(false);
});

describe('shared weekly ChatGPT Pro allowance', () => {
  const pro = { account: { ...account.account, planType: 'pro' } };
  const bucket = {
    planType: 'pro',
    limitId: 'codex',
    primary: { ...window, windowDurationMins: 10080 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false, balance: '0' },
  };
  const read = (update = {}, who = pro) =>
    snapshot(who, { rateLimits: { ...bucket, ...update } }, [model(astra)]);
  function check(data) {
    managed.checkLive({ ...grant, accountHash: read().accountHash }, 'verifier', astra, 'high', data);
  }
  test('admits explicit weekly-only evidence and enforces the reserve exactly', () => {
    expect(read().windows).toHaveLength(1);
    check(read());
    expect(() => check(read({ primary: { ...bucket.primary, usedPercent: 92 } }))).toThrow(/headroom/);
    expect(() => check(read({ primary: { ...bucket.primary, resetsAt: 1 } }))).toThrow(/headroom/);
  });
  test('a second window is always enforced', () => {
    check(read({ secondary: { ...window, windowDurationMins: 300 } }));
    expect(() => check(read({ secondary: { ...window, usedPercent: 100 } }))).toThrow(/headroom/);
  });
  test.each([
    { primary: null }, { primary: window }, { primary: { ...window, windowDurationMins: 300 } },
    { secondary: undefined }, { secondary: false }, { limitId: 'other' }, { planType: 'plus' },
    { credits: null }, { credits: { ...bucket.credits, balance: undefined } },
    { credits: { ...bucket.credits, balance: '12' } }, { spendControlReached: true },
  ])('refuses incomplete or conflicting evidence %j', (update) => {
    expect(() => check(read(update))).toThrow(/headroom/);
  });
  test('does not infer a unified plan for a different account', () => {
    expect(read({}, account).weeklyOnly).toBe(false);
    expect(() => check(read({}, account))).toThrow(/headroom/);
  });
});
