const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');
const {spawnSync} = require('node:child_process');
const routing = require('../../scripts/runtime-routing.cjs');
const models = require('../../scripts/managed-models.cjs');
const review = require('../../scripts/review-assignment.cjs');
const runner = require('../../scripts/specflow-runner.cjs');
const source = path.resolve(__dirname,'../..');
const original = process.env.CODEX_HOME;
const choice = {planner:'gpt-6.3-astra',implementer:'gpt-6.2-sol',reviewer:'gpt-6-sol'};
let root, active, state, cache;
const read = f => fs.readFileSync(f,'utf8');
const digest = () => routing.sha256(read(active));
const install = () => routing.installRuntimeRouting({targetRoot:root,sourceRoot:source,runtime:'codex',interactive:false});
const apply = (c=choice) => models.select(root,source,c,digest(),true);
const resolve = () => review.resolve(root,{profile:{}},source);
function catalogue(ids=Object.values(choice)) {
  fs.writeFileSync(cache,JSON.stringify({models:ids.map(slug=>({slug,visibility:'list',supported_in_api:true,
    supported_reasoning_levels:['medium','high','xhigh'].map(effort=>({effort}))}))}));
}
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'managed-codex-'));
  active=path.join(root,'.specflow/adapter-routing.yml');
  state=path.join(root,'.specflow/install-state.yml');
  process.env.CODEX_HOME=fs.mkdtempSync(path.join(os.tmpdir(),'account-codex-'));
  cache=path.join(process.env.CODEX_HOME,'models_cache.json');
  catalogue(); install();
});
afterEach(()=>{
  fs.rmSync(root,{recursive:true,force:true});
  fs.rmSync(process.env.CODEX_HOME,{recursive:true,force:true});
  if(original===undefined)delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME=original;
});
test('list and preview do not write or invoke a provider, apply requires the current fingerprint',()=>{
  const before=read(state), hash=digest();
  const result=models.select(root,source,choice);
  expect(result).toMatchObject({previous_sha256:hash,status:'preview',provider_invoked:false,confirmation_required:true});
  expect(()=>models.select(root,source,choice,'0'.repeat(64),true)).toThrow(/acknowledge/);
  expect([read(state),digest()]).toEqual([before,hash]);
  const cmd=spawnSync(process.execPath,[path.join(source,'bin/specflow.js'),'models','list'],
    {encoding:'utf8',env:{...process.env,PATH:root,SPECFLOW_KIT_CHECK:'0'}});
  expect(cmd.status).toBe(0);
  expect(JSON.parse(cmd.stdout).models.map(m=>m.id)).toEqual(Object.values(choice));
});
test('role-specific IDs reach the real adapter and a fresh, read-only native reviewer',()=>{
  apply();
  for(const [loop,stage,role,effort] of [['spec-build','discover','planner','xhigh'],
      ['feature-build','5_impl','implementer','medium'],['feature-build','5_review','reviewer','high']]){
    const b=runner.modelRoutingBriefing({adapterRouting:active},{loop,current_stage_or_rail:stage});
    expect(b).toMatchObject({requested_model:choice[role],effort,confirmation_required:true});
  }
  const a=resolve();
  expect(a).toMatchObject({reviewer_model:choice.reviewer,reviewer_effort:'high',method:'fresh-native'});
  const args=require('../../scripts/duo-build.cjs').invocation('claude-code',root,null,a.reviewer_model,{reviewerEffort:a.reviewer_effort}).args;
  expect(args).toEqual(expect.arrayContaining(['read-only','--ephemeral','--ignore-user-config',choice.reviewer,'model_reasoning_effort="high"']));
  expect(args).not.toContain('workspace-write');
  install(); expect(resolve()).toEqual(a);
  apply({...choice,reviewer:choice.planner});
  expect(()=>review.validate(root,a)).toThrow(/changed/);
});
test('rejects permission changes even with newly computed project hashes',()=>{
  apply();
  const edited=read(active).replace('read-only','workspace-write');
  expect(edited).not.toBe(read(active));
  fs.writeFileSync(active,edited);
  const x=yaml.load(read(state)); x.routing.installed_sha256=digest();
  fs.writeFileSync(state,yaml.dump(x));
  expect(()=>resolve()).toThrow(/trusted role template/);
});
test.each(['hide','unsupported','effort','duplicate','unsafe','missing'])('rejects unavailable selection %s',scenario=>{
  const data=JSON.parse(read(cache)), first=data.models[0];
  if(scenario==='hide')first.visibility='hide';
  if(scenario==='unsupported')first.supported_in_api=false;
  if(scenario==='effort')first.supported_reasoning_levels=[{effort:'low'}];
  if(scenario==='duplicate')data.models.push(first);
  if(scenario==='unsafe')first.slug='gpt-6 --config';
  fs.writeFileSync(cache,JSON.stringify(data));
  if(scenario==='missing')fs.unlinkSync(cache);
  const before=[digest(),read(state)];
  expect(()=>apply()).toThrow();
  expect([digest(),read(state)]).toEqual(before);
});
test('unavailable reviewer stops new assignment without changing the existing profile',()=>{
  apply(); const before=digest(), issued=resolve();
  catalogue([choice.planner,choice.implementer]);
  expect(()=>resolve()).toThrow(/unavailable/);
  expect(()=>review.restore(root,issued)).toThrow(/unavailable/);
  expect(digest()).toBe(before);
  expect(routing.verifyRuntimeRouting({targetRoot:root}).ok).toBe(true);
});
test('a project-specific policy is not automatically promoted and preview stays read only',()=>{
  fs.appendFileSync(active,'\n# custom\n');install();
  const old=digest();
  expect(()=>resolve()).toThrow(/custom/i);
  expect(models.select(root,source,choice).replaces_custom).toBe(true);
  expect(digest()).toEqual(old);
  apply();expect(resolve().reviewer_model).toBe(choice.reviewer);
});
test('cannot edit a linked profile or change the Claude runtime with a Codex selection',()=>{
  routing.installRuntimeRouting({targetRoot:root,sourceRoot:source,runtime:'claude-code'});
  expect(()=>apply()).toThrow(/Codex runtime/);
  install();fs.renameSync(active,active+'.original');fs.symlinkSync(active+'.original',active);
  expect(()=>apply()).toThrow(/Unsafe routing/);
});
test('a concurrent installer or pending review prevents switching',()=>{
  const before=digest();
  const duo=path.join(root,'.specflow/duo');
  fs.mkdirSync(path.join(duo,'installer.lock'),{recursive:true});
  expect(()=>apply()).toThrow(/lock active/);
  fs.rmdirSync(path.join(duo,'installer.lock'));
  fs.mkdirSync(path.join(duo,'unfinished'));
  fs.writeFileSync(path.join(duo,'unfinished/run.json'),'{}');
  expect(()=>apply()).toThrow(/pending runs/);
  expect(digest()).toBe(before);
});
test('restoring selected assignments rechecks the approved model and effort',()=>{
  apply();const a=resolve();
  expect(review.restore(root,JSON.parse(JSON.stringify(a)))).toEqual(a);
  expect(()=>review.restore(root,{...a,reviewer_model:choice.planner})).toThrow(/changed/);
  expect(()=>review.restore(root,{...a,reviewer_effort:'low'})).toThrow(/changed/);
});
