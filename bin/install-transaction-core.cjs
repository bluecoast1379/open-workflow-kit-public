#!/usr/bin/env node
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mergeCore = require('./install-merge.cjs');

function applyInstallTransaction(input) {
  const target = fs.realpathSync(path.resolve(input.target));
  recoverIncompleteTransaction(target);
  const writes = input.writes.map((write) => normalizeWrite(target, write));
  const removes = (input.removes || []).map((item) => normalizeRemove(target, item));
  const options = input.options || {};
  const preflight = buildPreflight(target, writes, removes, options);
  if (preflight.conflicts.length) {
    const proposalRoot = path.join(require('./workflow-storage.cjs').location(target).v3Root, 'upgrade-proposals', crypto.randomBytes(8).toString('hex'));
    for (const conflict of preflight.conflicts) {
      const write = writes.find(write => write.rel === conflict.rel);
      if (write) {
        const file = require('./workflow-io.cjs').inside(proposalRoot, conflict.rel);
        fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, write.content, { flag: 'wx' });
        const current=path.join(target,conflict.rel);
        if(fs.existsSync(current)){const diff=require('child_process').spawnSync('git',['diff','--no-index','--',current,file],{encoding:'utf8',maxBuffer:4*1024*1024});if(diff.stdout)fs.writeFileSync(file+'.diff',diff.stdout,{flag:'wx'});}
      }
    }
    writeJsonAtomic(path.join(proposalRoot, 'conflicts.json'), preflight.conflicts);
    const error = new Error(`升级冲突，当前安装未改变:\n${preflight.conflicts.map((item) => `- ${item.rel}`).join('\n')}\n新版候选: ${proposalRoot}`);
    error.code = 'INSTALL_CONFLICT';
    error.conflicts = preflight.conflicts;
    error.proposal_root = proposalRoot;
    throw error;
  }
  const journalFile = path.join(target, 'workflow', '.open-workflow-kit-transaction.json');
  const installFile = path.join(target, 'workflow', '.open-workflow-kit-install.json');
  const commandCount = Number(String(writes.find(w => w.rel === 'workflow/core/command-manifest.yaml')?.content || '').match(/^command_count:\s*(\d+)/m)?.[1] || 0);
  if (options.upgrade && preflight.actions.length === 0 && fs.existsSync(installFile)) {
    const prev = mergeCore.registry(target);
    let journalCommitted = true;
    if (fs.existsSync(journalFile)) {
      try { journalCommitted = JSON.parse(fs.readFileSync(journalFile, 'utf8')).status === 'committed'; } catch { journalCommitted = false; }
    }
    if (
      journalCommitted &&
      prev.schema_version === '3.0' &&
      prev.kit_version === (input.kitVersion || 'development') &&
      prev.command_count === commandCount &&
      JSON.stringify(prev.files) === JSON.stringify(preflight.files)
    ) {
      cleanupEmptyDirs(input.cleanupDirs || [], target);
      return { transaction_id: prev.committed_transaction_id || 'noop', status: 'committed', action_count: 0, proposals: preflight.proposals, kept: preflight.kept };
    }
  }
  const id = crypto.randomBytes(12).toString('hex');
  const token = crypto.randomBytes(24).toString('hex');
  const tokenHash = sha256(token);
  const transactionRoot = path.join(target, 'workflow', '.open-workflow-kit-transactions', id);
  const installState = {
    schema_version: '3.0', kit_version: input.kitVersion || 'development', command_count: commandCount,
    committed_transaction_id: id, files: preflight.files
  };
  preflight.actions.push({ kind: 'write', rel: 'workflow/.open-workflow-kit-install.json', bytes: Buffer.from(JSON.stringify(installState, null, 2) + '\n'), existed: fs.existsSync(installFile), beforeSha256: fileHashOrNull(installFile) });
  fs.mkdirSync(transactionRoot, { recursive: true });
  const journal = {
    schema_version: '3.0', transaction_id: id, status: 'planned', token_hash: tokenHash,
    target_fingerprint: sha256(target), kit_version: input.kitVersion || 'development',
    entries: preflight.actions.map((action) => ({ rel: action.rel, kind: action.kind, existed: action.existed, before_sha256: action.beforeSha256 || null, after_sha256: action.kind === 'write' ? sha256(action.bytes) : null }))
  };
  writeJsonAtomic(journalFile, journal);
  snapshotBefore(target, transactionRoot, preflight.actions);
  try {
    transition(journalFile, journal, 'applying');
    let mutationCount = 0;
    for (const action of preflight.actions) {
      if (fileHashOrNull(path.join(target, action.rel)) !== (action.beforeSha256 || null)) throw new Error(`应用前文件已变化，保留外部修改: ${action.rel}`);
      applyAction(target, action);
      mutationCount += 1;
      if (Number(process.env.OWK_INSTALL_FAIL_AFTER || 0) === mutationCount) {
        const injected = new Error(`injected failure after mutation ${mutationCount}`);
        injected.code = 'INSTALL_INJECTED_FAILURE';
        throw injected;
      }
    }
    transition(journalFile, journal, 'validating');
    validateInstalledCohort(target, writes, tokenHash, preflight.actions);
    transition(journalFile, journal, 'committed');
    fs.rmSync(transactionRoot, { recursive: true, force: true });
    cleanupEmptyDirs(input.cleanupDirs || [], target);
    return { transaction_id: id, status: 'committed', action_count: preflight.actions.length, proposals: preflight.proposals, kept: preflight.kept };
  } catch (error) {
    journal.failure_code = error.code || 'INSTALL_FAILED';
    journal.failure_message = String(error.message || error);
    transition(journalFile, journal, 'rolling_back');
    restoreSnapshot(target, transactionRoot, journal.entries);
    transition(journalFile, journal, 'rolled_back');
    fs.rmSync(transactionRoot, { recursive: true, force: true });
    throw error;
  }
}

function buildPreflight(target, writes, removes, options) {
  const actions = [];
  const conflicts = [];
  const proposals = [];
  const kept = [];
  const files = { ...(mergeCore.registry(target).files || {}) };
  function proposal(write, next) {
    let rel = `${write.rel}.agent-workflow-new`;
    for (let n=1; fs.existsSync(path.join(target,rel)); n++) {
      if (fs.readFileSync(path.join(target,rel)).equals(next)) { proposals.push(rel); return; }
      rel = `${write.rel}.agent-workflow-new-${n}`;
    }
    actions.push({kind:'write',rel,bytes:next,existed:false,beforeSha256:null});proposals.push(rel);
  }
  for (const write of writes) {
    assertInside(target,write.file);
    const existed = fs.existsSync(write.file);
    const current = existed ? fs.readFileSync(write.file) : null;
    const next = Buffer.from(write.content);
    if (current && current.equals(next)) { files[write.rel]=mergeCore.record(next,current); continue; }
    if (existed && !options.upgrade && !options.force) {
      proposal(write,next);kept.push(write.rel);
      continue;
    }
    let merged=next;
    if (existed && options.upgrade) {
      const base=mergeCore.baseline(target,write.rel,current);
      merged=base ? mergeCore.merge(base,current,next) : null;
      if (!merged) {
        if (!base && /^(?:workflow\/core\/command-manifest\.yaml|workflow\/bin\/)/.test(write.rel)) { conflicts.push({rel:write.rel,reason:'无法确认可执行核心的旧基线；保留整组旧文件并提供候选'});continue; }
        if (write.preserveOnUpgrade || !base) {
          proposal(write,next);kept.push(write.rel);
          const synced=syncManagedLines(current,write.managedLines);
          if (synced) {
            files[write.rel]=mergeCore.record(next,synced);
            actions.push({ kind: 'write', rel: write.rel, bytes: synced, existed, beforeSha256: sha256(current) });
          } else {
            files[write.rel]=mergeCore.record(next,current);
          }
          continue;
        }
        conflicts.push({ rel:write.rel, reason:'用户修改与新版内容重叠；保留当前文件并提供候选' });continue;
      }
    }
    files[write.rel]=mergeCore.record(next,merged);
    if (current && current.equals(merged)) continue;
    actions.push({ kind: 'write', rel: write.rel, bytes: merged, existed, beforeSha256: current ? sha256(current) : null });
  }
  for (const remove of removes) {
    if (!fs.existsSync(remove.file)) continue;
    const stat = fs.lstatSync(remove.file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      conflicts.push({ rel: remove.rel, reason: 'remove target is not a regular managed file' });
      continue;
    }
    if (!mergeCore.isUnmodifiedManaged(target,remove.file)) {kept.push(remove.rel);continue;}
    actions.push({ kind: 'remove', rel: remove.rel, existed: true, beforeSha256: fileHashOrNull(remove.file) });
    delete files[remove.rel];
  }
  return { actions, conflicts, proposals, files, kept };
}

// 保留用户文件时仍同步安装器拥有的顶层行（如 enabled_tools）；无变化或缺该键返回 null。
function syncManagedLines(current, managedLines) {
  if (!managedLines || !managedLines.length || current.includes(0)) return null;
  let text = current.toString('utf8');
  for (const line of managedLines) {
    const key = line.slice(0, line.indexOf(':') + 1);
    const pattern = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*$`, 'm');
    if (pattern.test(text)) text = text.replace(pattern, () => line);
  }
  const synced = Buffer.from(text);
  return synced.equals(current) ? null : synced;
}

function normalizeWrite(target, write) {
  const file = assertInside(target, write.file);
  return { ...write, file, rel: portable(path.relative(target, file)), content: Buffer.isBuffer(write.content) ? write.content : Buffer.from(String(write.content)) };
}
function normalizeRemove(target, item) { const file = assertInside(target, item.file); return { ...item, file, rel: portable(path.relative(target, file)) }; }

function snapshotBefore(target, transactionRoot, actions) {
  const inventory = [];
  for (const action of actions) {
    const file = path.join(target, action.rel);
    if (!action.existed) { inventory.push({ rel: action.rel, existed: false }); continue; }
    const backup = path.join(transactionRoot, 'before', action.rel);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(file, backup);
    inventory.push({ rel: action.rel, existed: true, sha256: sha256(fs.readFileSync(backup)) });
  }
  writeJsonAtomic(path.join(transactionRoot, 'inventory.json'), { schema_version: '3.0', entries: inventory });
}

function applyAction(target, action) {
  const file = assertInside(target, path.join(target, action.rel));
  if (action.kind === 'remove') { fs.unlinkSync(file); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  assertNoSymlink(target, file);
  const temp = `${file}.owk-tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(temp, action.bytes, { flag: 'wx' });
  fs.renameSync(temp, file);
}

function validateInstalledCohort(target, writes, tokenHash, actions = []) {
  const journalFile = path.join(target, 'workflow', '.open-workflow-kit-transaction.json');
  const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  if (journal.status !== 'validating' || journal.token_hash !== tokenHash) throw new Error('install validator token/status mismatch');
  const manifest = path.join(target, 'workflow/core/command-manifest.yaml');
  if (!fs.existsSync(manifest)) throw new Error('installed cohort missing command manifest');
  const count = readCommandCount(target);
  const source = fs.readFileSync(manifest, 'utf8');
  const ids = [...source.matchAll(/^\s+- id:\s*"([^"]+)"/gm)].map((match) => match[1]);
  if (ids.length !== count) throw new Error(`manifest count mismatch: ${count}/${ids.length}`);
  for (const id of ids) if (!fs.existsSync(path.join(target, 'workflow/core/commands', `${id}.md`))) throw new Error(`missing core command ${id}`);
  const activeWrites = writes.filter((write) => !(write.preserveOnUpgrade && fs.existsSync(write.file)));
  for (const write of activeWrites) if (!fs.existsSync(write.file)) throw new Error(`planned file missing: ${write.rel}`);
  for (const action of actions) {
    const file = path.join(target, action.rel);
    if (action.kind === 'remove' && fs.existsSync(file)) throw new Error(`planned removal still exists: ${action.rel}`);
    if (action.kind === 'write' && (!fs.existsSync(file) || !fs.readFileSync(file).equals(action.bytes))) throw new Error(`planned bytes mismatch: ${action.rel}`);
  }
}

function recoverIncompleteTransaction(target) {
  const journalFile = path.join(target, 'workflow', '.open-workflow-kit-transaction.json');
  if (!fs.existsSync(journalFile)) return { recovered: false };
  const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
  if (journal.schema_version !== '3.0') throw new Error('不支持的安装事务版本，保留现场');
  if (!['planned', 'applying', 'validating', 'rolling_back'].includes(journal.status)) return { recovered: false };
  if (!/^[a-f0-9]{24}$/.test(journal.transaction_id || '')) throw new Error('无效安装事务 ID，保留现场');
  const transactionRoot = path.join(target, 'workflow', '.open-workflow-kit-transactions', journal.transaction_id);
  restoreSnapshot(target, transactionRoot, journal.entries || []);
  journal.status = 'rolled_back';
  journal.recovered = true;
  writeJsonAtomic(journalFile, journal);
  fs.rmSync(transactionRoot, { recursive: true, force: true });
  return { recovered: true, transaction_id: journal.transaction_id };
}

function restoreSnapshot(target, transactionRoot, entries) {
  // Inspect the entire rollback first; never overwrite an external edit.
  for (const entry of entries) {
    const file = assertInside(target,path.join(target,entry.rel)),current=fileHashOrNull(file);
    if (entry.after_sha256 !== undefined && current !== entry.before_sha256 && current !== entry.after_sha256) throw new Error(`恢复发现外部修改，保留现场: ${entry.rel}`);
  }
  for (const entry of [...entries].reverse()) {
    const file = assertInside(target, path.join(target, entry.rel));
    if (fileHashOrNull(file) === (entry.before_sha256 || null)) continue;
    if (!entry.existed) { fs.rmSync(file, { force: true }); continue; }
    const backup = path.join(transactionRoot, 'before', entry.rel);
    if (!fs.existsSync(backup)) throw new Error(`transaction backup missing: ${entry.rel}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(backup, file);
  }
}

function transition(journalFile, journal, status) {
  const allowed = { planned: ['applying', 'rolling_back'], applying: ['validating', 'rolling_back'], validating: ['committed', 'rolling_back'], rolling_back: ['rolled_back'] };
  if (!(allowed[journal.status] || []).includes(status)) throw new Error(`illegal install transition ${journal.status} -> ${status}`);
  journal.status = status;
  writeJsonAtomic(journalFile, journal);
}

function assertInside(target, file) {
  const root = path.resolve(target);
  const resolved = path.resolve(file);
  const rel = path.relative(root, resolved);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`unsafe install path: ${file}`);
  assertNoSymlink(root, resolved);
  return resolved;
}

function assertNoSymlink(root, file) {
  let current = path.resolve(root);
  for (const segment of path.relative(current, path.resolve(file)).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`symlink install boundary: ${current}`); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
  }
}

function readCommandCount(target) {
  const source = fs.readFileSync(path.join(target, 'workflow/core/command-manifest.yaml'), 'utf8');
  const match = source.match(/^command_count:\s*(\d+)\s*$/m);
  if (!match) throw new Error('command_count missing');
  return Number(match[1]);
}
function cohortHash(target, writes) { return sha256(writes.map((write) => `${write.rel}:${fileHashOrNull(write.file) || 'missing'}`).sort().join('\n')); }
function fileHashOrNull(file) { try { return sha256(fs.readFileSync(file)); } catch { return null; } }
function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function portable(value) { return value.split(path.sep).join('/'); }
function writeJsonAtomic(file, value) { fs.mkdirSync(path.dirname(file), { recursive: true }); const temp = `${file}.tmp-${process.pid}`; fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`); fs.renameSync(temp, file); }
function cleanupEmptyDirs(dirs, target) {
  const root = path.resolve(target);
  for (const dir of [...new Set(dirs)].sort((a,b) => b.length-a.length)) {
    let current = path.resolve(dir);
    while (current !== root && current.startsWith(`${root}${path.sep}`)) {
      try {
        if (!fs.existsSync(current) || fs.readdirSync(current).length !== 0) break;
        fs.rmdirSync(current);
        current = path.dirname(current);
      } catch { break; }
    }
  }
}

module.exports = { applyInstallTransaction, recoverIncompleteTransaction, buildPreflight, validateInstalledCohort };
