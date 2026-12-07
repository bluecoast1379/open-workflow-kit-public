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

test('孤儿 _candidate-* 安全清理：脏/无法验证候选 worktree 一律跳过且不用 --force，干净候选与非 git 孤儿正常回收', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v1\n');
  git('add', '.');
  git('commit', '-qm', 'prod baseline');
  git('branch', '-M', 'prod');

  const p = storage.resolve(repo);
  fs.mkdirSync(p.worktreesRoot, { recursive: true });

  // (a) Real git worktree _candidate-* with modified tracked file + untracked file
  const dirtyCand = path.join(p.worktreesRoot, '_candidate-dirty01');
  git('worktree', 'add', '--detach', dirtyCand, 'prod');
  fs.writeFileSync(path.join(dirtyCand, 'base.txt'), 'v1-modified-uncommitted\n');
  fs.writeFileSync(path.join(dirtyCand, 'untracked-wip.txt'), 'must not be deleted\n');

  // (b) Clean real git worktree _candidate-* -> should be removed cleanly without --force
  const cleanCand = path.join(p.worktreesRoot, '_candidate-clean01');
  git('worktree', 'add', '--detach', cleanCand, 'prod');

  // (c) Broken .git entry -> git status fails -> unverifiable -> must be skipped
  const brokenCand = path.join(p.worktreesRoot, '_candidate-broken01');
  fs.mkdirSync(brokenCand, { recursive: true });
  fs.writeFileSync(path.join(brokenCand, '.git'), 'gitdir: /nonexistent/owk-broken-worktree\n');
  fs.writeFileSync(path.join(brokenCand, 'keep.txt'), 'unverifiable content\n');

  // (d) Clean but locked git worktree -> git worktree remove (no --force) refuses -> must be skipped without fs.rmSync fallback
  const lockedCand = path.join(p.worktreesRoot, '_candidate-locked01');
  git('worktree', 'add', '--detach', lockedCand, 'prod');
  git('worktree', 'lock', lockedCand);

  // (e) Truly non-git orphan directory (no .git entry) -> retains existing cleanup behavior
  const nonGitCand = path.join(p.worktreesRoot, '_candidate-nongit01');
  fs.mkdirSync(nonGitCand, { recursive: true });
  fs.writeFileSync(path.join(nonGitCand, 'scratch.tmp'), 'leftover\n');

  // Verify candidate sweep code does not pass --force
  const worktreeSrc = fs.readFileSync(path.resolve(__dirname, '../bin/owk-worktree.cjs'), 'utf8');
  const candidateSection = worktreeSrc.slice(worktreeSrc.indexOf('Also sweep orphaned _candidate-*'));
  assert.equal(candidateSection.includes("'--force'"), false, 'candidate sweep must never use --force');

  // 1. CLI dry-run (without --clean-only): dirty & broken must appear in kept_candidates and NOT in removed/reclaimed_bytes
  const cliDry = spawnSync(process.execPath, [owkCli, 'worktree', 'prune', '--root', repo, '--dry-run'], { encoding: 'utf8' });
  assert.equal(cliDry.status, 0, cliDry.stderr);
  const dryJson = JSON.parse(cliDry.stdout);
  assert.equal(dryJson.dry_run, true);
  assert.equal(dryJson.kept.length, 0);
  const dryKeptCand = new Map(dryJson.kept_candidates.map(c => [c.path, c.reason]));
  assert.equal(dryKeptCand.get(dirtyCand), 'dirty_worktree');
  assert.equal(dryKeptCand.get(brokenCand), 'unverifiable');
  assert.equal(dryJson.removed.some(r => r.path === dirtyCand || r.path === brokenCand), false);
  assert.equal(dryJson.removed.some(r => r.path === cleanCand), true);
  assert.equal(dryJson.removed.some(r => r.path === nonGitCand), true);
  assert.equal(dryJson.reclaimed_bytes, dryJson.removed.reduce((sum, r) => sum + r.bytes, 0));
  assert.match(dryJson.notice || '', /已跳过有未提交改动的候选目录，请手动处理/);
  assert.equal(fs.existsSync(dirtyCand), true);
  assert.equal(fs.existsSync(cleanCand), true);
  assert.equal(fs.existsSync(nonGitCand), true);

  // 2. Real CLI prune (without --clean-only): dirty/broken/locked survive, clean & non-git removed, registry untouched
  const cliReal = spawnSync(process.execPath, [owkCli, 'worktree', 'prune', '--root', repo], { encoding: 'utf8' });
  assert.equal(cliReal.status, 0, cliReal.stderr);
  const realJson = JSON.parse(cliReal.stdout);
  assert.equal(realJson.dry_run, false);
  assert.equal(realJson.kept.length, 0);
  const realKeptCand = new Map(realJson.kept_candidates.map(c => [c.path, c.reason]));
  assert.equal(realKeptCand.get(dirtyCand), 'dirty_worktree');
  assert.equal(realKeptCand.get(brokenCand), 'unverifiable');
  assert.equal(realKeptCand.get(lockedCand), 'unverifiable');
  assert.match(realJson.notice || '', /已跳过有未提交改动的候选目录，请手动处理/);

  // Dirty, broken and locked candidates + their contents must remain intact
  assert.equal(fs.existsSync(dirtyCand), true);
  assert.equal(fs.readFileSync(path.join(dirtyCand, 'base.txt'), 'utf8'), 'v1-modified-uncommitted\n');
  assert.equal(fs.readFileSync(path.join(dirtyCand, 'untracked-wip.txt'), 'utf8'), 'must not be deleted\n');
  assert.equal(fs.existsSync(brokenCand), true);
  assert.equal(fs.readFileSync(path.join(brokenCand, 'keep.txt'), 'utf8'), 'unverifiable content\n');
  assert.equal(fs.existsSync(lockedCand), true);

  // Clean candidate and non-git orphan must be removed and reported in removed
  assert.equal(fs.existsSync(cleanCand), false);
  assert.equal(fs.existsSync(nonGitCand), false);
  const removedPaths = new Set(realJson.removed.map(r => r.path));
  assert.equal(removedPaths.has(cleanCand), true);
  assert.equal(removedPaths.has(nonGitCand), true);
  assert.equal(removedPaths.has(dirtyCand), false);
  assert.equal(removedPaths.has(brokenCand), false);
  assert.equal(removedPaths.has(lockedCand), false);
  assert.equal(realJson.removed_count, 2);
  assert.equal(realJson.reclaimed_bytes, realJson.removed.reduce((sum, r) => sum + r.bytes, 0));

  // Skipped candidates must NOT be written into worktrees.json registry
  const reg = io.readJson(path.join(p.v3Root, 'worktrees.json'), { worktrees: [] });
  assert.equal(reg.worktrees.length, 0);

  // Help text must use current external state directory wording (not legacy .workflow-state)
  const helpRes = spawnSync(process.execPath, [owkCli, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /外部状态目录/);
  assert.doesNotMatch(helpRes.stdout, /\.workflow-state/);

  // Tidy teardown of test worktrees
  git('worktree', 'unlock', lockedCand);
  git('worktree', 'remove', lockedCand);
  git('worktree', 'remove', '--force', dirtyCand);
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
