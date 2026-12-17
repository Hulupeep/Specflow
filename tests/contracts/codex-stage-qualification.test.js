const {buildAdapterCommand, runAdapter} = require('../../scripts/specflow-runner.cjs');
const q = require('../../scripts/codex-qualification.cjs');
const tasks = require('../qualification/169/tasks.json');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const base = {provider:'codex-exec',command:'codex',codex_provider:'ollama',requested_model:'gpt-oss:20b',
  args:[],admission_argv:['false'],never_without_human:[],transcript_path:'/unused',output_path:'/unused'};

test('local route uses native OSS and denial stops before inference', () => {
  expect(buildAdapterCommand(base).args).toEqual(expect.arrayContaining(['--oss','--local-provider','ollama']));
  expect(runAdapter(base).status).toBe('adapter_unavailable');
});
test('OpenRouter pins its Responses endpoint, key reference and free model', () => {
  const policy = {...base,codex_provider:'openrouter',requested_model:'z-ai/glm-5.3:free'};
  expect(buildAdapterCommand(policy).args).toContain('model_providers.openrouter.env_key="OPENROUTER_API_KEY"');
  for (const change of [{requested_model:'auto'}, {fallback_model:'paid'}, {args:['--profile','ambient']},
    {admission_argv:[]}, {profile:'ambient'}]) expect(() => buildAdapterCommand({...policy,...change})).toThrow();
});
test('only completed response metadata establishes serving identity', () => {
  expect(q.observed([{type:'thread.started',model:'advertised'}]).effective_model).toBe('unknown');
  expect(q.observed([{type:'response.completed',response:{model:'actual',provider:'host'}}]))
    .toMatchObject({effective_model:'actual',effective_provider:'host'});
});
test.each(tasks)('frozen oracle rejects the original query and accepts a repair for $id', task => {
  const oracle = sql => spawnSync('python3',[path.resolve(__dirname,'../qualification/169/oracle.py'),task.id],
    {input:JSON.stringify({sql})}).status;
  expect(oracle(task.prompt.split('Repair this query: ')[1].split('. The SQLite')[0])).toBe(1);
  expect(oracle(task.id === 'specflow-stage-order' ? 'SELECT stage FROM stages WHERE required=1 ORDER BY ordinal,stage'
    : "SELECT coalesce(url,'about:blank') FROM tabs WHERE stax='demo' ORDER BY position,id")).toBe(0);
  expect(oracle('DELETE FROM tabs')).toBe(1);
});

test('native process receipt binds the approved argv to observed response and usage', () => {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'codex-route-'));
  const original = process.env.PATH;
  try {
    fs.writeFileSync(path.join(dir,'codex'), '#!'+process.execPath+'\n'+[
      "console.log(JSON.stringify({type:'response.completed',response:{model:'actual',provider:'host',usage:{input_tokens:3,output_tokens:2}}}));",
      "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'fixture answer'}}));",
    ].join('\n'),{mode:0o700});
    process.env.PATH = dir + path.delimiter + original;
    const policy = {...base,timeout_seconds:3,admission_argv:['true'], transcript_path:path.join(dir,'events'),
      output_path:path.join(dir,'out'), effective_model:'configured'};
    const {entry, status} = runAdapter(policy,{cwd:dir});
    expect(status).toBe('gate_rerun_required');
    expect(entry).toMatchObject({requested_provider:'ollama',requested_endpoint:'http://127.0.0.1:11434/v1',
      effective_model:'actual',effective_provider:'host',effective_endpoint:null,estimated_cost_usd:null,total_tokens:5});
    fs.unlinkSync(policy.output_path);
    const denied = runAdapter({...policy, admission_argv:['false']},{cwd:dir});
    expect(denied.entry).toMatchObject({stop_reason:'qualification_admission_denied',effective_model:'unknown'});
    expect(fs.existsSync(policy.output_path)).toBe(false);
  } finally {
    process.env.PATH = original;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('wire metadata survives native JSONL omissions while the raw response stays private', () => {
  const prefix = '2026-12-17T00:00:00Z TRACE codex_api::sse::responses: SSE event: ';
  const event = {type:'response.completed', response:{id:'gen-123',model:'served',provider:'host',
    output:['private payload'],usage:{cost:0}}};
  const trace = q.transportReceipt(prefix+JSON.stringify(event)+'\nnormal diagnostic');
  expect(trace.stderr).toBe('normal diagnostic');
  expect(JSON.stringify(trace)).not.toContain('private payload');
  expect(q.observed([],trace.response)).toMatchObject({effective_model:'served',effective_provider:'host',
    provider_response_id:'gen-123',estimated_cost_usd:0});
  expect(q.transportReceipt('tool output: '+prefix+JSON.stringify(event)).response).toBeNull();
});

test('OpenRouter verification binds the generation, frozen model variant, usage, zero cost and SQL oracle', () => {
  const {reconcile} = require('../qualification/169/verify-openrouter.cjs');
  const row = {requested_model:'a/b:free',effective_model:'a/b:free',requested_endpoint:'https://openrouter.ai/api/v1',
    oracle:true,status:'gate_rerun_required',provider_response_id:'gen-1',input_tokens:4,output_tokens:2};
  const catalogue = [{id:'a/b:free',canonical_slug:'a/b-1'}];
  const receipt = {id:'gen-1',model:'a/b-1:free',provider_name:'Host',cancelled:false,finish_reason:'stop',
    total_cost:0,native_tokens_prompt:4,native_tokens_completion:2};
  expect(reconcile(row,receipt,catalogue,true).matched).toBe(true);
  for (const change of [{id:'gen-2'},{total_cost:1},{model:'a/b-1'},{native_tokens_prompt:0}]) {
    expect(reconcile(row,{...receipt,...change},catalogue,true).matched).toBe(false);
  }
  expect(reconcile(row,receipt,catalogue,false).matched).toBe(false);
  expect(reconcile({...row,oracle:false},receipt,catalogue,true).matched).toBe(false);
});
