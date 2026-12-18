'use strict';
const fs = require('node:fs'),
  path = require('node:path'),
  crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const yaml = require('./vendor/js-yaml/js-yaml.cjs');
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const flags = ['-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"'];
function clean(env) {
  if (
    Object.keys(env).some(
      (k) =>
        env[k] &&
        /^(OPENAI_|AZURE_OPENAI_|CODEX_API_KEY|CODEX_ACCESS_TOKEN|CODEX_BASE_URL|CODEX_AUTH_JSON)/i.test(k),
    )
  )
    throw Error('Conflicting API or provider configuration for subscription-only execution');
}
function approval(root) {
  const file = process.env.SPECFLOW_CODEX_GRANT,
    pin = process.env.SPECFLOW_CODEX_GRANT_SHA256;
  if (
    !file ||
    !path.isAbsolute(file) ||
    fs.realpathSync(file) !== file ||
    !path.relative(fs.realpathSync(root), file).startsWith('..' + path.sep)
  )
    throw Error('External Codex grant required');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw Error('Unsafe Codex grant');
  const bytes = fs.readFileSync(file);
  if (sha(bytes) !== pin) throw Error('Codex grant digest mismatch');
  const g = JSON.parse(bytes);
  if (
    g.project !== fs.realpathSync(root) ||
    g.provider !== 'codex-exec' ||
    g.billing !== 'subscription_cli' ||
    g.paidOverages !== false ||
    g.authorized !== true ||
    !Number.isSafeInteger(g.expiresAt) ||
    g.expiresAt <= Date.now() ||
    typeof g.accountHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(g.accountHash) ||
    !Number.isFinite(g.reservePercent) ||
    g.reservePercent < 0 ||
    g.reservePercent >= 100
  )
    throw Error('Current scoped subscription-only authorization required');
  return { g, pin };
}
function requireChoice(g, role, model, effort) {
  const selected = g.roles?.[role];
  if (
    !selected ||
    typeof model !== 'string' ||
    !/^(?:gpt-|codex-|o[134])[a-zA-Z0-9._-]{1,95}$/.test(model) ||
    selected.model !== model ||
    selected.effort !== effort
  )
    throw Error('Missing exact Codex role authorization');
}
function checkLive(g, role, model, effort, live) {
  requireChoice(g, role, model, effort);
  if (
    !g.accountHash ||
    live.accountHash !== g.accountHash ||
    live.creditsDisabled !== true ||
    live.limited !== false ||
    !Array.isArray(live.windows) ||
    (live.weeklyOnly === true
      ? live.plan !== 'pro' || live.windows.length !== 1 || live.windows[0]?.durationMins !== 10080
      : live.windows.length !== 2) ||
    live.windows.some(
      (w) =>
        !Number.isFinite(w?.used) ||
        w.used < 0 ||
        w.used >= 100 - g.reservePercent ||
        !Number.isSafeInteger(w.reset) ||
        w.reset * 1000 <= Date.now(),
    )
  )
    throw Error('Account mismatch, credits available, or insufficient verified subscription headroom');
  const matches = live.catalogue.filter((m) => m.id === model);
  if (matches.length !== 1 || !Array.isArray(matches[0].efforts) || !matches[0].efforts.includes(effort))
    throw Error('Exact Codex model/effort unavailable; automatic substitution is forbidden');
}
function preflight(root, pin, role, model, effort, env = process.env) {
  const current = approval(root);
  if (current.pin !== pin) throw Error('Rebind changed managed Codex authorization');
  clean(env);
  const r = spawnSync(process.execPath, [path.join(__dirname, 'codex-catalogue.cjs')], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 1024 * 1024,
  });
  if (r.status !== 0) throw Error('Cannot verify current Codex catalogue and plan');
  checkLive(current.g, role, model, effort, JSON.parse(r.stdout));
}
function render(root, bytes) {
  const { g, pin } = approval(root);
  if (sha(bytes) !== g.templateSha256) throw Error('Reapprove changed Codex safeguards');
  const profile = yaml.load(bytes.toString('utf8'));
  if (profile.routing_profile.runtime !== 'codex' || !profile.defaults.confirm_models)
    throw Error('Expected managed Codex template');
  profile.routing_profile.id = 'codex-catalogue-' + pin.slice(0, 12);
  profile.routing_profile.grant_sha256 = pin;
  profile.defaults.reason = 'Confirm the exact approved Codex catalogue selections before using plan quota.';
  for (const { adapter_policy: p } of Object.values(profile.policies)) {
    const model = g.roles?.[p.role]?.model;
    requireChoice(g, p.role, model, p.effort);
    if (
      p.command !== 'codex' ||
      p.provider !== 'codex-exec' ||
      p.session_id ||
      p.fallback_model ||
      !p.args.includes('--ephemeral') ||
      (p.role === 'verifier' && p.args[p.args.indexOf('--sandbox') + 1] !== 'read-only')
    )
      throw Error('Expected fresh Codex policies with read-only verifier');
    p.requested_model = p.model = model;
    p.billing = 'subscription_cli';
    p.grant_sha256 = pin;
    p.args.push('--ignore-user-config', ...flags);
  }
  return Buffer.from(yaml.dump(profile, { lineWidth: 120, noRefs: true }));
}
function verifyInvocation(root, policy) {
  const state = require('./runtime-routing.cjs').verifyRuntimeRouting({ targetRoot: root });
  if (!state.ok || state.grant_sha256 !== policy.grant_sha256)
    throw Error('Managed Codex installation changed');
  const profile = yaml.load(render(root, fs.readFileSync(state.catalogue_template)).toString('utf8'));
  const keys = ['role', 'command', 'provider', 'billing', 'model', 'requested_model', 'effort'];
  if (
    policy.profile ||
    policy.session_id ||
    policy.fallback_model ||
    !Object.values(profile.policies).some(
      ({ adapter_policy: p }) =>
        keys.every((k) => p[k] === policy[k]) && JSON.stringify(p.args) === JSON.stringify(policy.args),
    )
  )
    throw Error('Invalid managed Codex invocation');
}
function identity(events, requested) {
  function reject() {
    throw Error('Missing, failed, substituted or conflicting effective Codex model identity');
  }
  if (!Array.isArray(events) || typeof requested !== 'string' || !requested.trim()) reject();
  let completed = false;
  let observed = false;
  let pending = false;
  for (const event of events) {
    if (!event || typeof event !== 'object') reject();
    if (['error', 'turn.failed', 'turn.cancelled', 'response.failed', 'response.incomplete',
      'response.cancelled'].includes(event.type)) reject();
    for (const part of [event, event.response, event.message]) {
      if (!part) continue;
      if (part.fallback_model || part.fallback_reason || part.error) reject();
      if ([part.effective_model, part.actual_model, part.model, part.model_id, part.modelId]
        .some(value => value != null && value !== requested)) reject();
    }
    if (event.type === 'turn.started') {
      if (pending) reject();
      pending = true;
      observed = false;
    }
    // A configured or advertised model is never evidence that it served a turn.
    if (event.type === 'response.completed') {
      if (event.response?.model !== requested ||
          (event.response.status != null && event.response.status !== 'completed')) reject();
      observed = true;
      completed = true;
    }
    if (event.type === 'turn.completed') {
      if (!observed && ![event.effective_model, event.actual_model, event.model, event.model_id,
        event.modelId].includes(requested)) reject();
      observed = false;
      pending = false;
      completed = true;
    }
  }
  if (!completed || pending) reject();
  return requested;
}
function reviewArgs(args, assignment) {
  if (assignment?.grant_sha256)
    args.splice(
      args.length - 1,
      0,
      ...flags,
      '-c',
      'model_reasoning_effort=' + JSON.stringify(assignment.reviewer_effort),
    );
}
async function cli(args, sourceRoot) {
  const root = process.cwd();
  const routing = require('./runtime-routing.cjs');
  const template = fs.readFileSync(
    path.join(sourceRoot, 'templates/adapter-policies', routing.RUNTIMES.codex),
  );
  const command = args.join(' ');
  if (command === 'apply' || command === 'apply --replace-routing') {
    const result = routing.installRuntimeRouting({
      sourceRoot,
      targetRoot: root,
      runtime: 'codex',
      catalogue: true,
      replaceRouting: args.length === 2,
    });
    console.log(
      JSON.stringify({
        status: result.status,
        grant: result.state.routing.grant_sha256,
        provider_invoked: false,
      }),
    );
    return;
  }
  if (!['check', 'list'].includes(command))
    throw Error('Use models list, check or apply [--replace-routing]');
  clean(process.env);
  const live = await require('./codex-catalogue.cjs').read();
  if (command === 'list') {
    console.log(JSON.stringify({ ...live, templateSha256: sha(template), inference: false }, null, 2));
    return;
  }
  const { g, pin } = approval(root);
  const profile = yaml.load(render(root, template).toString('utf8'));
  for (const { adapter_policy: p } of Object.values(profile.policies))
    checkLive(g, p.role, p.model, p.effort, live);
  console.log(JSON.stringify({ status: 'available', grant: pin, inference: false }));
}
module.exports = {
  verifyInvocation,
  approval,
  checkLive,
  preflight,
  render,
  identity,
  reviewArgs,
  flags,
  cli,
};
