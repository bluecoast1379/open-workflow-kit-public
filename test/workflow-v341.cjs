require('./runtime-test-env.cjs');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const verify = require('../bin/owk-verify.cjs');
const review = require('../bin/owk-review.cjs');
const release = require('../bin/owk-release.cjs');
const storage = require('../bin/workflow-storage.cjs');

function fixture(t, checks, steps) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owk-341-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const repo = path.join(base, 'project');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'test');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  const write = (file, text) => fs.writeFileSync(path.join(repo, file), text);
  const commit = () => { git('add', '.'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  const config = { schema_version: '3.0', project: 'sample', verify: { checks } };
  if (steps) config.release = { steps, target: 'local', auto_prune_worktrees: false };
  const save = () => write('.owk/project.json', JSON.stringify(config));
  if (checks) { fs.mkdirSync(path.join(repo, '.owk')); save(); }
  write('sample.txt', 'ok');
  const head = commit();
  const stored = id => JSON.parse(fs.readFileSync(path.join(storage.resolve(repo).v3Root, 'releases', id + '.json')));
  return { repo, write, commit, config, save, head, stored };
}

const command = (id, script, suite = 'development') => ({ id, kind: 'command', suite,
  binding: { type: 'command', command: process.execPath, args: ['-e', script] } });
const host = (id, suite = 'development') => ({ id, suite, kind: 'browser', binding: { type: 'host', tool: 'fixture' } });
const step = { id: 'local', artifact: 'sample.txt', rollback_artifact: 'sample.txt',
  command: { command: process.execPath, args: ['-e', 'process.exit(0)', '{release_artifact}'] },
  rollback: { command: process.execPath, args: ['-e', 'process.exit(0)', '{release_artifact}'] } };
const health = "process.exit(require('fs').existsSync('../down') ? 1 : 0)";
const ok = { status: 'pass', summary: 'sample visible', tool: 'fixture', assertions: [{ id: 'visible', passed: true }], artifacts: ['sample.txt'] };

for (const [action, suite] of [['deploy', 'post_deploy'], ['rollback', 'post_rollback']]) {
  test(action + ' must probe again on the same revision', async t => {
    const { repo, write } = fixture(t, [{ ...command('health', health, suite), ttl_ms: 60000 }], [step]);
    await release.check(repo, { action });
    const first = await release[action](repo);
    assert.equal(first.passed, true);
    write('../down', 'offline');
    const second = await release[action](repo);
    assert.equal(second.passed, false);
    assert.equal(second.delivery_status, 'deployment_failed');
    assert.equal(second.exit_code, 1);
    assert.notEqual(first.post_verify.checks[0].run_id, second.post_verify.checks[0].run_id);
    assert.equal(second.post_verify.checks[0].reused, false);
  });
}

test('a standalone check cannot rewrite a finished release even at the same commit', async t => {
  const { repo, write, stored, commit } = fixture(t, [command('health', health, 'post_deploy')], [step]);
  await release.check(repo);
  write('../down', 'offline');
  const failed = await release.deploy(repo);
  assert.equal(failed.delivery_status, 'deployment_failed');
  fs.unlinkSync(path.join(repo, '../down'));
  for (const changed of [false, true]) {
    if (changed) { write('sample.txt', 'new build'); commit(); }
    const standalone = await verify.run(repo, { suite: 'post_deploy', force: true });
    assert.equal(standalone.passed, true);
    assert.equal(standalone.release_reconciled, null);
    assert.deepEqual(stored(failed.receipt.release_id), failed.receipt);
  }
});

test('a delayed host result cannot complete a second release, including rollback', async t => {
  const { repo, stored } = fixture(t, [host('ui', 'post_deploy'), command('undo', health, 'post_rollback')], [step]);
  await release.check(repo);
  const first = await release.deploy(repo);
  assert.equal(first.delivery_status, 'pending_post_verify');
  const a = await verify.begin(repo, 'ui');
  const second = await release.deploy(repo);
  assert.equal(second.delivery_status, 'pending_post_verify');
  const b = await verify.begin(repo, 'ui');
  const old = await verify.record(repo, a.run_id, ok);
  assert.equal(old.release_reconciled, null);
  assert.equal(old.exit_code, 3);
  assert.deepEqual(stored(second.receipt.release_id), second.receipt);
  await release.check(repo, { action: 'rollback' });
  assert.equal((await release.rollback(repo)).passed, true);
  assert.equal((await verify.record(repo, b.run_id, ok)).release_reconciled, null);
  assert.deepEqual(stored(first.receipt.release_id), first.receipt);
  assert.deepEqual(stored(second.receipt.release_id), second.receipt);
});

test('only complete evidence from this release can finish mixed host verification', async t => {
  const { repo, stored } = fixture(t, [command('smoke', health, 'post_deploy'),
    host('ui', 'post_deploy'), host('manual', 'post_deploy')], [step]);
  await release.check(repo);
  for (let i = 0; i < 2; i++) {
    const dep = await release.deploy(repo);
    assert.equal(dep.delivery_status, 'pending_post_verify');
    const a = await verify.begin(repo, 'ui');
    const first = await verify.record(repo, a.run_id, ok);
    assert.equal(first.release_reconciled.delivery_status, 'pending_post_verify');
    const partial = await verify.run(repo, { suite: 'post_deploy', checkIds: ['smoke'] });
    assert.equal(partial.release_reconciled, null);
    const b = await verify.begin(repo, 'manual');
    const end = await verify.record(repo, b.run_id, ok);
    assert.equal(end.release_reconciled.release_id, dep.receipt.release_id);
    assert.equal(stored(dep.receipt.release_id).delivery_status, 'deployed');
  }
});

test('zero-config evidence and review gates stay with the ticket and command', async t => {
  const { repo, head } = fixture(t);
  const actor = { agent: 'fixture', model: 'fixture' };
  const ticket = 'one';
  const cmd = 'node -e "process.exit(0)"';
  const fail = 'node -e "process.exit(1)"';
  await review.record(repo, { author: actor, reviewer: actor, verdict: 'approved',
    target_commit: head, summary: 'one file fixture', blast_radius_scope: 'isolated_leaf' },
    { ticket, allowSelfReview: true });
  await verify.run(repo, { ticket, cmd: fail });
  await verify.run(repo, { ticket: 'two', cmd });
  assert.equal(verify.status(repo, { ticket }).passed, false);
  assert.equal(review.gate(repo, { ticket }).passed, false);
  assert.equal(review.gate(repo).passed, false);
  assert.equal(verify.status(repo, { ticket: 'two' }).passed, true);
  await verify.run(repo, { ticket, cmd });
  assert.equal(review.gate(repo, { ticket }).passed, false);
  assert.equal(verify.status(repo, { ticket, cmd }).passed, true);
  assert.equal(review.gate(repo, { ticket, cmd }).passed, false, 'a gate must still include other failures');
  assert.equal((await verify.run(repo, { ticket: 'three', cmd })).checks[0].reused, false);
  assert.equal((await verify.run(repo, { ticket: 'two', cmd })).checks[0].reused, true);
  assert.equal(verify.status(repo, { ticket: 'two', cmd: fail }).passed, false);
  assert.equal(verify.status(repo).passed, false);
  assert.equal((await verify.run(repo, { cmd })).checks[0].reused, false);
  assert.equal(verify.status(repo).passed, true);
});

test('duplicate host begins cannot hide a late failure and cancel is explicit', async t => {
  const { repo } = fixture(t, [host('ui')]);
  const a = await verify.begin(repo, 'ui');
  await assert.rejects(verify.begin(repo, 'ui'), /HOST_ALREADY_PENDING/);
  const result = await verify.record(repo, a.run_id, { ...ok, status: 'fail', assertions: [{id: 'visible', passed: false}] });
  assert.equal(result.exit_code, 1);
  assert.equal(verify.status(repo).passed, false);
  const retry = await verify.begin(repo, 'ui');
  await verify.cancel(repo, retry.run_id, 'test cancelled');
  await assert.rejects(verify.record(repo, retry.run_id, ok));
  assert.equal(verify.status(repo).passed, false);
  const final = await verify.begin(repo, 'ui');
  await verify.record(repo, final.run_id, ok);
  assert.equal(verify.status(repo).passed, true);
});

test('removed host checks stop blocking the suite and can be archived', async t => {
  const { repo, config, save, commit } = fixture(t, [host('ui'), command('build', health)]);
  const a = await verify.begin(repo, 'ui');
  config.verify.checks.shift();
  save(); commit();
  assert.equal((await verify.run(repo)).passed, true);
  const state = verify.status(repo);
  assert.equal(state.passed, true);
  assert.equal(state.pending_host_checks.length, 0);
  assert.equal(state.obsolete_host_checks[0].run_id, a.run_id);
  const cancel = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/owk.cjs'), 'verify',
    'cancel', '--run', a.run_id, '--reason', 'removed check'], { cwd: repo, encoding: 'utf8' });
  assert.equal(cancel.status, 0, cancel.stderr + cancel.stdout);
  assert.equal(verify.status(repo).obsolete_host_checks.length, 0);
  await assert.rejects(verify.cancel(repo, a.run_id, 'duplicate'));
});

test('selection rejects every unknown id before invoking any command', async t => {
  const { repo } = fixture(t, [command('ok', "require('fs').writeFileSync('../started','x')"), command('must', health)]);
  await assert.rejects(verify.run(repo, { checkIds: ['ok', 'muts', 'gone'] }), /muts.*gone/);
  assert.equal(fs.existsSync(path.join(repo, '../started')), false);
  assert.equal((await verify.run(repo, { checkIds: ['ok'] })).passed, true);
});
