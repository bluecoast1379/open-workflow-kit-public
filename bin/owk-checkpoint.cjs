const fs = require('fs');
const io = require('./workflow-io.cjs');
const storage = require('./workflow-storage.cjs');

function file(ctx, ticket) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(ticket || '')) throw new Error('checkpoint 需要安全的 --ticket');
  return io.inside(ctx.v3Root, 'checkpoints/' + io.hash(ticket) + '.json');
}

function current(root, ticket) {
  const { branch, commit, tree_sha, dirty, snapshot_sha256 } = io.sourceSnapshot(root);
  const status = require('./owk-verify.cjs').status(root, { suite: 'development', ticket });
  // Keep the progress note separate from gate results, including a later failed re-run.
  return { branch, commit, tree_sha, dirty, snapshot_sha256,
    verification: { passed: status.passed,
      checks: [...status.checks, ...status.adhoc_receipts].map(({ check_id, run_id, status }) => ({ check_id, run_id, status })) } };
}

const text = value => typeof value === 'string' && value.trim().length > 0;

async function save(root, ticket, input) {
  const ctx = storage.resolve(root);
  const target = file(ctx, ticket);
  const note = {};
  for (const key of ['goal', 'scope', 'next']) {
    if (!text(input?.[key])) throw new Error('checkpoint 缺少 ' + key);
    note[key] = io.redact(input[key]);
  }
  for (const key of ['done', 'blockers', 'unknown_effects', 'evidence_refs']) {
    const values = input[key];
    if (!Array.isArray(values) || !values.every(text)) throw new Error('checkpoint 需要字符串数组 ' + key);
    note[key] = values.map(value => io.redact(value));
  }
  return io.locked(ctx.v3Root, async () => {
    const evidence = note.evidence_refs.map(ref => {
      const path = storage.resolveArtifact(ctx, ref);
      if (!fs.statSync(path).isFile()) throw new Error('证据必须是普通文件');
      return { ref, sha256: io.hashFile(path).sha256 };
    });
    const record = { ticket, saved_at: new Date().toISOString(), note, evidence, state: current(root, ticket) };
    io.atomic(target, record);
    return { operation: 'worktree.checkpoint', checkpoint: record, exit_code: 0 };
  });
}

function resume(root, ticket) {
  const ctx = storage.resolve(root);
  const record = io.readJson(file(ctx, ticket));
  if (record.ticket !== ticket) throw new Error('checkpoint ticket 不匹配');
  const now = current(root, ticket);
  const drift = Object.keys(now).filter(key => io.hash({ value: now[key] }) !== io.hash({ value: record.state[key] }));
  for (const { ref, sha256 } of record.evidence) {
    try {
      if (io.hashFile(storage.resolveArtifact(ctx, ref)).sha256 === sha256) continue;
    } catch {}
    drift.push(ref);
  }
  const blocked = drift.length > 0 || record.note.unknown_effects.length > 0 || record.note.blockers.length > 0;
  return { operation: 'worktree.resume', checkpoint: record, current: now, drift,
    needs_recheck: blocked, exit_code: blocked ? 3 : 0 };
}

module.exports = { save, resume };
