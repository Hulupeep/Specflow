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
