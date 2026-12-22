const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const io = require('./workflow-io.cjs');
const storage = require('./workflow-storage.cjs');

const PROTECTED_BRANCHES = new Set(['main', 'master', 'prod', 'test']);
const DEFAULT_CANDIDATE_MIN_AGE_MS = 10 * 60 * 1000;
const DEFAULT_NESTED_SCAN_MAX_DEPTH = 12;
const DEFAULT_NESTED_SCAN_MAX_ENTRIES = 200000;
const SKIP_GIT_PRUNE_REASONS = new Set([
  'unverifiable',
  'locked',
  'has_nested_git',
  'has_nested_worktree',
  'has_submodule_modules',
  'scan_incomplete',
  'unreadable',
  'locked_or_unverifiable_offline',
  'remove_failed',
  'recent',
  'symlink'
]);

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
  const res = gitFn(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  if (!res || res.status !== 0) return { ok: false, items: [] };
  const stdout = String(res.stdout || '');
  if (stdout.length > 0 && !stdout.includes('\0')) return { ok: false, items: [] };
  const items = [];
  let current = null;
  for (const record of stdout.split('\0')) {
    if (record === '') {
      if (current) items.push(current);
      current = null;
      continue;
    }
    const sepIdx = record.indexOf(' ');
    const key = sepIdx === -1 ? record : record.slice(0, sepIdx);
    const val = sepIdx === -1 ? '' : record.slice(sepIdx + 1);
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

function resolveBaseCommit(repoRoot, branch, base, existedBefore, gitFn = runGit) {
  if (!existedBefore) {
    const res = gitFn(repoRoot, ['rev-parse', base]);
    return res.status === 0 ? res.stdout.trim() : null;
  }
  if (branchExists(repoRoot, base, gitFn)) {
    const mb = gitFn(repoRoot, ['merge-base', `refs/heads/${branch}`, `refs/heads/${base}`]);
    if (mb.status === 0 && mb.stdout.trim()) return mb.stdout.trim();
  }
  return getBranchHead(repoRoot, branch, gitFn);
}

function statGitEntry(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    if (error && error.code === 'ENOENT') return { stat: null, unreadable: false };
    return { stat: null, unreadable: true };
  }
  const matches = entries.filter(name => name.toLowerCase() === '.git');
  if (!matches.length) return { stat: null, unreadable: false };
  matches.sort((a, b) => (a === '.git' ? -1 : b === '.git' ? 1 : a.localeCompare(b)));
  let firstStat = null;
  for (const name of matches) {
    try {
      const stat = fs.lstatSync(path.join(dir, name));
      if (stat.isSymbolicLink()) return { stat, unreadable: false };
      if (!firstStat) firstStat = stat;
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      return { stat: null, unreadable: true };
    }
  }
  return { stat: firstStat, unreadable: false };
}

function pathExistsOnDisk(targetPath) {
  if (!targetPath) return true;
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    return true;
  }
}

function resolvePositiveIntLimit(rawValue, envName, fallback) {
  const input = rawValue !== undefined ? rawValue : (envName ? process.env[envName] : undefined);
  if (input === undefined || input === null) return fallback;
  if (typeof input === 'number') {
    return Number.isSafeInteger(input) && input >= 1 ? input : fallback;
  }
  const trimmed = String(input).trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

function resolveCandidateMinAgeMs(rawValue) {
  const input = rawValue !== undefined ? rawValue : process.env.OWK_CANDIDATE_MIN_AGE_MS;
  if (input === undefined || input === null) return DEFAULT_CANDIDATE_MIN_AGE_MS;
  if (typeof input === 'number') {
    return Number.isFinite(input) && input >= 0 ? input : DEFAULT_CANDIDATE_MIN_AGE_MS;
  }
  const trimmed = String(input).trim();
  if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) return DEFAULT_CANDIDATE_MIN_AGE_MS;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CANDIDATE_MIN_AGE_MS;
}

function inspectWorktreeClean(wtPath, gitFn = runGit) {
  const res = gitFn(wtPath, ['-c', 'status.showUntrackedFiles=normal', 'status', '--porcelain', '--untracked-files=normal']);
  if (!res || res.status !== 0) return { clean: false, reason: 'unverifiable' };
  return String(res.stdout || '').trim().length === 0
    ? { clean: true, reason: null }
    : { clean: false, reason: 'dirty_worktree' };
}

function inspectWorktreeSubmoduleModules(wtPath, gitFn = runGit) {
  const res = gitFn(wtPath, ['rev-parse', '--git-dir']);
  if (!res || res.status !== 0) return { status: 'unverifiable' };
  const rawGitDir = String(res.stdout || '').replace(/\r?\n$/, '');
  if (!rawGitDir) return { status: 'unverifiable' };
  const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(wtPath, rawGitDir);
  const modulesDir = path.join(gitDir, 'modules');
  try {
    const stat = fs.lstatSync(modulesDir);
    if (stat.isDirectory() || stat.isSymbolicLink()) {
      return { status: 'has_submodule_modules' };
    }
    return { status: 'ok' };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { status: 'ok' };
    return { status: 'unreadable' };
  }
}

function verifyWorktreeHeadMerged(repoRoot, wtPath, target, gitFn = runGit) {
  const headGitEntry = statGitEntry(wtPath);
  if (headGitEntry.unreadable) return { ok: false, reason: 'unreadable' };
  if (!headGitEntry.stat || headGitEntry.stat.isSymbolicLink()) return { ok: false, reason: 'unverifiable' };
  const topRes = gitFn(wtPath, ['rev-parse', '--show-toplevel']);
  const topPath = topRes && topRes.status === 0 ? String(topRes.stdout || '').trim() : '';
  if (!topPath || normalizeComparablePath(topPath) !== normalizeComparablePath(wtPath)) {
    return { ok: false, reason: 'unverifiable' };
  }
  const headRes = gitFn(wtPath, ['rev-parse', 'HEAD']);
  const actualHead = headRes && headRes.status === 0 ? String(headRes.stdout || '').trim() : '';
  if (!actualHead) return { ok: false, reason: 'unverifiable' };
  const headMerged = isCommitMergedInto(repoRoot, actualHead, target, gitFn);
  if (!headMerged.ok) return { ok: false, reason: 'unverifiable' };
  if (!headMerged.merged) return { ok: false, reason: 'head_not_merged' };
  return { ok: true, reason: null };
}

function removeCleanWorktreeSafely(repoRoot, wtPath, gitFn = runGit, options = {}) {
  const preRemove = inspectWorktreeClean(wtPath, gitFn);
  if (!preRemove.clean) {
    return { removed: false, reason: preRemove.reason };
  }
  if (options.mergedTarget) {
    const headCheck = verifyWorktreeHeadMerged(repoRoot, wtPath, options.mergedTarget, gitFn);
    if (!headCheck.ok) {
      return { removed: false, reason: headCheck.reason };
    }
  }
  const rmRes = gitFn(repoRoot, ['-c', 'status.showUntrackedFiles=normal', 'worktree', 'remove', wtPath]);
  if (!rmRes || rmRes.status !== 0 || fs.existsSync(wtPath)) {
    const postCheck = inspectWorktreeClean(wtPath, gitFn);
    return { removed: false, reason: postCheck.clean ? null : postCheck.reason };
  }
  return { removed: true, reason: null };
}

function isWorktreeClean(wtPath, gitFn = runGit) {
  return inspectWorktreeClean(wtPath, gitFn).clean;
}

function normalizeComparablePath(targetPath) {
  return io.comparablePath(targetPath);
}

// Normalize a path without following a symlink at its final component so valid/dangling
// symlinks and offline missing entries still match by location rather than target.
function normalizeEntryPath(targetPath) {
  const resolved = io.normalizeSystemRootPath(path.resolve(targetPath));
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  if (parent === resolved) {
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
  const normalizedParent = normalizeComparablePath(parent);
  return path.join(normalizedParent, process.platform === 'win32' ? base.toLowerCase() : base);
}

function isSubpath(parentComparable, childComparable) {
  const rel = path.relative(parentComparable, childComparable);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isInsideDir(parentDir, childPath) {
  return isSubpath(normalizeComparablePath(parentDir), normalizeComparablePath(childPath));
}

function inspectNonGitDir(dir, options = {}) {
  const maxDepth = resolvePositiveIntLimit(options.maxDepth, 'OWK_NESTED_SCAN_MAX_DEPTH', DEFAULT_NESTED_SCAN_MAX_DEPTH);
  const maxEntries = resolvePositiveIntLimit(options.maxEntries, 'OWK_NESTED_SCAN_MAX_ENTRIES', DEFAULT_NESTED_SCAN_MAX_ENTRIES);
  const ignoreRootGit = options.ignoreRootGit === true;
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return { status: 'unreadable' };
  }
  if (rootEntries.length === 0) return { status: 'empty' };

  const queue = [{ dir, entries: rootEntries, depth: 1 }];
  let head = 0;
  let scanned = 0;
  let hitLimit = false;
  while (head < queue.length) {
    const current = queue[head++];
    let entries = current.entries;
    if (!entries) {
      if (scanned >= maxEntries) {
        return { status: 'scan_incomplete' };
      }
      try {
        entries = fs.readdirSync(current.dir, { withFileTypes: true });
      } catch {
        return { status: 'unreadable' };
      }
    }
    for (const entry of entries) {
      if (entry.name.toLowerCase() === '.git') {
        if (ignoreRootGit && current.depth === 1 && entry.name === '.git') continue;
        return { status: 'contains_git' };
      }
      if (scanned >= maxEntries) {
        return { status: 'scan_incomplete' };
      }
      scanned += 1;
      if (!entry.isSymbolicLink() && entry.isDirectory()) {
        if (current.depth < maxDepth) {
          queue.push({ dir: path.join(current.dir, entry.name), entries: null, depth: current.depth + 1 });
        } else {
          hitLimit = true;
        }
      }
    }
  }
  if (hitLimit) return { status: 'scan_incomplete' };
  return { status: 'non_empty' };
}

function listUnmanagedWorktrees(repoRoot, p, managedEntries, gitFn = runGit) {
  const live = parseGitWorktrees(repoRoot, gitFn);
  const managedPaths = new Set(managedEntries.map(entry => normalizeEntryPath(entry.path)));
  const realRepoRoot = normalizeComparablePath(repoRoot);
  const results = [];
  for (const item of live) {
    const itemEntryPath = normalizeEntryPath(item.path);
    const itemPath = normalizeComparablePath(item.path);
    if (itemPath === realRepoRoot) continue;
    if (managedPaths.has(itemEntryPath) || isInsideDir(p.worktreesRoot, itemPath)) continue;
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
  return gitFn(repoRoot, ['merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/heads/${target}`]).status === 0;
}

function hasNestedRegisteredWorktree(entryPath, liveItems) {
  const entryKey = normalizeEntryPath(entryPath);
  const entryComparable = normalizeComparablePath(entryPath);
  return liveItems.some(item => {
    const itemEntry = normalizeEntryPath(item.path);
    const itemComparable = normalizeComparablePath(item.path);
    return isSubpath(entryKey, itemEntry)
      || isSubpath(entryComparable, itemEntry)
      || isSubpath(entryKey, itemComparable)
      || isSubpath(entryComparable, itemComparable);
  });
}

function runProtectedGitPrune(repoRoot, gitFn = runGit, options = {}) {
  const dryRun = options.dryRun === true;
  const prePruneLiveRes = listGitWorktrees(repoRoot, gitFn);
  const excludedPaths = options.dryRemovedPaths || null;
  const hasPrunableExistingWorktree = prePruneLiveRes.ok
    && prePruneLiveRes.items.some(item => {
      if (!item.prunable) return false;
      if (excludedPaths && excludedPaths.has(normalizeEntryPath(item.path))) return false;
      return pathExistsOnDisk(item.path);
    });

  let wouldSkipReason = null;
  if (options.candidateScanError) wouldSkipReason = 'candidate_scan_error';
  else if (options.listFailed || !prePruneLiveRes.ok) wouldSkipReason = 'list_failed';
  else if (hasPrunableExistingWorktree) wouldSkipReason = 'prunable_on_disk';
  else if (options.protectedEntry) wouldSkipReason = 'protected_entry';

  const wouldSkip = Boolean(wouldSkipReason);
  if (dryRun) {
    return {
      skipped: true,
      reason: 'dry_run',
      wouldSkip,
      wouldSkipReason,
      hasPrunableExistingWorktree,
      error: null
    };
  }
  if (wouldSkip) {
    return {
      skipped: true,
      reason: wouldSkipReason,
      wouldSkip: true,
      wouldSkipReason,
      hasPrunableExistingWorktree,
      error: null
    };
  }

  const pruneRes = gitFn(repoRoot, ['worktree', 'prune']);
  if (!pruneRes || pruneRes.status !== 0) {
    const rawDetail = (pruneRes?.stderr || pruneRes?.stdout || pruneRes?.error?.message || `exit_code=${pruneRes?.status ?? 'unknown'}`).trim();
    return {
      skipped: false,
      reason: 'executed_error',
      wouldSkip: false,
      wouldSkipReason: null,
      hasPrunableExistingWorktree: false,
      error: io.redact(rawDetail || 'git worktree prune failed')
    };
  }
  return {
    skipped: false,
    reason: 'executed',
    wouldSkip: false,
    wouldSkipReason: null,
    hasPrunableExistingWorktree: false,
    error: null
  };
}

function isCommitMergedInto(repoRoot, commit, target, gitFn = runGit) {
  if (!commit || !target) return { ok: false, merged: false };
  const targetRef = target.startsWith('refs/') ? target : `refs/heads/${target}`;
  const targetExists = gitFn(repoRoot, ['show-ref', '--verify', '--quiet', targetRef]).status === 0;
  if (!targetExists) return { ok: false, merged: false };
  const res = gitFn(repoRoot, ['merge-base', '--is-ancestor', commit, targetRef]);
  if (!res) return { ok: false, merged: false };
  if (res.status === 0) return { ok: true, merged: true };
  if (res.status === 1) return { ok: true, merged: false };
  return { ok: false, merged: false };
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
  let rootStat;
  try { rootStat = fs.lstatSync(dir); } catch { return; }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return;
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
  const gitFn = typeof options.runGit === 'function' ? options.runGit : runGit;
  const branch = options.branch;
  if (!branch) throw new Error('create 需要 --branch <分支名>');
  if (PROTECTED_BRANCHES.has(branch)) throw new Error(`禁止直接为受保护分支创建开发 worktree: ${branch}`);
  const slug = sanitizeSlug(branch);
  const base = options.base || (branchExists(repoRoot, 'prod', gitFn) ? 'prod' : 'HEAD');

  return io.locked(p.v3Root, async () => {
    const reg = loadRegistry(p);
    const liveRes = listGitWorktrees(repoRoot, gitFn);
    if (!liveRes.ok) {
      throw new Error('无法读取 Git worktree 列表（请升级至支持 git worktree list --porcelain -z 的 Git 版本）');
    }
    const existingLive = liveRes.items.find(item => item.branch === branch);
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

    const existedBefore = branchExists(repoRoot, branch, gitFn);
    const baseCommit = resolveBaseCommit(repoRoot, branch, base, existedBefore, gitFn);
    const gitArgs = existedBefore
      ? ['worktree', 'add', wtPath, branch]
      : ['worktree', 'add', '-b', branch, wtPath, base];
    const added = gitFn(repoRoot, gitArgs);
    if (added.status !== 0) {
      throw new Error(`创建 worktree 失败: ${(added.stderr || added.stdout).trim()}`);
    }

    const headRes = gitFn(wtPath, ['rev-parse', 'HEAD']);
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

function list(root, options = {}) {
  const repoRoot = requireGitRepo(root);
  const p = storage.resolve(repoRoot);
  const gitFn = typeof options.runGit === 'function' ? options.runGit : runGit;
  const reg = loadRegistry(p);
  const liveRes = listGitWorktrees(repoRoot, gitFn);
  if (!liveRes.ok) {
    throw new Error('无法读取 Git worktree 列表（请升级至支持 git worktree list --porcelain -z 的 Git 版本）');
  }
  const live = liveRes.items;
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
      clean: exists ? isWorktreeClean(entry.path, gitFn) : null,
      merged_into_prod: isMergedInto(repoRoot, entry.branch, 'prod', gitFn),
      merged_into_test: isMergedInto(repoRoot, entry.branch, 'test', gitFn),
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
    unmanaged_worktrees: listUnmanagedWorktrees(repoRoot, p, reg.worktrees, gitFn),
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
      runProtectedGitPrune(repoRoot, runGit);
    }
  }
}

// Conservative orphan _candidate-* sweeper:
// - Reports worktreesRoot readdir failures via scanError instead of silently swallowing them.
// - Excludes all registry entry paths (including valid/dangling symlinks) BEFORE inspecting.
// - Never throws on top-level symlinks (records reason 'symlink') or unreadable entries ('unreadable').
// - Heuristic guard: skips fresh directories newer than OWK_CANDIDATE_MIN_AGE_MS (default 10 min) with reason 'recent'.
// - Never deletes anything if `git worktree list --porcelain -z` fails (records 'unverifiable').
// - Any git-worktree-related candidate (exact match, nested inside/containing a registered
//   worktree, or has a .git entry) only removes clean, unlocked, nested-git-free, submodule-free
//   exact-match worktrees via plain `git worktree remove` after re-checking clean status (never forced, never recursively unlinked).
// - Non-git orphan directories are removed via `fs.rmdirSync` ONLY when empty; non-empty
//   directories are always preserved for manual inspection.
function sweepCandidateDirs(repoRoot, p, options = {}) {
  const dryRun = options.dryRun === true;
  const gitFn = typeof options.runGit === 'function' ? options.runGit : runGit;
  const minAgeMs = resolveCandidateMinAgeMs(options.candidateMinAgeMs);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const scanLimits = {
    maxDepth: options.nestedScanMaxDepth,
    maxEntries: options.nestedScanMaxEntries
  };
  const excludeSet = options.excludeSet instanceof Set
    ? options.excludeSet
    : new Set((options.excludePaths || []).filter(Boolean).flatMap(item => [normalizeEntryPath(item), normalizeComparablePath(item)]));
  const registryPathSet = options.registryPathSet instanceof Set
    ? options.registryPathSet
    : new Set((options.registryPaths || []).filter(Boolean).map(normalizeEntryPath));

  const removed = [];
  const keptCandidates = [];
  let reclaimedBytes = 0;

  let rootEntries;
  try {
    rootEntries = fs.readdirSync(p.worktreesRoot);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { removed, keptCandidates, reclaimedBytes, scanError: null };
    }
    return {
      removed,
      keptCandidates,
      reclaimedBytes,
      scanError: io.redact(error?.message || String(error))
    };
  }

  const candidateNames = rootEntries.filter(name => name.startsWith('_candidate-'));
  if (!candidateNames.length) {
    return { removed, keptCandidates, reclaimedBytes, scanError: null };
  }

  const liveRes = listGitWorktrees(repoRoot, gitFn);
  const liveEntries = liveRes.ok
    ? liveRes.items.map(item => ({ ...item, comparablePath: normalizeEntryPath(item.path) }))
    : [];
  const resolvedWorktreesRoot = path.resolve(p.worktreesRoot);

  for (const name of candidateNames) {
    const full = path.join(resolvedWorktreesRoot, name);
    const rel = path.relative(resolvedWorktreesRoot, full);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      continue;
    }

    const entryKey = normalizeEntryPath(full);
    if (excludeSet.has(entryKey) || registryPathSet.has(entryKey)) {
      continue;
    }

    let stat;
    try {
      stat = fs.lstatSync(full);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      keptCandidates.push({ path: full, reason: 'unreadable' });
      continue;
    }

    if (stat.isSymbolicLink()) {
      keptCandidates.push({ path: full, reason: 'symlink' });
      continue;
    }

    const comparableFull = normalizeComparablePath(full);
    if (excludeSet.has(comparableFull)) {
      continue;
    }

    try {
      if (!liveRes.ok) {
        keptCandidates.push({ path: full, reason: 'unverifiable' });
        continue;
      }

      if (!stat.isDirectory()) {
        keptCandidates.push({ path: full, reason: 'not_a_git_worktree' });
        continue;
      }

      if (minAgeMs > 0) {
        const latestMs = Math.max(stat.mtimeMs, stat.ctimeMs);
        if (Number.isFinite(latestMs) && (nowMs - latestMs) < minAgeMs) {
          keptCandidates.push({ path: full, reason: 'recent' });
          continue;
        }
      }

      let exactLive = null;
      let hasNestedWorktreeRelation = false;
      for (const item of liveEntries) {
        if (item.comparablePath === entryKey || item.comparablePath === comparableFull) {
          exactLive = item;
        } else if (isSubpath(item.comparablePath, comparableFull) || isSubpath(comparableFull, item.comparablePath)) {
          hasNestedWorktreeRelation = true;
        }
      }

      const gitEntry = statGitEntry(full);
      if (gitEntry.unreadable) {
        keptCandidates.push({ path: full, reason: 'unreadable' });
        continue;
      }
      const gitEntryStat = gitEntry.stat;
      const hasGit = Boolean(gitEntryStat);

      if (exactLive || hasNestedWorktreeRelation || hasGit) {
        if (hasNestedWorktreeRelation || !hasGit || !exactLive || gitEntryStat.isSymbolicLink()) {
          keptCandidates.push({ path: full, reason: 'unverifiable' });
          continue;
        }
        if (exactLive.locked) {
          keptCandidates.push({ path: full, reason: 'locked' });
          continue;
        }
        const nestedCheck = inspectNonGitDir(full, { ...scanLimits, ignoreRootGit: true });
        if (nestedCheck.status === 'contains_git') {
          keptCandidates.push({ path: full, reason: 'has_nested_git' });
          continue;
        }
        if (nestedCheck.status === 'unreadable') {
          keptCandidates.push({ path: full, reason: 'unreadable' });
          continue;
        }
        const submodCheck = inspectWorktreeSubmoduleModules(full, gitFn);
        if (submodCheck.status === 'has_submodule_modules') {
          keptCandidates.push({ path: full, reason: 'has_submodule_modules' });
          continue;
        }
        if (submodCheck.status === 'unreadable') {
          keptCandidates.push({ path: full, reason: 'unreadable' });
          continue;
        }
        if (submodCheck.status === 'unverifiable') {
          keptCandidates.push({ path: full, reason: 'unverifiable' });
          continue;
        }
        if (nestedCheck.status === 'scan_incomplete') {
          keptCandidates.push({ path: full, reason: 'scan_incomplete' });
          continue;
        }

        const bytes = dirSizeBytes(full);
        const status = inspectWorktreeClean(full, gitFn);
        if (!status.clean) {
          keptCandidates.push({ path: full, reason: status.reason });
          continue;
        }

        if (!dryRun) {
          const rmResult = removeCleanWorktreeSafely(repoRoot, full, gitFn);
          if (!rmResult.removed) {
            keptCandidates.push({ path: full, reason: rmResult.reason || 'unverifiable' });
            continue;
          }
        }
        reclaimedBytes += bytes;
        removed.push({ id: 'orphan-candidate', branch: null, path: full, bytes, merged_into_prod: false });
        continue;
      }

      const dirCheck = inspectNonGitDir(full, scanLimits);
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

      if (dirCheck.status === 'unreadable') {
        keptCandidates.push({ path: full, reason: 'unreadable' });
        continue;
      }

      if (dirCheck.status === 'contains_git') {
        keptCandidates.push({ path: full, reason: 'unverifiable' });
        continue;
      }

      if (dirCheck.status === 'scan_incomplete') {
        keptCandidates.push({ path: full, reason: 'scan_incomplete' });
        continue;
      }

      keptCandidates.push({ path: full, reason: 'not_a_git_worktree' });
    } catch {
      keptCandidates.push({ path: full, reason: 'unreadable' });
    }
  }

  return { removed, keptCandidates, reclaimedBytes, scanError: null };
}

function buildPruneNotice({
  kept = [],
  keptCandidates = [],
  candidateScanError = null,
  dryRun = false,
  gitPruneSkipped = false,
  wouldSkipGitPrune = false,
  hasPrunableExistingWorktree = false,
  gitPruneError = null
} = {}) {
  const candReasons = new Set(keptCandidates.map(item => item.reason));
  const managedReasons = new Set(kept.map(item => item.reason));
  const hasOriginProdHint = kept.some(item => item.merged_into_origin_prod === true);
  const candLabels = {
    locked: '已锁定的候选目录',
    symlink: '符号链接候选条目',
    recent: '近期活跃候选目录（未满最小清理时长）',
    has_nested_git: '含嵌套 .git/子模块的候选目录',
    has_submodule_modules: '含子模块元数据（modules/）的候选目录',
    scan_incomplete: '嵌套扫描超限（扫描不完整）的候选目录',
    unreadable: '无法读取或扫描出错的候选目录',
    not_a_git_worktree: '非空非 Git 候选目录（仅空目录自动清理）',
    unverifiable: '无法验证状态或嵌套的候选目录'
  };
  const managedLabels = {
    symlink: '符号链接托管条目',
    locked_or_unverifiable_offline: '已锁定或离线无法验证的托管条目',
    head_not_merged: '实际 HEAD 尚未合入 prod 的托管条目',
    locked: '已锁定的托管条目',
    has_nested_git: '含嵌套 .git/子模块的托管条目',
    has_nested_worktree: '含嵌套已登记子 worktree 的托管条目',
    has_submodule_modules: '含子模块元数据（modules/）的托管条目',
    scan_incomplete: '嵌套扫描超限（扫描不完整）的托管条目',
    unreadable: '无法读取的托管条目',
    unverifiable: '无法验证状态的托管条目',
    remove_failed: '移除失败的托管条目'
  };

  const orderedOthers = [
    ...Object.keys(candLabels).filter(key => candReasons.has(key)).map(key => candLabels[key]),
    ...Object.keys(managedLabels).filter(key => managedReasons.has(key)).map(key => managedLabels[key])
  ];
  for (const reason of candReasons) {
    if (reason !== 'dirty_worktree' && !candLabels[reason]) {
      orderedOthers.push(`其他跳过候选目录(${reason})`);
    }
  }

  const parts = [];
  if (candReasons.has('dirty_worktree')) {
    parts.push(
      orderedOthers.length
        ? `已跳过有未提交改动的候选目录，请手动处理（另含${orderedOthers.join('、')}）`
        : '已跳过有未提交改动的候选目录，请手动处理'
    );
  } else if (orderedOthers.length) {
    parts.push(`已跳过${orderedOthers.join('、')}，请手动处理`);
  }

  if (hasOriginProdHint) {
    parts.push('部分分支已合入 origin/prod 但本地 prod 尚未快进（可先 git merge --ff-only origin/prod）');
  }
  if (candidateScanError) {
    parts.push('候选目录根目录扫描失败（扫描不完整，详见 candidate_scan_error）');
  }
  if (gitPruneSkipped && (!dryRun || wouldSkipGitPrune)) {
    parts.push(
      hasPrunableExistingWorktree
        ? '已跳过全仓 git worktree prune（检测到标记 prunable 但目录仍在磁盘的登记，已保留 Git 登记与暂存区）'
        : '已跳过全仓 git worktree prune 以保留受保护/不可验证条目的 Git 登记与暂存区'
    );
  }
  if (gitPruneError) {
    parts.push('全仓 git worktree prune 执行失败（详见 git_prune_error）');
  }

  return parts.length ? parts.join('；') : undefined;
}

function pruneUnlocked(repoRoot, p, options = {}) {
  const reg = loadRegistry(p);
  const removed = [];
  const offlineRemovedItems = new Set();
  const kept = [];
  let reclaimedBytes = 0;
  const gitFn = typeof options.runGit === 'function' ? options.runGit : runGit;
  const mergedOnly = options.mergedOnly === true;
  const cleanOnly = options.cleanOnly === true;
  const requireCommits = options.requireCommits === true;
  const dryRun = options.dryRun === true;
  const prodHead = getBranchHead(repoRoot, 'prod', gitFn);
  const excludeSet = new Set(
    (options.excludePaths || []).filter(Boolean).flatMap(item => [normalizeEntryPath(item), normalizeComparablePath(item)])
  );

  // Snapshot ALL registry paths (without following leaf symlinks) before any deletions so
  // candidate sweep never overlaps with registry entries (kept, removed, valid or dangling symlink).
  const registryPathSet = new Set();
  for (const entry of reg.worktrees) {
    if (entry?.path) registryPathSet.add(normalizeEntryPath(entry.path));
  }

  const registryLiveRes = reg.worktrees.length > 0 ? listGitWorktrees(repoRoot, gitFn) : null;
  const registryLiveByPath = registryLiveRes && registryLiveRes.ok
    ? new Map(registryLiveRes.items.map(item => [normalizeEntryPath(item.path), item]))
    : null;

  for (const entry of reg.worktrees) {
    const entryKey = normalizeEntryPath(entry.path);
    const mergedProd = isMergedInto(repoRoot, entry.branch, 'prod', gitFn);

    let entryStat = null;
    let exists = false;
    try {
      entryStat = fs.lstatSync(entry.path);
      exists = true;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        kept.push({ ...entry, reason: 'unreadable' });
        continue;
      }
    }

    if (exists && entryStat.isSymbolicLink()) {
      kept.push({ ...entry, reason: 'symlink' });
      continue;
    }

    if (!exists) {
      const matchedLive = registryLiveByPath ? registryLiveByPath.get(entryKey) : null;
      if (!registryLiveRes || !registryLiveRes.ok || (matchedLive && matchedLive.locked)) {
        kept.push({ ...entry, reason: 'locked_or_unverifiable_offline' });
        continue;
      }
      const offlineItem = { id: entry.id, branch: entry.branch, path: entry.path, bytes: 0, merged_into_prod: mergedProd };
      offlineRemovedItems.add(offlineItem);
      removed.push(offlineItem);
      continue;
    }

    const realEntryPath = normalizeComparablePath(entry.path);
    if (excludeSet.has(entryKey) || excludeSet.has(realEntryPath)) {
      kept.push({ ...entry, reason: 'active_exec_root' });
      continue;
    }
    if (mergedOnly && !mergedProd) {
      const originProdMerged = entry.branch && branchExists(repoRoot, entry.branch, gitFn)
        ? isCommitMergedInto(repoRoot, `refs/heads/${entry.branch}`, 'refs/remotes/origin/prod', gitFn)
        : { ok: false, merged: false };
      kept.push({
        ...entry,
        reason: 'unmerged_into_prod',
        ...(originProdMerged.ok && originProdMerged.merged ? { merged_into_origin_prod: true } : {})
      });
      continue;
    }
    if (mergedOnly) {
      const headCheck = verifyWorktreeHeadMerged(repoRoot, entry.path, 'prod', gitFn);
      if (!headCheck.ok) {
        kept.push({ ...entry, reason: headCheck.reason });
        continue;
      }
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
    if (!registryLiveRes || !registryLiveRes.ok) {
      kept.push({ ...entry, reason: 'unverifiable' });
      continue;
    }
    if (hasNestedRegisteredWorktree(entry.path, registryLiveRes.items)) {
      kept.push({ ...entry, reason: 'has_nested_worktree' });
      continue;
    }

    let bytes;
    if (cleanOnly) {
      const gitEntry = statGitEntry(entry.path);
      if (gitEntry.unreadable) {
        kept.push({ ...entry, reason: 'unreadable' });
        continue;
      }
      if (!gitEntry.stat || gitEntry.stat.isSymbolicLink()) {
        kept.push({ ...entry, reason: 'unverifiable' });
        continue;
      }
      if (!isInsideDir(p.worktreesRoot, entry.path)) {
        kept.push({ ...entry, reason: 'remove_failed' });
        continue;
      }
      const matchedLive = registryLiveByPath.get(entryKey);
      if (!matchedLive) {
        kept.push({ ...entry, reason: 'unverifiable' });
        continue;
      }
      if (matchedLive.locked) {
        kept.push({ ...entry, reason: 'locked' });
        continue;
      }
      const nestedCheck = inspectNonGitDir(entry.path, {
        ignoreRootGit: true,
        maxDepth: options.nestedScanMaxDepth,
        maxEntries: options.nestedScanMaxEntries
      });
      if (nestedCheck.status === 'contains_git') {
        kept.push({ ...entry, reason: 'has_nested_git' });
        continue;
      }
      if (nestedCheck.status === 'unreadable') {
        kept.push({ ...entry, reason: 'unreadable' });
        continue;
      }
      const submodCheck = inspectWorktreeSubmoduleModules(entry.path, gitFn);
      if (submodCheck.status === 'has_submodule_modules') {
        kept.push({ ...entry, reason: 'has_submodule_modules' });
        continue;
      }
      if (submodCheck.status === 'unreadable') {
        kept.push({ ...entry, reason: 'unreadable' });
        continue;
      }
      if (submodCheck.status === 'unverifiable') {
        kept.push({ ...entry, reason: 'unverifiable' });
        continue;
      }
      if (nestedCheck.status === 'scan_incomplete') {
        kept.push({ ...entry, reason: 'scan_incomplete' });
        continue;
      }
      bytes = dirSizeBytes(entry.path);
      const cleanStatus = inspectWorktreeClean(entry.path, gitFn);
      if (!cleanStatus.clean) {
        kept.push({ ...entry, reason: cleanStatus.reason });
        continue;
      }
    } else {
      bytes = dirSizeBytes(entry.path);
    }

    if (!dryRun) {
      if (cleanOnly) {
        const rmResult = removeCleanWorktreeSafely(repoRoot, entry.path, gitFn, mergedOnly ? { mergedTarget: 'prod' } : {});
        if (!rmResult.removed) {
          kept.push({ ...entry, reason: rmResult.reason || 'remove_failed' });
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
    runGit: gitFn,
    candidateMinAgeMs: options.candidateMinAgeMs,
    nowMs: options.nowMs,
    nestedScanMaxDepth: options.nestedScanMaxDepth,
    nestedScanMaxEntries: options.nestedScanMaxEntries
  });
  removed.push(...candidateSweep.removed);
  reclaimedBytes += candidateSweep.reclaimedBytes;
  const keptCandidates = candidateSweep.keptCandidates;
  const candidateScanError = candidateSweep.scanError;

  const protectedEntry = keptCandidates.some(item => SKIP_GIT_PRUNE_REASONS.has(item.reason))
    || kept.some(item => SKIP_GIT_PRUNE_REASONS.has(item.reason));
  const dryRemovedPaths = dryRun
    ? new Set(removed.map(item => normalizeEntryPath(item.path)))
    : null;
  const pruneOutcome = runProtectedGitPrune(repoRoot, gitFn, {
    dryRun,
    dryRemovedPaths,
    candidateScanError,
    listFailed: Boolean(registryLiveRes && !registryLiveRes.ok),
    protectedEntry
  });
  const gitPruneSkipped = pruneOutcome.skipped;
  const gitPruneReason = pruneOutcome.reason;
  const wouldSkipGitPrune = pruneOutcome.wouldSkip;
  const hasPrunableExistingWorktree = pruneOutcome.hasPrunableExistingWorktree;
  const gitPruneError = pruneOutcome.error;

  if (!dryRun) {
    reg.worktrees = kept.map(({ reason, merged_into_origin_prod, ...rest }) => rest);
    try {
      saveRegistry(p, reg);
    } catch (error) {
      const detail = io.redact(error?.message || String(error));
      const wrapped = new Error(`写回 worktrees 注册表失败（部分目录可能已被清理，请核对 git worktree list 与外部状态目录）: ${detail}`);
      wrapped.code = error?.code || 'WORKTREE_REGISTRY_WRITE_FAILED';
      let unmanagedOnErr = [];
      try {
        unmanagedOnErr = listUnmanagedWorktrees(repoRoot, p, kept, gitFn);
      } catch {}
      const actualRemoved = removed.filter(item => !offlineRemovedItems.has(item));
      const actualReclaimedBytes = actualRemoved.reduce((sum, item) => sum + (item.bytes || 0), 0);
      wrapped.partialCleanup = {
        removed_count: actualRemoved.length,
        reclaimed_bytes: actualReclaimedBytes,
        removed: actualRemoved,
        kept: kept.map(item => ({
          id: item.id,
          branch: item.branch,
          path: item.path,
          reason: item.reason
        })),
        kept_candidates: keptCandidates,
        candidate_scan_error: candidateScanError,
        git_prune_skipped: gitPruneSkipped,
        git_prune_reason: gitPruneReason,
        git_prune_error: gitPruneError,
        unmanaged_worktrees: unmanagedOnErr
      };
      throw wrapped;
    }
  }

  const unmanagedWorktrees = listUnmanagedWorktrees(repoRoot, p, dryRun ? reg.worktrees : kept, gitFn);
  const notice = buildPruneNotice({
    kept,
    keptCandidates,
    candidateScanError,
    dryRun,
    gitPruneSkipped,
    wouldSkipGitPrune,
    hasPrunableExistingWorktree,
    gitPruneError
  });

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
    candidate_scan_error: candidateScanError,
    git_prune_skipped: gitPruneSkipped,
    git_prune_reason: gitPruneReason,
    ...(dryRun ? { would_skip_git_prune: wouldSkipGitPrune } : {}),
    git_prune_error: gitPruneError,
    unmanaged_worktrees: unmanagedWorktrees,
    ...(notice ? { notice } : {}),
    exit_code: gitPruneError ? 2 : 0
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
  inspectNonGitDir,
  inspectWorktreeClean,
  inspectWorktreeSubmoduleModules,
  listGitWorktrees,
  requireGitRepo
};
