// Acceptance tests for #349: a released (npm) kit is compared with the latest
// published release, not with origin/main.
// Contract: docs/contracts/feature_kit_freshness.yml (I-KIT-004).
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const http = require('http');
const kit = require('../../scripts/kit-freshness.cjs');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'bin/specflow.js');
const SHA = /^[0-9a-f]{40}$/;

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'specflow-kit-release-')); });
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

// A packaged kit as npm installs it: package.json without gitHead plus the release stamp.
function releasedKit(version, name = 'pkg') {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@colmbyrne/specflow', version }));
  fs.writeFileSync(path.join(dir, 'scripts', 'duo-build.cjs'), '// fixture');
  fs.writeFileSync(path.join(dir, '.specflow-kit.json'), JSON.stringify({
    repo: 'Hulupeep/Specflow', package: '@colmbyrne/specflow', release: true, version, commit: 'a'.repeat(40),
  }));
  return dir;
}

// Every lookup that is not the registry fails the test: a released kit must never ask origin/main.
const noGit = () => { throw new Error('a released kit must not compare with origin/main'); };
let lookups = 0; // each opts() gets its own cache file, so cached answers never leak between cases
const opts = (root, latest, extra = {}) => {
  const calls = [];
  lookups += 1;
  return {
    calls,
    options: {
      root, cacheFile: path.join(tmp, `cache-${lookups}.json`), env: { SPECFLOW_KIT_CHECK: '1' }, lsRemote: noGit,
      latestVersion: (url) => { calls.push(url); return latest; }, ...extra,
    },
  };
};
const warnLines = (o) => { const lines = []; const result = kit.warn({ ...o, stderr: (s) => lines.push(s) }); return { result, lines }; };

describe('release stamp', () => {
  test('AC-1: the release stamp records release, version and source commit; identify reports a release', () => {
    const target = path.join(tmp, 'packed');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: '@colmbyrne/specflow', version: '9.8.7' }));
    kit.releaseStamp({ sourceRoot: ROOT, targetDir: target });
    const stamp = JSON.parse(fs.readFileSync(path.join(target, '.specflow-kit.json'), 'utf8'));
    expect(stamp).toMatchObject({ repo: 'Hulupeep/Specflow', package: '@colmbyrne/specflow', release: true, version: '9.8.7' });
    expect(stamp.commit).toMatch(SHA);
    expect(kit.identify(target)).toEqual({ source: 'release', commit: stamp.commit, version: '9.8.7', release: true });
  });

  test('AC-7: the package ships the stamp, prepack writes it, and the source repo ignores it', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.files).toContain('.specflow-kit.json');
    expect(pkg.scripts.prepack).toMatch(/node scripts\/kit-freshness\.cjs --release-stamp/);
    expect(cp.spawnSync('git', ['check-ignore', '-q', '.specflow-kit.json'], { cwd: ROOT }).status).toBe(0);
  });

  test('AC-7: kit-freshness.cjs --release-stamp writes the stamp next to package.json', () => {
    const target = path.join(tmp, 'packed');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: '@colmbyrne/specflow', version: '1.2.3' }));
    const r = cp.spawnSync(process.execPath, [path.join(ROOT, 'scripts/kit-freshness.cjs'), '--release-stamp', target], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(kit.identify(target)).toMatchObject({ source: 'release', version: '1.2.3', release: true });
  });

  test('a git checkout stays a git kit even if a stale stamp file is lying in it', () => {
    expect(kit.identify(ROOT).source).toBe('git');
  });
});

describe('J-KIT-RELEASE', () => {
  test('AC-2 / I-KIT-004: a released kit equal to latest is current and silent, without asking origin/main', () => {
    const { options, calls } = opts(releasedKit('0.12.2'), '0.12.2');
    const { result, lines } = warnLines(options);
    expect(result).toMatchObject({ status: 'current', latest_version: '0.12.2', main_commit: null });
    expect(lines).toEqual([]);
    expect(calls).toEqual(['https://registry.npmjs.org/@colmbyrne%2fspecflow/latest']);
  });

  test('AC-3: a released kit below latest is behind and names both versions and the npm command', () => {
    const { options } = opts(releasedKit('0.12.1'), '0.12.10');
    const { result, lines } = warnLines(options);
    expect(result).toMatchObject({ status: 'behind', latest_version: '0.12.10', kit: { version: '0.12.1' } });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('0.12.1');
    expect(lines[0]).toContain('0.12.10');
    expect(lines[0]).toContain('npm install -g @colmbyrne/specflow@latest');
    expect(lines[0]).toContain('SPECFLOW_KIT_CHECK=0');
  });

  test('AC-4: a release candidate above latest is ahead and silent; a prerelease of latest is behind', () => {
    const ahead = warnLines(opts(releasedKit('0.13.0'), '0.12.2').options);
    expect(ahead.result.status).toBe('ahead');
    expect(ahead.lines).toEqual([]);
    expect(kit.check(opts(releasedKit('0.13.0-rc.1', 'rc'), '0.13.0').options).status).toBe('behind');
  });

  test('AC-5 / I-KIT-003: an unreachable or malformed registry answer is unreachable, silent and not cached', () => {
    for (const answer of [null, 'latest', '1.2']) {
      const { options } = opts(releasedKit('0.12.1', `k-${answer}`), answer);
      const { result, lines } = warnLines(options);
      expect(result.status).toBe('unreachable');
      expect(lines).toEqual([]);
      expect(fs.existsSync(options.cacheFile)).toBe(false);
    }
  });

  test('a registry answer is cached for the window like the git lookup', () => {
    const dir = releasedKit('0.12.1');
    let calls = 0;
    const base = { ...opts(dir, null).options, latestVersion: () => { calls += 1; return '0.12.2'; } };
    const t0 = new Date('2026-12-08T10:00:00Z');
    kit.check({ ...base, now: t0 });
    kit.check({ ...base, now: new Date(t0.getTime() + 60 * 60 * 1000) });
    expect(calls).toBe(1);
    kit.check({ ...base, now: new Date(t0.getTime() + 7 * 60 * 60 * 1000) });
    expect(calls).toBe(2);
  });

  test('SPECFLOW_KIT_REGISTRY overrides the registry URL', () => {
    const { options, calls } = opts(releasedKit('0.12.2'), '0.12.2', { env: { SPECFLOW_KIT_CHECK: '1', SPECFLOW_KIT_REGISTRY: 'http://127.0.0.1:9/latest' } });
    kit.check(options);
    expect(calls).toEqual(['http://127.0.0.1:9/latest']);
  });
});

describe('installed runtime from a released kit', () => {
  test('AC-6: the installer records the release and the target compares by version, not origin/main', () => {
    const source = releasedKit('0.12.1');
    const target = path.join(tmp, 'target');
    fs.mkdirSync(target);
    require('../../scripts/duo-runtime.cjs').install(source, target);
    const installed = JSON.parse(fs.readFileSync(path.join(target, '.specflow/duo/runtime-update/installed.json'), 'utf8'));
    expect(installed.package).toMatchObject({ name: '@colmbyrne/specflow', version: '0.12.1', release: true, commit: 'a'.repeat(40) });
    expect(kit.identify(target)).toEqual({ source: 'installed', commit: 'a'.repeat(40), version: '0.12.1', release: true });

    const current = warnLines(opts(target, '0.12.1').options);
    expect(current.result.status).toBe('current');
    const behind = warnLines(opts(target, '0.12.2').options);
    expect(behind.result.status).toBe('behind');
    expect(behind.lines[0]).toContain(`npx @colmbyrne/specflow@latest update ${target} --runtime auto`);
  });
});

describe('CLI against a real HTTP registry', () => {
  let server;
  let url;
  beforeEach(async () => {
    server = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: '@colmbyrne/specflow', version: '0.12.5' }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/@colmbyrne%2fspecflow/latest`;
  });
  afterEach(() => new Promise((resolve) => server.close(resolve)));

  // Async spawn: the registry server lives in this process, so it must not be blocked.
  const run = (args, env) => new Promise((resolve) => {
    const child = cp.spawn(process.execPath, [BIN, ...args], { env: { ...process.env, SPECFLOW_KIT_CACHE: path.join(tmp, 'cli-cache.json'), SPECFLOW_KIT_REMOTE: path.join(tmp, 'no-such.git'), ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  test('kit-check --json on a released kit reads the registry and exits 1 when behind, 0 when current', async () => {
    const old = await run(['kit-check', '--json', '--root', releasedKit('0.12.1')], { SPECFLOW_KIT_REGISTRY: url });
    expect({ code: old.status, status: JSON.parse(old.stdout).status, latest: JSON.parse(old.stdout).latest_version }).toEqual({ code: 1, status: 'behind', latest: '0.12.5' });
    const same = await run(['kit-check', '--json', '--root', releasedKit('0.12.5', 'same')], { SPECFLOW_KIT_REGISTRY: url });
    expect({ code: same.status, status: JSON.parse(same.stdout).status }).toEqual({ code: 0, status: 'current' });
  });
});
