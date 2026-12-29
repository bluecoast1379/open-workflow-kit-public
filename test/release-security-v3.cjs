require('./runtime-test-env.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const scan = require('../bin/release-secret-scan.cjs');
const release = require('../bin/owk-release.cjs');
const verify = require('../bin/owk-verify.cjs');
const worktree = require('../bin/owk-worktree.cjs');
const project = require('../bin/owk-project.cjs');
const storage = require('../bin/workflow-storage.cjs');
const cli = path.resolve(__dirname, '../bin/check-release-secrets.cjs');

const dirs = [];
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function tempDir(prefix = 'owk-relsec-v3-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}

function initRepo(dir) {
  const git = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.name', 'Release Test');
  git('config', 'user.email', 'rel@example.invalid');
  return git;
}

test('Bug #5 回归：检出无引号 YAML 凭据、Bearer JWT，放行占位符', () => {
  const s1 = scan.scanner();
  const yamlSample = ['db:', '  pass' + 'word: ' + 'super_live_' + 'prod_pass_999', ''].join('\n');
  s1.scan('application.yml', Buffer.from(yamlSample));
  assert.equal(s1.result().passed, false);
  assert.ok(s1.result().findings.some(f => f.rule === 'credential-yaml'));

  const s2 = scan.scanner();
  const jwtSample = 'eyJ' + 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' + 'eyJzdWIiOiIxIn0.' + 'sig1234567890';
  s2.scan('client.ts', Buffer.from(`const h = "Bea` + `rer ${jwtSample}";\n`));
  assert.equal(s2.result().passed, false);
  assert.ok(s2.result().findings.some(f => f.rule === 'bearer-token'));

  const s3 = scan.scanner();
  const placeholderSample = ['api_' + 'key: YOUR_API_KEY_HERE', 'pass' + 'word: PLACEHOLDER_VALUE', 'auth: Bea' + 'rer YOUR_TOKEN_PLACEHOLDER_12345', ''].join('\n');
  s3.scan('example.yml', Buffer.from(placeholderSample));
  assert.equal(s3.result().passed, true);
});

test('Bug #5 回归：macOS BSD tar PAX 扩展属性与 git archive 全局 PAX 头正常扫描，仍拒不安全条目', () => {
  const dir = tempDir();
  const f = path.join(dir, 'readme.txt');
  fs.writeFileSync(f, 'clean content\n');
  if (process.platform === 'darwin') spawnSync('xattr', ['-w', 'com.apple.TextEncoding', 'utf-8;134217984', f]);
  const tgz = path.join(dir, 'bundle.tar.gz');
  assert.equal(spawnSync('tar', ['-czf', tgz, '-C', dir, 'readme.txt']).status, 0);
  assert.equal(scan.artifact(tgz).passed, true);

  // git archive
  const repo = tempDir();
  const git = initRepo(repo);
  fs.writeFileSync(path.join(repo, 'index.js'), 'console.log("ok");\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  const arch = spawnSync('git', ['-C', repo, 'archive', '--format=tar.gz', 'HEAD'], { maxBuffer: 32 * 1024 * 1024 });
  assert.equal(arch.status, 0);
  const archFile = path.join(dir, 'git-archive.tar.gz');
  fs.writeFileSync(archFile, arch.stdout);
  assert.equal(scan.artifact(archFile).passed, true);

  // CLI reports structured error_code on unsupported archive without leaking secrets
  const bad = path.join(dir, 'bad.7z');
  fs.writeFileSync(bad, Buffer.from('377abcaf271c0000', 'hex'));
  const res = spawnSync(process.execPath, [cli, '--artifact', bad], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  const errObj = JSON.parse(res.stderr);
  assert.equal(errObj.error_code, 'SCAN_UNSUPPORTED_ARCHIVE');
});

test('Bug #3 & #12 回归：多组件顺序发布、原子暂存自愈、超时退出码 3 与宿主后置检查自动收敛', async () => {
  const repo = tempDir();
  const git = initRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.owk'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scripts/step.cjs'), `
    const fs = require('fs');
    const step = process.env.OWK_RELEASE_STEP;
    if (process.env.FORCE_HANG === '1') { setTimeout(() => {}, 10000); }
    else {
      if (process.argv[2] && !fs.existsSync(process.argv[2])) process.exit(1);
      console.log('step-ok', step);
    }
  `);
  fs.writeFileSync(path.join(repo, '.owk/project.json'), JSON.stringify({
    schema_version: '3.0',
    project: 'multi-app',
    verify: {
      checks: [
        { id: 'unit', kind: 'command', suite: 'development', binding: { type: 'command', command: process.execPath, args: ['-e', 'process.exit(0)'] } },
        { id: 'post-ui', kind: 'browser', suite: 'post_deploy', binding: { type: 'host', tool: 'chrome-devtools-mcp' } },
        { id: 'rollback-ok', kind: 'command', suite: 'post_rollback', binding: { type: 'command', command: process.execPath, args: ['-e', 'process.exit(0)'] } }
      ]
    },
    release: {
      target: 'production',
      steps: [
        { id: 'migrate', secret_scan: false, command: { command: process.execPath, args: ['scripts/step.cjs'], timeout_ms: 400 }, rollback: { command: process.execPath, args: ['scripts/step.cjs'] } },
        { id: 'worker', artifact: 'dist/worker', rollback_artifact: 'dist/worker-prev', secret_scan: true, command: { command: process.execPath, args: ['scripts/step.cjs', '{release_artifact}'] }, rollback: { command: process.execPath, args: ['scripts/step.cjs', '{release_artifact}'] } },
        { id: 'web', artifact: 'dist/web', rollback_artifact: 'dist/web-prev', secret_scan: true, command: { command: process.execPath, args: ['scripts/step.cjs', '{release_artifact}'] }, rollback: { command: process.execPath, args: ['scripts/step.cjs', '{release_artifact}'] } }
      ],
      post_deploy_suite: 'post_deploy',
      post_rollback_suite: 'post_rollback'
    }
  }, null, 2));
  git('add', '.');
  git('commit', '-qm', 'init multi-app');

  for (const rel of ['dist/worker/a.js', 'dist/web/b.html', 'dist/worker-prev/a.js', 'dist/web-prev/b.html']) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `// ${rel}\n`);
  }

  // Deploy blocked before release check
  const noCheck = await release.deploy(repo);
  assert.equal(noCheck.exit_code, 3);
  assert.equal(noCheck.blockers[0].code, 'RELEASE_SCAN_MISSING_FAILED_OR_EXPIRED');

  // Run release check -> passes all 3 steps
  const chk = await release.check(repo, { action: 'deploy' });
  assert.equal(chk.passed, true);
  assert.equal(chk.steps.length, 3);

  // Seed a corrupted partial staged artifact directory -> deploy MUST self-heal atomically instead of deadlocking! (Bug #12)
  const p = storage.resolve(repo);
  const workerSha = chk.steps[1].artifact_sha256;
  const corruptedStaged = path.join(p.v3Root, 'release-artifacts', workerSha, 'worker');
  fs.mkdirSync(corruptedStaged, { recursive: true });
  fs.writeFileSync(path.join(corruptedStaged, 'partial-corrupt.tmp'), 'corrupt');

  // Timeout during deploy step returns exit_code 3 (Bug #12)
  const hung = await release.deploy(repo, { environment: { ...process.env, FORCE_HANG: '1' } });
  assert.equal(hung.exit_code, 3);
  assert.equal(hung.delivery_status, 'deployment_failed');

  // Normal deploy succeeds all 3 steps (self-heals corruptedStaged), then awaits host post_deploy check
  const dep = await release.deploy(repo);
  assert.equal(dep.receipt.steps_completed, true);
  assert.equal(dep.receipt.steps.length, 3);
  assert.equal(dep.exit_code, 3);

  // Complete host post_deploy check -> reconciles delivery_status to deployed! (Bug #3)
  const begun = await verify.begin(repo, 'post-ui');
  fs.writeFileSync(path.join(p.v3Root, 'logs/smoke.png'), 'png');
  const rec = await verify.record(repo, begun.run_id, {
    status: 'pass',
    summary: 'Prod UI green',
    tool: 'chrome-devtools-mcp',
    assertions: [{ id: 'ok', passed: true }],
    artifacts: ['runtime:logs/smoke.png']
  });
  assert.equal(rec.exit_code, 0);
  assert.equal(rec.release_reconciled.delivery_status, 'deployed');

  // Rollback check + rollback -> converges to rolled_back (must NOT trigger worktree cleanup)
  assert.equal((await release.check(repo, { action: 'rollback' })).passed, true);
  const rb = await release.rollback(repo);
  assert.equal(rb.exit_code, 0);
  assert.equal(rb.delivery_status, 'rolled_back');
  assert.equal(rb.worktree_cleanup, null);
});

test('04 部署后自动安全回收 Worktree：同步/异步收敛生效、保护脏目录与并发空分支、支持开关关闭', async () => {
  const repo = tempDir();
  const git = initRepo(repo);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n');
  fs.mkdirSync(path.join(repo, '.owk'), { recursive: true });
  const writeContract = (opts = {}) => {
    const postCheck = opts.hostPost
      ? { id: 'post-ui', kind: 'browser', suite: 'post_deploy', binding: { type: 'host', tool: 'chrome-devtools-mcp' } }
      : { id: 'post-smoke', kind: 'command', suite: 'post_deploy', binding: { type: 'command', command: process.execPath, args: ['-e', 'process.exit(0)'] } };
    const releaseObj = {
      target: 'production',
      steps: [
        { id: 'deploy-app', secret_scan: false, command: { command: process.execPath, args: ['-e', 'console.log("deployed")'] } }
      ],
      post_deploy_suite: 'post_deploy',
      post_rollback_suite: 'post_rollback'
    };
    if (opts.autoPrune !== undefined) releaseObj.auto_prune_worktrees = opts.autoPrune;
    fs.writeFileSync(path.join(repo, '.owk/project.json'), JSON.stringify({
      schema_version: '3.0',
      project: 'deploy-prune-demo',
      verify: {
        checks: [
          { id: 'unit', kind: 'command', suite: 'development', binding: { type: 'command', command: process.execPath, args: ['-e', 'process.exit(0)'] } },
          postCheck
        ]
      },
      release: releaseObj
    }, null, 2));
  };

  // Validate non-boolean auto_prune_worktrees is rejected
  writeContract({ autoPrune: 'yes' });
  assert.throws(() => project.load(repo), /auto_prune_worktrees/);

  // Seed prod baseline with synchronous command post_deploy
  writeContract();
  git('add', '.');
  git('commit', '-qm', 'init prod');
  git('branch', '-M', 'prod');

  // 1. Merged + clean -> should be auto-pruned on deploy
  const wtMergedClean = await worktree.create(repo, { branch: 'dev-merged-clean', base: 'prod' });
  fs.writeFileSync(path.join(wtMergedClean.path, 'feat1.txt'), 'ok\n');
  assert.equal(spawnSync('git', ['-C', wtMergedClean.path, 'add', 'feat1.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtMergedClean.path, 'commit', '-qm', 'feat1']).status, 0);
  git('merge', '--no-ff', '-m', 'merge feat1', 'dev-merged-clean');

  // 2. Merged + dirty -> must be kept on deploy
  const wtMergedDirty = await worktree.create(repo, { branch: 'dev-merged-dirty', base: 'prod' });
  fs.writeFileSync(path.join(wtMergedDirty.path, 'feat2.txt'), 'ok\n');
  assert.equal(spawnSync('git', ['-C', wtMergedDirty.path, 'add', 'feat2.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtMergedDirty.path, 'commit', '-qm', 'feat2']).status, 0);
  git('merge', '--no-ff', '-m', 'merge feat2', 'dev-merged-dirty');
  fs.writeFileSync(path.join(wtMergedDirty.path, 'scratch.tmp'), 'dirty\n');

  // 3. Freshly cut concurrent branch (no commits yet) -> must be kept on deploy
  const wtFresh = await worktree.create(repo, { branch: 'dev-fresh-concurrent', base: 'prod' });

  // 4. Unmerged active feature branch -> must be kept on deploy
  const wtUnmerged = await worktree.create(repo, { branch: 'dev-unmerged', base: 'prod' });
  fs.writeFileSync(path.join(wtUnmerged.path, 'wip.txt'), 'wip\n');
  assert.equal(spawnSync('git', ['-C', wtUnmerged.path, 'add', 'wip.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', wtUnmerged.path, 'commit', '-qm', 'wip']).status, 0);

  // 5. External unmanaged worktree -> must be surfaced without deletion
  const extWt = path.join(tempDir('owk-unmanaged-'), 'prod-deploy');
  git('worktree', 'add', '--detach', extWt, 'prod');

  // 6. Dirty orphan _candidate-* worktree -> must be kept and reported in receipt worktree_cleanup.kept_candidates
  //    (with OWK_CANDIDATE_MIN_AGE_MS=0 so it is evaluated as dirty_worktree rather than recent)
  const prevMinAge = process.env.OWK_CANDIDATE_MIN_AGE_MS;
  process.env.OWK_CANDIDATE_MIN_AGE_MS = '0';
  const p = storage.resolve(repo);
  const dirtyOrphanCand = path.join(p.worktreesRoot, '_candidate-deploy-dirty');
  git('worktree', 'add', '--detach', dirtyOrphanCand, 'prod');
  fs.writeFileSync(path.join(dirtyOrphanCand, 'orphan-wip.txt'), 'keep-orphan-wip\n');

  try {
    // Run deploy (synchronous post_deploy passes -> deployed -> auto cleanup runs!)
    assert.equal((await release.check(repo, { action: 'deploy' })).passed, true);
    const dep1 = await release.deploy(repo);
    assert.equal(dep1.delivery_status, 'deployed');
    assert.equal(dep1.exit_code, 0);
    assert.equal(dep1.worktree_cleanup.enabled, true);
    assert.equal(dep1.worktree_cleanup.status, 'completed');
    assert.equal(dep1.worktree_cleanup.removed_count, 1);
    assert.equal(dep1.worktree_cleanup.removed[0].branch, 'dev-merged-clean');
    assert.equal(fs.existsSync(wtMergedClean.path), false);
    assert.equal(fs.existsSync(wtMergedDirty.path), true);
    assert.equal(fs.existsSync(wtFresh.path), true);
    assert.equal(fs.existsSync(wtUnmerged.path), true);
    assert.equal(fs.existsSync(extWt), true);
    assert.equal(fs.readFileSync(path.join(dirtyOrphanCand, 'orphan-wip.txt'), 'utf8'), 'keep-orphan-wip\n');
    assert.equal(dep1.worktree_cleanup.unmanaged_worktrees.length, 1);
    assert.deepEqual(dep1.worktree_cleanup.kept_candidates, [{ path: dirtyOrphanCand, reason: 'dirty_worktree' }]);
    assert.equal(dep1.worktree_cleanup.candidate_scan_error, null);
    assert.equal(dep1.worktree_cleanup.git_prune_skipped, false);
    assert.equal(dep1.worktree_cleanup.git_prune_error, null);
    assert.deepEqual(dep1.receipt.worktree_cleanup.kept_candidates, [{ path: dirtyOrphanCand, reason: 'dirty_worktree' }]);
    const keptReasons = new Map(dep1.worktree_cleanup.kept.map(k => [k.branch, k.reason]));
    assert.equal(keptReasons.get('dev-merged-dirty'), 'dirty_worktree');
    assert.equal(keptReasons.get('dev-fresh-concurrent'), 'no_unique_commits');
    assert.equal(keptReasons.get('dev-unmerged'), 'unmerged_into_prod');

    // Now clean up the dirty file and switch to host post_deploy check (async convergence)
    fs.unlinkSync(path.join(wtMergedDirty.path, 'scratch.tmp'));
    writeContract({ hostPost: true });
    git('add', '.owk/project.json');
    git('commit', '-qm', 'switch to host post_deploy');

    assert.equal((await release.check(repo, { action: 'deploy' })).passed, true);
    const dep2 = await release.deploy(repo);
    assert.equal(dep2.exit_code, 3);
    assert.equal(dep2.passed, false);
    assert.notEqual(dep2.delivery_status, 'deployed');
    assert.equal(dep2.worktree_cleanup, null);
    // Must NOT clean while post_deploy host verification has not passed!
    assert.equal(fs.existsSync(wtMergedDirty.path), true);

    // Record passing host post_deploy check -> reconciles to deployed & triggers auto cleanup!
    const begun = await verify.begin(repo, 'post-ui');
    fs.writeFileSync(path.join(p.v3Root, 'logs/post-ok.png'), 'png');
    const rec = await verify.record(repo, begun.run_id, {
      status: 'pass',
      summary: 'Prod verified',
      tool: 'chrome-devtools-mcp',
      assertions: [{ id: 'ok', passed: true }],
      artifacts: ['runtime:logs/post-ok.png']
    });
    assert.equal(rec.exit_code, 0);
    assert.equal(rec.release_reconciled.delivery_status, 'deployed');
    assert.equal(rec.release_reconciled.worktree_cleanup.status, 'completed');
    assert.equal(rec.release_reconciled.worktree_cleanup.removed_count, 1);
    assert.equal(rec.release_reconciled.worktree_cleanup.removed[0].branch, 'dev-merged-dirty');
    assert.deepEqual(rec.release_reconciled.worktree_cleanup.kept_candidates, [{ path: dirtyOrphanCand, reason: 'dirty_worktree' }]);
    assert.equal(rec.release_reconciled.worktree_cleanup.candidate_scan_error, null);
    assert.equal(rec.release_reconciled.worktree_cleanup.git_prune_skipped, false);
    assert.equal(fs.existsSync(wtMergedDirty.path), false);

    // Verify worktreesRoot readdir failure during post-deploy cleanup surfaces candidate_scan_error & git_prune_skipped=true
    writeContract();
    git('add', '.owk/project.json');
    git('commit', '-qm', 'switch back to command post_deploy for scan error test');
    assert.equal((await release.check(repo, { action: 'deploy' })).passed, true);
    const origReaddirSync = fs.readdirSync;
    let depScanErr;
    try {
      fs.readdirSync = (target, ...rest) => {
        if (path.resolve(String(target)) === path.resolve(p.worktreesRoot)) {
          const err = new Error(`EACCES: permission denied, scandir '${target}'`);
          err.code = 'EACCES';
          throw err;
        }
        return origReaddirSync.call(fs, target, ...rest);
      };
      depScanErr = await release.deploy(repo);
    } finally {
      fs.readdirSync = origReaddirSync;
    }
    assert.equal(depScanErr.delivery_status, 'deployed');
    assert.equal(depScanErr.worktree_cleanup.status, 'completed');
    assert.equal(typeof depScanErr.worktree_cleanup.candidate_scan_error, 'string');
    assert.match(depScanErr.worktree_cleanup.candidate_scan_error, /EACCES/);
    assert.equal(depScanErr.worktree_cleanup.git_prune_skipped, true);
    assert.equal(depScanErr.worktree_cleanup.git_prune_error, null);
    assert.match(depScanErr.worktree_cleanup.notice || '', /候选目录根目录扫描失败/);

    // Verify partial-success receipts via reconcilePostVerify:
    // (a) repo-wide git worktree prune returns 128 -> status 'error' (NOT 'completed') + git_prune_error propagated
    // (b) empty orphan removed + git prune ran, then worktrees.json write fails with ENOSPC ->
    //     status 'error', truthful removed_count=1 & git_prune_skipped=false, explicit partial-cleanup message
    writeContract({ hostPost: true });
    git('add', '.owk/project.json');
    git('commit', '-qm', 'host post_deploy for partial-success cleanup tests');
    assert.equal((await release.check(repo, { action: 'deploy' })).passed, true);
    const depPartialA = await release.deploy(repo, { force: true });
    assert.notEqual(depPartialA.delivery_status, 'deployed');
    assert.equal(depPartialA.worktree_cleanup, null);
    const completeHost = async (options = {}) => {
      const begun = await verify.begin(repo, 'post-ui');
      const result = await verify.record(repo, begun.run_id, {
        status: 'pass', summary: 'fixture verified', tool: 'chrome-devtools-mcp',
        assertions: [{ id: 'ok', passed: true }], artifacts: ['.owk/project.json']
      }, options);
      return result.release_reconciled;
    };
    const recGitPruneErr = await completeHost({
      runGit: (cwd, args) => {
        if (args[0] === 'worktree' && args[1] === 'prune') {
          return { status: 128, stdout: '', stderr: 'fatal: simulated deploy git prune failure' };
        }
        return spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
      }
    });
    assert.equal(recGitPruneErr.delivery_status, 'deployed');
    assert.equal(recGitPruneErr.worktree_cleanup.status, 'error');
    assert.equal(recGitPruneErr.worktree_cleanup.git_prune_skipped, false);
    assert.match(recGitPruneErr.worktree_cleanup.git_prune_error || '', /simulated deploy git prune failure/);
    assert.match(recGitPruneErr.worktree_cleanup.notice || '', /git_prune_error/);

    // (b) ENOSPC on worktrees.json write-back after deleting an empty orphan candidate
    const depPartialB = await release.deploy(repo, { force: true });
    assert.notEqual(depPartialB.delivery_status, 'deployed');
    assert.equal(depPartialB.worktree_cleanup, null);
    const emptyOrphanForEnospc = path.join(p.worktreesRoot, '_candidate-deploy-empty-enospc');
    fs.mkdirSync(emptyOrphanForEnospc, { recursive: true });
    const regFile = path.join(p.v3Root, 'worktrees.json');
    const origRenameSync = fs.renameSync;
    let recWriteErr;
    try {
      fs.renameSync = (from, to) => {
        if (path.resolve(String(to)) === path.resolve(regFile)) {
          const err = new Error('ENOSPC: no space left on device');
          err.code = 'ENOSPC';
          throw err;
        }
        return origRenameSync.call(fs, from, to);
      };
      recWriteErr = await completeHost();
    } finally {
      fs.renameSync = origRenameSync;
    }
    assert.equal(recWriteErr.delivery_status, 'deployed');
    assert.equal(recWriteErr.worktree_cleanup.status, 'error');
    assert.match(recWriteErr.worktree_cleanup.error || '', /部分目录可能已被清理，请核对 git worktree list 与外部状态目录/);
    assert.equal(recWriteErr.worktree_cleanup.removed_count, 1, 'partial receipt must report actual removed_count=1');
    assert.equal(recWriteErr.worktree_cleanup.git_prune_skipped, false, 'partial receipt must report actual git_prune_skipped=false');
    assert.equal(recWriteErr.worktree_cleanup.git_prune_error, null);
    assert.equal(fs.existsSync(emptyOrphanForEnospc), false);

    // Opt-out via release.auto_prune_worktrees = false
    writeContract({ autoPrune: false });
    git('add', '.owk/project.json');
    git('commit', '-qm', 'disable auto_prune_worktrees');
    const wtOptOut = await worktree.create(repo, { branch: 'dev-opt-out', base: 'prod' });
    fs.writeFileSync(path.join(wtOptOut.path, 'opt.txt'), 'opt\n');
    assert.equal(spawnSync('git', ['-C', wtOptOut.path, 'add', 'opt.txt']).status, 0);
    assert.equal(spawnSync('git', ['-C', wtOptOut.path, 'commit', '-qm', 'opt']).status, 0);
    git('merge', '--no-ff', '-m', 'merge opt-out', 'dev-opt-out');

    assert.equal((await release.check(repo, { action: 'deploy' })).passed, true);
    const dep3 = await release.deploy(repo);
    assert.equal(dep3.delivery_status, 'deployed');
    assert.equal(dep3.worktree_cleanup.enabled, false);
    assert.equal(dep3.worktree_cleanup.status, 'skipped');
    assert.equal(dep3.worktree_cleanup.reason, 'disabled_by_contract');
    assert.equal(dep3.worktree_cleanup.candidate_scan_error, null);
    assert.equal(dep3.worktree_cleanup.git_prune_skipped, true);
    assert.equal(dep3.worktree_cleanup.git_prune_reason, 'disabled_by_contract');
    assert.equal(dep3.worktree_cleanup.git_prune_error, null);
    assert.equal(fs.existsSync(wtOptOut.path), true);
  } finally {
    if (prevMinAge === undefined) delete process.env.OWK_CANDIDATE_MIN_AGE_MS;
    else process.env.OWK_CANDIDATE_MIN_AGE_MS = prevMinAge;
    if (fs.existsSync(dirtyOrphanCand)) git('worktree', 'remove', '--force', dirtyOrphanCand);
    git('worktree', 'remove', '--force', extWt);
  }
});

test('精确白名单豁免与内容变更失效', () => {
  const repo = tempDir();
  const git = initRepo(repo);
  const fake = 'gh' + 'p_' + 'allowlistSynthetic99'.repeat(2);
  const file = path.join(repo, 'fixture.txt');
  fs.writeFileSync(file, fake);
  git('add', '.');
  git('commit', '-qm', 'seed');
  assert.equal(scan.source(repo, 'worktree').passed, false);

  const sha = require('../bin/workflow-io.cjs').hash(Buffer.from(fake));
  fs.writeFileSync(path.join(repo, '.secret-scan.json'), JSON.stringify({
    allowlist: [{ path: 'fixture.txt', rule: 'provider-token', sha256: sha, reason: 'synthetic test fixture' }]
  }));
  assert.equal(scan.source(repo, 'worktree').passed, true);

  // Changing file invalidates allowlist
  fs.writeFileSync(file, fake + '\n');
  assert.equal(scan.source(repo, 'worktree').passed, false);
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
  console.log(`v3 release security scenarios: ${tests.length - failed}/${tests.length} passed`);
  if (!failed) for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
})();
