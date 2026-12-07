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

  // (c) Broken .git entry -> git status fails -> unverifiable -> must be skipped
  const brokenCand = path.join(p.worktreesRoot, '_candidate-broken01');
  fs.mkdirSync(brokenCand, { recursive: true });
  fs.writeFileSync(path.join(brokenCand, '.git'), 'gitdir: /nonexistent/owk-broken-worktree\n');
  fs.writeFileSync(path.join(brokenCand, 'keep.txt'), 'unverifiable content\n');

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
  const removeCalls = spyCalls.filter(args => args[0] === 'worktree' && args[1] === 'remove');
  assert.equal(removeCalls.length, 1);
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
  assert.match(realJson.notice || '', /已跳过有未提交改动的候选目录，请手动处理/);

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

  // 3. Candidate losing .git survives TWO consecutive prune runs (even after pass 1 runs `git worktree prune`)
  const lostGitCand = path.join(p.worktreesRoot, '_candidate-lostgit');
  git('worktree', 'add', '--detach', lostGitCand, 'prod');
  fs.writeFileSync(path.join(lostGitCand, 'wip.txt'), 'survives two prunes\n');
  fs.unlinkSync(path.join(lostGitCand, '.git'));

  const pass1 = await worktree.prune(repo, {});
  assert.equal(pass1.removed.some(r => r.path === lostGitCand), false);
  assert.equal(new Map(pass1.kept_candidates.map(c => [c.path, c.reason])).get(lostGitCand), 'unverifiable');
  assert.equal(fs.readFileSync(path.join(lostGitCand, 'wip.txt'), 'utf8'), 'survives two prunes\n');

  const pass2 = await worktree.prune(repo, {});
  assert.equal(pass2.removed.some(r => r.path === lostGitCand), false);
  assert.equal(new Map(pass2.kept_candidates.map(c => [c.path, c.reason])).get(lostGitCand), 'not_a_git_worktree');
  assert.equal(fs.readFileSync(path.join(lostGitCand, 'wip.txt'), 'utf8'), 'survives two prunes\n');
  assert.match(pass2.notice || '', /非空非 Git 候选目录/);

  // Tidy teardown
  git('worktree', 'remove', '--force', nestedChild);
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

  // 3. Registry path with --clean-only encountering a locked worktree must keep it as remove_failed and NOT fall back to --force or fs.rmSync
  const wtLockedReg = await worktree.create(repo, { branch: 'dev-locked-reg', base: 'prod' });
  fs.writeFileSync(path.join(wtLockedReg.path, 'locked.txt'), 'locked-managed\n');
  assert.equal(spawnSync('git', ['-C', wtLockedReg.path, 'add', 'locked.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtLockedReg.path, 'commit', '-qm', 'locked feat']).status, 0);
  git('merge', '--no-ff', '-m', 'merge locked', 'dev-locked-reg');
  git('worktree', 'lock', wtLockedReg.path);

  const lockedDry = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true, dryRun: true });
  assert.equal(lockedDry.removed_count, 0);
  assert.equal(lockedDry.reclaimed_bytes, 0);
  assert.equal(lockedDry.kept.some(k => k.id === wtLockedReg.id && k.reason === 'remove_failed'), true);

  const lockedReal = await worktree.prune(repo, { mergedOnly: true, cleanOnly: true, requireCommits: true });
  assert.equal(lockedReal.removed_count, 0);
  assert.equal(lockedReal.reclaimed_bytes, 0);
  assert.equal(lockedReal.kept.some(k => k.id === wtLockedReg.id && k.reason === 'remove_failed'), true);
  assert.equal(fs.existsSync(wtLockedReg.path), true);
  assert.equal(fs.readFileSync(path.join(wtLockedReg.path, 'locked.txt'), 'utf8'), 'locked-managed\n');
  assert.equal(io.readJson(regPath).worktrees.some(w => w.id === wtLockedReg.id), true);

  // Tidy teardown
  git('worktree', 'unlock', wtLockedReg.path);
  git('worktree', 'remove', wtLockedReg.path);
});

test('异构对抗审查门禁：禁止自审、拒绝旧 commit、要求证据、变更后自动失效、打回自动写缺陷池', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'app.js'), 'module.exports = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const head = git('rev-parse', 'HEAD');

  assert.equal((await verify.run(repo, { cmd: 'node app.js' })).passed, true);

  // 1. Self-review forbidden
  await assert.rejects(review.record(repo, {
    target_commit: head,
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'codex', model: 'gpt-5' },
    verdict: 'approved',
    blast_radius_scope: 'isolated_leaf',
    summary: 'looks good to me'
  }), /SELF_REVIEW_FORBIDDEN/);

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
