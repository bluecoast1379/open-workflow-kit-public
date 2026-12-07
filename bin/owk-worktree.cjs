const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const io = require('./workflow-io.cjs');
const storage = require('./workflow-storage.cjs');

const PROTECTED_BRANCHES = new Set(['main', 'master', 'prod', 'test']);

function runGit(cwd, args, options = {}) {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    ...options
  });
  return res;
}

function requireGitRepo(root) {
  const realRoot = io.realPath(root);
  const check = runGit(realRoot, ['rev-parse', '--show-toplevel']);
  if (check.status !== 0) throw new Error(`目标目录不是 Git 仓库: ${realRoot}`);
  return io.realPath(check.stdout.trim());
}

function registryFile(p) {
  return io.inside(p.v3Root, 'worktrees.json');
}

function loadRegistry(p) {
  return io.readJson(registryFile(p), { schema_version: '3.0', worktrees: [] });
}

function saveRegistry(p, reg) {
  io.atomic(registryFile(p), { schema_version: '3.0', updated_at: new Date().toISOString(), worktrees: reg.worktrees });
}

function parseGitWorktrees(repoRoot) {
  const res = runGit(repoRoot, ['worktree', 'list', '--porcelain']);
  if (res.status !== 0) return [];
  const items = [];
  let current = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) items.push(current);
      current = null;
      continue;
    }
    const [key, ...rest] = line.split(' ');
    const val = rest.join(' ');
    if (key === 'worktree') current = { path: val, head: null, branch: null, detached: false, prunable: false };
    else if (current && key === 'HEAD') current.head = val;
    else if (current && key === 'branch') current.branch = val.replace(/^refs\/heads\//, '');
    else if (current && key === 'detached') current.detached = true;
    else if (current && key === 'prunable') current.prunable = true;
  }
  if (current) items.push(current);
  return items;
}

function branchExists(repoRoot, branch) {
  return runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
}

function getBranchHead(repoRoot, branch) {
  if (!branch || !branchExists(repoRoot, branch)) return null;
  const res = runGit(repoRoot, ['rev-parse', `refs/heads/${branch}`]);
  return res.status === 0 ? res.stdout.trim() : null;
}

function resolveBaseCommit(repoRoot, branch, base, existedBefore) {
  if (!existedBefore) {
    const res = runGit(repoRoot, ['rev-parse', base]);
    return res.status === 0 ? res.stdout.trim() : null;
  }
  if (branchExists(repoRoot, base)) {
    const mb = runGit(repoRoot, ['merge-base', branch, base]);
    if (mb.status === 0 && mb.stdout.trim()) return mb.stdout.trim();
  }
  return getBranchHead(repoRoot, branch);
}

function hasGitEntry(dir) {
  try {
    fs.lstatSync(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

function inspectWorktreeClean(wtPath) {
  const res = runGit(wtPath, ['status', '--porcelain', '--untracked-files=normal']);
  if (res.status !== 0) return { clean: false, reason: 'unverifiable' };
  return res.stdout.trim().length === 0
    ? { clean: true, reason: null }
    : { clean: false, reason: 'dirty_worktree' };
}

function isWorktreeClean(wtPath) {
  return inspectWorktreeClean(wtPath).clean;
}

function normalizeComparablePath(targetPath) {
  return io.comparablePath(targetPath);
}

function isInsideDir(parentDir, childPath) {
  const rel = path.relative(normalizeComparablePath(parentDir), normalizeComparablePath(childPath));
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function listUnmanagedWorktrees(repoRoot, p, managedEntries) {
  const live = parseGitWorktrees(repoRoot);
  const managedPaths = new Set(managedEntries.map(entry => normalizeComparablePath(entry.path)));
  const realRepoRoot = normalizeComparablePath(repoRoot);
  const results = [];
  for (const item of live) {
    const itemPath = normalizeComparablePath(item.path);
    if (itemPath === realRepoRoot) continue;
    if (managedPaths.has(itemPath) || isInsideDir(p.worktreesRoot, itemPath)) continue;
    const exists = fs.existsSync(item.path);
    results.push({
      path: item.path,
      branch: item.branch,
      head: item.head,
      detached: item.detached,
      prunable: item.prunable,
      exists,
      clean: exists ? isWorktreeClean(item.path) : null,
      merged_into_prod: item.branch ? isMergedInto(repoRoot, item.branch, 'prod') : null
    });
  }
  return results;
}

function isMergedInto(repoRoot, branch, target) {
  if (!branch || !branchExists(repoRoot, branch) || !branchExists(repoRoot, target)) return false;
  return runGit(repoRoot, ['merge-base', '--is-ancestor', branch, target]).status === 0;
}

function sanitizeSlug(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('分支名不能为空');
  if (value.includes('..') || value.startsWith('-') || /[\s~^:?*\[\\]/.test(value)) {
    throw new Error(`非法分支名: ${value}`);
  }
  return value.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80);
}

function dirSizeBytes(dir) {
  let total = 0;
  function walk(current) {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        try { total += fs.statSync(full).size; } catch {}
      }
    }
  }
  if (fs.existsSync(dir)) walk(dir);
  return total;
}

// Safely remove symlinks inside a managed worktree without following external targets.
function unlinkInternalSymlinks(dir) {
  if (!fs.existsSync(dir)) return;
  function walk(current) {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        try { fs.unlinkSync(full); } catch {}
      } else if (entry.isDirectory()) {
        walk(full);
      }
    }
  }
  walk(dir);
}

async function create(root, options = {}) {
  const repoRoot = requireGitRepo(root);
  const p = storage.resolve(repoRoot);
  const branch = options.branch;
  if (!branch) throw new Error('create 需要 --branch <分支名>');
  if (PROTECTED_BRANCHES.has(branch)) throw new Error(`禁止直接为受保护分支创建开发 worktree: ${branch}`);
  const slug = sanitizeSlug(branch);
  const base = options.base || (branchExists(repoRoot, 'prod') ? 'prod' : 'HEAD');

  return io.locked(p.v3Root, async () => {
    const reg = loadRegistry(p);
    const live = parseGitWorktrees(repoRoot);
    const existingLive = live.find(item => item.branch === branch);
    if (existingLive) {
      return {
        schema_version: '3.0',
        operation: 'worktree.create',
        created: false,
        reused: true,
        branch,
        path: existingLive.path,
        head: existingLive.head,
        exit_code: 0
      };
    }

    fs.mkdirSync(p.worktreesRoot, { recursive: true });
    let wtPath = io.inside(p.worktreesRoot, slug);
    if (fs.existsSync(wtPath)) {
      wtPath = io.inside(p.worktreesRoot, `${slug}-${crypto.randomBytes(3).toString('hex')}`);
    }

    const existedBefore = branchExists(repoRoot, branch);
    const baseCommit = resolveBaseCommit(repoRoot, branch, base, existedBefore);
    const gitArgs = existedBefore
      ? ['worktree', 'add', wtPath, branch]
      : ['worktree', 'add', '-b', branch, wtPath, base];
    const added = runGit(repoRoot, gitArgs);
    if (added.status !== 0) {
      throw new Error(`创建 worktree 失败: ${(added.stderr || added.stdout).trim()}`);
    }

    const headRes = runGit(wtPath, ['rev-parse', 'HEAD']);
    const record = {
      id: `wt-${crypto.randomUUID().slice(0, 10)}`,
      branch,
      base,
      base_commit: baseCommit,
      ticket_id: options.ticket || null,
      path: fs.realpathSync(wtPath),
      created_at: new Date().toISOString(),
      status: 'active'
    };
    reg.worktrees.push(record);
    saveRegistry(p, reg);

    return {
      schema_version: '3.0',
      operation: 'worktree.create',
      created: true,
      reused: false,
      ...record,
      head: headRes.status === 0 ? headRes.stdout.trim() : null,
      exit_code: 0
    };
  });
}

function list(root) {
  const repoRoot = requireGitRepo(root);
  const p = storage.resolve(repoRoot);
  const reg = loadRegistry(p);
  const live = parseGitWorktrees(repoRoot);
  const liveByPath = new Map(live.map(item => [fs.existsSync(item.path) ? fs.realpathSync(item.path) : item.path, item]));
  const managed = reg.worktrees.map(entry => {
    const exists = fs.existsSync(entry.path);
    const key = exists ? fs.realpathSync(entry.path) : entry.path;
    const active = liveByPath.get(key);
    return {
      ...entry,
      exists,
      registered_in_git: Boolean(active),
      head: active?.head || null,
      clean: exists ? isWorktreeClean(entry.path) : null,
      merged_into_prod: isMergedInto(repoRoot, entry.branch, 'prod'),
      merged_into_test: isMergedInto(repoRoot, entry.branch, 'test'),
      bytes: exists ? dirSizeBytes(entry.path) : 0
    };
  });
  return {
    schema_version: '3.0',
    operation: 'worktree.list',
    repo_root: repoRoot,
    worktrees_root: p.worktreesRoot,
    managed,
    git_worktrees: live,
    unmanaged_worktrees: listUnmanagedWorktrees(repoRoot, p, reg.worktrees),
    exit_code: 0
  };
}

async function verifyCandidate(root, options = {}) {
  const repoRoot = requireGitRepo(root);
  const p = storage.resolve(repoRoot);
  const branch = options.branch;
  const target = options.target || 'prod';
  if (!branch) throw new Error('verify-candidate 需要 --branch <开发分支>');
  if (!branchExists(repoRoot, branch)) throw new Error(`分支不存在: ${branch}`);
  if (!branchExists(repoRoot, target)) throw new Error(`目标基线分支不存在: ${target}`);

  const devCommit = runGit(repoRoot, ['rev-parse', branch]).stdout.trim();
  const targetCommit = runGit(repoRoot, ['rev-parse', target]).stdout.trim();
  const testTree = branchExists(repoRoot, 'test') ? runGit(repoRoot, ['rev-parse', 'test^{tree}']).stdout.trim() : null;

  fs.mkdirSync(p.worktreesRoot, { recursive: true });
  const candidatePath = io.inside(p.worktreesRoot, `_candidate-${crypto.randomBytes(6).toString('hex')}`);

  let added = false;
  try {
    const addRes = runGit(repoRoot, ['worktree', 'add', '--detach', candidatePath, targetCommit]);
    if (addRes.status !== 0) throw new Error(`创建临时候选 worktree 失败: ${addRes.stderr}`);
    added = true;

    const mergeRes = runGit(candidatePath, ['merge', '--no-ff', '--no-commit', devCommit]);
    if (mergeRes.status !== 0) {
      const conflicts = runGit(candidatePath, ['diff', '--name-only', '--diff-filter=U']).stdout.trim().split('\n').filter(Boolean);
      runGit(candidatePath, ['merge', '--abort']);
      return {
        schema_version: '3.0',
        operation: 'worktree.verify-candidate',
        branch,
        target,
        dev_commit: devCommit,
        target_commit: targetCommit,
        merge_clean: false,
        conflicts,
        matches_test_tree: false,
        verified: false,
        exit_code: 1
      };
    }

    const candidateTree = runGit(candidatePath, ['write-tree']).stdout.trim();
    const matchesTestTree = Boolean(testTree && candidateTree === testTree);

    let verification = null;
    if (options.runVerify !== false) {
      const verifyEngine = require('./owk-verify.cjs');
      verification = await verifyEngine.run(candidatePath, {
        suite: options.suite || 'development',
        cmd: options.cmd,
        ticket: options.ticket,
        force: options.force === true,
        // Record receipt under the main repo's store with candidate tree context
        storageRoot: repoRoot
      });
    }

    const verified = verification ? verification.passed && verification.exit_code === 0 : matchesTestTree;
    return {
      schema_version: '3.0',
      operation: 'worktree.verify-candidate',
      branch,
      target,
      dev_commit: devCommit,
      target_commit: targetCommit,
      candidate_tree_sha: candidateTree,
      test_tree_sha: testTree,
      matches_test_tree: matchesTestTree,
      merge_clean: true,
      conflicts: [],
      verified,
      verification,
      cleaned: true,
      exit_code: verified ? 0 : (verification?.exit_code || 1)
    };
  } finally {
    if (added) {
      unlinkInternalSymlinks(candidatePath);
      runGit(repoRoot, ['worktree', 'remove', '--force', candidatePath]);
      if (fs.existsSync(candidatePath)) fs.rmSync(candidatePath, { recursive: true, force: true });
      runGit(repoRoot, ['worktree', 'prune']);
    }
  }
}

function pruneUnlocked(repoRoot, p, options = {}) {
  const reg = loadRegistry(p);
  const removed = [];
  const kept = [];
  const keptCandidates = [];
  let reclaimedBytes = 0;
  const mergedOnly = options.mergedOnly === true;
  const cleanOnly = options.cleanOnly === true;
  const requireCommits = options.requireCommits === true;
  const dryRun = options.dryRun === true;
  const prodHead = getBranchHead(repoRoot, 'prod');
  const excludeSet = new Set((options.excludePaths || []).filter(Boolean).map(normalizeComparablePath));

  for (const entry of reg.worktrees) {
    const exists = fs.existsSync(entry.path);
    const mergedProd = isMergedInto(repoRoot, entry.branch, 'prod');
    if (exists) {
      const realEntryPath = normalizeComparablePath(entry.path);
      if (excludeSet.has(realEntryPath)) {
        kept.push({ ...entry, reason: 'active_exec_root' });
        continue;
      }
      if (mergedOnly && !mergedProd) {
        kept.push({ ...entry, reason: 'unmerged_into_prod' });
        continue;
      }
      if (requireCommits) {
        const branchHead = getBranchHead(repoRoot, entry.branch);
        if (entry.base_commit && branchHead && branchHead === entry.base_commit) {
          kept.push({ ...entry, reason: 'no_unique_commits' });
          continue;
        }
        if (!entry.base_commit && branchHead && prodHead && branchHead === prodHead) {
          kept.push({ ...entry, reason: 'no_unique_commits' });
          continue;
        }
      }
      if (cleanOnly && !isWorktreeClean(entry.path)) {
        kept.push({ ...entry, reason: 'dirty_worktree' });
        continue;
      }
    }

    const bytes = exists ? dirSizeBytes(entry.path) : 0;
    if (!dryRun && exists) {
      // Ensure worktree path is strictly inside managed worktreesRoot
      if (isInsideDir(p.worktreesRoot, entry.path)) {
        unlinkInternalSymlinks(entry.path);
        runGit(repoRoot, ['worktree', 'remove', '--force', entry.path]);
        if (fs.existsSync(entry.path)) fs.rmSync(entry.path, { recursive: true, force: true });
      }
    }
    reclaimedBytes += bytes;
    removed.push({ id: entry.id, branch: entry.branch, path: entry.path, bytes, merged_into_prod: mergedProd });
  }

  // Also sweep orphaned _candidate-* directories inside managed worktreesRoot.
  // Any directory with a .git entry (or registered in git worktree list) MUST pass a clean check
  // (including untracked files) and is removed via `git worktree remove` without --force; dirty or
  // unverifiable candidates are skipped and reported in kept_candidates (never written to registry).
  if (fs.existsSync(p.worktreesRoot)) {
    const liveWorktreePaths = new Set(parseGitWorktrees(repoRoot).map(item => normalizeComparablePath(item.path)));
    for (const name of fs.readdirSync(p.worktreesRoot)) {
      if (!name.startsWith('_candidate-')) continue;
      const full = io.inside(p.worktreesRoot, name);
      const comparableFull = normalizeComparablePath(full);
      if (excludeSet.has(comparableFull)) continue;

      let stat;
      try { stat = fs.lstatSync(full); } catch { continue; }
      const isDir = stat.isDirectory() && !stat.isSymbolicLink();
      const hasGit = isDir && hasGitEntry(full);
      const registeredInGit = liveWorktreePaths.has(comparableFull);

      if (hasGit || registeredInGit) {
        if (!hasGit) {
          keptCandidates.push({ path: full, reason: 'unverifiable' });
          continue;
        }
        const status = inspectWorktreeClean(full);
        if (!status.clean) {
          keptCandidates.push({ path: full, reason: status.reason });
          continue;
        }
        if (!registeredInGit) {
          // Standalone git directory (not a registered worktree of repoRoot):
          // `git worktree remove` would refuse; skip rather than falling back to fs.rmSync.
          keptCandidates.push({ path: full, reason: 'unverifiable' });
          continue;
        }
        const bytes = dirSizeBytes(full);
        if (!dryRun) {
          const rmRes = runGit(repoRoot, ['worktree', 'remove', full]);
          if (rmRes.status !== 0 || fs.existsSync(full)) {
            const recheck = inspectWorktreeClean(full);
            keptCandidates.push({ path: full, reason: recheck.reason || 'unverifiable' });
            continue;
          }
        }
        reclaimedBytes += bytes;
        removed.push({ id: 'orphan-candidate', branch: null, path: full, bytes, merged_into_prod: false });
        continue;
      }

      // Non-git orphan directory/entry (no .git entry and not registered as a git worktree):
      // retain existing cleanup behavior for leftover scratch remnants.
      const bytes = isDir ? dirSizeBytes(full) : (stat.isFile() ? stat.size : 0);
      if (!dryRun) {
        if (isDir) unlinkInternalSymlinks(full);
        fs.rmSync(full, { recursive: true, force: true });
      }
      reclaimedBytes += bytes;
      removed.push({ id: 'orphan-candidate', branch: null, path: full, bytes, merged_into_prod: false });
    }
  }

  if (!dryRun) {
    runGit(repoRoot, ['worktree', 'prune']);
    reg.worktrees = kept.map(({ reason, ...rest }) => rest);
    saveRegistry(p, reg);
  }

  const unmanagedWorktrees = listUnmanagedWorktrees(repoRoot, p, dryRun ? reg.worktrees : kept);
  const hasDirtyCandidate = keptCandidates.some(item => item.reason === 'dirty_worktree');
  const hasUnverifiableCandidate = keptCandidates.some(item => item.reason === 'unverifiable');
  let notice;
  if (hasDirtyCandidate && hasUnverifiableCandidate) {
    notice = '已跳过有未提交改动的候选目录，请手动处理（另含无法验证状态的候选目录）';
  } else if (hasDirtyCandidate) {
    notice = '已跳过有未提交改动的候选目录，请手动处理';
  } else if (hasUnverifiableCandidate) {
    notice = '已跳过无法验证状态的候选目录，请手动处理';
  }

  return {
    schema_version: '3.0',
    operation: 'worktree.prune',
    dry_run: dryRun,
    merged_only: mergedOnly,
    clean_only: cleanOnly,
    removed_count: removed.length,
    reclaimed_bytes: reclaimedBytes,
    removed,
    kept,
    kept_candidates: keptCandidates,
    unmanaged_worktrees: unmanagedWorktrees,
    ...(notice ? { notice } : {}),
    exit_code: 0
  };
}

async function prune(root, options = {}) {
  const repoRoot = requireGitRepo(root);
  const p = storage.resolve(repoRoot);
  return io.locked(p.v3Root, async () => pruneUnlocked(repoRoot, p, options));
}

module.exports = {
  create,
  list,
  verifyCandidate,
  prune,
  pruneUnlocked,
  requireGitRepo
};
