const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');
const runner = require('../../scripts/specflow-runner.cjs');
const { fixture } = require('../helpers/spec-density');

const profile = path.resolve(__dirname, '../../templates/adapter-policies/claude-split-qualification.yml');
const criterion = 'Return the sorted unique numbers in [8,2,8].';
const answer = '[2,8]';
const frontier = 'claude-opus-5-5';
const coder = 'claude-sonnet-5-5';

test.each(['baseline', 'split', 'overload', 'interrupted', 'unexpected model'])('%s uses the same oracle and isolated native CLI fixture', scenario => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-route-'));
  try {
    const contract = path.join(dir, 'run-contract.yaml');
    const ledger = path.join(dir, 'ledger.jsonl');
    const prompt = path.join(dir, 'acceptance.txt');
    fs.writeFileSync(prompt, criterion);
    const stage = '2_contract';
    fs.writeFileSync(contract, yaml.dump({ run_contract: {
      ...fixture(dir), loop: 'feature-build', goal: criterion, input_artifact: 'synthetic-claim',
      path: 'templates/QA/loops/feature-build.yaml', current_stage_or_rail: stage,
      next_gate: 'verify result', durable_evidence: [contract, ledger], stop_condition: 'handoff',
      never_without_human: ['merge'], storage: {contract_path: contract, ledger_path: ledger},
    }}));
    const adapterRouting = path.join(dir, 'routing.yml');
    const doc = yaml.load(fs.readFileSync(profile, 'utf8'));
    const policy = doc.policies.coder.adapter_policy;
    policy.max_budget_usd = 0.1; // Synthetic grant; the only executable on PATH is the fixture.
    policy.transcript_path = path.join(dir, 'events.jsonl');
    policy.output_path = path.join(dir, 'answer.txt');
    if (scenario === 'baseline') {
      policy.requested_model = frontier;
      delete policy.fallback_model;
      delete policy.bounded_fallback;
    }
    fs.writeFileSync(adapterRouting, yaml.dump(doc));
    // Keep the extensionless Node fixture CommonJS even inside an ESM product worktree.
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}');
    const executable = path.join(dir, 'claude');
    const calls = path.join(dir, 'calls');
    fs.writeFileSync(executable, [
      '#!' + process.execPath,
      "const fs = require('fs'); const args = process.argv.slice(2);",
      "const arg = flag => args.includes(flag) ? args[args.indexOf(flag)+1] : null;",
      'fs.appendFileSync(' + JSON.stringify(calls) + ', JSON.stringify(args) + "\\n");',
      "const emit = e => console.log(JSON.stringify(e));",
      "emit({type:'system',subtype:'init',model:arg('--model')});",
      scenario === 'interrupted' ? 'process.exit(1);' : '',
      "let model = arg('--model');",
      scenario === 'overload' ? "emit({type:'system',fallback_reason:'overloaded'}); model = arg('--fallback-model');" : '',
      scenario === 'unexpected model' ? "model = 'unlisted';" : '',
      "emit({type:'assistant',message:{model}});",
      "emit({type:'result',subtype:'success',result:'[2,8]',usage:{input_tokens:4,output_tokens:2,cache_read_input_tokens:1}});",
    ].join('\n'), {mode:0o700});
    // Spawn a fresh runner with only the stand-in on PATH and no inherited credentials.
    function execute(options) {
      const modulePath = require.resolve('../../scripts/specflow-runner.cjs');
      const code = 'const runner = require(process.argv[1]); console.log(JSON.stringify(runner.runLoop(JSON.parse(process.argv[2]))));';
      const out = require('child_process').execFileSync(process.execPath, ['-e', code, modulePath, JSON.stringify(options)],
        {env:{PATH:dir}, encoding:'utf8'});
      return JSON.parse(out);
    }
    const run = {slug:'qualification', loop:'feature-build', contract, ledger, prompt, adapterRouting};
    expect(execute(run).status).toBe('model_confirmation_required');
    expect(fs.existsSync(calls)).toBe(false);
    const result = execute({...run, confirmModels:true});
    const failed = ['interrupted','unexpected model'].includes(scenario);
    expect(result.status).toBe(failed ? 'adapter_failed' : 'gate_rerun_required');
    const args = JSON.parse(fs.readFileSync(calls, 'utf8'));
    expect(args.at(-1)).toBe(criterion);
    expect(args[args.indexOf('--max-budget-usd')+1]).toBe('0.1');
    expect(args.includes('--fallback-model')).toBe(scenario !== 'baseline');
    if (!failed) {
      expect(result.entry.effective_model).toBe(scenario === 'split' ? coder : frontier);
      expect(JSON.parse(fs.readFileSync(policy.output_path,'utf8'))).toEqual(JSON.parse(answer));
      expect(result.entry.total_tokens).toBe(7);
      if (scenario === 'overload') expect(result.entry.fallback_refusal_reason).toBe('overloaded');
    } else expect(fs.existsSync(policy.output_path)).toBe(false);
    if (scenario !== 'baseline') {
      expect(execute(run).status).toBe('adapter_attempt_reserved');
      expect(fs.readFileSync(calls,'utf8').trim().split('\n')).toHaveLength(1);
    }
    if (!failed) {
      // Resume through the owning evidence check in the same run without invoking the maker.
      const evidence = path.join(dir, 'stage-evidence.json');
      const oracle = path.join(dir, 'oracle.cjs');
      fs.writeFileSync(oracle, "require('node:assert/strict').deepEqual(JSON.parse(require('fs').readFileSync(process.argv[2])), [2,8]);");
      fs.writeFileSync(evidence, JSON.stringify({stage_evidence:{
        schema_version:1, stage, artifacts:[{path:policy.output_path,sha256:result.entry.output_sha256}],
        checks:[{name:'sorted unique result',command:[process.execPath,oracle,policy.output_path].join(' ')}],
      }}));
      expect(execute({...run,stageEvidence:evidence,noAdapterRouting:true}).status).toBe('gate_passed');
      expect(fs.readFileSync(calls,'utf8').trim().split('\n')).toHaveLength(1);
    }
  } finally {
    fs.rmSync(dir, {recursive:true,force:true});
  }
});

test('the qualification profile resolves native roles and requires an owner budget before use', () => {
  for (const [loop, stage, role, model] of [
    ['spec-build','discover','planner',frontier], ['feature-build','5_impl','implementer',coder],
    ['feature-build','5_review','verifier',frontier],
  ]) {
    const route = runner.resolveAdapterRouting({adapterRouting: profile},{loop,current_stage_or_rail:stage});
    expect(route.confirmationRequired).toBe(true);
    expect(route.policy).toMatchObject({role, requested_model:model, session_id:null});
    expect(() => runner.buildAdapterCommand(route.policy)).toThrow(/cap/);
    if (role === 'verifier') expect(route.policy.fallback_model).toBeNull();
  }
});

test('bounded fallback refuses wider caller flags, missing authority, an unsupported adapter and a missing cap', () => {
  const {policy} = runner.resolveAdapterRouting({adapterRouting:profile},{loop:'feature-build',current_stage_or_rail:'5_impl'});
  for (const extra of [{billing:'unknown'}, {provider:'codex-exec'}, {max_budget_usd:undefined},
    {session_id:'earlier'}, {args:[...policy.args, '--fallback-model', 'unlisted']}]) {
    expect(() => runner.buildAdapterCommand({...policy,max_budget_usd:1,...extra})).toThrow();
  }
});
