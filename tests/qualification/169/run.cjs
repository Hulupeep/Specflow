// One immutable comparison per output directory. Transcripts stay private.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {runAdapter} = require('../../../scripts/specflow-runner.cjs');
const tasks = require('./tasks.json');
const cohorts = { openai: 'gpt-6-sol', ollama: 'gpt-oss:20b', openrouter: 'z-ai/glm-5.3:free' };
const [out, hostGate] = process.argv.slice(2);
if (!out || !path.isAbsolute(out) || !hostGate || !path.isAbsolute(hostGate)) throw Error('Supply a new absolute results directory and trusted admission executable');
fs.mkdirSync(out, {mode:0o700});
const native = spawnSync('which',['codex'],{encoding:'utf8'}).stdout.trim();
if (!native) throw Error('Native Codex CLI required');
const bin = path.join(out,'bin');
fs.mkdirSync(bin);
fs.symlinkSync(native,path.join(bin,'codex-native'));
fs.symlinkSync(path.join(__dirname,'isolated-codex'),path.join(bin,'codex'));
const rows = [];
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
for (const [provider, model] of Object.entries(cohorts)) {
  for (const task of tasks) {
    const dir = path.join(out, provider + '-' + task.id);
    fs.mkdirSync(dir);
    const policy = {id:'qualification-169', provider:'codex-exec', command:'codex', role:'implementer',
      codex_provider:provider, requested_model:model, admission_argv:[hostGate, provider],
      args:[], denied_tools:[], never_without_human:['git push','merge'], timeout_seconds:90,
      prompt:task.prompt, transcript_path:path.join(dir,'events.jsonl'), output_path:path.join(dir,'answer.json')};
    const env = Object.fromEntries(['PATH','HOME','CODEX_HOME','LANG','TMPDIR','SSL_CERT_FILE']
      .filter(key => process.env[key]).map(key => [key,process.env[key]]));
    env.PATH = bin + ':/usr/local/bin:/usr/bin:/bin';
    const nativeHome = env.CODEX_HOME || path.join(env.HOME,'.codex');
    env.CODEX_HOME = path.join(dir,'codex');
    fs.mkdirSync(env.CODEX_HOME,{mode:0o700});
    if (provider === 'openai' && fs.existsSync(path.join(nativeHome,'auth.json'))) {
      env.TRIAL_AUTH_FILE = fs.realpathSync(path.join(nativeHome,'auth.json'));
      fs.symlinkSync(env.TRIAL_AUTH_FILE,path.join(env.CODEX_HOME,'auth.json'));
    }
    if (provider === 'openrouter' && process.env.OPENROUTER_API_KEY) env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
    const start = Date.now();
    let result;
    try {
      result = runAdapter(policy,{cwd:dir,env,stage:'5_impl'});
    } finally {
      if (env.TRIAL_AUTH_FILE) fs.unlinkSync(path.join(env.CODEX_HOME,'auth.json'));
    }
    const r = result.entry;
    const output = fs.existsSync(policy.output_path) ? fs.readFileSync(policy.output_path) : null;
    const checked = output !== null && result.status === 'gate_rerun_required';
    const oracle = checked && spawnSync('python3',[path.join(__dirname,'oracle.py'), task.id],
      {input:output, timeout:3000}).status === 0;
    rows.push({started_at:new Date(start).toISOString(), stage:'5_impl', task:task.id, provider, requested_model:model, requested_endpoint:r.requested_endpoint,
      effective_model:r.effective_model, effective_provider:r.effective_provider, effective_endpoint:r.effective_endpoint,
      provider_response_id:r.provider_response_id ?? null, input_tokens:r.input_tokens, output_tokens:r.output_tokens,total_tokens:r.total_tokens,
      estimated_cost_usd:r.estimated_cost_usd,elapsed_ms:Date.now()-start, provider_elapsed_ms:r.elapsed_ms,
      status:result.status, stop_reason:r.stop_reason, admission_exit_code:r.admission_exit_code ?? null,
      exit_code:r.exit_code ?? null, oracle:checked ? oracle : null,
      answer_sha256:output ? digest(output) : null, prompt_sha256:digest(task.prompt),
      transcript_sha256:fs.existsSync(policy.transcript_path) ? digest(fs.readFileSync(policy.transcript_path)) : null,
      accepted:oracle && r.effective_model===model && r.effective_provider===provider, repairs:0, fallback_calls:0});
    fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(rows,null,2)+'\n');
  }
}
