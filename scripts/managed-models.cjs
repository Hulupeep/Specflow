'use strict';

// #1609 discovers models. Only the local provider can tell us what this
// account can select. Nothing below contacts a provider or grants consent.
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const yaml = require('./vendor/js-yaml/js-yaml.cjs');
const roles = ['planner', 'implementer', 'reviewer'];
const modelId = /^(?:gpt-|codex-|o[134](?:-|$))[a-z0-9._-]{0,90}$/;
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function catalogue() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = path.join(home, 'models_cache.json');
  const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  const seen = new Set();
  const models = [];
  if (!Array.isArray(cache.models)) throw Error('Malformed Codex account catalogue');
  for (const entry of cache.models) {
    if (entry.visibility !== 'list' || entry.supported_in_api !== true) continue;
    const id = entry.slug;
    if (typeof id !== 'string' || !modelId.test(id) || seen.has(id)) throw Error('Invalid or duplicate Codex model ID');
    seen.add(id);
    const efforts = (entry.supported_reasoning_levels || []).map(x => x.effort);
    if (!efforts.length || efforts.some(e => typeof e !== 'string')) throw Error('Invalid effort list for ' + id);
    models.push({id, efforts});
  }
  if (!models.length) throw Error('No selectable models in this Codex account catalogue');
  return {provider: 'codex', fetched_at: cache.fetched_at || null, models};
}

function validateSelection(selection) {
  if (!selection || Object.keys(selection).sort().join(',') !== 'implementer,planner,reviewer' ||
      roles.some(r => typeof selection[r] !== 'string' || !modelId.test(selection[r]))) {
    throw Error('Specify exactly one Codex model ID for planner, implementer and reviewer');
  }
}

// Rebuild from trusted package bytes. The target supplies only three IDs.
// No editable YAML, CLI arguments or claimed hashes are accepted as policy.
function render(template, selection, account) {
  validateSelection(selection);
  const profile = yaml.load(template.toString('utf8'));
  if (profile.routing_profile.runtime !== 'codex' || profile.defaults.confirm_models !== true) {
    throw Error('Expected the managed Codex template with confirmation enabled');
  }
  profile.defaults.reason = 'Confirm selected Codex models before consuming plan quota or credits.';
  profile.routing_profile.id = 'codex-managed-selection';
  const assigned = new Set();
  for (const {adapter_policy: p} of Object.values(profile.policies)) {
    const role = p.role === 'verifier' ? 'reviewer' : p.role;
    if (!roles.includes(role) || p.provider !== 'codex-exec') throw Error('Unsupported managed policy');
    const id = selection[role];
    if (account && !account.models.some(m => m.id === id && m.efforts.includes(p.effort))) {
      throw Error(role + ': ' + id + ' is unavailable at ' + p.effort + ' on this Codex account');
    }
    assigned.add(role);
    p.model = p.requested_model = id;
  }
  if (assigned.size !== roles.length) throw Error('Incomplete managed role mapping');
  return Buffer.from(yaml.dump(profile, {lineWidth: 120, noRefs: true}));
}

function localFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) throw Error('Unsafe routing file: ' + file);
  return fs.readFileSync(file);
}

function select(targetRoot, sourceRoot, selection, expected, apply) {
  const root = fs.realpathSync(targetRoot);
  const routing = require('./runtime-routing.cjs');
  if (apply && require('./duo-runtime.cjs').unfinished(root).length) {
    throw Error('Finish or isolate pending runs before changing model selection');
  }
  const checked = routing.verifyRuntimeRouting({targetRoot: root, sourceRoot});
  if (!checked.ok || checked.runtime !== 'codex') throw Error(checked.error || 'Install the Codex runtime first');
  const dir = path.join(root, '.specflow');
  const active = path.join(dir,'adapter-routing.yml'), stateFile = path.join(dir,'install-state.yml');
  const before = localFile(active), stateBytes = localFile(stateFile);
  const state = yaml.load(stateBytes.toString('utf8'));
  const template = localFile(path.join(sourceRoot,'templates','adapter-policies',routing.RUNTIMES.codex));
  const next = render(template, selection, catalogue());
  routing.validateRoleRoutes(yaml.load(next.toString()), sourceRoot);
  const result = {status: 'preview', provider_invoked:false, selection, previous_sha256:sha(before),
    installed_sha256:sha(next), replaces_custom: checked.status !== 'ok', confirmation_required:true,
    reviewer_sandbox:'read-only'};
  if (!apply) return result;
  if (expected !== sha(before)) throw Error('Preview and acknowledge the current profile SHA-256 before applying');
  if (state.routing.template_sha256 !== sha(template) || state.routing.runtime !== 'codex') throw Error('Template changed');
  const updated = {...state, routing:{...state.routing, managed:true, installed_sha256:sha(next), selection}};
  const newState = yaml.dump(updated,{lineWidth:120,noRefs:true});
  // Both files are checked by admission. A crash between renames must fail closed.
  return require('./duo-runtime.cjs').lock(root, () => {
    if (require('./duo-runtime.cjs').unfinished(root).length) throw Error('Pending run during selection');
    const tmp = fs.mkdtempSync(path.join(dir,'.select-'));
    try {
      fs.writeFileSync(path.join(tmp,'profile'),next);
      fs.writeFileSync(path.join(tmp,'state'),newState);
      if (!localFile(active).equals(before) || !localFile(stateFile).equals(stateBytes)) throw Error('Routing changed during selection');
      fs.renameSync(path.join(tmp,'profile'), active);
      try {
        fs.renameSync(path.join(tmp,'state'),stateFile);
      } catch (error) {
        if (localFile(active).equals(next)) fs.writeFileSync(active,before);
        throw error;
      }
    } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
    return {...result,status:'selected'};
  });
}

function cli([action,...args], sourceRoot) {
  try {
    let result;
    if (action === 'list' && !args.length) result = {...catalogue(),provider_invoked:false};
    else if (action === 'select') {
      const flags = new Map();
      while (args.length) {
        const flag = args.shift();
        if (flags.has(flag) || !['--target','--planner','--implementer','--reviewer','--apply','--expect-profile'].includes(flag)) throw Error('Invalid or duplicate option ' + flag);
        const value = flag === '--apply' ? true : args.shift();
        if (!value || (typeof value === 'string' && value.startsWith('--'))) throw Error('Missing value for ' + flag);
        flags.set(flag,value);
      }
      result = select(flags.get('--target') || '.',sourceRoot,
        Object.fromEntries(roles.map(role => [role, flags.get('--'+role)])),
        flags.get('--expect-profile'),flags.has('--apply'));
    } else throw Error('Use specflow models list or specflow models select --planner ID --implementer ID --reviewer ID [--target DIR] [--apply --expect-profile SHA256]');
    console.log(JSON.stringify(result,null,2));
    return 0;
  } catch (error) { console.error(error.message); return 1; }
}
module.exports = {catalogue, render, select, cli};
