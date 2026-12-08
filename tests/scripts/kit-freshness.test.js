// Acceptance tests for #347: warn when the installed Specflow kit is behind origin/main.
// Contract: docs/contracts/feature_kit_freshness.yml (I-KIT-001..003).
// The "remote" is a real local bare repository, so these exercise actual git.
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const kit = require('../../scripts/kit-freshness.cjs');

const BIN = path.resolve(__dirname, '../../bin/specflow.js');
const ID = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
const git = (cwd, ...args) => cp.execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'specflow-kit-')); });
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function upstream() {
  const bare = path.join(tmp, 'upstream.git');
  const work = path.join(tmp, 'work');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', bare);
  git(tmp, 'clone', '-q', bare, work);
  git(work, 'checkout', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: '@colmbyrne/specflow', version: '0.0.0' }));
  git(work, 'add', '.'); git(work, 'commit', '-qm', 'one'); git(work, 'push', '-q', 'origin', 'main');
  const commit = (msg) => { fs.writeFileSync(path.join(work, msg + '.txt'), msg); git(work, 'add', '.'); git(work, 'commit', '-qm', msg); git(work, 'push', '-q', 'origin', 'main'); return git(work, 'rev-parse', 'HEAD'); };
  return { bare, work, first: git(work, 'rev-parse', 'HEAD'), commit };
}
const cloneKit = (bare, name = 'kit') => { const dir = path.join(tmp, name); git(tmp, 'clone', '-q', bare, dir); return dir; };
const opts = (root, remote, extra = {}) => ({ root, remote, cacheFile: path.join(tmp, 'cache.json'), env: { SPECFLOW_KIT_CHECK: '1' }, timeoutMs: 10000, ...extra });
const warnLines = (o) => { const lines = []; const result = kit.warn({ ...o, stderr: (s) => lines.push(s) }); return { result, lines }; };

describe('kit identity', () => {
  test('a git checkout, a stamp, a published package gitHead, or unknown', () => {
    const up = upstream();
    const gitKit = cloneKit(up.bare);
    expect(kit.identify(gitKit)).toEqual({ source: 'git', commit: up.first });

    const stamped = path.join(tmp, 'vendored');
    fs.mkdirSync(stamped);
    kit.stamp({ sourceRoot: gitKit, targetDir: stamped });
    expect(JSON.parse(fs.readFileSync(path.join(stamped, '.specflow-kit.json'), 'utf8'))).toMatchObject({ commit: up.first });
    expect(kit.identify(stamped)).toEqual({ source: 'stamp', commit: up.first });

    const pkg = path.join(tmp, 'pkg');
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@colmbyrne/specflow', gitHead: up.first }));
    expect(kit.identify(pkg)).toEqual({ source: 'package', commit: up.first });

    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    expect(kit.identify(plain)).toEqual({ source: 'unknown', commit: null });
  });

  test('a kit copied into a subdirectory of another repo is not mistaken for that repo', () => {
    const up = upstream();
    const host = cloneKit(up.bare, 'host');
    const vendored = path.join(host, 'Specflow');
    fs.mkdirSync(vendored);
    expect(kit.identify(vendored).source).toBe('unknown');
  });
});

describe('installed runtime copies (the timebreez case)', () => {
  test('the duo runtime installer records the installing kit commit', () => {
    const up = upstream();
    const source = cloneKit(up.bare);
    const target = path.join(tmp, 'target');
    fs.mkdirSync(path.join(source, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(source, 'scripts', 'duo-build.cjs'), '// fixture');
    fs.mkdirSync(target);
    require('../../scripts/duo-runtime.cjs').install(source, target);
    const installed = JSON.parse(fs.readFileSync(path.join(target, '.specflow/duo/runtime-update/installed.json'), 'utf8'));
    expect(installed.package).toMatchObject({ name: '@colmbyrne/specflow', commit: kit.identify(source).commit });
  });

  test('a target repo running an installed copy from an older kit is behind and told to rerun specflow update', () => {
    const up = upstream();
    const target = path.join(tmp, 'target');
    fs.mkdirSync(path.join(target, '.specflow/duo/runtime-update'), { recursive: true });
    fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name: 'timebreez' }));
    fs.writeFileSync(path.join(target, '.specflow/duo/runtime-update/installed.json'),
      JSON.stringify({ version: 'x', package: { name: '@colmbyrne/specflow', commit: up.first }, hashes: {} }));
    up.commit('adds-migrate-review');
    const { result, lines } = warnLines(opts(target, up.bare));
    expect(result).toMatchObject({ status: 'behind', kit: { source: 'installed', commit: up.first } });
    expect(lines[0]).toContain(`specflow update ${target}`);
  });

  test('an installed copy that predates commit recording is unknown_kit and told to rerun specflow update', () => {
    const target = path.join(tmp, 'target');
    fs.mkdirSync(path.join(target, '.specflow/duo/runtime-update'), { recursive: true });
    fs.writeFileSync(path.join(target, '.specflow/duo/runtime-update/installed.json'),
      JSON.stringify({ version: 'x', package: { name: '@colmbyrne/specflow' }, hashes: {} }));
    const { result, lines } = warnLines(opts(target, 'unused'));
    expect(result.status).toBe('unknown_kit');
    expect(lines[0]).toContain(`rerun specflow update ${target}`);
  });
});

describe('J-KIT-CURRENT', () => {
  test('AC-1: a git kit at main is current and prints nothing', () => {
    const up = upstream();
    const { result, lines } = warnLines(opts(cloneKit(up.bare), up.bare));
    expect(result).toMatchObject({ status: 'current', main_commit: up.first });
    expect(lines).toEqual([]);
  });

  test('AC-4: a kit ahead of main is ahead and silent', () => {
    const up = upstream();
    const k = cloneKit(up.bare);
    fs.writeFileSync(path.join(k, 'dev.txt'), 'dev'); git(k, 'add', '.'); git(k, 'commit', '-qm', 'dev');
    const { result, lines } = warnLines(opts(k, up.bare));
    expect(result.status).toBe('ahead');
    expect(lines).toEqual([]);
  });

  test('AC-6: a package kit whose gitHead equals main is current', () => {
    const up = upstream();
    const pkg = path.join(tmp, 'pkg');
    fs.mkdirSync(pkg);
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@colmbyrne/specflow', gitHead: up.first }));
    expect(kit.check(opts(pkg, up.bare)).status).toBe('current');
  });
});

describe('J-KIT-STALE', () => {
  test('AC-2: a git kit behind an unfetched main warns once with both commits and the update command', () => {
    const up = upstream();
    const k = cloneKit(up.bare);
    const main = up.commit('two');
    const { result, lines } = warnLines(opts(k, up.bare));
    expect(result).toMatchObject({ status: 'behind', main_commit: main, kit: { source: 'git', commit: up.first } });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(up.first.slice(0, 12));
    expect(lines[0]).toContain(main.slice(0, 12));
    expect(lines[0]).toContain(`git -C ${k} pull --ff-only`);
    expect(lines[0]).toContain('SPECFLOW_KIT_CHECK=0');
  });

  test('AC-3: with fetched history the warning counts the missing commits', () => {
    const up = upstream();
    const k = cloneKit(up.bare);
    up.commit('two'); up.commit('three');
    git(k, 'fetch', '-q');
    expect(kit.check(opts(k, up.bare))).toMatchObject({ status: 'behind', behind_by: 2 });
  });

  test('a kit with local commits and a newer main is diverged', () => {
    const up = upstream();
    const k = cloneKit(up.bare);
    fs.writeFileSync(path.join(k, 'dev.txt'), 'dev'); git(k, 'add', '.'); git(k, 'commit', '-qm', 'dev');
    up.commit('two');
    git(k, 'fetch', '-q');
    expect(kit.check(opts(k, up.bare))).toMatchObject({ status: 'diverged', behind_by: 1 });
  });

  test('AC-5: a stamped vendored kit at an older commit is behind; an unstamped copy is unknown_kit and says how to stamp', () => {
    const up = upstream();
    const source = cloneKit(up.bare);
    const vendored = path.join(tmp, 'vendored');
    fs.mkdirSync(vendored);
    kit.stamp({ sourceRoot: source, targetDir: vendored });
    up.commit('two');
    expect(kit.check(opts(vendored, up.bare))).toMatchObject({ status: 'behind', behind_by: null });

    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    const { result, lines } = warnLines(opts(plain, up.bare));
    expect(result.status).toBe('unknown_kit');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('kit-check --stamp');
  });
});

describe('failure cases', () => {
  test('AC-7 / I-KIT-003: an unreachable remote is unreachable and silent', () => {
    const up = upstream();
    const { result, lines } = warnLines(opts(cloneKit(up.bare), path.join(tmp, 'missing.git')));
    expect(result.status).toBe('unreachable');
    expect(lines).toEqual([]);
  });

  test('AC-7: SPECFLOW_KIT_CHECK=0 makes no remote calls; NODE_ENV=test is off unless forced', () => {
    let calls = 0;
    const lsRemote = () => { calls += 1; return 'f'.repeat(40); };
    expect(kit.check({ root: tmp, remote: 'x', cacheFile: path.join(tmp, 'c.json'), env: { SPECFLOW_KIT_CHECK: '0' }, lsRemote }).status).toBe('skipped');
    expect(kit.check({ root: tmp, remote: 'x', cacheFile: path.join(tmp, 'c.json'), env: { NODE_ENV: 'test' }, lsRemote }).status).toBe('skipped');
    expect(calls).toBe(0);
  });

  test('AC-8: a second check inside the cache window does not contact the remote; an expired one does', () => {
    let calls = 0;
    const lsRemote = () => { calls += 1; return 'f'.repeat(40); };
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: '@colmbyrne/specflow', gitHead: 'e'.repeat(40) }));
    const base = { root: tmp, remote: 'x', cacheFile: path.join(tmp, 'c.json'), env: { SPECFLOW_KIT_CHECK: '1' }, lsRemote };
    const t0 = new Date('2026-12-07T10:00:00Z');
    kit.check({ ...base, now: t0 });
    kit.check({ ...base, now: new Date(t0.getTime() + 60 * 60 * 1000) });
    expect(calls).toBe(1);
    kit.check({ ...base, now: new Date(t0.getTime() + 7 * 60 * 60 * 1000) });
    expect(calls).toBe(2);
  });
});

describe('CLI', () => {
  const run = (args, env = {}) => cp.spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, SPECFLOW_KIT_CACHE: path.join(tmp, 'cli-cache.json'), ...env },
  });

  test('AC-9: kit-check --json exits 0 current, 1 stale, 2 undeterminable', () => {
    const up = upstream();
    const k = cloneKit(up.bare);
    const current = run(['kit-check', '--json', '--root', k], { SPECFLOW_KIT_REMOTE: up.bare });
    expect({ code: current.status, status: JSON.parse(current.stdout).status }).toEqual({ code: 0, status: 'current' });

    up.commit('two');
    fs.rmSync(path.join(tmp, 'cli-cache.json'), { force: true });
    const stale = run(['kit-check', '--json', '--root', k], { SPECFLOW_KIT_REMOTE: up.bare });
    expect({ code: stale.status, status: JSON.parse(stale.stdout).status }).toEqual({ code: 1, status: 'behind' });

    const offline = run(['kit-check', '--json', '--root', k], { SPECFLOW_KIT_REMOTE: path.join(tmp, 'missing.git'), SPECFLOW_KIT_CACHE: path.join(tmp, 'other.json') });
    expect({ code: offline.status, status: JSON.parse(offline.stdout).status }).toEqual({ code: 2, status: 'unreachable' });
  });

  test('kit-check --stamp writes the stamp from this checkout', () => {
    const target = path.join(tmp, 'copy');
    fs.mkdirSync(target);
    const r = run(['kit-check', '--stamp', target]);
    expect(r.status).toBe(0);
    const stamp = JSON.parse(fs.readFileSync(path.join(target, '.specflow-kit.json'), 'utf8'));
    expect(stamp.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(stamp.repo).toBe('Hulupeep/Specflow');
  });

  test('J-KIT-STALE / I-KIT-001: any specflow command warns on stderr only and leaves stdout and exit code unchanged', () => {
    const up = upstream(); // its main sha is not this checkout's HEAD and is unknown to this checkout
    const quiet = run(['help'], { SPECFLOW_KIT_CHECK: '0' });
    const loud = run(['help'], { SPECFLOW_KIT_CHECK: '1', SPECFLOW_KIT_REMOTE: up.bare });
    expect(loud.status).toBe(quiet.status);
    expect(loud.stdout).toBe(quiet.stdout);
    expect(quiet.stderr).not.toMatch(/specflow kit/);
    expect(loud.stderr).toMatch(/specflow kit: .*(behind|diverged|cannot tell)/);
  });
});
