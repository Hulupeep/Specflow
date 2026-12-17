'use strict';

const endpoints = {
  openai: null, // Native subscription transport chooses the endpoint.
  ollama: 'http://127.0.0.1:11434/v1',
  openrouter: 'https://openrouter.ai/api/v1',
};

function validate(policy) {
  const kind = policy.codex_provider;
  if (!Object.hasOwn(endpoints, kind) || policy.provider !== 'codex-exec' || policy.command !== 'codex'
      || policy.args?.length || policy.profile || policy.session_id || policy.fallback_model || policy.bounded_fallback
      || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/.test(policy.requested_model || '')) {
    throw Error('Qualification requires a fresh native Codex process and a single explicit model');
  }
  if (kind === 'openrouter' && !/^[\w.-]+\/[\w.-]+:free$/.test(policy.requested_model)) {
    throw Error('Qualification permits a fixed, free OpenRouter catalogue entry only');
  }
  if (kind !== 'openai' && (!Array.isArray(policy.admission_argv) || !policy.admission_argv.length
      || policy.admission_argv.some(arg => typeof arg !== 'string' || !arg))) {
    throw Error('Qualification requires a trusted host admission command');
  }
}

function args(policy) {
  const argv = ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--sandbox', 'read-only',
    '--skip-git-repo-check', '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'plugins',
    '--disable', 'apps', '-c', 'approval_policy="never"', '-c', 'project_doc_max_bytes=0',
    '-c', 'web_search="disabled"'];
  if (policy.codex_provider === 'ollama') argv.push('--oss', '--local-provider', 'ollama');
  if (policy.codex_provider === 'openrouter') {
    argv.push('-c', 'model_provider="openrouter"', '-c', 'model_providers.openrouter.name="OpenRouter"',
      '-c', 'model_providers.openrouter.base_url="https://openrouter.ai/api/v1"',
      '-c', 'model_providers.openrouter.env_key="OPENROUTER_API_KEY"',
      '-c', 'model_providers.openrouter.wire_api="responses"');
  }
  return argv;
}

function receipt(policy) {
  if (!policy.codex_provider) return {};
  return { requested_provider: policy.codex_provider, requested_endpoint: endpoints[policy.codex_provider],
    effective_provider: null, effective_endpoint: null, input_tokens: null, output_tokens: null,
    total_tokens: null, estimated_cost_usd: null, elapsed_ms: null };
}

function observed(events) {
  const response = events.findLast(event => event.type === 'response.completed')?.response || {};
  return { effective_model: response.model || 'unknown', effective_provider: response.provider || null,
    effective_endpoint: response.endpoint && Object.values(endpoints).includes(response.endpoint) ? response.endpoint : null };
}

module.exports = { validate, args, receipt, observed };
