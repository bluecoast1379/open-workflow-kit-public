const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const DEFAULT_NON_GIT_EXCLUDES = [
  '.git', 'node_modules', '.DS_Store', '.local', '.output', '.next', '.nuxt',
  '.wrangler', '.pnpm-store', '.venv', 'venv', '__pycache__', '.ruff_cache',
  '.pytest_cache', '.mypy_cache', '.turbo', '.cache', 'dist', 'build', 'target',
  'coverage', 'test-results', '.workflow-state', 'workflow/local'
];
const STREAM_HASH_CHUNK = 256 * 1024;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function hash(value) {
  const input = Buffer.isBuffer(value)
    ? value
    : typeof value === 'string'
      ? value
      : JSON.stringify(canonical(value));
  return crypto.createHash('sha256').update(input).digest('hex');
}

function hashFile(file) {
  const hasher = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(STREAM_HASH_CHUNK);
  let bytes = 0;
  let binary = false;
  try {
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      const slice = buffer.subarray(0, read);
      hasher.update(slice);
      if (!binary && bytes < 8192 && slice.subarray(0, Math.min(read, 8192 - bytes)).includes(0)) binary = true;
      bytes += read;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hasher.digest('hex'), bytes, kind: binary ? 'binary' : 'text' };
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && arguments.length > 1) return fallback;
    throw error;
  }
}

function normalizeSystemRootPath(targetPath) {
  const resolved = path.resolve(targetPath);
  if (process.platform === 'darwin') {
    for (const prefix of ['/tmp', '/var', '/etc']) {
      if (resolved === prefix || resolved.startsWith(`${prefix}/`)) {
        return `/private${resolved}`;
      }
    }
  }
  return resolved;
}

function realPath(p) {
  const resolved = path.resolve(p);
  if ((process.platform === 'win32' || process.platform === 'darwin') && typeof fs.realpathSync.native === 'function') {
    try {
      return fs.realpathSync.native(resolved);
    } catch {}
  }
  return fs.realpathSync(resolved);
}

function comparablePath(p) {
  if (process.platform === 'win32') {
    let real;
    try {
      real = realPath(p);
    } catch {
      real = path.resolve(p);
    }
    return real.toLowerCase();
  }
  try {
    return realPath(p);
  } catch {
    return path.resolve(p);
  }
}

function samePath(a, b) {
  return comparablePath(a) === comparablePath(b);
}

function inside(root, relative) {
  root = path.resolve(root);
  const file = path.resolve(root, relative);
  const rel = path.relative(root, file);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`路径超出工作区: ${relative}`);
  }
  let current = root;
  for (const part of rel.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new Error(`不跟随运行数据路径中的符号链接: ${relative}`);
      }
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
  return file;
}

function assertSafeAbsolutePath(targetPath) {
  const normalized = normalizeSystemRootPath(targetPath);
  return inside(path.parse(normalized).root, normalized);
}

function atomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${crypto.randomUUID()}`;
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    const payload = typeof value === 'string' || Buffer.isBuffer(value)
      ? value
      : `${JSON.stringify(value, null, 2)}\n`;
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function append(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(value)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function locked(directory, action) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, '.lock');
  const token = crypto.randomUUID();
  let fd;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fd = fs.openSync(file, 'wx', 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = readJson(file, {});
      if (alive(owner.pid)) throw new Error('任务已有有效写入者，请等待当前操作完成');
      if (readJson(file, {}).token !== owner.token) throw new Error('任务锁已变化');
      try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  if (fd === undefined) throw new Error('无法取得任务锁');
  fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
  fs.closeSync(fd);
  try {
    return await action();
  } finally {
    if (readJson(file, {}).token === token) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}

function portable(file) {
  return String(file).split(path.sep).join('/').replace(/\\/g, '/');
}

function globToRegExp(pattern) {
  const normalized = portable(pattern).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return /^.+$/;
  let regex = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // Handle **/, /**, or standalone **
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '(?:/.*)?$';
  return new RegExp(regex);
}

function matches(file, pattern) {
  if (!pattern) return false;
  const candidate = portable(file).replace(/^\.\//, '').replace(/\/+$/, '');
  return globToRegExp(pattern).test(candidate);
}

function gitInfo(root) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const insideRes = spawnSync('git', ['-C', realRoot, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (insideRes.status !== 0) return { is_git: false, commit: null, tree_sha: null, branch: null, dirty: false };
  if (process.platform === 'win32') {
    const top = insideRes.stdout.trim();
    if (!top || !samePath(top, realRoot)) return { is_git: false, commit: null, tree_sha: null, branch: null, dirty: false };
  } else {
    const top = fs.realpathSync(insideRes.stdout.trim());
    if (top !== realRoot) return { is_git: false, commit: null, tree_sha: null, branch: null, dirty: false };
  }
  const headRes = spawnSync('git', ['-C', realRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  const treeRes = spawnSync('git', ['-C', realRoot, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' });
  const branchRes = spawnSync('git', ['-C', realRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
  const statusRes = spawnSync('git', ['-C', realRoot, 'status', '--porcelain=v1', '--untracked-files=normal'], { encoding: 'utf8' });
  return {
    is_git: true,
    commit: headRes.status === 0 ? headRes.stdout.trim() : null,
    tree_sha: treeRes.status === 0 ? treeRes.stdout.trim() : null,
    branch: branchRes.status === 0 ? branchRes.stdout.trim() : null,
    dirty: statusRes.status === 0 ? Boolean(statusRes.stdout.trim()) : false
  };
}

function sourceSnapshot(root, options = {}) {
  const realRoot = fs.realpathSync(path.resolve(root));
  const excludes = options.exclude || [];
  const info = gitInfo(realRoot);
  if (info.is_git && options.useGit !== false) {
    const listed = spawnSync('git', ['-C', realRoot, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024
    });
    if (listed.status === 0) {
      const files = {};
      const names = [...new Set(listed.stdout.split('\0').filter(Boolean))].sort();
      for (const rawName of names) {
        const rel = portable(rawName);
        if (excludes.some(pattern => matches(rel, pattern))) continue;
        const full = path.join(realRoot, rawName);
        let stat;
        try { stat = fs.lstatSync(full); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        if (stat.isSymbolicLink()) {
          files[rel] = { sha256: hash(fs.readlinkSync(full)), kind: 'symlink', bytes: 0 };
        } else if (stat.isFile()) {
          files[rel] = hashFile(full);
        }
      }
      return { ...info, mode: 'git', files, snapshot_sha256: hash(files) };
    }
  }
  const files = manifest(realRoot, { exclude: [...DEFAULT_NON_GIT_EXCLUDES, ...excludes] });
  return { ...info, mode: 'filesystem', files, snapshot_sha256: hash(files) };
}

function manifest(root, options = {}) {
  const excluded = ['.git', 'node_modules', '.DS_Store', ...(options.exclude || [])];
  const result = {};
  const resolvedRoot = path.resolve(root);
  function visit(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of entries) {
      const file = path.join(dir, item.name);
      const rel = portable(path.relative(resolvedRoot, file));
      if (excluded.some(pattern => matches(rel, pattern) || item.name === pattern)) continue;
      if (item.isDirectory()) visit(file);
      else if (item.isSymbolicLink()) result[rel] = { sha256: hash(fs.readlinkSync(file)), kind: 'symlink', bytes: 0 };
      else if (item.isFile()) result[rel] = hashFile(file);
    }
  }
  visit(resolvedRoot);
  return result;
}

function changed(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(key => before[key]?.sha256 !== after[key]?.sha256)
    .sort();
}

function redact(value, secrets = []) {
  let text = String(value);
  const sortedSecrets = secrets
    .filter(v => typeof v === 'string' && v.length >= 6)
    .sort((a, b) => b.length - a.length);
  for (const secret of sortedSecrets) {
    text = text.split(secret).join('[REDACTED]');
  }
  return text
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+|basic\s+)?[^\s,"'}]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|password|passwd|secret[_-]?key)\s*["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]')
    .replace(/\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{20,})\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*\b/g, 'Bearer [REDACTED]');
}

function redactValue(value, secrets = []) {
  if (typeof value === 'string') return redact(value, secrets);
  if (Array.isArray(value)) return value.map(item => redactValue(item, secrets));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      out[k] = redactValue(v, secrets);
    }
    return out;
  }
  return value;
}

module.exports = {
  DEFAULT_NON_GIT_EXCLUDES,
  canonical,
  hash,
  hashFile,
  readJson,
  normalizeSystemRootPath,
  realPath,
  comparablePath,
  samePath,
  inside,
  assertSafeAbsolutePath,
  atomic,
  append,
  alive,
  locked,
  portable,
  matches,
  gitInfo,
  sourceSnapshot,
  manifest,
  changed,
  redact,
  redactValue
};
