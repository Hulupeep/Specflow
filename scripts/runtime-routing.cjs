#!/usr/bin/env node

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const yaml = require('./vendor/js-yaml/js-yaml.cjs');

const RUNTIMES = {
  codex: 'codex-gpt56-sol-routing.yml',
  'claude-code': 'claude-code-large-routing.yml',
  antigravity: 'antigravity-routing.yml',
};
const STATE_SCHEMA_VERSION = 1;

// Mechanical gates deliberately have no model assignment. Read the real path,
// rather than accepting a route merely because a policy with that name exists.
function validateRoleRoutes(profile, sourceRoot, { requireComplete = true } = {}) {
  const required = { 'spec-build': ['discover','draft','adversary','tickets'], 'feature-build': ['2_contract','3_e2e','4_oracle','5_impl','5_review'] };
  for(const loop of Object.keys(profile.routes||{}))if(!Object.hasOwn(required,loop))throw Error(`Orphan routing loop: ${loop}`);
  for (const [loop, stages] of Object.entries(required)) {
    const canonical=path.join(sourceRoot,'templates/loops',loop+'.yaml');
    const file=fs.existsSync(canonical)?canonical:path.join(sourceRoot,'QA/loops',loop+'.yaml');
    const definition = readYaml(file), real = new Set((definition.stages || definition.rails || []).map(s => s.id));
    const routes = profile.routes?.[loop] || {};
    for (const stage of Object.keys(routes)) {
      if (!real.has(stage) || /^GATE_/.test(stage)) throw Error(`Orphan or mechanical route: ${loop}.${stage}`);
      const id = typeof routes[stage] === 'string' ? routes[stage] : routes[stage]?.policy;
      if (!profile.policies?.[id]?.adapter_policy) throw Error(`Missing policy for ${loop}.${stage}: ${id}`);
    }
    if (requireComplete) for (const stage of stages) if (!routes[stage]) throw Error(`Missing generative role: ${loop}.${stage}`);
  }
  if (requireComplete) {
    const review = profile.routing_profile?.normal_review;
    if (review?.method !== 'fresh-native' || !profile.policies?.[review.policy]?.adapter_policy) throw Error('Missing fresh-native critic assignment');
    const expected = profile.routing_profile.runtime === 'codex'
      ? 'codex-exec'
      : profile.routing_profile.runtime === 'antigravity'
        ? 'agy-print'
        : 'claude-print';
    for (const entry of Object.values(profile.policies)) if (entry.adapter_policy?.provider !== expected) throw Error('Host profile requires another runtime provider');
  }
  return { ok: true };
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function readYaml(file) {
  return yaml.load(fs.readFileSync(file, 'utf8'));
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function semanticFingerprint(file) {
  return sha256(JSON.stringify(stableValue(readYaml(file))));
}

function atomicWrite(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, contents, 'utf8');
  fs.renameSync(temporary, file);
}

function packageVersion(sourceRoot) {
  return JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8')).version;
}

function runtimeError(value) {
  const detail = value ? `unknown runtime "${value}"` : 'runtime is required in non-interactive mode';
  return new Error(`${detail}; use --runtime codex|claude-code|antigravity or set SPECFLOW_RUNTIME\n` +
    'npx @colmbyrne/specflow init . --runtime codex\n' +
    'npx @colmbyrne/specflow init . --runtime claude-code\n' +
    'npx @colmbyrne/specflow init . --runtime antigravity');
}

function detectRuntime(env = process.env) {
  const signals = [];
  if (Object.hasOwn(RUNTIMES, env.SPECFLOW_RUNTIME)) signals.push(['SPECFLOW_RUNTIME', env.SPECFLOW_RUNTIME]);
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(env.CODEX_THREAD_ID || '')) signals.push(['CODEX_THREAD_ID', 'codex']);
  if (env.CLAUDECODE === '1') signals.push(['CLAUDECODE', 'claude-code']);
  const hosts = [...new Set(signals.map(row => row[1]))];
  return { requested: 'auto', detected: hosts.length === 1 ? hosts[0] : null, signals: signals.map(row => row[0]), ambiguous: hosts.length > 1 };
}

function resolveRuntime(options = {}) {
  const explicit = options.runtime || options.envRuntime;
  if (explicit === 'auto') {
    const env = options.env || process.env;
    const detection = detectRuntime(options.envRuntime === undefined ? env : { ...env, SPECFLOW_RUNTIME: options.envRuntime });
    if (detection.detected) return detection.detected;
    if (!options.interactive) throw runtimeError(detection.ambiguous ? 'auto (conflicting host signals)' : null);
  } else if (explicit) {
    if (!Object.hasOwn(RUNTIMES, explicit)) throw runtimeError(explicit);
    return explicit;
  }
  if (!options.interactive) throw runtimeError(null);

  process.stdout.write('Select runtime (codex or claude-code): ');
  const buffer = Buffer.alloc(128);
  const bytes = fs.readSync(0, buffer, 0, buffer.length, null);
  const answer = buffer.toString('utf8', 0, bytes).trim();
  if (!Object.hasOwn(RUNTIMES, answer)) throw runtimeError(answer);
  return answer;
}

function loadInstallState(statePath) {
  if (!fs.existsSync(statePath)) return null;
  const state = readYaml(statePath);
  return state && typeof state === 'object' ? state : null;
}

function runtimeFromActiveRouting(activePath) {
  if (!fs.existsSync(activePath)) return null;
  try {
    const active = readYaml(activePath);
    const runtime = active?.routing_profile?.runtime;
    return RUNTIMES[runtime] ? runtime : null;
  } catch (_) {
    return null;
  }
}

function runtimeRecoveryCommand(runtime, options = {}) {
  const selected = RUNTIMES[runtime] ? runtime : '<codex|claude-code>';
  const replace = options.replaceRouting ? ' --replace-routing' : '';
  return `npx @colmbyrne/specflow update . --runtime ${selected}${replace}`;
}

function routingRequired(status, runtime, detail, options = {}) {
  const recovery_command = runtimeRecoveryCommand(runtime, options);
  return {
    ok: false,
    status,
    code: 'routing_required',
    runtime: RUNTIMES[runtime] ? runtime : null,
    recovery_command,
    provider_invoked: false,
    error: `${detail}; repair: ${recovery_command}`,
  };
}

function verifyInstalledSelectorSkills(sourceRoot, targetRoot, runtime) {
  const shipped = path.join(sourceRoot, 'skills', 'specflow-loop-selector', 'SKILL.md');
  if (!fs.existsSync(shipped)) {
    return routingRequired('missing_shipped_selector', runtime, 'shipped specflow-loop-selector skill is missing');
  }
  const shippedHash = sha256(fs.readFileSync(shipped));
  for (const root of ['.claude/skills', '.codex/skills', '.agents/skills']) {
    const installed = path.join(targetRoot, root, 'specflow-loop-selector', 'SKILL.md');
    if (!fs.existsSync(installed)) {
      return routingRequired('missing_selector_skill', runtime, `${path.relative(targetRoot, installed)} is missing`);
    }
    if (sha256(fs.readFileSync(installed)) !== shippedHash) {
      return routingRequired('outdated_selector_skill', runtime, `${path.relative(targetRoot, installed)} differs from the shipped selector skill`);
    }
  }
  return { ok: true, status: 'ok', selector_sha256: shippedHash };
}

function templatePaths(sourceRoot, targetRoot) {
  const sourceDir = path.join(sourceRoot, 'templates', 'adapter-policies');
  const installedDir = path.join(targetRoot, '.specflow', 'adapter-policies');
  return { sourceDir, installedDir };
}

function copyShippedTemplates(sourceRoot, targetRoot) {
  const { sourceDir, installedDir } = templatePaths(sourceRoot, targetRoot);
  fs.mkdirSync(installedDir, { recursive: true });
  for (const template of Object.values(RUNTIMES)) {
    const source = path.join(sourceDir, template);
    if (!fs.existsSync(source)) throw new Error(`routing template not found: ${source}`);
    fs.copyFileSync(source, path.join(installedDir, template));
  }
}

function isKnownShippedProfile(activePath, sourceRoot, targetRoot, { exactOnly = false } = {}) {
  if (!fs.existsSync(activePath)) return false;
  const activeHash = sha256(fs.readFileSync(activePath));
  let activeSemantic;
  try {
    activeSemantic = semanticFingerprint(activePath);
  } catch (_) {
    return false;
  }
  const { sourceDir, installedDir } = templatePaths(sourceRoot, targetRoot);
  for (const template of Object.values(RUNTIMES)) {
    for (const directory of exactOnly ? [sourceDir] : [sourceDir, installedDir]) {
      const candidate = path.join(directory, template);
      if (!fs.existsSync(candidate)) continue;
      if (sha256(fs.readFileSync(candidate)) === activeHash) return true;
      if (exactOnly) continue;
      try {
        if (semanticFingerprint(candidate) === activeSemantic) return true;
      } catch (_) {
        // An invalid active file is custom and must be preserved.
      }
    }
  }
  return false;
}

function writeState(statePath, sourceRoot, runtime, template, templateHash, installedHash, managed, grant) {
  const state = {
    schema_version: STATE_SCHEMA_VERSION,
    specflow_version: packageVersion(sourceRoot),
    routing: {
      runtime,
      template,
      template_sha256: templateHash,
      installed_sha256: installedHash,
      managed,
      ...(grant ? {grant_sha256:grant} : {}),
    },
  };
  atomicWrite(statePath, yaml.dump(state, { lineWidth: 120, noRefs: true }));
  return state;
}

function installRuntimeRouting(options = {}) {
  const sourceRoot = path.resolve(options.sourceRoot || path.join(__dirname, '..'));
  const targetRoot = path.resolve(options.targetRoot || '.');
  const activePath = path.join(targetRoot, '.specflow', 'adapter-routing.yml');
  const statePath = path.join(targetRoot, '.specflow', 'install-state.yml');
  const priorState = loadInstallState(statePath);
  const priorRouting = priorState && priorState.routing;
  const runtime = resolveRuntime({
    runtime: options.runtime,
    env: options.env,
    envRuntime: options.envRuntime === undefined ? process.env.SPECFLOW_RUNTIME : options.envRuntime,
    interactive: options.interactive === undefined ? Boolean(process.stdin.isTTY && process.stdout.isTTY) : options.interactive,
  });

  // The trusted template supplies all capabilities. Only the exact role models vary.
  const selected=options.catalogue===true || !!priorRouting?.grant_sha256;
  let rendered;
  if(selected){
    if(runtime!=='codex')throw Error('Managed catalogue requires Codex');
    if(fs.existsSync(activePath) && !options.replaceRouting &&
       (!priorRouting?.grant_sha256 || sha256(fs.readFileSync(activePath))!==priorRouting.installed_sha256))
      throw Error('Preserve existing routing; explicit --replace-routing required');
    const original=fs.readFileSync(path.join(sourceRoot,'templates/adapter-policies',RUNTIMES.codex));
    rendered=require('./managed-codex.cjs').render(targetRoot,original);
    if(priorRouting?.grant_sha256 && !options.replaceRouting && sha256(rendered)!==priorRouting.installed_sha256)
      throw Error('Selection changed; explicit --replace-routing required');
  }
  // Runtime validation precedes every routing mutation, including template refresh.
  copyShippedTemplates(sourceRoot, targetRoot);
  const template = RUNTIMES[runtime];
  const templatePath = path.join(targetRoot, '.specflow', 'adapter-policies', template);
  const templateBytes = fs.readFileSync(templatePath);
  validateRoleRoutes(yaml.load(templateBytes.toString('utf8')), sourceRoot);
  const templateHash = sha256(templateBytes);
  const activeExists = fs.existsSync(activePath);
  const activeHash = activeExists ? sha256(fs.readFileSync(activePath)) : null;
  const replace = options.replaceRouting === true;

  let custom = false;
  let legacy = false;
  if (activeExists && !replace && !selected) {
    if (priorRouting) {
      custom = priorRouting.managed === false || activeHash !== priorRouting.installed_sha256
        || !isKnownShippedProfile(activePath, sourceRoot, targetRoot, { exactOnly: true });
    } else {
      legacy = isKnownShippedProfile(activePath, sourceRoot, targetRoot);
      custom = !legacy;
    }
  }

  if (custom) {
    const state = writeState(statePath, sourceRoot, runtime, template, templateHash, activeHash, false);
    return { status: 'custom_routing_preserved', runtime, routing_path: activePath, state_path: statePath, state };
  }

  let status = 'installed';
  if (legacy) status = 'legacy_migrated';
  else if (priorRouting && priorRouting.runtime !== runtime) status = 'switched';
  else if (activeExists && replace) status = 'refreshed';
  else if (activeExists && !replace) status = 'refreshed';

  atomicWrite(activePath, rendered || templateBytes);
  const installedHash = sha256(fs.readFileSync(activePath));
  const state = writeState(statePath, sourceRoot, runtime, template, templateHash, installedHash, true, rendered && yaml.load(rendered.toString()).routing_profile.grant_sha256);
  return { status, runtime, routing_path: activePath, template_path: templatePath, state_path: statePath, state };
}

function verifyRuntimeRouting(options = {}) {
  let sourceRoot = path.resolve(options.sourceRoot || path.join(__dirname, '..'));
  const targetRoot = path.resolve(options.targetRoot || '.');
  const statePath = path.join(targetRoot, '.specflow', 'install-state.yml');
  const activePath = path.join(targetRoot, '.specflow', 'adapter-routing.yml');
  const state = loadInstallState(statePath);
  if (!state || state.schema_version !== STATE_SCHEMA_VERSION || !state.routing) {
    const inferredRuntime = options.runtime || runtimeFromActiveRouting(activePath);
    return routingRequired('missing_install_state', inferredRuntime, 'routing install state is missing or invalid');
  }
  const routing = state.routing;
  // Installed and frozen helpers carry the package resources under scripts/.
  // The external grant still pins the shipped template bytes.
  if(routing.grant_sha256 && fs.existsSync(path.join(sourceRoot,'scripts/runtime-resources/package.json')))
    sourceRoot=path.join(sourceRoot,'scripts/runtime-resources');
  if (!RUNTIMES[routing.runtime] || routing.template !== RUNTIMES[routing.runtime]) {
    return routingRequired('runtime_mismatch', routing.runtime, 'routing runtime/template mismatch');
  }
  if (!fs.existsSync(activePath)) {
    return routingRequired('missing_routing', routing.runtime, 'managed adapter routing is missing');
  }
  const actualHash = sha256(fs.readFileSync(activePath));
  if (routing.managed && actualHash !== routing.installed_sha256) {
    return routingRequired('stale_routing', routing.runtime, 'managed adapter routing differs from install state', { replaceRouting: true });
  }
  if (routing.managed) {
    try {
      const active = readYaml(activePath);
      if (active.routing_profile?.grant_sha256 !== routing.grant_sha256) {
        return routingRequired('stale_routing',routing.runtime,'managed catalogue binding mismatch');
      }
      if (!active.routing_profile || active.routing_profile.runtime !== routing.runtime) {
        return routingRequired('runtime_mismatch', routing.runtime, 'active routing runtime differs from install state');
      }
      validateRoleRoutes(active, sourceRoot);
    } catch (error) {
      return routingRequired('stale_routing', routing.runtime, `managed adapter routing is invalid: ${error.message}`, { replaceRouting: true });
    }
  }
  const installedTemplate = path.join(targetRoot, '.specflow', 'adapter-policies', routing.template);
  if (!fs.existsSync(installedTemplate) || sha256(fs.readFileSync(installedTemplate)) !== routing.template_sha256) {
    return routingRequired('stale_template', routing.runtime, 'installed routing template differs from install state');
  }
  const shippedTemplate = path.join(sourceRoot, 'templates', 'adapter-policies', routing.template);
  if (!fs.existsSync(shippedTemplate)
    || sha256(fs.readFileSync(shippedTemplate)) !== routing.template_sha256
    || state.specflow_version !== packageVersion(sourceRoot)) {
    return routingRequired('outdated_install', routing.runtime, 'routing template or install state differs from the shipped Specflow version');
  }
  if(routing.grant_sha256){
    try{
      const expected=require('./managed-codex.cjs').render(targetRoot,fs.readFileSync(shippedTemplate));
      if(!routing.managed || routing.runtime!=='codex' || routing.grant_sha256!==process.env.SPECFLOW_CODEX_GRANT_SHA256 ||
         sha256(expected)!==actualHash)throw Error('Managed catalogue profile changed');
    }catch(error){return routingRequired('stale_routing',routing.runtime,error.message);}
  }
  let selector = null;
  if (options.verifySkills) {
    selector = verifyInstalledSelectorSkills(sourceRoot, targetRoot, routing.runtime);
    if (!selector.ok) return selector;
  }
  return {
    ok: true,
    status: routing.managed ? 'ok' : 'custom_routing_preserved',
    ...(routing.grant_sha256 ? { grant_sha256:routing.grant_sha256, catalogue_template:shippedTemplate } : {}),
    runtime: routing.runtime,
    selector_sha256: selector?.selector_sha256 || null,
    provider_invoked: false,
  };
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--replace-routing') options.replaceRouting = true;
    else if (argument === '--catalogue') options.catalogue = true;
    else if (argument === '--runtime') options.runtime = argv[++index];
    else if (argument === '--target') options.targetRoot = argv[++index];
    else if (argument === '--source') options.sourceRoot = argv[++index];
    else throw new Error(`unknown argument: ${argument}`);
  }
  return options;
}

function cli(argv = process.argv.slice(2)) {
  const command = argv.shift();
  try {
    const options = parseArgs(argv);
    const result = command === 'verify' ? verifyRuntimeRouting({ ...options, verifySkills: true }) : installRuntimeRouting(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result.ok === false ? 1 : 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

module.exports = {
  validateRoleRoutes,
  RUNTIMES,
  sha256,
  semanticFingerprint,
  resolveRuntime,
  detectRuntime,
  installRuntimeRouting,
  verifyRuntimeRouting,
  verifyInstalledSelectorSkills,
  runtimeRecoveryCommand,
  routingRequired,
  cli,
};

if (require.main === module) process.exit(cli());
