'use strict';
// #347: warn when the Specflow kit in use is behind origin/main.
// #349: a released (npm) kit is compared with the latest published release instead.
// Contract: docs/contracts/feature_kit_freshness.yml (I-KIT-001..004).
// Never blocks, never writes stdout, never changes a command's result.
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const REPO = 'Hulupeep/Specflow';
const PACKAGE = '@colmbyrne/specflow';
const DEFAULT_REMOTE = 'https://github.com/Hulupeep/Specflow.git';
const DEFAULT_REGISTRY = 'https://registry.npmjs.org/@colmbyrne%2fspecflow/latest';
const STAMP = '.specflow-kit.json';
const INSTALLED = path.join('.specflow', 'duo', 'runtime-update', 'installed.json');
const TTL_MS = 6 * 60 * 60 * 1000;
const SHA = /^[0-9a-f]{40}$/;
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const STALE = ['behind', 'diverged', 'unknown_kit'];

function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[key];
  return env;
}

// Returns trimmed stdout, '' for a silent success, or null on any failure.
function git(args, cwd, timeoutMs = 5000) {
  try {
    return cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs, env: gitEnv() }).trim();
  } catch {
    return null;
  }
}

const real = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const isKitPackage = root => readJson(path.join(root, 'package.json'))?.name === PACKAGE;

// Which Specflow commit this kit is. First match wins.
function identify(root) {
  const dir = real(root);
  const top = git(['rev-parse', '--show-toplevel'], dir);
  if (top && real(top) === dir && isKitPackage(dir)) {
    const head = git(['rev-parse', 'HEAD'], dir);
    if (SHA.test(head || '')) return { source: 'git', commit: head };
  }
  const stamp = readJson(path.join(dir, STAMP));
  if (stamp?.release === true && SEMVER.test(stamp.version || '')) {
    return { source: 'release', commit: SHA.test(stamp.commit || '') ? stamp.commit : null, version: stamp.version, release: true };
  }
  if (SHA.test(stamp?.commit || '')) return { source: 'stamp', commit: stamp.commit };
  const pkg = readJson(path.join(dir, 'package.json'));
  if (pkg?.name === PACKAGE && SHA.test(pkg.gitHead || '')) return { source: 'package', commit: pkg.gitHead };
  const installed = readJson(path.join(dir, INSTALLED))?.package;
  if (installed?.name === PACKAGE && installed.release === true && SEMVER.test(installed.version || '')) {
    return { source: 'installed', commit: SHA.test(installed.commit || '') ? installed.commit : null, version: installed.version, release: true };
  }
  if (installed?.name === PACKAGE && SHA.test(installed.commit || '')) return { source: 'installed', commit: installed.commit };
  return { source: 'unknown', commit: null };
}

function stamp({ sourceRoot, targetDir }) {
  const id = identify(sourceRoot);
  if (!id.commit) throw new Error(`cannot stamp: the commit of the kit at ${sourceRoot} is unknown`);
  const file = path.join(targetDir, STAMP);
  fs.writeFileSync(file, `${JSON.stringify({ repo: REPO, commit: id.commit, source: id.source, stamped_at: new Date().toISOString() }, null, 2)}\n`);
  return { file, commit: id.commit };
}

// #349: written by prepack, so a packed kit knows it is a release and which version and commit it is.
function releaseStamp({ sourceRoot, targetDir }) {
  const pkg = readJson(path.join(targetDir, 'package.json'));
  if (pkg?.name !== PACKAGE || !SEMVER.test(pkg.version || '')) throw new Error(`cannot stamp a release: ${targetDir} is not a ${PACKAGE} package with a version`);
  const head = git(['rev-parse', 'HEAD'], real(sourceRoot));
  const record = { repo: REPO, package: PACKAGE, release: true, version: pkg.version, commit: SHA.test(head || '') ? head : null, stamped_at: new Date().toISOString() };
  const file = path.join(targetDir, STAMP);
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  return { file, ...record };
}

function defaultLsRemote(remote, timeoutMs) {
  const out = git(['ls-remote', remote, 'refs/heads/main'], os.tmpdir(), timeoutMs);
  const sha = out ? out.split(/\s+/)[0] : null;
  return SHA.test(sha || '') ? sha : null;
}

function cachePath(env) {
  if (env.SPECFLOW_KIT_CACHE) return env.SPECFLOW_KIT_CACHE;
  const base = env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'specflow', 'kit-check.json');
}

// The registry is read in a child process so the check stays synchronous and bounded.
const FETCH_LATEST = "fetch(process.argv[1],{signal:AbortSignal.timeout(Number(process.argv[2]))}).then(r=>r.ok?r.json():null).then(j=>process.stdout.write(typeof j?.version==='string'?j.version:'')).catch(()=>{})";
function defaultLatestVersion(url, timeoutMs) {
  try {
    return cp.execFileSync(process.execPath, ['-e', FETCH_LATEST, url, String(timeoutMs)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs + 1000 }).trim();
  } catch {
    return null;
  }
}

// One cached lookup per key. I-KIT-003: failures are never cached and never guessed.
function cachedLookup({ key, cacheFile, now, lookup, valid }) {
  const cache = readJson(cacheFile) || { version: 1, remotes: {} };
  const hit = cache.remotes?.[key];
  if (hit && valid(hit.sha) && now.getTime() - Date.parse(hit.fetched_at) < TTL_MS && now.getTime() >= Date.parse(hit.fetched_at)) return hit.sha;
  const value = lookup();
  if (!valid(value)) return null;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    cache.remotes = { ...(cache.remotes || {}), [key]: { sha: value, fetched_at: now.toISOString() } };
    fs.writeFileSync(cacheFile, JSON.stringify(cache));
  } catch { /* cache is best effort */ }
  return value;
}

function remoteMain({ remote, cacheFile, now, timeoutMs, lsRemote }) {
  return cachedLookup({ key: remote, cacheFile, now, lookup: () => lsRemote(remote, timeoutMs), valid: v => SHA.test(v || '') });
}

// Negative when a is older than b. A prerelease sorts before its release.
function compareVersions(a, b) {
  const [, ...x] = a.match(SEMVER);
  const [, ...y] = b.match(SEMVER);
  for (let i = 0; i < 3; i += 1) if (Number(x[i]) !== Number(y[i])) return Number(x[i]) - Number(y[i]);
  if (x[3] === y[3]) return 0;
  if (!x[3]) return 1;
  if (!y[3]) return -1;
  return x[3] < y[3] ? -1 : 1;
}

// I-KIT-004: a released kit is stale only when a newer release is published.
function checkRelease(base, kit, options, env) {
  const url = options.registry || env.SPECFLOW_KIT_REGISTRY || DEFAULT_REGISTRY;
  const timeoutMs = options.timeoutMs || 4000;
  const latestVersion = options.latestVersion || defaultLatestVersion;
  const latest = cachedLookup({
    key: `registry:${url}`, cacheFile: options.cacheFile || cachePath(env), now: options.now || new Date(),
    lookup: () => latestVersion(url, timeoutMs), valid: v => SEMVER.test(v || ''),
  });
  const result = { ...base, kit, latest_version: latest };
  if (!latest) return { ...result, status: 'unreachable' };
  const order = compareVersions(kit.version, latest);
  return { ...result, status: order === 0 ? 'current' : order > 0 ? 'ahead' : 'behind' };
}

function disabled(env) {
  if (env.SPECFLOW_KIT_CHECK === '0') return true;
  return env.NODE_ENV === 'test' && env.SPECFLOW_KIT_CHECK !== '1';
}

function check(options = {}) {
  const env = options.env || process.env;
  const root = path.resolve(options.root || path.resolve(__dirname, '..'));
  const base = { root, kit: null, main_commit: null, behind_by: null };
  if (disabled(env)) return { ...base, status: 'skipped' };
  const kit = identify(root);
  if (kit.release) return checkRelease(base, kit, options, env);
  if (!kit.commit) return { ...base, kit, status: 'unknown_kit' };
  const main = remoteMain({
    remote: options.remote || env.SPECFLOW_KIT_REMOTE || DEFAULT_REMOTE,
    cacheFile: options.cacheFile || cachePath(env),
    now: options.now || new Date(),
    timeoutMs: options.timeoutMs || 4000,
    lsRemote: options.lsRemote || defaultLsRemote,
  });
  if (!main) return { ...base, kit, status: 'unreachable' };
  const result = { ...base, kit, main_commit: main };
  if (kit.commit === main) return { ...result, status: 'current' };
  if (kit.source === 'git' && git(['cat-file', '-e', `${main}^{commit}`], root) !== null) {
    if (git(['merge-base', '--is-ancestor', main, 'HEAD'], root) !== null) return { ...result, status: 'ahead' };
    const count = Number(git(['rev-list', '--count', `HEAD..${main}`], root));
    const behindBy = Number.isInteger(count) ? count : null;
    const status = git(['merge-base', '--is-ancestor', 'HEAD', main], root) !== null ? 'behind' : 'diverged';
    return { ...result, status, behind_by: behindBy };
  }
  // Without local history (or main not fetched yet) a differing commit means main has moved on.
  return { ...result, status: 'behind' };
}

function updateHint(result) {
  const root = result.root;
  if (result.kit?.release) {
    return result.kit.source === 'installed'
      ? `rerun npx ${PACKAGE}@latest update ${root} --runtime auto`
      : `npm install -g ${PACKAGE}@latest (or use npx ${PACKAGE}@latest)`;
  }
  switch (result.kit?.source) {
    case 'git': return `git -C ${root} pull --ff-only`;
    case 'package': return `npm install -g ${PACKAGE}@latest (or use npx ${PACKAGE}@latest)`;
    case 'installed': return `rerun specflow update ${root} from a current Specflow kit`;
    default: return `copy the kit again from a current Specflow checkout, then run specflow kit-check --stamp ${root}`;
  }
}

function message(result) {
  const short = sha => (sha || 'unknown').slice(0, 12);
  if (result.status === 'unknown_kit') {
    const installed = fs.existsSync(path.join(result.root, INSTALLED));
    const fix = installed
      ? `rerun specflow update ${result.root} from a current Specflow kit, or stamp a copied kit with specflow kit-check --stamp <dir>`
      : `stamp it from a current checkout: specflow kit-check --stamp ${result.root}`;
    return `specflow kit: cannot tell which Specflow commit ${result.root} is, so it may be stale. Fix: ${fix}. Silence: SPECFLOW_KIT_CHECK=0`;
  }
  if (result.kit?.release) {
    return `specflow kit: ${result.root} is Specflow ${result.kit.version}, the latest release is ${result.latest_version}. Update: ${updateHint(result)}. Silence: SPECFLOW_KIT_CHECK=0`;
  }
  const how = result.status === 'diverged' ? 'has diverged from' : 'is behind';
  const count = Number.isInteger(result.behind_by) ? `, ${result.behind_by} commit${result.behind_by === 1 ? '' : 's'} behind` : '';
  return `specflow kit: ${result.root} ${how} origin/main (kit ${short(result.kit?.commit)}, main ${short(result.main_commit)}${count}). Update: ${updateHint(result)}. Silence: SPECFLOW_KIT_CHECK=0`;
}

// I-KIT-001: a warning on stderr at most; any internal error is swallowed.
function warn(options = {}) {
  const stderr = options.stderr || (line => process.stderr.write(`${line}\n`));
  try {
    const result = check(options);
    if (STALE.includes(result.status)) stderr(message(result));
    return result;
  } catch (e) {
    return { status: 'error', error: e.message };
  }
}

const EXIT = { current: 0, ahead: 0, behind: 1, diverged: 1, unknown_kit: 1, unreachable: 2, skipped: 2 };

function cli(args, sourceRoot) {
  const value = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  try {
    if (args.includes('--stamp')) {
      const target = value('--stamp');
      if (!target || target.startsWith('--')) throw new Error('--stamp needs a directory');
      const out = stamp({ sourceRoot, targetDir: target });
      console.log(`stamped ${out.file} with ${out.commit}`);
      return 0;
    }
    // An explicit kit-check always runs unless SPECFLOW_KIT_CHECK=0.
    const env = { ...process.env, SPECFLOW_KIT_CHECK: process.env.SPECFLOW_KIT_CHECK === '0' ? '0' : '1' };
    const result = check({ root: value('--root') || sourceRoot, env });
    if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
    else console.log(STALE.includes(result.status) ? message(result) : `specflow kit: ${result.root} is ${result.status}${result.latest_version ? ` (latest release ${result.latest_version})` : result.main_commit ? ` (main ${result.main_commit.slice(0, 12)})` : ''}`);
    return EXIT[result.status] ?? 2;
  } catch (e) {
    console.error(`specflow kit-check: ${e.message}`);
    return 2;
  }
}

module.exports = { identify, stamp, releaseStamp, check, warn, message, cli, STAMP, DEFAULT_REMOTE, DEFAULT_REGISTRY };

if (require.main === module) {
  // prepack: node scripts/kit-freshness.cjs --release-stamp [package dir]
  const args = process.argv.slice(2);
  if (args[0] !== '--release-stamp') { console.error('usage: kit-freshness.cjs --release-stamp [package-dir]'); process.exit(2); }
  try {
    const out = releaseStamp({ sourceRoot: path.resolve(__dirname, '..'), targetDir: path.resolve(args[1] || path.resolve(__dirname, '..')) });
    console.error(`specflow kit: release stamp ${out.version} ${out.commit || '(commit unknown)'} -> ${out.file}`);
  } catch (e) {
    console.error(`specflow kit: ${e.message}`);
    process.exit(1);
  }
}
