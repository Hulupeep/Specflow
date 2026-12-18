'use strict';
// Read only account metadata. Never submit a turn or return authentication material.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { createHash } = require('node:crypto');

function snapshot(account, limits, models) {
  const who = account.account;
  const signedIn = who?.type === 'chatgpt' && who.email && who.planType && who.planType !== 'unknown';
  const accountHash = !signedIn
    ? null
    : createHash('sha256')
        .update(
          JSON.stringify([
            who.email,
            who.planType,
            who.workspaceName,
            account.workspaceRouting?.chatgptAccountId,
          ]),
        )
        .digest('hex');
  const seen = new Set(),
    catalogue = [];
  for (const entry of models) {
    if (entry.hidden !== false) continue;
    if (!entry.model || seen.has(entry.model)) throw Error('Missing or duplicate catalogue ID');
    seen.add(entry.model);
    catalogue.push({
      id: entry.model,
      efforts: entry.supportedReasoningEfforts.map((e) => e.reasoningEffort),
    });
  }
  const r = limits.rateLimits;
  return {
    provider: 'codex-exec',
    accountHash,
    catalogue,
    plan: who?.planType ?? null,
    creditsDisabled: r?.credits ? r.credits.hasCredits === false && r.credits.unlimited === false : null,
    limited: !!(r?.rateLimitReachedType || r?.spendControlReached),
    windows: [r?.primary, r?.secondary].map((w) => w && { used: w.usedPercent, reset: w.resetsAt }),
  };
}

async function read() {
  const child = spawn(
    'codex',
    ['app-server', '-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"'],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => child.kill());
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const timer = setTimeout(() => child.kill(), 15000);
  let id = 0;
  async function ask(method, params) {
    child.stdin.write(JSON.stringify({ id: ++id, method, params }) + '\n');
    for (;;) {
      const row = await lines.next();
      if (row.done) throw Error('Catalogue unavailable');
      const reply = JSON.parse(row.value);
      if (reply.id !== id) continue;
      if (!reply.result) throw Error('Catalogue request refused: ' + method);
      return reply.result;
    }
  }
  try {
    await ask('initialize', { clientInfo: { name: 'specflow_catalogue', version: '1.0.0' } });
    child.stdin.write('{"method":"initialized"}\n');
    const account = await ask('account/read', { refreshToken: false });
    const limits = await ask('account/rateLimits/read', null).catch(() => ({}));
    const models = [],
      seen = new Set();
    let cursor = null;
    do {
      if (seen.has(cursor) || seen.size >= 100) throw Error('Incomplete catalogue');
      seen.add(cursor);
      const page = await ask('model/list', { cursor, includeHidden: false, modelProvider: 'openai' });
      models.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return snapshot(account, limits, models);
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    child.kill();
  }
}
module.exports = { snapshot, read };
if (require.main === module)
  read()
    .then((data) => console.log(JSON.stringify(data)))
    .catch((error) => {
      console.error(
        /^(Catalogue request refused:|ChatGPT plan login required|Catalogue unavailable|Missing or duplicate)/.test(
          error.message,
        )
          ? error.message
          : 'Signed-in Codex catalogue unavailable',
      );
      process.exitCode = 1;
    });
