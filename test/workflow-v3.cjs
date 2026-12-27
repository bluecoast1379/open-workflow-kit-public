require('./runtime-test-env.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const io = require('../bin/workflow-io.cjs');
const codec = require('../bin/data-codec.cjs');
const logWriter = require('../bin/workflow-log.cjs');
const storage = require('../bin/workflow-storage.cjs');
const project = require('../bin/owk-project.cjs');
const worktree = require('../bin/owk-worktree.cjs');
const verify = require('../bin/owk-verify.cjs');
const review = require('../bin/owk-review.cjs');
const incidents = require('../bin/owk-incidents.cjs');
const owkCli = path.resolve(__dirname, '../bin/owk.cjs');

const dirs = [];
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function tempDir(prefix = 'owk-v3-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

function initGitRepo(dir) {
  const git = (...args) => {
    const res = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return res.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'OWK Test');
  git('config', 'user.email', 'test@example.invalid');
  return git;
}

function normalizeGitPathText(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/(^|[\s\0])([A-Za-z]):\//g, (_, prefix, drive) => `${prefix}${drive.toLowerCase()}:/`);
}

function resolveRealTargetPath(targetPath) {
  const realpath = typeof fs.realpathSync.native === 'function'
    ? fs.realpathSync.native
    : fs.realpathSync;
  const resolvedInput = path.resolve(targetPath);
  const tail = [];
  let current = resolvedInput;
  while (true) {
    try {
      const realAncestor = realpath(current)
        .replace(/^\\\\\?\\UNC\\/i, '\\\\')
        .replace(/^\\\\\?\\(?=[A-Za-z]:[\\/])/, '');
      return tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) {
        return resolvedInput;
      }
      const parent = path.dirname(current);
      if (parent === current) return resolvedInput;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function gitPorcelainHasPath(output, targetPath) {
  const raw = String(targetPath || '');
  if (!raw.trim()) return false;
  const hay = normalizeGitPathText(output);
  const candidates = [normalizeGitPathText(raw)];
  if (path.isAbsolute(raw)) {
    const resolved = normalizeGitPathText(resolveRealTargetPath(raw));
    if (resolved && !candidates.includes(resolved)) candidates.push(resolved);
  }
  if (process.platform === 'win32') {
    const hayLower = hay.toLowerCase();
    return candidates.some(needle => needle && hayLower.includes(needle.toLowerCase()));
  }
  return candidates.some(needle => needle && hay.includes(needle));
}

test('Bug #6 回归：glob matches 正确支持 ** 与尾斜杠', () => {
  assert.equal(io.matches('src/a.js', 'src/**/*.js'), true);
  assert.equal(io.matches('src/deep/nested/a.js', 'src/**/*.js'), true);
  assert.equal(io.matches('a.js', '**/*.js'), true);
  assert.equal(io.matches('src/a.js', 'src/'), true);
  assert.equal(io.matches('src/a.js', 'src'), true);
  assert.equal(io.matches('src2/a.js', 'src/'), false);
  assert.equal(io.matches('src/a.ts', 'src/**/*.js'), false);
});

test('Bug #17 回归：YAML 块标量保留 # 字面文本、空行与相对缩进', () => {
  const parsed = codec.parseData('script: |\n  # keep comment\n  line1\n\n    indented\n');
  assert.equal(parsed.script, '# keep comment\nline1\n\n  indented\n');
  const stripped = codec.parseData('note: |-\n  hello # world\n');
  assert.equal(stripped.note, 'hello # world');
});

test('Bug #18 回归：日志流式哈希与超长无换行行截断', () => {
  const dir = tempDir();
  const p = storage.resolve(dir);
  const w = logWriter.create(p, { max_line_bytes: 128 });
  w.write('stdout', Buffer.from('A'.repeat(400) + '\nnormal line\n'));
  const done = w.finish();
  assert.equal(done.redacted_oversized_lines, 1);
  assert.equal(done.log_complete, false);
  const fullPath = storage.resolveReference(p, done.full_log_ref);
  assert.equal(io.hashFile(fullPath).sha256, done.full_log_sha256);
  assert.match(fs.readFileSync(fullPath, 'utf8'), /OWK_OVERSIZED_LINE_TRUNCATED/);
});

test('Bug #1 & #4 回归：Git 快照遵守 .gitignore 且结构化脱敏不破坏 JSON 或状态', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.local/\n.output/\n');
  fs.writeFileSync(path.join(repo, 'index.js'), 'console.log("ok");\n');
  fs.mkdirSync(path.join(repo, '.local/blob'), { recursive: true });
  for (let i = 0; i < 600; i++) fs.writeFileSync(path.join(repo, `.local/blob/f${i}.dat`), 'ignored junk');
  git('add', '.gitignore', 'index.js');
  git('commit', '-qm', 'init');

  const snap = io.sourceSnapshot(repo);
  assert.equal(snap.mode, 'git');
  assert.equal(Object.keys(snap.files).length, 2);
  assert.equal(Boolean(snap.files['.local/blob/f0.dat']), false);

  // Env vars matching secret names with JSON-hostile values ("pass", "true", quote/backslash) must not crash or mutate status!
  const fakeEnv = {
    ...process.env,
    ['TEST_' + 'PASSWORD']: 'pass',
    ['AUTH_' + 'TOKEN']: 'true',
    ['SECRET_' + 'KEY']: 'foo"bar\\baz',
    ['REAL_API_' + 'KEY']: 'synthetic_' + 'val_987654321'
  };
  const res = await verify.run(repo, {
    cmd: 'node index.js',
    environment: fakeEnv
  });
  assert.equal(res.passed, true);
  assert.equal(res.checks[0].status, 'pass');
  const receiptFile = verify.receiptFile(storage.resolve(repo), res.checks[0].run_id);
  assert.ok(fs.statSync(receiptFile).size < 4096, 'receipt JSON must stay compact (< 4 KiB)');
});

test('缺少契约时必须提供实际验证命令，损坏的契约不能当成缺失处理', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'check.cjs'), 'process.exit(0);\n');
  git('add', '.');
  git('commit', '-qm', 'project check');
  const empty = await verify.run(repo);
  assert.equal(empty.zero_config, true);
  assert.equal(empty.passed, false);
  assert.match(empty.message, /--cmd/);
  const options = { cmd: 'node check.cjs' };
  assert.equal((await verify.run(repo, options)).passed, true);
  fs.writeFileSync(path.join(repo, 'check.cjs'), 'process.exit(1);\n');
  assert.equal((await verify.run(repo, options)).passed, false);
  fs.mkdirSync(path.join(repo, '.owk'));
  fs.writeFileSync(path.join(repo, '.owk/project.json'), '{}');
  await assert.rejects(verify.run(repo, options), /schema_version/);
});

test('Bug #2 回归：去噪环境指纹支持跨 Agent 复用，显式 env_keys 变化才失效', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'env-demo', version: '1.0.0', scripts: { test: 'node -e "process.exit(0)"' } }));
  git('add', '.');
  git('commit', '-qm', 'init');

  const scaffold = project.initProject(repo);
  assert.equal(scaffold.created, true);
  const res1 = await verify.run(repo, {
    suite: 'development',
    environment: { ...process.env, NODE_ENV: 'test', SHLVL: '1', CODEX_THREAD_ID: 't-1', TERM_SESSION_ID: 'term-a' }
  });
  assert.equal(res1.passed, true);
  assert.equal(res1.checks[0].reused, false);

  // Switch agent/terminal noise vars -> MUST reuse!
  const res2 = await verify.run(repo, {
    suite: 'development',
    environment: { ...process.env, NODE_ENV: 'test', SHLVL: '9', AGY_CONVERSATION_ID: 'c-99', CLAUDE_CODE_SESSION: 'x' }
  });
  assert.equal(res2.passed, true);
  assert.equal(res2.checks[0].reused, true);

  // Change declared NODE_ENV -> MUST re-run!
  const res3 = await verify.run(repo, {
    suite: 'development',
    environment: { ...process.env, NODE_ENV: 'production', SHLVL: '9' }
  });
  assert.equal(res3.passed, true);
  assert.equal(res3.checks[0].reused, false);
});

test('Bug #9 & #10 回归：宿主 begin 后 status 立即可见，record 支持 runtime: 与 docs: 引用', async () => {
  const base = tempDir();
  const repo = path.join(base, 'app');
  const docsStore = path.join(base, 'workflow-docs');
  fs.mkdirSync(repo);
  fs.mkdirSync(docsStore);
  initGitRepo(docsStore);
  const git = initGitRepo(repo);
  io.atomic(path.join(base, 'workflow/document-store.json'), { root: '../workflow-docs' });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }));
  fs.mkdirSync(path.join(repo, '.owk'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.owk/project.json'), JSON.stringify({
    schema_version: '3.0',
    project: 'app',
    verify: {
      checks: [
        { id: 'ui-check', kind: 'browser', suite: 'development', binding: { type: 'host', tool: 'chrome-devtools-mcp' } }
      ]
    }
  }));
  git('add', '.');
  git('commit', '-qm', 'init');

  const begun = await verify.begin(repo, 'ui-check', { ticket: 'T-42' });
  const st1 = verify.status(repo, { suite: 'development' });
  assert.equal(st1.pending_host_checks.length, 1);
  assert.equal(st1.pending_host_checks[0].run_id, begun.run_id);
  assert.equal(st1.passed, false);

  const p = storage.resolve(repo);
  io.atomic(path.join(p.v3Root, 'logs/ui.png'), 'png');
  const docLoc = require('../bin/workflow-documents.cjs').locate(repo, p.config);
  io.atomic(path.join(docLoc.docs_root, 'ui-report.md'), '# UI QA\n');

  const rec = await verify.record(repo, begun.run_id, {
    status: 'pass',
    summary: 'Browser check passed',
    tool: 'chrome-devtools-mcp',
    assertions: [{ id: 'render', passed: true }],
    artifacts: ['runtime:logs/ui.png', 'docs:docs/ui-report.md']
  });
  assert.equal(rec.exit_code, 0);
  const st2 = verify.status(repo, { suite: 'development' });
  assert.equal(st2.pending_host_checks.length, 0);
  assert.equal(st2.passed, true);
});

test('托管 Worktree 全生命周期：create → verify-candidate（含冲突检测）→ prune 安全清理', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'file.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');

  // Protected branch rejected
  await assert.rejects(worktree.create(repo, { branch: 'prod' }), /受保护分支/);

  const wt = await worktree.create(repo, { branch: 'dev-2026-12-02', base: 'prod', ticket: 'T-WT' });
  assert.equal(wt.created, true);
  fs.writeFileSync(path.join(wt.path, 'feat.js'), 'console.log("ok");\n');
  // Add an external symlink inside worktree to prove prune unlinks without following external target!
  const externalKeep = path.join(tempDir(), 'keep.txt');
  fs.writeFileSync(externalKeep, 'must survive');
  fs.symlinkSync(externalKeep, path.join(wt.path, 'ext-link'));
  assert.equal(spawnSync('git', ['-C', wt.path, 'add', 'feat.js']).status, 0);
  assert.equal(spawnSync('git', ['-C', wt.path, 'commit', '-qm', 'add feat']).status, 0);

  const listed = worktree.list(repo);
  assert.equal(listed.managed.length, 1);

  const cand = await worktree.verifyCandidate(repo, { branch: 'dev-2026-12-02', target: 'prod', cmd: 'node feat.js' });
  assert.equal(cand.merge_clean, true);
  assert.equal(cand.verified, true);
  assert.equal(cand.cleaned, true);

  // Merge into prod, then mergedOnly prune must remove it cleanly and preserve external symlink target
  git('merge', '--no-ff', '-m', 'merge feat', 'dev-2026-12-02');
  const pruned = await worktree.prune(repo, { mergedOnly: true });
  assert.equal(pruned.removed_count, 1);
  assert.equal(fs.existsSync(wt.path), false);
  assert.equal(fs.readFileSync(externalKeep, 'utf8'), 'must survive');
});

test('托管 Worktree 安全护栏：--clean-only 跳过脏目录、requireCommits 保护刚切出并发分支并报告非托管目录', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');

  // 1. Merged + clean worktree -> should be pruned
  const wtClean = await worktree.create(repo, { branch: 'dev-clean', base: 'prod' });
  fs.writeFileSync(path.join(wtClean.path, 'a.js'), 'module.exports = 1;\n');
  assert.equal(spawnSync('git', ['-C', wtClean.path, 'add', 'a.js']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtClean.path, 'commit', '-qm', 'add a']).status, 0);
  git('merge', '--no-ff', '-m', 'merge clean', 'dev-clean');

  // 2. Merged + dirty worktree -> must be kept under cleanOnly
  const wtDirty = await worktree.create(repo, { branch: 'dev-dirty', base: 'prod' });
  fs.writeFileSync(path.join(wtDirty.path, 'b.js'), 'module.exports = 2;\n');
  assert.equal(spawnSync('git', ['-C', wtDirty.path, 'add', 'b.js']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtDirty.path, 'commit', '-qm', 'add b']).status, 0);
  git('merge', '--no-ff', '-m', 'merge dirty', 'dev-dirty');
  fs.writeFileSync(path.join(wtDirty.path, 'wip.txt'), 'uncommitted draft\n');

  // 3. Freshly created concurrent worktree from prod (no commits yet) -> must be kept under requireCommits
  const wtFresh = await worktree.create(repo, { branch: 'dev-fresh-concurrent', base: 'prod' });

  // 4. External unmanaged worktree -> must NOT be deleted, must be surfaced in unmanaged_worktrees
  const extDir = path.join(tempDir('owk-ext-wt-'), 'manual-deploy');
  git('worktree', 'add', '--detach', extDir, 'prod');

  // CLI dry-run with --clean-only should report clean worktree without deleting
  const cliDry = spawnSync(process.execPath, [owkCli, 'worktree', 'prune', '--root', repo, '--merged-only', '--clean-only', '--dry-run'], { encoding: 'utf8' });
  assert.equal(cliDry.status, 0, cliDry.stderr);
  const dryJson = JSON.parse(cliDry.stdout);
  assert.equal(dryJson.clean_only, true);
  assert.equal(dryJson.dry_run, true);
  assert.equal(fs.existsSync(wtClean.path), true);

  // Full safe prune (as used by post-deploy cleanup)
  const pruned = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true });
  assert.equal(pruned.removed_count, 1);
  assert.equal(pruned.removed[0].branch, 'dev-clean');
  assert.equal(fs.existsSync(wtClean.path), false);
  assert.equal(fs.existsSync(wtDirty.path), true);
  assert.equal(fs.existsSync(wtFresh.path), true);
  assert.equal(fs.existsSync(extDir), true);

  const keptByBranch = new Map(pruned.kept.map(k => [k.branch, k.reason]));
  assert.equal(keptByBranch.get('dev-dirty'), 'dirty_worktree');
  assert.equal(keptByBranch.get('dev-fresh-concurrent'), 'no_unique_commits');
  assert.equal(pruned.unmanaged_worktrees.length, 1);
  assert.equal(pruned.unmanaged_worktrees[0].detached, true);
  assert.equal(pruned.unmanaged_worktrees[0].clean, true);

  // Clean up external worktree for tidy teardown
  git('worktree', 'remove', '--force', extDir);
});

test('孤儿 _candidate-* 安全清理：tracked/untracked/both 分别保留，锁定 dry-run 与实跑一致，仅清理干净候选与空非 Git 目录', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');

  const p = storage.resolve(repo);
  fs.mkdirSync(p.worktreesRoot, { recursive: true });

  // (a1) Dirty candidate with ONLY tracked modification
  const dirtyTracked = path.join(p.worktreesRoot, '_candidate-dirty-tracked');
  git('worktree', 'add', '--detach', dirtyTracked, 'prod');
  fs.writeFileSync(path.join(dirtyTracked, 'base.txt'), 'tracked-only-change\n');

  // (a2) Dirty candidate with ONLY untracked file
  const dirtyUntracked = path.join(p.worktreesRoot, '_candidate-dirty-untracked');
  git('worktree', 'add', '--detach', dirtyUntracked, 'prod');
  fs.writeFileSync(path.join(dirtyUntracked, 'untracked-only.txt'), 'untracked-only-content\n');

  // (a3) Dirty candidate with BOTH tracked modification and untracked file
  const dirtyBoth = path.join(p.worktreesRoot, '_candidate-dirty-both');
  git('worktree', 'add', '--detach', dirtyBoth, 'prod');
  fs.writeFileSync(path.join(dirtyBoth, 'base.txt'), 'both-tracked-change\n');
  fs.writeFileSync(path.join(dirtyBoth, 'untracked-wip.txt'), 'both-untracked-content\n');

  // (b) Clean real git worktree _candidate-* -> should be removed cleanly without --force
  const cleanCand = path.join(p.worktreesRoot, '_candidate-clean01');
  git('worktree', 'add', '--detach', cleanCand, 'prod');

  // (c) Registered git worktree whose gitdir/HEAD is corrupted -> passes exactLive check, fails git status -> unverifiable
  const brokenCand = path.join(p.worktreesRoot, '_candidate-broken01');
  git('worktree', 'add', '--detach', brokenCand, 'prod');
  const brokenGitDir = fs.readFileSync(path.join(brokenCand, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
  fs.writeFileSync(path.join(brokenCand, 'keep.txt'), 'unverifiable content\n');
  fs.writeFileSync(path.join(brokenGitDir, 'HEAD'), 'corrupt-head-not-a-ref\n');
  assert.equal(gitPorcelainHasPath(git('worktree', 'list', '--porcelain', '-z'), brokenCand), true, 'corrupt HEAD worktree must still be registered in git worktree list');
  assert.notEqual(spawnSync('git', ['-C', brokenCand, 'status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8' }).status, 0);

  // (d) Clean but locked git worktree -> dry-run & real run must BOTH report locked and not count in removed/reclaimed_bytes
  const lockedCand = path.join(p.worktreesRoot, '_candidate-locked01');
  git('worktree', 'add', '--detach', lockedCand, 'prod');
  git('worktree', 'lock', lockedCand);

  // (e1) Non-empty non-git orphan directory -> must be preserved with reason not_a_git_worktree
  const nonGitNonEmpty = path.join(p.worktreesRoot, '_candidate-nongit-nonempty');
  fs.mkdirSync(nonGitNonEmpty, { recursive: true });
  fs.writeFileSync(path.join(nonGitNonEmpty, 'scratch.tmp'), 'leftover\n');

  // (e2) Truly empty non-git orphan directory -> removed via fs.rmdirSync
  const nonGitEmpty = path.join(p.worktreesRoot, '_candidate-nongit-empty');
  fs.mkdirSync(nonGitEmpty, { recursive: true });

  // (e3) Non-git directory containing a nested unregistered .git entry -> preserved as unverifiable
  const nonGitNestedGit = path.join(p.worktreesRoot, '_candidate-nongit-nestedgit');
  fs.mkdirSync(path.join(nonGitNestedGit, 'sub', '.git'), { recursive: true });
  fs.writeFileSync(path.join(nonGitNestedGit, 'sub', 'keep.txt'), 'nested-git-keep\n');

  // Assert extracted sweepCandidateDirs source never references --force or rmSync
  assert.equal(typeof worktree.sweepCandidateDirs, 'function');
  const sweepSrc = Function.prototype.toString.call(worktree.sweepCandidateDirs);
  assert.equal(sweepSrc.includes('--force'), false, 'sweepCandidateDirs must never use --force');
  assert.equal(sweepSrc.includes('rmSync'), false, 'sweepCandidateDirs must never call rmSync');

  // Spy runGit on a dedicated clean candidate to prove runtime removal uses plain `git worktree remove` without --force
  const cleanSpyCand = path.join(p.worktreesRoot, '_candidate-clean-spy');
  git('worktree', 'add', '--detach', cleanSpyCand, 'prod');
  const spyCalls = [];
  const spyGit = (cwd, args) => {
    spyCalls.push(args.slice());
    return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  };
  const spyRes = worktree.sweepCandidateDirs(repo, p, {
    dryRun: false,
    excludePaths: [dirtyTracked, dirtyUntracked, dirtyBoth, cleanCand, brokenCand, lockedCand, nonGitNonEmpty, nonGitEmpty, nonGitNestedGit],
    runGit: spyGit
  });
  assert.equal(fs.existsSync(cleanSpyCand), false);
  assert.equal(spyRes.removed.some(r => r.path === cleanSpyCand), true);
  const removeCalls = spyCalls.filter(args => args.includes('worktree') && args.includes('remove'));
  assert.equal(removeCalls.length, 1);
  assert.deepEqual(removeCalls[0].slice(0, 4), ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove']);
  assert.equal(removeCalls[0].includes('--force'), false, 'clean candidate removal must not pass --force');

  // 1. CLI dry-run (without --clean-only): dirty (all 3), broken, locked, non-empty non-git & nested-.git all skipped consistently
  const cliDry = spawnSync(process.execPath, [owkCli, 'worktree', 'prune', '--root', repo, '--dry-run'], { encoding: 'utf8' });
  assert.equal(cliDry.status, 0, cliDry.stderr);
  const dryJson = JSON.parse(cliDry.stdout);
  assert.equal(dryJson.dry_run, true);
  assert.equal(dryJson.kept.length, 0);
  const dryKeptCand = new Map(dryJson.kept_candidates.map(c => [c.path, c.reason]));
  assert.equal(dryKeptCand.get(dirtyTracked), 'dirty_worktree');
  assert.equal(dryKeptCand.get(dirtyUntracked), 'dirty_worktree');
  assert.equal(dryKeptCand.get(dirtyBoth), 'dirty_worktree');
  assert.equal(dryKeptCand.get(brokenCand), 'unverifiable');
  assert.equal(dryKeptCand.get(lockedCand), 'locked');
  assert.equal(dryKeptCand.get(nonGitNonEmpty), 'not_a_git_worktree');
  assert.equal(dryKeptCand.get(nonGitNestedGit), 'unverifiable');
  const dryRemovedPaths = new Set(dryJson.removed.map(r => r.path));
  assert.equal(dryRemovedPaths.has(cleanCand), true);
  assert.equal(dryRemovedPaths.has(nonGitEmpty), true);
  assert.equal(dryRemovedPaths.has(lockedCand), false, 'dry-run must not count locked candidate in removed');
  assert.equal(dryRemovedPaths.has(nonGitNonEmpty), false);
  assert.equal(dryRemovedPaths.has(dirtyTracked), false);
  assert.equal(dryRemovedPaths.has(dirtyUntracked), false);
  assert.equal(dryRemovedPaths.has(dirtyBoth), false);
  assert.equal(dryJson.removed_count, 2);
  assert.equal(dryJson.reclaimed_bytes, dryJson.removed.reduce((sum, r) => sum + r.bytes, 0));
  assert.match(dryJson.notice || '', /已跳过有未提交改动的候选目录，请手动处理/);
  assert.equal(fs.existsSync(cleanCand), true);
  assert.equal(fs.existsSync(nonGitEmpty), true);

  // 2. Real CLI prune (without --clean-only): matches dry-run exactly
  const cliReal = spawnSync(process.execPath, [owkCli, 'worktree', 'prune', '--root', repo], { encoding: 'utf8' });
  assert.equal(cliReal.status, 0, cliReal.stderr);
  const realJson = JSON.parse(cliReal.stdout);
  assert.equal(realJson.dry_run, false);
  assert.equal(realJson.kept.length, 0);
  const realKeptCand = new Map(realJson.kept_candidates.map(c => [c.path, c.reason]));
  assert.equal(realKeptCand.get(dirtyTracked), 'dirty_worktree');
  assert.equal(realKeptCand.get(dirtyUntracked), 'dirty_worktree');
  assert.equal(realKeptCand.get(dirtyBoth), 'dirty_worktree');
  assert.equal(realKeptCand.get(brokenCand), 'unverifiable');
  assert.equal(realKeptCand.get(lockedCand), 'locked');
  assert.equal(realKeptCand.get(nonGitNonEmpty), 'not_a_git_worktree');
  assert.equal(realKeptCand.get(nonGitNestedGit), 'unverifiable');
  assert.deepEqual(
    realJson.kept_candidates.slice().sort((a, b) => a.path.localeCompare(b.path)),
    dryJson.kept_candidates.slice().sort((a, b) => a.path.localeCompare(b.path)),
    'dry-run and real prune must report identical kept_candidates'
  );
  assert.equal(realJson.removed_count, dryJson.removed_count);
  assert.equal(realJson.reclaimed_bytes, dryJson.reclaimed_bytes);
  assert.equal(realJson.git_prune_skipped, true);
  assert.equal(realJson.candidate_scan_error, null);
  assert.match(realJson.notice || '', /已跳过有未提交改动的候选目录，请手动处理/);
  assert.match(realJson.notice || '', /git worktree prune/);

  // All protected candidates + their contents must remain intact
  assert.equal(fs.readFileSync(path.join(dirtyTracked, 'base.txt'), 'utf8'), 'tracked-only-change\n');
  assert.equal(fs.readFileSync(path.join(dirtyUntracked, 'untracked-only.txt'), 'utf8'), 'untracked-only-content\n');
  assert.equal(fs.readFileSync(path.join(dirtyBoth, 'base.txt'), 'utf8'), 'both-tracked-change\n');
  assert.equal(fs.readFileSync(path.join(dirtyBoth, 'untracked-wip.txt'), 'utf8'), 'both-untracked-content\n');
  assert.equal(fs.readFileSync(path.join(brokenCand, 'keep.txt'), 'utf8'), 'unverifiable content\n');
  assert.equal(fs.existsSync(lockedCand), true);
  assert.equal(fs.readFileSync(path.join(nonGitNonEmpty, 'scratch.tmp'), 'utf8'), 'leftover\n');
  assert.equal(fs.readFileSync(path.join(nonGitNestedGit, 'sub', 'keep.txt'), 'utf8'), 'nested-git-keep\n');

  // Clean candidate and empty non-git dir must be removed and reported in removed
  assert.equal(fs.existsSync(cleanCand), false);
  assert.equal(fs.existsSync(nonGitEmpty), false);
  const removedPaths = new Set(realJson.removed.map(r => r.path));
  assert.equal(removedPaths.has(cleanCand), true);
  assert.equal(removedPaths.has(nonGitEmpty), true);
  assert.equal(realJson.removed_count, 2);
  assert.equal(realJson.reclaimed_bytes, realJson.removed.reduce((sum, r) => sum + r.bytes, 0));

  // Registry MUST have been written (read without fallback default so missing write-back fails)
  const regPath = path.join(p.v3Root, 'worktrees.json');
  assert.equal(fs.existsSync(regPath), true, 'prune must write worktrees.json registry');
  const reg = io.readJson(regPath);
  assert.equal(Array.isArray(reg.worktrees), true);
  assert.equal(reg.worktrees.length, 0);

  // Help text must use current external state directory wording (not legacy .workflow-state)
  const helpRes = spawnSync(process.execPath, [owkCli, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /外部状态目录/);
  assert.doesNotMatch(helpRes.stdout, /\.workflow-state/);

  // Tidy teardown of test worktrees
  git('worktree', 'unlock', lockedCand);
  git('worktree', 'remove', lockedCand);
  git('worktree', 'remove', '--force', dirtyTracked);
  git('worktree', 'remove', '--force', dirtyUntracked);
  git('worktree', 'remove', '--force', dirtyBoth);
});

test('孤儿 _candidate-* 边界加固：worktree list 失败全保、嵌套登记 worktree 父目录不删、丢失 .git 连续两次 prune 不删', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');

  const p = storage.resolve(repo);
  fs.mkdirSync(p.worktreesRoot, { recursive: true });

  // 1. `git worktree list --porcelain` fails -> ALL top-level _candidate-* marked unverifiable, NONE deleted (not even clean or empty)
  const cleanWhenListFails = path.join(p.worktreesRoot, '_candidate-listfail-clean');
  git('worktree', 'add', '--detach', cleanWhenListFails, 'prod');
  const emptyWhenListFails = path.join(p.worktreesRoot, '_candidate-listfail-empty');
  fs.mkdirSync(emptyWhenListFails, { recursive: true });

  const failListGit = (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'list') {
      return { status: 128, stdout: '', stderr: 'fatal: simulated worktree list failure' };
    }
    return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  };
  const failRes = worktree.pruneUnlocked(repo, p, { runGit: failListGit });
  const failKept = new Map(failRes.kept_candidates.map(c => [c.path, c.reason]));
  assert.equal(failRes.removed_count, 0);
  assert.equal(failKept.get(cleanWhenListFails), 'unverifiable');
  assert.equal(failKept.get(emptyWhenListFails), 'unverifiable');
  assert.equal(fs.existsSync(cleanWhenListFails), true);
  assert.equal(fs.existsSync(emptyWhenListFails), true);
  // Clean up list-fail fixtures before next sub-cases
  git('worktree', 'remove', cleanWhenListFails);
  fs.rmdirSync(emptyWhenListFails);

  // 2. Non-git parent dir containing a nested registered dirty worktree -> never deleted
  const nestedParent = path.join(p.worktreesRoot, '_candidate-nested-parent');
  const nestedChild = path.join(nestedParent, 'nested');
  fs.mkdirSync(nestedParent, { recursive: true });
  git('worktree', 'add', '--detach', nestedChild, 'prod');
  fs.writeFileSync(path.join(nestedChild, 'notes.txt'), 'nested dirty notes\n');

  const nestedDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  const nestedReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(nestedDry.removed_count, 0);
  assert.equal(nestedReal.removed_count, 0);
  assert.equal(new Map(nestedDry.kept_candidates.map(c => [c.path, c.reason])).get(nestedParent), 'unverifiable');
  assert.equal(new Map(nestedReal.kept_candidates.map(c => [c.path, c.reason])).get(nestedParent), 'unverifiable');
  assert.equal(fs.readFileSync(path.join(nestedChild, 'notes.txt'), 'utf8'), 'nested dirty notes\n');

  // 3. Registered candidate losing .git survives TWO consecutive prune runs WITH git registration & private staged index intact
  const lostGitCand = path.join(p.worktreesRoot, '_candidate-lostgit');
  git('worktree', 'add', '--detach', lostGitCand, 'prod');
  const lostGitDir = fs.readFileSync(path.join(lostGitCand, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
  const lostPrivateIndex = path.join(lostGitDir, 'index');
  fs.writeFileSync(path.join(lostGitCand, 'base.txt'), 'staged-v1\n');
  assert.equal(spawnSync('git', ['-C', lostGitCand, 'add', 'base.txt'], { encoding: 'utf8' }).status, 0);
  assert.equal(fs.existsSync(lostPrivateIndex), true);
  fs.writeFileSync(path.join(lostGitCand, 'base.txt'), 'working-v2\n');
  fs.unlinkSync(path.join(lostGitCand, '.git'));

  const pass1 = await worktree.prune(repo, {});
  assert.equal(pass1.removed.some(r => r.path === lostGitCand), false);
  assert.equal(new Map(pass1.kept_candidates.map(c => [c.path, c.reason])).get(lostGitCand), 'unverifiable');
  assert.equal(pass1.git_prune_skipped, true);
  assert.match(pass1.notice || '', /git worktree prune/);
  assert.equal(gitPorcelainHasPath(git('worktree', 'list', '--porcelain', '-z'), lostGitCand), true, 'pass 1 must keep git worktree registration');
  assert.equal(fs.existsSync(lostPrivateIndex), true, 'pass 1 must preserve private index file');
  assert.equal(spawnSync('git', ['--git-dir', lostGitDir, 'show', ':base.txt'], { encoding: 'utf8' }).stdout, 'staged-v1\n');
  assert.equal(fs.readFileSync(path.join(lostGitCand, 'base.txt'), 'utf8'), 'working-v2\n');

  const pass2 = await worktree.prune(repo, {});
  assert.equal(pass2.removed.some(r => r.path === lostGitCand), false);
  assert.equal(new Map(pass2.kept_candidates.map(c => [c.path, c.reason])).get(lostGitCand), 'unverifiable');
  assert.equal(pass2.git_prune_skipped, true);
  assert.equal(gitPorcelainHasPath(git('worktree', 'list', '--porcelain', '-z'), lostGitCand), true, 'pass 2 must still keep git worktree registration');
  assert.equal(fs.existsSync(lostPrivateIndex), true, 'pass 2 must still preserve private index file');
  assert.equal(spawnSync('git', ['--git-dir', lostGitDir, 'show', ':base.txt'], { encoding: 'utf8' }).stdout, 'staged-v1\n');
  assert.equal(fs.readFileSync(path.join(lostGitCand, 'base.txt'), 'utf8'), 'working-v2\n');

  // Verify clean full sweep DOES execute git worktree prune (git_prune_skipped === false)
  fs.rmSync(lostGitCand, { recursive: true, force: true });
  git('worktree', 'remove', '--force', nestedChild);
  fs.rmdirSync(nestedParent);
  const cleanCalls = [];
  const cleanSpyGit = (cwd, args) => {
    cleanCalls.push(args.slice());
    return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  };
  const cleanPass = worktree.pruneUnlocked(repo, p, { runGit: cleanSpyGit });
  assert.equal(cleanPass.git_prune_skipped, false);
  assert.equal(cleanPass.candidate_scan_error, null);
  assert.equal(cleanCalls.some(a => a[0] === 'worktree' && a[1] === 'prune'), true, 'clean sweep must execute git worktree prune');
});

test('托管与孤儿交叉护栏：顶层符号链接不中断写回、--branch _candidate-feature 不被误删、--clean-only 遇 locked 不回退强删', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');

  const p = storage.resolve(repo);
  const regPath = path.join(p.v3Root, 'worktrees.json');

  // 1. Top-level _candidate-* symlink (both valid external target and dangling) must NOT throw or block registry write-back
  const wtToDelete = await worktree.create(repo, { branch: 'dev-before-symlink', base: 'prod' });
  fs.writeFileSync(path.join(wtToDelete.path, 'done.txt'), 'done\n');
  assert.equal(spawnSync('git', ['-C', wtToDelete.path, 'add', 'done.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtToDelete.path, 'commit', '-qm', 'done']).status, 0);
  git('merge', '--no-ff', '-m', 'merge done', 'dev-before-symlink');

  const externalTarget = tempDir('owk-sym-target-');
  fs.writeFileSync(path.join(externalTarget, 'ext.txt'), 'external-untouched\n');
  const symCand = path.join(p.worktreesRoot, '_candidate-symlink-ext');
  const danglingSymCand = path.join(p.worktreesRoot, '_candidate-symlink-dangling');
  fs.symlinkSync(externalTarget, symCand);
  fs.symlinkSync('/nonexistent/owk-dangling-target', danglingSymCand);

  const symPrune = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(symPrune.removed_count, 1);
  assert.equal(symPrune.removed[0].branch, 'dev-before-symlink');
  assert.equal(fs.existsSync(wtToDelete.path), false);
  const symKept = new Map(symPrune.kept_candidates.map(c => [c.path, c.reason]));
  assert.equal(symKept.get(symCand), 'symlink');
  assert.equal(symKept.get(danglingSymCand), 'symlink');
  assert.equal(fs.lstatSync(symCand).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(danglingSymCand).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(externalTarget, 'ext.txt'), 'utf8'), 'external-untouched\n');
  assert.match(symPrune.notice || '', /符号链接/);
  // Registry write-back MUST have persisted removal of dev-before-symlink (no default fallback)
  const regAfterSym = io.readJson(regPath);
  assert.equal(regAfterSym.worktrees.some(w => w.id === wtToDelete.id), false);
  fs.unlinkSync(symCand);
  fs.unlinkSync(danglingSymCand);

  // 2. Managed worktree with branch `_candidate-feature` must be excluded from orphan sweep (neither deleted when kept nor double-counted when removed)
  const wtCandNamed = await worktree.create(repo, { branch: '_candidate-feature', base: 'prod' });
  fs.writeFileSync(path.join(wtCandNamed.path, 'feat.txt'), 'cand-branch\n');
  assert.equal(spawnSync('git', ['-C', wtCandNamed.path, 'add', 'feat.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtCandNamed.path, 'commit', '-qm', 'cand feat']).status, 0);

  const unmergedDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  assert.equal(unmergedDry.kept.some(k => k.id === wtCandNamed.id && k.reason === 'unmerged_into_prod'), true);
  assert.equal(unmergedDry.removed.some(r => r.path === wtCandNamed.path), false);
  assert.equal(unmergedDry.kept_candidates.some(c => c.path === wtCandNamed.path), false);

  const unmergedReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(unmergedReal.kept.some(k => k.id === wtCandNamed.id && k.reason === 'unmerged_into_prod'), true);
  assert.equal(unmergedReal.removed.some(r => r.path === wtCandNamed.path), false);
  assert.equal(unmergedReal.kept_candidates.some(c => c.path === wtCandNamed.path), false);
  assert.equal(fs.existsSync(wtCandNamed.path), true);
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtCandNamed.id), true);

  // Merge `_candidate-feature` into prod -> dry-run and real prune must count it ONCE (not duplicated by orphan sweep)
  git('merge', '--no-ff', '-m', 'merge cand feature', '_candidate-feature');
  const mergedDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  assert.equal(mergedDry.removed.filter(r => r.path === wtCandNamed.path).length, 1);
  const mergedReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(mergedReal.removed.filter(r => r.path === wtCandNamed.path).length, 1);
  assert.equal(fs.existsSync(wtCandNamed.path), false);
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtCandNamed.id), false);

  // 3. Registry path with --clean-only encountering a locked worktree must keep it as locked in both dry-run and real run and NOT fall back to --force or fs.rmSync
  const wtLockedReg = await worktree.create(repo, { branch: 'dev-locked-reg', base: 'prod' });
  fs.writeFileSync(path.join(wtLockedReg.path, 'locked.txt'), 'locked-managed\n');
  assert.equal(spawnSync('git', ['-C', wtLockedReg.path, 'add', 'locked.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtLockedReg.path, 'commit', '-qm', 'locked feat']).status, 0);
  git('merge', '--no-ff', '-m', 'merge locked', 'dev-locked-reg');
  git('worktree', 'lock', wtLockedReg.path);

  const lockedDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true, dryRun: true });
  assert.equal(lockedDry.removed_count, 0);
  assert.equal(lockedDry.reclaimed_bytes, 0);
  assert.equal(lockedDry.kept.some(k => k.id === wtLockedReg.id && k.reason === 'locked'), true);
  assert.equal(lockedDry.git_prune_skipped, true);

  const lockedReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true });
  assert.equal(lockedReal.removed_count, 0);
  assert.equal(lockedReal.reclaimed_bytes, 0);
  assert.equal(lockedReal.kept.some(k => k.id === wtLockedReg.id && k.reason === 'locked'), true);
  assert.equal(lockedReal.git_prune_skipped, true);
  assert.match(lockedReal.notice || '', /已锁定的托管条目/);
  assert.equal(fs.existsSync(wtLockedReg.path), true);
  assert.equal(fs.readFileSync(path.join(wtLockedReg.path, 'locked.txt'), 'utf8'), 'locked-managed\n');
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtLockedReg.id), true);

  // Tidy teardown
  git('worktree', 'unlock', wtLockedReg.path);
  git('worktree', 'remove', wtLockedReg.path);
});

test('第 3 轮安全加固：托管符号链接不伤及目标、离线锁定保登记、悬空 _candidate 链接不重报、fresh 候选受保护、嵌套 .git/子模块及不可读上报', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');

  const p = storage.resolve(repo);
  const regPath = path.join(p.v3Root, 'worktrees.json');

  // 1. Old managed path replaced with symlink pointing to ANOTHER managed worktree under the same worktreesRoot:
  //    default prune (no --clean-only) must skip with reason 'symlink', keep registry entry, and leave target's saved-link untouched.
  const wtTarget = await worktree.create(repo, { branch: 'dev-sym-target', base: 'prod' });
  fs.writeFileSync(path.join(wtTarget.path, 'real.txt'), 'target-file\n');
  assert.equal(spawnSync('git', ['-C', wtTarget.path, 'add', 'real.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtTarget.path, 'commit', '-qm', 'unmerged target commit']).status, 0);
  const savedLink = path.join(wtTarget.path, 'saved-link');
  fs.symlinkSync(path.join(wtTarget.path, 'real.txt'), savedLink);

  const wtReplaced = await worktree.create(repo, { branch: 'dev-sym-replaced', base: 'prod' });
  fs.writeFileSync(path.join(wtReplaced.path, 'old.txt'), 'old\n');
  assert.equal(spawnSync('git', ['-C', wtReplaced.path, 'add', 'old.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtReplaced.path, 'commit', '-qm', 'old']).status, 0);
  git('merge', '--no-ff', '-m', 'merge old', 'dev-sym-replaced');
  git('worktree', 'remove', '--force', wtReplaced.path);
  fs.symlinkSync(wtTarget.path, wtReplaced.path);

  const defaultPruneSym = await worktree.prune(repo, { mergedOnly: true });
  assert.equal(defaultPruneSym.removed.some(r => r.id === wtReplaced.id), false);
  assert.equal(defaultPruneSym.kept.some(k => k.id === wtReplaced.id && k.reason === 'symlink'), true);
  assert.equal(defaultPruneSym.kept.some(k => k.id === wtTarget.id && k.reason === 'unmerged_into_prod'), true);
  assert.equal(defaultPruneSym.git_prune_skipped, true);
  assert.match(defaultPruneSym.notice || '', /符号链接托管条目/);
  assert.equal(fs.lstatSync(wtReplaced.path).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(savedLink).isSymbolicLink(), true, 'saved-link inside symlink target worktree must remain intact');
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtReplaced.id), true, 'registry entry for symlinked managed path must be preserved');

  // Clean up symlink fixture before next sub-case
  fs.unlinkSync(wtReplaced.path);
  const cleanupReplaced = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(cleanupReplaced.removed.some(r => r.id === wtReplaced.id), true);
  fs.unlinkSync(savedLink);
  git('worktree', 'remove', '--force', wtTarget.path);
  await worktree.prune(repo, {});

  // 2. Offline locked managed worktree preserves OWK registration; list failure also preserves it; unlocked offline cleans up.
  const wtOfflineLocked = await worktree.create(repo, { branch: 'dev-offline-locked', base: 'prod' });
  fs.writeFileSync(path.join(wtOfflineLocked.path, 'off.txt'), 'off\n');
  assert.equal(spawnSync('git', ['-C', wtOfflineLocked.path, 'add', 'off.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtOfflineLocked.path, 'commit', '-qm', 'off']).status, 0);
  git('merge', '--no-ff', '-m', 'merge off', 'dev-offline-locked');
  git('worktree', 'lock', wtOfflineLocked.path);
  fs.rmSync(wtOfflineLocked.path, { recursive: true, force: true });

  const offlineDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  assert.equal(offlineDry.removed_count, 0);
  assert.equal(offlineDry.kept.some(k => k.id === wtOfflineLocked.id && k.reason === 'locked_or_unverifiable_offline'), true);
  assert.equal(offlineDry.git_prune_skipped, true);

  const offlineReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(offlineReal.removed_count, 0);
  assert.equal(offlineReal.kept.some(k => k.id === wtOfflineLocked.id && k.reason === 'locked_or_unverifiable_offline'), true);
  assert.equal(offlineReal.git_prune_skipped, true);
  assert.match(offlineReal.notice || '', /已锁定或离线无法验证的托管条目/);
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtOfflineLocked.id), true);
  assert.equal(gitPorcelainHasPath(git('worktree', 'list', '--porcelain', '-z'), wtOfflineLocked.path), true);

  // Unlock offline worktree -> if worktree list fails, STILL preserve; when list succeeds, clean stale registration
  git('worktree', 'unlock', wtOfflineLocked.path);
  const offlineListFail = worktree.pruneUnlocked(repo, p, {
    mergedOnly: true,
    cleanOnly: true,
    runGit: (cwd, args) => (args[0] === 'worktree' && args[1] === 'list'
      ? { status: 128, stdout: '', stderr: 'simulated list failure' }
      : spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }))
  });
  assert.equal(offlineListFail.kept.some(k => k.id === wtOfflineLocked.id && k.reason === 'locked_or_unverifiable_offline'), true);
  assert.equal(offlineListFail.git_prune_skipped, true);
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtOfflineLocked.id), true);

  const offlineUnlocked = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(offlineUnlocked.removed.some(r => r.id === wtOfflineLocked.id), true);
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtOfflineLocked.id), false);

  // 3. Managed `_candidate-*` path replaced by dangling symlink must appear ONLY in kept (reason 'symlink'),
  //    never duplicated in removed or kept_candidates.
  const wtCandDangling = await worktree.create(repo, { branch: '_candidate-dangling-reg', base: 'prod' });
  git('worktree', 'remove', '--force', wtCandDangling.path);
  fs.symlinkSync('/nonexistent/owk-dangling-managed-cand', wtCandDangling.path);

  const danglingRes = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(danglingRes.kept.some(k => k.id === wtCandDangling.id && k.reason === 'symlink'), true);
  assert.equal(danglingRes.removed.some(r => r.path === wtCandDangling.path), false);
  assert.equal(danglingRes.kept_candidates.some(c => c.path === wtCandDangling.path), false);
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtCandDangling.id), true);
  fs.unlinkSync(wtCandDangling.path);
  await worktree.prune(repo, {});

  // 4. Default OWK_CANDIDATE_MIN_AGE_MS (600000 ms) protects fresh _candidate-* directories with reason 'recent';
  //    invalid env values fall back to default; '0' allows immediate cleanup.
  const freshCleanCand = path.join(p.worktreesRoot, '_candidate-fresh-clean');
  git('worktree', 'add', '--detach', freshCleanCand, 'prod');
  const freshEmptyDir = path.join(p.worktreesRoot, '_candidate-fresh-empty');
  fs.mkdirSync(freshEmptyDir, { recursive: true });

  const prevMinAge = process.env.OWK_CANDIDATE_MIN_AGE_MS;
  try {
    delete process.env.OWK_CANDIDATE_MIN_AGE_MS;
    const defaultAgeRes = await worktree.prune(repo, {});
    const defaultKeptMap = new Map(defaultAgeRes.kept_candidates.map(c => [c.path, c.reason]));
    assert.equal(defaultAgeRes.removed_count, 0);
    assert.equal(defaultKeptMap.get(freshCleanCand), 'recent');
    assert.equal(defaultKeptMap.get(freshEmptyDir), 'recent');
    assert.equal(defaultAgeRes.git_prune_skipped, true);
    assert.match(defaultAgeRes.notice || '', /近期活跃候选目录/);
    assert.equal(fs.existsSync(freshCleanCand), true);
    assert.equal(fs.existsSync(freshEmptyDir), true);

    for (const invalidVal of ['not-a-number', '-500', '']) {
      process.env.OWK_CANDIDATE_MIN_AGE_MS = invalidVal;
      const fallbackRes = await worktree.prune(repo, {});
      assert.equal(fallbackRes.removed_count, 0, `invalid OWK_CANDIDATE_MIN_AGE_MS=${JSON.stringify(invalidVal)} must fall back to default`);
      assert.equal(new Map(fallbackRes.kept_candidates.map(c => [c.path, c.reason])).get(freshCleanCand), 'recent');
    }

    process.env.OWK_CANDIDATE_MIN_AGE_MS = '0';
    const zeroAgeRes = await worktree.prune(repo, {});
    assert.equal(zeroAgeRes.removed_count, 2);
    assert.equal(zeroAgeRes.git_prune_skipped, false);
    assert.equal(fs.existsSync(freshCleanCand), false);
    assert.equal(fs.existsSync(freshEmptyDir), false);
  } finally {
    if (prevMinAge === undefined) delete process.env.OWK_CANDIDATE_MIN_AGE_MS;
    else process.env.OWK_CANDIDATE_MIN_AGE_MS = prevMinAge;
  }

  // 5. Clean worktree containing an initialized submodule (nested .git) is kept with reason 'has_nested_git'
  //    consistently in dry-run and real run for BOTH orphan candidate and managed --clean-only entries.
  const subOrigin = tempDir('owk-submod-origin-');
  const subGit = initGitRepo(subOrigin);
  fs.writeFileSync(path.join(subOrigin, 'lib.txt'), 'submodule-v1\n');
  subGit('add', '.');
  subGit('commit', '-qm', 'init submodule');
  assert.equal(
    spawnSync('git', ['-C', repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'deps/sub'], { encoding: 'utf8' }).status,
    0
  );
  git('commit', '-qm', 'add submodule to prod');

  const submodCand = path.join(p.worktreesRoot, '_candidate-submod01');
  git('worktree', 'add', '--detach', submodCand, 'prod');
  assert.equal(
    spawnSync('git', ['-C', submodCand, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], { encoding: 'utf8' }).status,
    0
  );
  assert.equal(spawnSync('git', ['-C', submodCand, 'status', '--porcelain', '--untracked-files=normal'], { encoding: 'utf8' }).stdout.trim(), '');

  const wtSubmodManaged = await worktree.create(repo, { branch: 'dev-submod-managed', base: 'prod' });
  assert.equal(
    spawnSync('git', ['-C', wtSubmodManaged.path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], { encoding: 'utf8' }).status,
    0
  );
  fs.writeFileSync(path.join(wtSubmodManaged.path, 'feature.txt'), 'submod-feat\n');
  assert.equal(spawnSync('git', ['-C', wtSubmodManaged.path, 'add', 'feature.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtSubmodManaged.path, 'commit', '-qm', 'submod feat']).status, 0);
  git('merge', '--no-ff', '-m', 'merge submod feat', 'dev-submod-managed');

  const subDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  assert.equal(subDry.removed_count, 0);
  assert.equal(subDry.reclaimed_bytes, 0);
  assert.equal(subDry.kept_candidates.some(c => c.path === submodCand && c.reason === 'has_nested_git'), true);
  assert.equal(subDry.kept.some(k => k.id === wtSubmodManaged.id && k.reason === 'has_nested_git'), true);
  assert.equal(subDry.git_prune_skipped, true);

  const subReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(subReal.removed_count, 0);
  assert.equal(subReal.reclaimed_bytes, 0);
  assert.equal(subReal.kept_candidates.some(c => c.path === submodCand && c.reason === 'has_nested_git'), true);
  assert.equal(subReal.kept.some(k => k.id === wtSubmodManaged.id && k.reason === 'has_nested_git'), true);
  assert.equal(subReal.git_prune_skipped, true);
  assert.match(subReal.notice || '', /嵌套 \.git\/子模块/);
  assert.equal(fs.existsSync(submodCand), true);
  assert.equal(fs.existsSync(wtSubmodManaged.path), true);
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtSubmodManaged.id), true);

  // Clean up submodule fixtures
  git('worktree', 'remove', '--force', '--force', submodCand);
  git('worktree', 'remove', '--force', '--force', wtSubmodManaged.path);
  await worktree.prune(repo, {});

  // 6. Unreadable worktreesRoot readdir -> candidate_scan_error (non-null) + notice + git_prune_skipped=true;
  //    Single candidate lstat/scan error -> kept_candidates reason 'unreadable' + git_prune_skipped=true.
  const unreadableLstatCand = path.join(p.worktreesRoot, '_candidate-unreadable-lstat');
  const unreadableScanCand = path.join(p.worktreesRoot, '_candidate-unreadable-scan');
  fs.mkdirSync(unreadableLstatCand, { recursive: true });
  fs.mkdirSync(unreadableScanCand, { recursive: true });
  fs.writeFileSync(path.join(unreadableScanCand, 'data.txt'), 'secret-untouched\n');

  const origReaddirSync = fs.readdirSync;
  const origLstatSync = fs.lstatSync;
  try {
    // (6a) worktreesRoot readdirSync throws EACCES
    fs.readdirSync = (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(p.worktreesRoot)) {
        const err = new Error(`EACCES: permission denied, scandir '${target}'`);
        err.code = 'EACCES';
        throw err;
      }
      return origReaddirSync.call(fs, target, ...rest);
    };
    const rootErrCalls = [];
    const rootErrRes = worktree.pruneUnlocked(repo, p, {
      runGit: (cwd, args) => {
        rootErrCalls.push(args.slice());
        return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
      }
    });
    assert.equal(typeof rootErrRes.candidate_scan_error, 'string');
    assert.match(rootErrRes.candidate_scan_error, /EACCES/);
    assert.equal(rootErrRes.git_prune_skipped, true);
    assert.match(rootErrRes.notice || '', /候选目录根目录扫描失败/);
    assert.match(rootErrRes.notice || '', /git worktree prune/);
    assert.equal(rootErrCalls.some(a => a[0] === 'worktree' && a[1] === 'prune'), false);

    // (6b) Single candidate lstatSync fails and another candidate readdirSync fails
    fs.readdirSync = (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(unreadableScanCand)) {
        const err = new Error(`EACCES: permission denied, scandir '${target}'`);
        err.code = 'EACCES';
        throw err;
      }
      return origReaddirSync.call(fs, target, ...rest);
    };
    fs.lstatSync = (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(unreadableLstatCand)) {
        const err = new Error(`EACCES: permission denied, lstat '${target}'`);
        err.code = 'EACCES';
        throw err;
      }
      return origLstatSync.call(fs, target, ...rest);
    };
    const itemErrRes = worktree.pruneUnlocked(repo, p, {});
    const itemErrKept = new Map(itemErrRes.kept_candidates.map(c => [c.path, c.reason]));
    assert.equal(itemErrRes.candidate_scan_error, null);
    assert.equal(itemErrKept.get(unreadableLstatCand), 'unreadable');
    assert.equal(itemErrKept.get(unreadableScanCand), 'unreadable');
    assert.equal(itemErrRes.git_prune_skipped, true);
    assert.match(itemErrRes.notice || '', /无法读取或扫描出错的候选目录/);
  } finally {
    fs.readdirSync = origReaddirSync;
    fs.lstatSync = origLstatSync;
  }
  assert.equal(fs.readFileSync(path.join(unreadableScanCand, 'data.txt'), 'utf8'), 'secret-untouched\n');
});

test('第 4 轮安全加固：prunable 在盘保护、嵌套扫描上限 scan_incomplete、删除前复检、实际 HEAD 校验、已 deinit 子模块、prune 失败回执、-z 换行路径与跨平台断言', async () => {
  // Cross-platform Windows drive letter & separator comparison unit check
  assert.equal(
    gitPorcelainHasPath('worktree c:/state/worktrees/_candidate-broken01\0HEAD abc\0\0', 'C:\\state\\worktrees\\_candidate-broken01'),
    true,
    'gitPorcelainHasPath must normalize backslashes and Windows drive letter casing'
  );

  // Realpath expansion (including missing child under existing ancestor) & negative checks
  const rawPorcelainTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owk-porcelain-'));
  try {
    const rawSub = path.join(rawPorcelainTmp, 'sub');
    const otherSub = path.join(rawPorcelainTmp, 'other', 'sub');
    fs.mkdirSync(rawSub);
    fs.mkdirSync(otherSub, { recursive: true });
    const aliasSub = path.join(rawPorcelainTmp, 'sub-alias');
    fs.symlinkSync(rawSub, aliasSub, process.platform === 'win32' ? 'junction' : 'dir');
    const realSub = fs.realpathSync.native(rawSub);
    const rawMissing = path.join(rawSub, 'missing-dir', 'leaf');
    const aliasMissing = path.join(aliasSub, 'missing-dir', 'leaf');
    const realMissing = path.join(realSub, 'missing-dir', 'leaf');
    const porcelainSub = `worktree ${realSub}\0HEAD abc\0\0`;
    const porcelainMissing = `worktree ${realMissing}\0HEAD abc\0\0`;

    assert.equal(
      gitPorcelainHasPath(porcelainSub, rawSub),
      true,
      'gitPorcelainHasPath must match original path against realpath porcelain entry'
    );
    assert.equal(
      gitPorcelainHasPath(porcelainSub, aliasSub),
      true,
      'gitPorcelainHasPath must expand symlink/junction path against realpath porcelain entry'
    );
    assert.equal(
      gitPorcelainHasPath(porcelainMissing, rawMissing),
      true,
      'gitPorcelainHasPath must resolve nearest existing ancestor for missing subpaths'
    );
    assert.equal(
      gitPorcelainHasPath(porcelainMissing, aliasMissing),
      true,
      'gitPorcelainHasPath must resolve ancestor symlink/junction for missing subpaths'
    );
    assert.equal(
      gitPorcelainHasPath(porcelainSub, otherSub),
      false,
      'gitPorcelainHasPath must return false for a different directory even with the same basename'
    );
    assert.equal(
      gitPorcelainHasPath(porcelainSub, ''),
      false,
      'gitPorcelainHasPath must return false for an empty target path'
    );
  } finally {
    fs.rmSync(rawPorcelainTmp, { recursive: true, force: true });
  }

  // Verify runtime-test-env.cjs overrides a pre-set OWK_CANDIDATE_MIN_AGE_MS=600000
  const envOverrideRes = spawnSync(
    process.execPath,
    ['-e', `require(${JSON.stringify(path.resolve(__dirname, './runtime-test-env.cjs'))}); process.stdout.write(String(process.env.OWK_CANDIDATE_MIN_AGE_MS));`],
    { encoding: 'utf8', env: { ...process.env, OWK_CANDIDATE_MIN_AGE_MS: '600000' } }
  );
  assert.equal(envOverrideRes.status, 0, envOverrideRes.stderr);
  assert.equal(envOverrideRes.stdout, '0', 'runtime-test-env.cjs must unconditionally force OWK_CANDIDATE_MIN_AGE_MS=0');

  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');

  const p = storage.resolve(repo);
  const regPath = path.join(p.v3Root, 'worktrees.json');

  // 1. [high] Universal prunable-on-disk protection: unmerged managed worktree losing .git
  //    (staged A, working B) returns early as unmerged_into_prod, yet repo-wide git worktree prune
  //    MUST be skipped so private index (A) and Git registration survive!
  const wtUnmergedLostGit = await worktree.create(repo, { branch: 'dev-unmerged-lostgit', base: 'prod' });
  fs.writeFileSync(path.join(wtUnmergedLostGit.path, 'feat.txt'), 'unmerged-commit\n');
  assert.equal(spawnSync('git', ['-C', wtUnmergedLostGit.path, 'add', 'feat.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtUnmergedLostGit.path, 'commit', '-qm', 'unmerged feat']).status, 0);
  const unmergedGitDir = fs.readFileSync(path.join(wtUnmergedLostGit.path, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
  const unmergedPrivateIndex = path.join(unmergedGitDir, 'index');
  fs.writeFileSync(path.join(wtUnmergedLostGit.path, 'base.txt'), 'staged-A\n');
  assert.equal(spawnSync('git', ['-C', wtUnmergedLostGit.path, 'add', 'base.txt'], { encoding: 'utf8' }).status, 0);
  fs.writeFileSync(path.join(wtUnmergedLostGit.path, 'base.txt'), 'working-B\n');
  fs.unlinkSync(path.join(wtUnmergedLostGit.path, '.git'));

  const unmergedLostDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true, dryRun: true });
  assert.equal(unmergedLostDry.kept.some(k => k.id === wtUnmergedLostGit.id && k.reason === 'unmerged_into_prod'), true);
  assert.equal(unmergedLostDry.git_prune_skipped, true);

  const unmergedLostReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true });
  assert.equal(unmergedLostReal.kept.some(k => k.id === wtUnmergedLostGit.id && k.reason === 'unmerged_into_prod'), true);
  assert.equal(unmergedLostReal.git_prune_skipped, true);
  assert.equal(unmergedLostReal.git_prune_error, null);
  assert.match(unmergedLostReal.notice || '', /git worktree prune/);
  assert.equal(gitPorcelainHasPath(git('worktree', 'list', '--porcelain', '-z'), wtUnmergedLostGit.path), true, 'unmerged lost-.git worktree must stay registered');
  assert.equal(fs.existsSync(unmergedPrivateIndex), true, 'private index must remain after prune');
  assert.equal(spawnSync('git', ['--git-dir', unmergedGitDir, 'show', ':base.txt'], { encoding: 'utf8' }).stdout, 'staged-A\n');
  assert.equal(fs.readFileSync(path.join(wtUnmergedLostGit.path, 'base.txt'), 'utf8'), 'working-B\n');

  // Same check for no_unique_commits early-return path
  const wtNoCommitsLostGit = await worktree.create(repo, { branch: 'dev-nocommits-lostgit', base: 'prod' });
  const noCommitsGitDir = fs.readFileSync(path.join(wtNoCommitsLostGit.path, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
  fs.writeFileSync(path.join(wtNoCommitsLostGit.path, 'base.txt'), 'staged-nc-A\n');
  assert.equal(spawnSync('git', ['-C', wtNoCommitsLostGit.path, 'add', 'base.txt'], { encoding: 'utf8' }).status, 0);
  fs.writeFileSync(path.join(wtNoCommitsLostGit.path, 'base.txt'), 'working-nc-B\n');
  fs.unlinkSync(path.join(wtNoCommitsLostGit.path, '.git'));
  // Clean up unmerged fixture first so only no_unique_commits triggers prunable-on-disk
  fs.rmSync(wtUnmergedLostGit.path, { recursive: true, force: true });
  const noCommitsLostRes = await worktree.prune(repo, { mergedOnly: false, cleanOnly: true, requireCommits: true });
  assert.equal(noCommitsLostRes.kept.some(k => k.id === wtNoCommitsLostGit.id && k.reason === 'no_unique_commits'), true);
  assert.equal(noCommitsLostRes.git_prune_skipped, true);
  assert.equal(gitPorcelainHasPath(git('worktree', 'list', '--porcelain', '-z'), wtNoCommitsLostGit.path), true);
  assert.equal(spawnSync('git', ['--git-dir', noCommitsGitDir, 'show', ':base.txt'], { encoding: 'utf8' }).stdout, 'staged-nc-A\n');
  fs.rmSync(wtNoCommitsLostGit.path, { recursive: true, force: true });
  await worktree.prune(repo, {});

  // 2. [high] Nested .git scan: depth 12 finds ignored node_modules/a/b/c/d/.git as has_nested_git;
  //    lowering depth or entry limit triggers scan_incomplete (never treated as deletable) for both candidate & managed --clean-only.
  const deepCand = path.join(p.worktreesRoot, '_candidate-deep-nested');
  git('worktree', 'add', '--detach', deepCand, 'prod');
  const deepInnerCand = path.join(deepCand, 'node_modules', 'a', 'b', 'c', 'd');
  fs.mkdirSync(deepInnerCand, { recursive: true });
  const deepInnerCandGit = initGitRepo(deepInnerCand);
  fs.writeFileSync(path.join(deepInnerCand, 'pkg.js'), 'module.exports = 1;\n');
  deepInnerCandGit('add', '.');
  deepInnerCandGit('commit', '-qm', 'inner repo');
  fs.writeFileSync(path.join(deepInnerCand, 'wip-inner.txt'), 'inner-uncommitted\n');

  const wtDeepManaged = await worktree.create(repo, { branch: 'dev-deep-nested', base: 'prod' });
  fs.writeFileSync(path.join(wtDeepManaged.path, 'm.txt'), 'm\n');
  assert.equal(spawnSync('git', ['-C', wtDeepManaged.path, 'add', 'm.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtDeepManaged.path, 'commit', '-qm', 'managed deep']).status, 0);
  git('merge', '--no-ff', '-m', 'merge deep managed', 'dev-deep-nested');
  const deepInnerManaged = path.join(wtDeepManaged.path, 'node_modules', 'a', 'b', 'c', 'd');
  fs.mkdirSync(deepInnerManaged, { recursive: true });
  initGitRepo(deepInnerManaged);
  fs.writeFileSync(path.join(deepInnerManaged, 'keep-managed-inner.txt'), 'keep\n');

  // Default limits (depth 12 / 200000 entries): discovers depth-6 .git as has_nested_git
  const deepDefaultDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  assert.equal(deepDefaultDry.removed_count, 0);
  assert.equal(deepDefaultDry.kept_candidates.some(c => c.path === deepCand && c.reason === 'has_nested_git'), true);
  assert.equal(deepDefaultDry.kept.some(k => k.id === wtDeepManaged.id && k.reason === 'has_nested_git'), true);

  // Lower depth limit to 4 via env var: cannot reach depth-6 .git -> MUST report scan_incomplete and keep BOTH
  const prevDepthEnv = process.env.OWK_NESTED_SCAN_MAX_DEPTH;
  const prevEntriesEnv = process.env.OWK_NESTED_SCAN_MAX_ENTRIES;
  try {
    process.env.OWK_NESTED_SCAN_MAX_DEPTH = '4';
    const depthLimitDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
    assert.equal(depthLimitDry.removed_count, 0);
    assert.equal(depthLimitDry.kept_candidates.some(c => c.path === deepCand && c.reason === 'scan_incomplete'), true);
    assert.equal(depthLimitDry.kept.some(k => k.id === wtDeepManaged.id && k.reason === 'scan_incomplete'), true);
    assert.equal(depthLimitDry.git_prune_skipped, true);

    const depthLimitReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
    assert.equal(depthLimitReal.removed_count, 0);
    assert.equal(depthLimitReal.kept_candidates.some(c => c.path === deepCand && c.reason === 'scan_incomplete'), true);
    assert.equal(depthLimitReal.kept.some(k => k.id === wtDeepManaged.id && k.reason === 'scan_incomplete'), true);
    assert.equal(depthLimitReal.git_prune_skipped, true);
    assert.match(depthLimitReal.notice || '', /扫描不完整/);
    assert.equal(fs.readFileSync(path.join(deepInnerCand, 'wip-inner.txt'), 'utf8'), 'inner-uncommitted\n');
    assert.equal(fs.readFileSync(path.join(deepInnerManaged, 'keep-managed-inner.txt'), 'utf8'), 'keep\n');

    // Lower entry limit to 2 via env var: hits maxEntries -> MUST report scan_incomplete and keep BOTH
    delete process.env.OWK_NESTED_SCAN_MAX_DEPTH;
    process.env.OWK_NESTED_SCAN_MAX_ENTRIES = '2';
    const entriesLimitReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
    assert.equal(entriesLimitReal.removed_count, 0);
    assert.equal(entriesLimitReal.kept_candidates.some(c => c.path === deepCand && c.reason === 'scan_incomplete'), true);
    assert.equal(entriesLimitReal.kept.some(k => k.id === wtDeepManaged.id && k.reason === 'scan_incomplete'), true);
    assert.equal(entriesLimitReal.git_prune_skipped, true);
  } finally {
    if (prevDepthEnv === undefined) delete process.env.OWK_NESTED_SCAN_MAX_DEPTH;
    else process.env.OWK_NESTED_SCAN_MAX_DEPTH = prevDepthEnv;
    if (prevEntriesEnv === undefined) delete process.env.OWK_NESTED_SCAN_MAX_ENTRIES;
    else process.env.OWK_NESTED_SCAN_MAX_ENTRIES = prevEntriesEnv;
  }
  git('worktree', 'remove', '--force', deepCand);
  git('worktree', 'remove', '--force', wtDeepManaged.path);
  await worktree.prune(repo, {});

  // 3. [medium] Pre-remove clean recheck & status.showUntrackedFiles=no override:
  //    Both managed --clean-only and orphan candidate re-check with `-c status.showUntrackedFiles=normal`
  //    immediately before `git worktree remove` and preserve any worktree that turns dirty in the window.
  git('config', 'status.showUntrackedFiles', 'no');
  const raceCand = path.join(p.worktreesRoot, '_candidate-race-recheck');
  git('worktree', 'add', '--detach', raceCand, 'prod');
  const wtRaceManaged = await worktree.create(repo, { branch: 'dev-race-recheck', base: 'prod' });
  fs.writeFileSync(path.join(wtRaceManaged.path, 'r.txt'), 'r\n');
  assert.equal(spawnSync('git', ['-C', wtRaceManaged.path, 'add', 'r.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtRaceManaged.path, 'commit', '-qm', 'race feat']).status, 0);
  git('merge', '--no-ff', '-m', 'merge race', 'dev-race-recheck');

  const statusSeenByPath = new Map();
  const raceStatusArgs = [];
  let raceRemoveCalled = 0;
  const raceGit = (cwd, args) => {
    const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    if (args.includes('status') && args.includes('--porcelain')) {
      raceStatusArgs.push(args.slice());
      const count = (statusSeenByPath.get(cwd) || 0) + 1;
      statusSeenByPath.set(cwd, count);
      // Right after the initial clean check returns clean, simulate a concurrent untracked file creation!
      if (count === 1 && (cwd === raceCand || cwd === wtRaceManaged.path)) {
        fs.writeFileSync(path.join(cwd, 'concurrent-new.txt'), 'created-after-first-check\n');
      }
    }
    if (args[0] === 'worktree' && args[1] === 'remove') {
      raceRemoveCalled += 1;
    }
    return res;
  };
  const raceRes = worktree.pruneUnlocked(repo, p, { mergedOnly: true, cleanOnly: true, runGit: raceGit });
  assert.equal(raceRemoveCalled, 0, 'pre-remove recheck must block git worktree remove when file is created after first check');
  assert.equal(raceRes.removed_count, 0);
  assert.equal(raceRes.kept_candidates.some(c => c.path === raceCand && c.reason === 'dirty_worktree'), true);
  assert.equal(raceRes.kept.some(k => k.id === wtRaceManaged.id && k.reason === 'dirty_worktree'), true);
  assert.equal(fs.readFileSync(path.join(raceCand, 'concurrent-new.txt'), 'utf8'), 'created-after-first-check\n');
  assert.equal(fs.readFileSync(path.join(wtRaceManaged.path, 'concurrent-new.txt'), 'utf8'), 'created-after-first-check\n');
  assert.ok(
    raceStatusArgs.length >= 4 && raceStatusArgs.every(a => a[0] === '-c' && a[1] === 'status.showUntrackedFiles=normal' && a.includes('--untracked-files=normal')),
    `clean check & recheck must explicitly override status.showUntrackedFiles=normal: ${JSON.stringify(raceStatusArgs)}`
  );
  git('config', '--unset', 'status.showUntrackedFiles');
  git('worktree', 'remove', '--force', raceCand);
  git('worktree', 'remove', '--force', wtRaceManaged.path);
  await worktree.prune(repo, {});

  // 4. [medium] Managed mergedOnly must also verify actual worktree HEAD is ancestor of prod:
  //    registered branch merged into prod, but worktree switched to detached HEAD with unique commit -> kept as head_not_merged.
  const wtDetachedHead = await worktree.create(repo, { branch: 'dev-merged-but-detached', base: 'prod' });
  fs.writeFileSync(path.join(wtDetachedHead.path, 'merged-part.txt'), 'merged\n');
  assert.equal(spawnSync('git', ['-C', wtDetachedHead.path, 'add', 'merged-part.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtDetachedHead.path, 'commit', '-qm', 'merged commit']).status, 0);
  git('merge', '--no-ff', '-m', 'merge dev-merged-but-detached', 'dev-merged-but-detached');
  assert.equal(spawnSync('git', ['-C', wtDetachedHead.path, 'checkout', '--detach', 'HEAD'], { encoding: 'utf8' }).status, 0);
  fs.writeFileSync(path.join(wtDetachedHead.path, 'unmerged-detached.txt'), 'unique-detached\n');
  assert.equal(spawnSync('git', ['-C', wtDetachedHead.path, 'add', 'unmerged-detached.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtDetachedHead.path, 'commit', '-qm', 'unique detached commit']).status, 0);

  const detachedDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true, dryRun: true });
  assert.equal(detachedDry.removed_count, 0);
  assert.equal(detachedDry.kept.some(k => k.id === wtDetachedHead.id && k.reason === 'head_not_merged'), true);

  const detachedReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true });
  assert.equal(detachedReal.removed_count, 0);
  assert.equal(detachedReal.kept.some(k => k.id === wtDetachedHead.id && k.reason === 'head_not_merged'), true);
  assert.equal(fs.readFileSync(path.join(wtDetachedHead.path, 'unmerged-detached.txt'), 'utf8'), 'unique-detached\n');
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtDetachedHead.id), true);

  // If rev-parse HEAD fails on managed worktree -> kept as unverifiable
  const unresolvableHeadRes = worktree.pruneUnlocked(repo, p, {
    mergedOnly: true,
    cleanOnly: true,
    runGit: (cwd, args) => {
      if (cwd === wtDetachedHead.path && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        return { status: 128, stdout: '', stderr: 'fatal: ambiguous argument HEAD' };
      }
      return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    }
  });
  assert.equal(unresolvableHeadRes.removed_count, 0);
  assert.equal(unresolvableHeadRes.kept.some(k => k.id === wtDetachedHead.id && k.reason === 'unverifiable'), true);
  assert.equal(unresolvableHeadRes.git_prune_skipped, true);

  git('worktree', 'remove', '--force', wtDetachedHead.path);
  await worktree.prune(repo, {});

  // 5. [medium] Deinitialized submodule: working tree has NO nested .git, but private gitdir still has modules/ ->
  //    both dry-run and real run keep candidate & managed --clean-only with reason 'has_submodule_modules'.
  const subOrigin = tempDir('owk-deinit-sub-');
  const subGit = initGitRepo(subOrigin);
  fs.writeFileSync(path.join(subOrigin, 'mod.txt'), 'sub-v1\n');
  subGit('add', '.');
  subGit('commit', '-qm', 'init sub');
  assert.equal(
    spawnSync('git', ['-C', repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', subOrigin, 'deps/sub'], { encoding: 'utf8' }).status,
    0
  );
  git('commit', '-qm', 'add submodule');

  const deinitCand = path.join(p.worktreesRoot, '_candidate-deinit-submod');
  git('worktree', 'add', '--detach', deinitCand, 'prod');
  assert.equal(spawnSync('git', ['-C', deinitCand, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', deinitCand, 'submodule', 'deinit', '-f', 'deps/sub'], { encoding: 'utf8' }).status, 0);
  assert.equal(worktree.inspectNonGitDir(deinitCand, { ignoreRootGit: true }).status, 'non_empty');
  assert.equal(worktree.inspectWorktreeSubmoduleModules(deinitCand).status, 'has_submodule_modules');

  const wtDeinitManaged = await worktree.create(repo, { branch: 'dev-deinit-submod', base: 'prod' });
  assert.equal(spawnSync('git', ['-C', wtDeinitManaged.path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], { encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('git', ['-C', wtDeinitManaged.path, 'submodule', 'deinit', '-f', 'deps/sub'], { encoding: 'utf8' }).status, 0);
  fs.writeFileSync(path.join(wtDeinitManaged.path, 'after-deinit.txt'), 'ok\n');
  assert.equal(spawnSync('git', ['-C', wtDeinitManaged.path, 'add', 'after-deinit.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtDeinitManaged.path, 'commit', '-qm', 'after deinit']).status, 0);
  git('merge', '--no-ff', '-m', 'merge deinit managed', 'dev-deinit-submod');

  const deinitDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  assert.equal(deinitDry.removed_count, 0);
  assert.equal(deinitDry.reclaimed_bytes, 0);
  assert.equal(deinitDry.kept_candidates.some(c => c.path === deinitCand && c.reason === 'has_submodule_modules'), true);
  assert.equal(deinitDry.kept.some(k => k.id === wtDeinitManaged.id && k.reason === 'has_submodule_modules'), true);
  assert.equal(deinitDry.git_prune_skipped, true);

  const deinitReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(deinitReal.removed_count, 0);
  assert.equal(deinitReal.reclaimed_bytes, 0);
  assert.equal(deinitReal.kept_candidates.some(c => c.path === deinitCand && c.reason === 'has_submodule_modules'), true);
  assert.equal(deinitReal.kept.some(k => k.id === wtDeinitManaged.id && k.reason === 'has_submodule_modules'), true);
  assert.equal(deinitReal.git_prune_skipped, true);
  assert.match(deinitReal.notice || '', /modules\//);
  assert.equal(fs.existsSync(deinitCand), true);
  assert.equal(fs.existsSync(wtDeinitManaged.path), true);

  git('worktree', 'remove', '--force', '--force', deinitCand);
  git('worktree', 'remove', '--force', '--force', wtDeinitManaged.path);
  await worktree.prune(repo, {});

  // 6. [medium] Partial-success error reporting:
  //    (6a) repo-wide git worktree prune non-zero -> git_prune_error string, exit_code 2, notice
  const pruneFailRes = worktree.pruneUnlocked(repo, p, {
    runGit: (cwd, args) => {
      if (args[0] === 'worktree' && args[1] === 'prune') {
        return { status: 128, stdout: '', stderr: 'fatal: simulated git worktree prune failure' };
      }
      return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    }
  });
  assert.equal(pruneFailRes.git_prune_skipped, false);
  assert.equal(typeof pruneFailRes.git_prune_error, 'string');
  assert.match(pruneFailRes.git_prune_error, /simulated git worktree prune failure/);
  assert.equal(pruneFailRes.exit_code, 2);
  assert.match(pruneFailRes.notice || '', /git_prune_error/);

  //    (6b) registry save failure after deleting empty candidate -> throws explicit partial-cleanup message & attaches partialCleanup
  const emptyBeforeWriteFail = path.join(p.worktreesRoot, '_candidate-empty-before-enospc');
  fs.mkdirSync(emptyBeforeWriteFail, { recursive: true });
  const origRenameSync = fs.renameSync;
  let caughtWriteErr = null;
  try {
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(regPath)) {
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      return origRenameSync.call(fs, from, to);
    };
    worktree.pruneUnlocked(repo, p, {});
  } catch (err) {
    caughtWriteErr = err;
  } finally {
    fs.renameSync = origRenameSync;
  }
  assert.ok(caughtWriteErr, 'saveRegistry failure must throw');
  assert.match(caughtWriteErr.message, /部分目录可能已被清理，请核对 git worktree list 与外部状态目录/);
  assert.match(caughtWriteErr.message, /ENOSPC/);
  assert.equal(caughtWriteErr.partialCleanup.removed_count, 1);
  assert.equal(caughtWriteErr.partialCleanup.git_prune_skipped, false);
  assert.equal(fs.existsSync(emptyBeforeWriteFail), false);

  //    (6c) offline-only registry entry must NOT inflate partialCleanup.removed_count on ENOSPC
  const wtOfflineBeforeWriteFail = await worktree.create(repo, { branch: 'dev-offline-enospc', base: 'prod' });
  fs.rmSync(wtOfflineBeforeWriteFail.path, { recursive: true, force: true });
  let caughtOfflineWriteErr = null;
  try {
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(regPath)) {
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      return origRenameSync.call(fs, from, to);
    };
    worktree.pruneUnlocked(repo, p, {});
  } catch (err) {
    caughtOfflineWriteErr = err;
  } finally {
    fs.renameSync = origRenameSync;
  }
  assert.ok(caughtOfflineWriteErr, 'saveRegistry failure with offline entry must throw');
  assert.equal(caughtOfflineWriteErr.partialCleanup.removed_count, 0, 'offline-only entry must not be counted as deleted when registry write fails');
  assert.equal(caughtOfflineWriteErr.partialCleanup.reclaimed_bytes, 0);
  // Also verify actual owk.cjs CLI stderr JSON exposes git_prune_skipped & git_prune_reason on partialCleanup
  const preloadFile = path.join(tempDir('owk-preload-'), 'fail-save.cjs');
  fs.writeFileSync(
    preloadFile,
    `const fs = require('fs'); const path = require('path'); const orig = fs.renameSync; const target = path.resolve(${JSON.stringify(regPath)}); fs.renameSync = (f, t) => { if (path.resolve(String(t)) === target) { const e = new Error('ENOSPC: cli'); e.code = 'ENOSPC'; throw e; } return orig.call(fs, f, t); };\n`
  );
  const cliWriteFail = spawnSync(
    process.execPath,
    ['-r', preloadFile, owkCli, 'worktree', 'prune', '--root', repo],
    { encoding: 'utf8' }
  );
  assert.equal(cliWriteFail.status, 2);
  const cliWriteFailJson = JSON.parse(cliWriteFail.stderr);
  assert.equal(cliWriteFailJson.git_prune_skipped, false);
  assert.equal(cliWriteFailJson.git_prune_reason, 'executed');
  // Now allow normal cleanup of the offline record
  await worktree.prune(repo, {});

  // 7. [medium] git worktree list --porcelain -z unsupported (error) -> unverifiable, nothing deleted;
  //    list/create fail closed instead of returning silent empty list;
  //    and newline-containing external state directory (POSIX only) preserves offline locked registration.
  const wtNoZ = await worktree.create(repo, { branch: 'dev-no-z', base: 'prod' });
  const noZGit = (cwd, args) => {
    if (args[0] === 'worktree' && args[1] === 'list' && args.includes('-z')) {
      return { status: 129, stdout: '', stderr: "error: unknown switch `z'" };
    }
    return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  };
  const noZRes = worktree.pruneUnlocked(repo, p, { runGit: noZGit });
  assert.equal(noZRes.removed_count, 0);
  assert.equal(noZRes.kept.some(k => k.id === wtNoZ.id && k.reason === 'unverifiable'), true);
  assert.equal(noZRes.git_prune_skipped, true);
  assert.equal(fs.existsSync(wtNoZ.path), true);
  assert.throws(() => worktree.list(repo, { runGit: noZGit }), /--porcelain -z/);
  await assert.rejects(() => worktree.create(repo, { branch: 'dev-no-z', base: 'prod', runGit: noZGit }), /--porcelain -z/);
  git('worktree', 'remove', '--force', wtNoZ.path);
  await worktree.prune(repo, {});

  if (process.platform !== 'win32') {
    const nlBase = tempDir('owk-nl-state-');
    const nlStateHome = path.join(nlBase, 'state\nline2');
    let fsSupportsNewline = false;
    try {
      fs.mkdirSync(nlStateHome, { recursive: true });
      fsSupportsNewline = fs.existsSync(nlStateHome);
    } catch {
      fsSupportsNewline = false;
    }
    if (fsSupportsNewline) {
      const prevStateHome = process.env.OWK_STATE_HOME;
      process.env.OWK_STATE_HOME = nlStateHome;
      try {
        const nlRepo = tempDir('owk-nl-repo-');
        const nlGit = initGitRepo(nlRepo);
        fs.writeFileSync(path.join(nlRepo, 'a.txt'), 'a\n');
        nlGit('add', '.');
        nlGit('commit', '-qm', 'init');
        nlGit('branch', '-M', 'prod');

        const wtNl = await worktree.create(nlRepo, { branch: 'dev-nl-locked', base: 'prod' });
        assert.equal(wtNl.path.includes('\n'), true, 'worktree path must contain newline');
        fs.writeFileSync(path.join(wtNl.path, 'b.txt'), 'b\n');
        assert.equal(spawnSync('git', ['-C', wtNl.path, 'add', 'b.txt']).status, 0);
        assert.equal(spawnSync('git', ['-C', wtNl.path, 'commit', '-qm', 'b']).status, 0);
        nlGit('merge', '--no-ff', '-m', 'merge b', 'dev-nl-locked');
        nlGit('worktree', 'lock', wtNl.path);
        fs.rmSync(wtNl.path, { recursive: true, force: true });

        const nlP = storage.resolve(nlRepo);
        const nlRegPath = path.join(nlP.v3Root, 'worktrees.json');
        const nlLockedPrune = await worktree.prune(nlRepo, { mergedOnly: true, cleanOnly: true });
        assert.equal(nlLockedPrune.removed_count, 0);
        assert.equal(nlLockedPrune.kept.some(k => k.id === wtNl.id && k.reason === 'locked_or_unverifiable_offline'), true);
        assert.equal(nlLockedPrune.git_prune_skipped, true);
        assert.equal(io.readJson(nlRegPath).worktrees.some(w => w.id === wtNl.id), true);
        assert.equal(gitPorcelainHasPath(nlGit('worktree', 'list', '--porcelain', '-z'), wtNl.path), true);

        // Unlocking allows normal stale registration cleanup
        nlGit('worktree', 'unlock', wtNl.path);
        const nlUnlockedPrune = await worktree.prune(nlRepo, { mergedOnly: true, cleanOnly: true });
        assert.equal(nlUnlockedPrune.removed.some(r => r.id === wtNl.id), true);
        assert.equal(io.readJson(nlRegPath).worktrees.some(w => w.id === wtNl.id), false);
      } finally {
        if (prevStateHome === undefined) delete process.env.OWK_STATE_HOME;
        else process.env.OWK_STATE_HOME = prevStateHome;
      }
    }
  }
});

test('v3.2.2 自硬化回归：verify-candidate 保护、HEAD/未跟踪复检、.GIT 大小写、嵌套子 worktree、dryRun 语义与 origin/prod 提示', async () => {
  const repo = tempDir('owk-v322-');
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');
  const p = storage.resolve(repo);

  // 1. verifyCandidate finally must NOT prune an existing prunable-on-disk sibling worktree
  const sibWt = await worktree.create(repo, { branch: 'dev-sib-prunable', base: 'prod' });
  const sibGitDir = fs.readFileSync(path.join(sibWt.path, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
  const sibIndex = path.join(sibGitDir, 'index');
  fs.writeFileSync(path.join(sibWt.path, 'base.txt'), 'sib-staged\n');
  assert.equal(spawnSync('git', ['-C', sibWt.path, 'add', 'base.txt']).status, 0);
  fs.unlinkSync(path.join(sibWt.path, '.git'));

  const candBranch = 'dev-cand-target';
  git('checkout', '-qb', candBranch);
  fs.writeFileSync(path.join(repo, 'cand.txt'), 'ok\n');
  git('add', 'cand.txt');
  git('commit', '-qm', 'cand feat');
  git('checkout', '-q', 'prod');
  const vcRes = await worktree.verifyCandidate(repo, { branch: candBranch, target: 'prod', cmd: 'node -e "process.exit(0)"' });
  assert.equal(vcRes.verified, true);
  assert.equal(gitPorcelainHasPath(git('worktree', 'list', '--porcelain', '-z'), sibWt.path), true, 'verify-candidate must preserve prunable-on-disk sibling registration');
  assert.equal(fs.existsSync(sibIndex), true, 'verify-candidate must preserve sibling private index');
  fs.rmSync(sibWt.path, { recursive: true, force: true });
  await worktree.prune(repo, {});

  // 2. Final `git worktree remove` passes `-c status.showUntrackedFiles=normal`,
  //    and HEAD drifting to an unmerged detached commit before remove blocks deletion (head_not_merged)
  const wtRemoveFlags = await worktree.create(repo, { branch: 'dev-rm-flags', base: 'prod' });
  fs.writeFileSync(path.join(wtRemoveFlags.path, 'f.txt'), 'f\n');
  assert.equal(spawnSync('git', ['-C', wtRemoveFlags.path, 'add', 'f.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtRemoveFlags.path, 'commit', '-qm', 'rm flags']).status, 0);
  git('merge', '--no-ff', '-m', 'merge rm flags', 'dev-rm-flags');
  const removeInvocations = [];
  const flagRes = worktree.pruneUnlocked(repo, p, {
    mergedOnly: true,
    cleanOnly: true,
    runGit: (cwd, args) => {
      if (args.includes('worktree') && args.includes('remove')) removeInvocations.push(args.slice());
      return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    }
  });
  assert.equal(flagRes.removed_count, 1);
  assert.equal(removeInvocations.length, 1);
  assert.equal(removeInvocations[0][0], '-c');
  assert.equal(removeInvocations[0][1], 'status.showUntrackedFiles=normal');
  assert.equal(removeInvocations[0][2], 'worktree');
  assert.equal(removeInvocations[0][3], 'remove');

  const wtHeadDrift = await worktree.create(repo, { branch: 'dev-head-drift', base: 'prod' });
  fs.writeFileSync(path.join(wtHeadDrift.path, 'm.txt'), 'm\n');
  assert.equal(spawnSync('git', ['-C', wtHeadDrift.path, 'add', 'm.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtHeadDrift.path, 'commit', '-qm', 'merged part']).status, 0);
  git('merge', '--no-ff', '-m', 'merge head drift', 'dev-head-drift');
  let driftTriggered = false;
  let driftRemoveCalled = false;
  const driftRes = worktree.pruneUnlocked(repo, p, {
    mergedOnly: true,
    cleanOnly: true,
    runGit: (cwd, args) => {
      const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
      if (!driftTriggered && cwd === wtHeadDrift.path && args.includes('status') && args.includes('--porcelain')) {
        driftTriggered = true;
        spawnSync('git', ['-C', wtHeadDrift.path, 'checkout', '--detach', 'HEAD']);
        fs.writeFileSync(path.join(wtHeadDrift.path, 'drift.txt'), 'unmerged\n');
        spawnSync('git', ['-C', wtHeadDrift.path, 'add', 'drift.txt']);
        spawnSync('git', ['-C', wtHeadDrift.path, 'commit', '-qm', 'drift commit']);
      }
      if (args.includes('worktree') && args.includes('remove')) driftRemoveCalled = true;
      return res;
    }
  });
  assert.equal(driftRemoveCalled, false, 'HEAD drift during scan must abort git worktree remove');
  assert.equal(driftRes.removed_count, 0);
  assert.equal(driftRes.kept.some(k => k.id === wtHeadDrift.id && k.reason === 'head_not_merged'), true);
  git('worktree', 'remove', '--force', wtHeadDrift.path);
  await worktree.prune(repo, {});

  // 3. Case-insensitive `.GIT` detection in inspectNonGitDir & managed --clean-only
  const wtUpperGit = await worktree.create(repo, { branch: 'dev-upper-git', base: 'prod' });
  fs.writeFileSync(path.join(wtUpperGit.path, 'u.txt'), 'u\n');
  assert.equal(spawnSync('git', ['-C', wtUpperGit.path, 'add', 'u.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtUpperGit.path, 'commit', '-qm', 'upper git']).status, 0);
  git('merge', '--no-ff', '-m', 'merge upper git', 'dev-upper-git');
  const fakeUpperRepo = path.join(wtUpperGit.path, 'ignored', 'sub');
  fs.mkdirSync(path.join(fakeUpperRepo, '.GIT'), { recursive: true });
  assert.equal(worktree.inspectNonGitDir(wtUpperGit.path, { ignoreRootGit: true }).status, 'contains_git');
  const upperRes = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(upperRes.removed_count, 0);
  assert.equal(upperRes.kept.some(k => k.id === wtUpperGit.id && k.reason === 'has_nested_git'), true);
  assert.equal(upperRes.git_prune_skipped, true);
  git('worktree', 'remove', '--force', wtUpperGit.path);
  await worktree.prune(repo, {});

  // 4. Managed parent containing an ignored, registered, lost-.git child worktree -> has_nested_worktree
  const wtParent = await worktree.create(repo, { branch: 'dev-parent-wt', base: 'prod' });
  fs.writeFileSync(path.join(wtParent.path, 'p.txt'), 'p\n');
  assert.equal(spawnSync('git', ['-C', wtParent.path, 'add', 'p.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtParent.path, 'commit', '-qm', 'parent']).status, 0);
  git('merge', '--no-ff', '-m', 'merge parent', 'dev-parent-wt');
  const nestedChildPath = path.join(wtParent.path, 'ignored', 'nested-child');
  fs.mkdirSync(path.dirname(nestedChildPath), { recursive: true });
  git('worktree', 'add', '--detach', nestedChildPath, 'prod');
  const nestedChildGitDir = fs.readFileSync(path.join(nestedChildPath, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
  fs.writeFileSync(path.join(nestedChildPath, 'base.txt'), 'nested-staged\n');
  assert.equal(spawnSync('git', ['-C', nestedChildPath, 'add', 'base.txt']).status, 0);
  fs.unlinkSync(path.join(nestedChildPath, '.git'));

  const parentDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  assert.equal(parentDry.kept.some(k => k.id === wtParent.id && k.reason === 'has_nested_worktree'), true);
  assert.equal(parentDry.git_prune_skipped, true);
  assert.equal(parentDry.git_prune_reason, 'dry_run');
  assert.equal(parentDry.would_skip_git_prune, true);

  const parentReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  assert.equal(parentReal.removed_count, 0);
  assert.equal(parentReal.kept.some(k => k.id === wtParent.id && k.reason === 'has_nested_worktree'), true);
  assert.equal(parentReal.git_prune_skipped, true);
  assert.equal(gitPorcelainHasPath(git('worktree', 'list', '--porcelain', '-z'), nestedChildPath), true);
  assert.equal(fs.existsSync(path.join(nestedChildGitDir, 'index')), true);
  // Also protect parent even when cleanOnly is false
  const parentNoClean = await worktree.prune(repo, { mergedOnly: true, cleanOnly: false });
  assert.equal(parentNoClean.kept.some(k => k.id === wtParent.id && k.reason === 'has_nested_worktree'), true);
  fs.rmSync(nestedChildPath, { recursive: true, force: true });
  git('worktree', 'remove', '--force', wtParent.path);
  await worktree.prune(repo, {});

  // 4b. macOS APFS case-mismatch nested worktree regression (Finding #1)
  if (process.platform === 'darwin') {
    const wtCaseParent = await worktree.create(repo, { branch: 'dev-case-parent', base: 'prod' });
    fs.writeFileSync(path.join(wtCaseParent.path, 'cp.txt'), 'cp\n');
    assert.equal(spawnSync('git', ['-C', wtCaseParent.path, 'add', 'cp.txt']).status, 0);
    assert.equal(spawnSync('git', ['-C', wtCaseParent.path, 'commit', '-qm', 'case parent']).status, 0);
    git('merge', '--no-ff', '-m', 'merge case parent', 'dev-case-parent');
    const upperParent = path.join(path.dirname(wtCaseParent.path), path.basename(wtCaseParent.path).toUpperCase());
    if (fs.existsSync(upperParent)) {
      const upperChild = path.join(upperParent, 'ignored', 'case-child');
      fs.mkdirSync(path.dirname(upperChild), { recursive: true });
      git('worktree', 'add', '--detach', upperChild, 'prod');
      const upperChildGitDir = fs.readFileSync(path.join(upperChild, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
      fs.writeFileSync(path.join(upperChild, 'base.txt'), 'case-staged\n');
      assert.equal(spawnSync('git', ['-C', upperChild, 'add', 'base.txt']).status, 0);
      fs.unlinkSync(path.join(upperChild, '.git'));
      const caseRes = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
      assert.equal(caseRes.removed_count, 0, 'case-mismatched nested child must block parent deletion on APFS');
      assert.equal(caseRes.kept.some(k => k.id === wtCaseParent.id && k.reason === 'has_nested_worktree'), true);
      assert.equal(caseRes.git_prune_skipped, true);
      assert.equal(fs.existsSync(path.join(upperChildGitDir, 'index')), true);
      fs.rmSync(upperChild, { recursive: true, force: true });
    }
    git('worktree', 'remove', '--force', wtCaseParent.path);
    await worktree.prune(repo, {});
  }

  // 4c. Real `git -c status.showUntrackedFiles=normal worktree remove` blocks untracked file written after 2nd clean check
  git('config', 'status.showUntrackedFiles', 'no');
  const wtLateRace = await worktree.create(repo, { branch: 'dev-late-race', base: 'prod' });
  fs.writeFileSync(path.join(wtLateRace.path, 'lr.txt'), 'lr\n');
  assert.equal(spawnSync('git', ['-C', wtLateRace.path, 'add', 'lr.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtLateRace.path, 'commit', '-qm', 'late race']).status, 0);
  git('merge', '--no-ff', '-m', 'merge late race', 'dev-late-race');
  const lateRaceRes = worktree.pruneUnlocked(repo, p, {
    mergedOnly: true,
    cleanOnly: true,
    runGit: (cwd, args) => {
      if (args.includes('worktree') && args.includes('remove')) {
        fs.writeFileSync(path.join(wtLateRace.path, 'late-untracked.txt'), 'keep-late\n');
      }
      return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    }
  });
  assert.equal(lateRaceRes.removed_count, 0, 'git -c status.showUntrackedFiles=normal worktree remove must reject late untracked file');
  assert.equal(lateRaceRes.kept.some(k => k.id === wtLateRace.id && k.reason === 'dirty_worktree'), true);
  assert.equal(fs.readFileSync(path.join(wtLateRace.path, 'late-untracked.txt'), 'utf8'), 'keep-late\n');
  git('config', '--unset', 'status.showUntrackedFiles');
  git('worktree', 'remove', '--force', wtLateRace.path);
  await worktree.prune(repo, {});

  // 5. Clean dryRun (Option A): git_prune_skipped=true, git_prune_reason='dry_run', would_skip_git_prune=false
  const cleanDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, dryRun: true });
  assert.equal(cleanDry.git_prune_skipped, true);
  assert.equal(cleanDry.git_prune_reason, 'dry_run');
  assert.equal(cleanDry.would_skip_git_prune, false);
  assert.equal(cleanDry.notice, undefined);

  // 6. Local prod behind origin/prod hint (read-only, still kept as unmerged_into_prod, stripped from worktrees.json)
  const wtBehindOrigin = await worktree.create(repo, { branch: 'dev-in-origin-prod', base: 'prod' });
  fs.writeFileSync(path.join(wtBehindOrigin.path, 'orig.txt'), 'orig\n');
  assert.equal(spawnSync('git', ['-C', wtBehindOrigin.path, 'add', 'orig.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtBehindOrigin.path, 'commit', '-qm', 'in origin prod']).status, 0);
  const originHead = spawnSync('git', ['-C', wtBehindOrigin.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  git('update-ref', 'refs/remotes/origin/prod', originHead);
  const behindOriginRes = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  const behindEntry = behindOriginRes.kept.find(k => k.id === wtBehindOrigin.id);
  assert.equal(behindEntry.reason, 'unmerged_into_prod');
  assert.equal(behindEntry.merged_into_origin_prod, true);
  assert.match(behindOriginRes.notice || '', /origin\/prod/);
  const savedRegAfterBehind = io.readJson(path.join(p.v3Root, 'worktrees.json'));
  const savedBehind = savedRegAfterBehind.worktrees.find(w => w.id === wtBehindOrigin.id);
  assert.equal(Object.prototype.hasOwnProperty.call(savedBehind, 'merged_into_origin_prod'), false);
  git('worktree', 'remove', '--force', wtBehindOrigin.path);
  await worktree.prune(repo, {});

  // 6b. Tag-name collision must NOT spoof merged_into_origin_prod or prod ancestry (Finding #2)
  const wtTagAmbig = await worktree.create(repo, { branch: 'dev-tag-ambig', base: 'prod' });
  git('tag', 'dev-tag-ambig', originHead);
  fs.writeFileSync(path.join(wtTagAmbig.path, 'unmerged-after-tag.txt'), 'not-in-origin\n');
  assert.equal(spawnSync('git', ['-C', wtTagAmbig.path, 'add', 'unmerged-after-tag.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtTagAmbig.path, 'commit', '-qm', 'advance past tag']).status, 0);
  const tagAheadCommit = spawnSync('git', ['-C', wtTagAmbig.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  git('tag', 'prod', tagAheadCommit);
  const tagAmbigRes = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true });
  const tagAmbigEntry = tagAmbigRes.kept.find(k => k.id === wtTagAmbig.id);
  assert.equal(tagAmbigEntry.reason, 'unmerged_into_prod');
  assert.equal(tagAmbigEntry.merged_into_origin_prod, undefined, 'tag colliding with branch name must not spoof merged_into_origin_prod');
  // Even with a tag named 'prod' pointing at the unmerged commit, merge-base check against branch 'prod' stays false
  assert.equal(spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', tagAheadCommit, 'refs/heads/prod']).status, 1);
  git('tag', '-d', 'dev-tag-ambig');
  git('tag', '-d', 'prod');
  git('worktree', 'remove', '--force', wtTagAmbig.path);
  await worktree.prune(repo, {});

  // 7. offlineRemovedItems tracks object identity (no miscount for missing id or id='orphan-candidate')
  const regPathV322 = path.join(p.v3Root, 'worktrees.json');
  const regSnapshot = io.readJson(regPathV322);
  const missingOfflineA = path.join(p.worktreesRoot, '_gone-no-id');
  const missingOfflineB = path.join(p.worktreesRoot, '_gone-orphan-id');
  regSnapshot.worktrees.push(
    { branch: 'dev-gone-no-id', base: 'prod', base_commit: null, ticket_id: null, path: missingOfflineA, created_at: new Date().toISOString(), status: 'active' },
    { id: 'orphan-candidate', branch: 'dev-gone-orphan-id', base: 'prod', base_commit: null, ticket_id: null, path: missingOfflineB, created_at: new Date().toISOString(), status: 'active' }
  );
  io.atomic(regPathV322, regSnapshot);
  const realEmptyCand = path.join(p.worktreesRoot, '_candidate-real-empty-idtest');
  fs.mkdirSync(realEmptyCand, { recursive: true });
  const origRenameV322 = fs.renameSync;
  let idErr = null;
  try {
    fs.renameSync = (from, to) => {
      if (path.resolve(String(to)) === path.resolve(regPathV322)) {
        const err = new Error('ENOSPC: identity test');
        err.code = 'ENOSPC';
        throw err;
      }
      return origRenameV322.call(fs, from, to);
    };
    worktree.pruneUnlocked(repo, p, {});
  } catch (err) {
    idErr = err;
  } finally {
    fs.renameSync = origRenameV322;
  }
  assert.ok(idErr);
  assert.equal(idErr.partialCleanup.removed_count, 1, 'only the actually-deleted empty candidate must be counted');
  assert.equal(idErr.partialCleanup.removed[0].path, realEmptyCand);
  await worktree.prune(repo, {});

  // 8. CLI stderr JSON exposes git_prune_skipped=true & git_prune_reason when saveRegistry fails with protected entry
  const wtLockedCli = await worktree.create(repo, { branch: 'dev-locked-cli-enospc', base: 'prod' });
  git('worktree', 'lock', wtLockedCli.path);
  const preloadSkip = path.join(tempDir('owk-preload-skip-'), 'fail-save.cjs');
  fs.writeFileSync(
    preloadSkip,
    `const fs = require('fs'); const path = require('path'); const orig = fs.renameSync; const target = path.resolve(${JSON.stringify(regPathV322)}); fs.renameSync = (f, t) => { if (path.resolve(String(t)) === target) { const e = new Error('ENOSPC: skip-cli'); e.code = 'ENOSPC'; throw e; } return orig.call(fs, f, t); };\n`
  );
  const cliSkipFail = spawnSync(
    process.execPath,
    ['-r', preloadSkip, owkCli, 'worktree', 'prune', '--root', repo, '--merged-only', '--clean-only'],
    { encoding: 'utf8' }
  );
  assert.equal(cliSkipFail.status, 2);
  const cliSkipJson = JSON.parse(cliSkipFail.stderr);
  assert.equal(cliSkipJson.git_prune_skipped, true);
  assert.equal(cliSkipJson.git_prune_reason, 'protected_entry');
  git('worktree', 'unlock', wtLockedCli.path);
  git('worktree', 'remove', '--force', wtLockedCli.path);
  await worktree.prune(repo, {});

  // 9. verifyWorktreeHeadMerged rejects upward Git repo discovery (e.g. root .GIT on case-sensitive FS)
  const wtToplevelMismatch = await worktree.create(repo, { branch: 'dev-toplevel-mismatch', base: 'prod' });
  fs.writeFileSync(path.join(wtToplevelMismatch.path, 'tm.txt'), 'tm\n');
  assert.equal(spawnSync('git', ['-C', wtToplevelMismatch.path, 'add', 'tm.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtToplevelMismatch.path, 'commit', '-qm', 'tm']).status, 0);
  git('merge', '--no-ff', '-m', 'merge tm', 'dev-toplevel-mismatch');
  const mismatchRes = worktree.pruneUnlocked(repo, p, {
    mergedOnly: true,
    cleanOnly: false,
    runGit: (cwd, args) => {
      if (cwd === wtToplevelMismatch.path && args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        return { status: 0, stdout: `${repo}\n`, stderr: '' };
      }
      return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    }
  });
  assert.equal(mismatchRes.removed_count, 0);
  assert.equal(mismatchRes.kept.some(k => k.id === wtToplevelMismatch.id && k.reason === 'unverifiable'), true);
  git('worktree', 'remove', '--force', wtToplevelMismatch.path);
  await worktree.prune(repo, {});
});

test('异构对抗审查门禁：禁止自审、拒绝旧 commit、要求证据、变更后自动失效、打回自动写缺陷池', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'app.js'), 'module.exports = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const head = git('rev-parse', 'HEAD');

  assert.equal((await verify.run(repo, { cmd: 'node app.js' })).passed, true);

  // 1. Self-review forbidden by default (even if JSON payload tries to sneak in self_review_authorized: true)
  await assert.rejects(review.record(repo, {
    target_commit: head,
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'codex', model: 'gpt-5' },
    self_review_authorized: true,
    verdict: 'approved',
    blast_radius_scope: 'isolated_leaf',
    summary: 'looks good to me'
  }), /SELF_REVIEW_FORBIDDEN/);

  // 1b. Explicit user-authorized self-review (--allow-self-review / allowSelfReview: true) records heterogeneous=false and passes gate
  const selfOk = await review.record(repo, {
    target_commit: head,
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'codex', model: 'gpt-5' },
    verdict: 'approved',
    blast_radius_scope: 'isolated_leaf',
    summary: 'user explicitly selected current model for test'
  }, { allowSelfReview: true });
  assert.equal(selfOk.exit_code, 0);
  assert.equal(selfOk.review.heterogeneous, false);
  assert.equal(selfOk.review.self_review_authorized, true);
  assert.equal(review.gate(repo).passed, true);

  // 2. Unsubstantiated important finding rejected
  await assert.rejects(review.record(repo, {
    target_commit: head,
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'antigravity', model: 'gemini-4' },
    verdict: 'changes_requested',
    findings: [{ id: 'F1', severity: 'important', status: 'open', summary: 'vague concern without proof' }],
    summary: 'needs work'
  }), /必须附带可证实证据/);

  // 3. Valid rejection records incident in hardening pool
  const rej = await review.record(repo, {
    target_commit: head,
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'antigravity', model: 'gemini-4' },
    verdict: 'changes_requested',
    findings: [{ id: 'F1', severity: 'important', status: 'open', category: 'state', key_path: 'app.js', summary: 'race condition on logout', repro: 'node -e "throw 1"' }],
    summary: 'Found reproducible race'
  });
  assert.equal(rej.exit_code, 1);
  assert.equal(rej.review.incident_ids.length, 1);
  assert.equal(review.gate(repo).passed, false);

  // 4. Valid heterogeneous approval passes gate
  const ok = await review.record(repo, {
    target_commit: head,
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'antigravity', model: 'gemini-4' },
    verdict: 'approved',
    blast_radius: [{ caller: 'app.js', verified_fact: 'verified caller output' }],
    summary: 'Approved after fix'
  });
  assert.equal(ok.exit_code, 0);
  assert.equal(review.gate(repo).passed, true);

  // 5. Post-review edit invalidates gate immediately!
  fs.writeFileSync(path.join(repo, 'app.js'), 'module.exports = 2;\n');
  assert.equal(review.gate(repo).passed, false);

  // 6. Harden scan surfaces recorded rejection
  const proposals = incidents.scanProposals(storage.resolve(repo));
  assert.equal(proposals.proposal_count, 1);
  assert.equal(proposals.proposals[0].ladder_level, 'architecture_or_type');
});

test('Bug #8 回归：owk.cjs 无状态命令 capabilities 不依赖损坏的 workspace 配置', () => {
  const broken = tempDir();
  fs.mkdirSync(path.join(broken, 'workflow'), { recursive: true });
  fs.writeFileSync(path.join(broken, 'workflow/config.json'), '{ invalid');
  const capInput = path.join(broken, 'effects.json');
  fs.writeFileSync(capInput, JSON.stringify({ effects: ['api'] }));
  const res = spawnSync(process.execPath, [owkCli, 'capabilities', '--root', broken, '--input', capInput], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(JSON.parse(res.stdout).capabilities.length >= 1);
});

(async () => {
  let failed = 0;
  for (const item of tests) {
    try {
      await item.fn();
      console.log(`PASS ${item.name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${item.name}\n${error.stack}`);
    }
  }
  console.log(`v3 workflow scenarios: ${tests.length - failed}/${tests.length} passed`);
  if (!failed) for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
})();
