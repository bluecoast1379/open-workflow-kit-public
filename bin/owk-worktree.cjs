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

function listGitWorktrees(repoRoot, gitFn = runGit) {
  const res = gitFn(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!res || res.status !== 0) return { ok: false, items: [] };
  const items = [];
  let current = null;
  for (const line of String(res.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) {
      if (current) items.push(current);
      current = null;
      continue;
    }
    const [key, ...rest] = line.split(' ');
    const val = rest.join(' ');
    if (key === 'worktree') current = { path: val, head: null, branch: null, detached: false, prunable: false, locked: false };
    else if (current && key === 'HEAD') current.head = val;
    else if (current && key === 'branch') current.branch = val.replace(/^refs\/heads\//, '');
    else if (current && key === 'detached') current.detached = true;
    else if (current && key === 'prunable') current.prunable = true;
    else if (current && key === 'locked') current.locked = true;
  }
  if (current) items.push(current);
  return { ok: true, items };
}

function parseGitWorktrees(repoRoot, gitFn = runGit) {
  return listGitWorktrees(repoRoot, gitFn).items;
}

function branchExists(repoRoot, branch, gitFn = runGit) {
  return gitFn(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
}

function getBranchHead(repoRoot, branch, gitFn = runGit) {
  if (!branch || !branchExists(repoRoot, branch, gitFn)) return null;
  const res = gitFn(repoRoot, ['rev-parse', `refs/heads/${branch}`]);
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

function statGitEntry(dir) {
  try {
    return fs.lstatSync(path.join(dir, '.git'));
  } catch {
    return null;
  }
}

function inspectWorktreeClean(wtPath, gitFn = runGit) {
  const res = gitFn(wtPath, ['status', '--porcelain', '--untracked-files=normal']);
  if (!res || res.status !== 0) return { clean: false, reason: 'unverifiable' };
  return String(res.stdout || '').trim().length === 0
    ? { clean: true, reason: null }
    : { clean: false, reason: 'dirty_worktree' };
}

function isWorktreeClean(wtPath, gitFn = runGit) {
  return inspectWorktreeClean(wtPath, gitFn).clean;
}

function normalizeComparablePath(targetPath) {
  return io.comparablePath(targetPath);
}

function isSubpath(parentComparable, childComparable) {
  const rel = path.relative(parentComparable, childComparable);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isInsideDir(parentDir, childPath) {
  return isSubpath(normalizeComparablePath(parentDir), normalizeComparablePath(childPath));
}

function inspectNonGitDir(dir, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) && options.maxDepth >= 1 ? options.maxDepth : 4;
  const maxEntries = Number.isInteger(options.maxEntries) && options.maxEntries >= 1 ? options.maxEntries : 1000;
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { status: 'unverifiable' };
  }
  if (rootEntries.length === 0) return { status: 'empty' };

  const queue = [{ dir, entries: rootEntries, depth: 1 }];
  let scanned = 0;
  while (queue.length > 0 && scanned < maxEntries) {
    const current = queue.shift();
    let entries = current.entries;
    if (!entries) {
      try {
        entries = fs.readdirSync(current.dir, { withFileTypes: true });
      } catch {
        return { status: 'unverifiable' };
      }
    }
    for (const entry of entries) {
      scanned += 1;
      if (entry.name === '.git') return { status: 'contains_git' };
      if (scanned >= maxEntries) break;
      if (!entry.isSymbolicLink() && entry.isDirectory() && current.depth < maxDepth) {
        queue.push({ dir: path.join(current.dir, entry.name), entries: null, depth: current.depth + 1 });
      }
    }
  }
  return { status: 'non_empty' };
}

function listUnmanagedWorktrees(repoRoot, p, managedEntries, gitFn = runGit) {
  const live = parseGitWorktrees(repoRoot, gitFn);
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
      locked: item.locked === true,
      exists,
      clean: exists ? isWorktreeClean(item.path, gitFn) : null,
      merged_into_prod: item.branch ? isMergedInto(repoRoot, item.branch, 'prod', gitFn) : null
    });
  }
  return results;
}

function isMergedInto(repoRoot, branch, target, gitFn = runGit) {
  if (!branch || !branchExists(repoRoot, branch, gitFn) || !branchExists(repoRoot, target, gitFn)) return false;
  return gitFn(repoRoot, ['merge-base', '--is-ancestor', branch, target]).status === 0;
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

// Conservative orphan _candidate-* sweeper:
// - Never throws on top-level symlinks (records reason 'symlink' before resolving paths).
// - Never deletes anything if `git worktree list --porcelain` fails (records 'unverifiable').
// - Excludes all registry entry paths (both kept and removed in the current prune pass).
// - Any git-worktree-related candidate (exact match, nested inside/containing a registered
//   worktree, or has a .git entry) only removes clean, unlocked, exact-match worktrees via
//   plain `git worktree remove` (never forced, never recursively unlinked).
// - Non-git orphan directories are removed via `fs.rmdirSync` ONLY when empty; non-empty
//   directories are always preserved for manual inspection.
function sweepCandidateDirs(repoRoot, p, options = {}) {
  const dryRun = options.dryRun === true;
  const gitFn = typeof options.runGit === 'function' ? options.runGit : runGit;
  const excludeSet = options.excludeSet instanceof Set
    ? options.excludeSet
    : new Set((options.excludePaths || []).filter(Boolean).map(normalizeComparablePath));
  const registryPathSet = options.registryPathSet instanceof Set
    ? options.registryPathSet
    : new Set((options.registryPaths || []).filter(Boolean).map(normalizeComparablePath));

  const removed = [];
  const keptCandidates = [];
  let reclaimedBytes = 0;

  if (!fs.existsSync(p.worktreesRoot)) {
    return { removed, keptCandidates, reclaimedBytes };
  }

  let rootEntries;
  try {
    rootEntries = fs.readdirSync(p.worktreesRoot);
  } catch {
    return { removed, keptCandidates, reclaimedBytes };
  }

  const candidateNames = rootEntries.filter(name => name.startsWith('_candidate-'));
  if (!candidateNames.length) {
    return { removed, keptCandidates, reclaimedBytes };
  }

  const liveRes = listGitWorktrees(repoRoot, gitFn);
  const liveEntries = liveRes.ok
    ? liveRes.items.map(item => ({ ...item, comparablePath: normalizeComparablePath(item.path) }))
    : [];
  const resolvedWorktreesRoot = path.resolve(p.worktreesRoot);

  for (const name of candidateNames) {
    const full = path.join(resolvedWorktreesRoot, name);
    const rel = path.relative(resolvedWorktreesRoot, full);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      continue;
    }

    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }

    if (stat.isSymbolicLink()) {
      keptCandidates.push({ path: full, reason: 'symlink' });
      continue;
    }

    const comparableFull = normalizeComparablePath(full);
    if (excludeSet.has(comparableFull) || registryPathSet.has(comparableFull)) {
      continue;
    }

    if (!liveRes.ok) {
      keptCandidates.push({ path: full, reason: 'unverifiable' });
      continue;
    }

    if (!stat.isDirectory()) {
      keptCandidates.push({ path: full, reason: 'not_a_git_worktree' });
      continue;
    }

    let exactLive = null;
    let hasNestedWorktreeRelation = false;
    for (const item of liveEntries) {
      if (item.comparablePath === comparableFull) {
        exactLive = item;
      } else if (isSubpath(item.comparablePath, comparableFull) || isSubpath(comparableFull, item.comparablePath)) {
        hasNestedWorktreeRelation = true;
      }
    }

    const gitEntryStat = statGitEntry(full);
    const hasGit = Boolean(gitEntryStat);

    if (exactLive || hasNestedWorktreeRelation || hasGit) {
      if (hasNestedWorktreeRelation || !hasGit || !exactLive || gitEntryStat.isSymbolicLink()) {
        keptCandidates.push({ path: full, reason: 'unverifiable' });
        continue;
      }
      const status = inspectWorktreeClean(full, gitFn);
      if (!status.clean) {
        keptCandidates.push({ path: full, reason: status.reason });
        continue;
      }
      if (exactLive.locked) {
        keptCandidates.push({ path: full, reason: 'locked' });
        continue;
      }

      const bytes = dirSizeBytes(full);
      if (!dryRun) {
        const rmRes = gitFn(repoRoot, ['worktree', 'remove', full]);
        if (!rmRes || rmRes.status !== 0 || fs.existsSync(full)) {
          const recheck = inspectWorktreeClean(full, gitFn);
          keptCandidates.push({ path: full, reason: recheck.reason || 'unverifiable' });
          continue;
        }
      }
      reclaimedBytes += bytes;
      removed.push({ id: 'orphan-candidate', branch: null, path: full, bytes, merged_into_prod: false });
      continue;
    }

    const dirCheck = inspectNonGitDir(full);
    if (dirCheck.status === 'empty') {
      if (!dryRun) {
        try {
          fs.rmdirSync(full);
        } catch {
          keptCandidates.push({ path: full, reason: 'unverifiable' });
          continue;
        }
        if (fs.existsSync(full)) {
          keptCandidates.push({ path: full, reason: 'unverifiable' });
          continue;
        }
      }
      removed.push({ id: 'orphan-candidate', branch: null, path: full, bytes: 0, merged_into_prod: false });
      continue;
    }

    if (dirCheck.status === 'contains_git' || dirCheck.status === 'unverifiable') {
      keptCandidates.push({ path: full, reason: 'unverifiable' });
      continue;
    }

    keptCandidates.push({ path: full, reason: 'not_a_git_worktree' });
  }

  return { removed, keptCandidates, reclaimedBytes };
}

function buildCandidateNotice(keptCandidates) {
  if (!keptCandidates.length) return undefined;
  const reasons = new Set(keptCandidates.map(item => item.reason));
  const labels = {
    locked: '已锁定的候选目录',
    symlink: '符号链接候选条目',
    not_a_git_worktree: '非空非 Git 候选目录（仅空目录自动清理）',
    unverifiable: '无法验证状态或嵌套的候选目录'
  };
  const orderedOthers = ['locked', 'symlink', 'not_a_git_worktree', 'unverifiable']
    .filter(key => reasons.has(key))
    .map(key => labels[key]);
  for (const reason of reasons) {
    if (reason !== 'dirty_worktree' && !labels[reason]) {
      orderedOthers.push(`其他跳过候选目录(${reason})`);
    }
  }
  if (reasons.has('dirty_worktree')) {
    return orderedOthers.length
      ? `已跳过有未提交改动的候选目录，请手动处理（另含${orderedOthers.join('、')}）`
      : '已跳过有未提交改动的候选目录，请手动处理';
  }
  return `已跳过${orderedOthers.join('、')}，请手动处理`;
}

function pruneUnlocked(repoRoot, p, options = {}) {
  const reg = loadRegistry(p);
  const removed = [];
  const kept = [];
  let reclaimedBytes = 0;
  const gitFn = typeof options.runGit === 'function' ? options.runGit : runGit;
  const mergedOnly = options.mergedOnly === true;
  const cleanOnly = options.cleanOnly === true;
  const requireCommits = options.requireCommits === true;
  const dryRun = options.dryRun === true;
  const prodHead = getBranchHead(repoRoot, 'prod', gitFn);
  const excludeSet = new Set((options.excludePaths || []).filter(Boolean).map(normalizeComparablePath));

  // Snapshot ALL registry paths before any deletions so candidate sweep never overlaps
  // with registry entries (whether kept or removed in this round).
  const registryPathSet = new Set();
  for (const entry of reg.worktrees) {
    if (entry?.path) registryPathSet.add(normalizeComparablePath(entry.path));
  }

  const registryLiveRes = cleanOnly && dryRun ? listGitWorktrees(repoRoot, gitFn) : null;
  const registryLiveByPath = registryLiveRes && registryLiveRes.ok
    ? new Map(registryLiveRes.items.map(item => [normalizeComparablePath(item.path), item]))
    : null;

  for (const entry of reg.worktrees) {
    const exists = fs.existsSync(entry.path);
    const mergedProd = isMergedInto(repoRoot, entry.branch, 'prod', gitFn);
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
        const branchHead = getBranchHead(repoRoot, entry.branch, gitFn);
        if (entry.base_commit && branchHead && branchHead === entry.base_commit) {
          kept.push({ ...entry, reason: 'no_unique_commits' });
          continue;
        }
        if (!entry.base_commit && branchHead && prodHead && branchHead === prodHead) {
          kept.push({ ...entry, reason: 'no_unique_commits' });
          continue;
        }
      }
      if (cleanOnly) {
        const cleanStatus = inspectWorktreeClean(entry.path, gitFn);
        if (!cleanStatus.clean) {
          kept.push({ ...entry, reason: cleanStatus.reason });
          continue;
        }
        if (!isInsideDir(p.worktreesRoot, entry.path)) {
          kept.push({ ...entry, reason: 'remove_failed' });
          continue;
        }
        if (dryRun) {
          const matchedLive = registryLiveByPath ? registryLiveByPath.get(realEntryPath) : null;
          if (!registryLiveRes.ok || !matchedLive || matchedLive.locked) {
            kept.push({ ...entry, reason: 'remove_failed' });
            continue;
          }
        }
      }
    }

    const bytes = exists ? dirSizeBytes(entry.path) : 0;
    if (!dryRun && exists) {
      if (cleanOnly) {
        const rmRes = gitFn(repoRoot, ['worktree', 'remove', entry.path]);
        if (!rmRes || rmRes.status !== 0 || fs.existsSync(entry.path)) {
          kept.push({ ...entry, reason: 'remove_failed' });
          continue;
        }
      } else if (isInsideDir(p.worktreesRoot, entry.path)) {
        unlinkInternalSymlinks(entry.path);
        gitFn(repoRoot, ['worktree', 'remove', '--force', entry.path]);
        if (fs.existsSync(entry.path)) fs.rmSync(entry.path, { recursive: true, force: true });
      }
    }
    reclaimedBytes += bytes;
    removed.push({ id: entry.id, branch: entry.branch, path: entry.path, bytes, merged_into_prod: mergedProd });
  }

  const candidateSweep = sweepCandidateDirs(repoRoot, p, {
    dryRun,
    excludeSet,
    registryPathSet,
    runGit: gitFn
  });
  removed.push(...candidateSweep.removed);
  reclaimedBytes += candidateSweep.reclaimedBytes;
  const keptCandidates = candidateSweep.keptCandidates;

  if (!dryRun) {
    gitFn(repoRoot, ['worktree', 'prune']);
    reg.worktrees = kept.map(({ reason, ...rest }) => rest);
    saveRegistry(p, reg);
  }

  const unmanagedWorktrees = listUnmanagedWorktrees(repoRoot, p, dryRun ? reg.worktrees : kept, gitFn);
  const notice = buildCandidateNotice(keptCandidates);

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
  sweepCandidateDirs,
  requireGitRepo
};
