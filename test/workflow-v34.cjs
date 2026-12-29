require('./runtime-test-env.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { assess, classify } = require('../bin/owk-pr.cjs');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owk-34-')));
const repo = path.join(root, 'app');
const put = (name, data) => {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
};
function command(cmd, args, code = 0) {
  const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8',
    env: { ...process.env, OWK_STATE_HOME: path.join(root, 'state') } });
  assert.equal(r.status, code, args.join(' ') + '\n' + r.stdout + r.stderr);
  return (r.stdout || r.stderr).trim();
}
const git = (...args) => command('git', args);
const cli = (args, code) => JSON.parse(command(process.execPath, [path.resolve(__dirname, '../bin/owk.cjs'), ...args], code));

function acceptance() {
  const journey = { id: 'draft', goal: 'reopen a draft', launch: 'start a new temporary workspace',
    ready: 'editor visible', steps: ['save', 'reopen'], expected: 'same value', cleanup: 'remove test draft',
    evidence: 'assert saved text', checks: ['save'], paths: ['app.cjs'] };
  const contract = { schema_version: '3.0', project: 'example', review: { high_risk: true },
    verify: { journeys: [journey], checks: [
      { id: 'save', kind: 'command', dependencies: { complete: true, paths: [] },
        binding: { type: 'command', command: process.execPath, args: ['app.cjs'], expect: { stdout_contains: 'read: hello' } } },
      { id: 'ui', kind: 'browser', binding: { type: 'host', tool: 'interactive' } }
    ] } };
  const config = () => put('app/.owk/project.json', contract);
  const app = put('app/app.cjs', [
    "const fs = require('fs');",
    "fs.writeFileSync('../draft', 'hello');",
    "console.log('read: ' + fs.readFileSync('../draft', 'utf8'));",
    "if(fs.existsSync('../deny'))process.exitCode=1;"
  ].join('\n'));
  for (const bad of [{ ready: '' }, { checks: ['gone'] }, { paths: ['../a'] }, { paths: ['missing'] }, { steps: [] }]) {
    put('app/.owk/project.json', { ...contract, verify: { ...contract.verify, journeys: [{ ...journey, ...bad }] } });
    cli(['verify', 'journeys'], 2);
  }
  contract.verify.journeys.push({ ...journey, id: 'visible', checks: ['ui'] });
  config();
  git('init', '-q', '-b', 'prod');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'initial');
  const run = ['verify', '--journey', 'draft'];
  cli([...run, '--cmd', 'echo skip'], 2);
  cli(['verify', '--journey', 'unknown'], 2);
  assert.equal(cli(run).journeys[0].passed, true);
  assert.equal(cli(run).checks[0].reused, true);
  assert.equal(cli(['verify', 'status']).passed, false);
  put('deny', '');
  cli([...run, '--force'], 1);
  assert.equal(cli(run, 1).checks[0].reused, false);
  assert.equal(cli(['verify', 'journeys']).journeys[0].passed, false);
  fs.unlinkSync(path.join(root, 'deny'));
  cli(run);
  fs.appendFileSync(app, '\n');
  assert.equal(cli(['verify', 'status']).checks[0].status, 'stale');
  git('restore', 'app.cjs');
  cli(run);
  const begin = cli(['verify', 'begin', '--check', 'ui']);
  assert.equal(begin.journeys[0].id, 'visible');
  const runtime = cli(['storage']).v3_root;
  const evidence = path.join(runtime, 'proof.txt');
  fs.writeFileSync(evidence, 'fixture result');
  const observation = { status: 'pass', tool: 'interactive', summary: 'fixture test',
    assertions: [{ id: 'visible', passed: true }], artifacts: ['runtime:proof.txt'] };
  cli(['verify', 'record', '--run', begin.run_id, '--input', put('observed', observation)]);
  assert.equal(cli(['verify', 'journeys']).suite_passed, true);

  const actor = { agent: 'local', model: 'fixture' };
  const verdict = { author: actor, reviewer: actor, target_commit: git('rev-parse', 'HEAD'), verdict:'approved',
    summary:'inspected reload', blast_radius_scope:'isolated_leaf', high_risk: false };
  const record = (v, code = 0, opts = ['--allow-self-review']) =>
    cli(['review', 'record', '--input', put('review', v), ...opts], code);
  record(verdict, 2);
  delete verdict.blast_radius_scope;
  const fact = { caller: 'consumer', verified_fact: 'second account denied' };
  verdict.blast_radius = [fact];
  record(verdict, 2);
  Object.assign(fact, { safety_assumption:'only the owner can read', counterexample:'another tenant',
    evidence_ref: 'runtime:proof.txt' });
  record(verdict, 2, []);
  record(verdict, 2, ['--allow-self-review', '--require-heterogeneous']);
  const receipt = record(verdict).review;
  assert.equal(receipt.high_risk, true);
  assert.equal(receipt.heterogeneous, false);
  assert.equal(receipt.self_review_authorized, true);
  assert.equal(cli(['review', 'gate']).passed, true);
  assert.equal(cli(['review', 'gate', '--require-heterogeneous'], 1).review_passed, false);

  const note = { goal: 'draft', scope:'local', next:'inspect status', done:['verified'],
    blockers:[], unknown_effects:[], evidence_refs:['runtime:proof.txt'] };
  const save = () => cli(['worktree', 'checkpoint', '--ticket', 'T1', '--input', put('note', note)]);
  const resume = code => cli(['worktree', 'resume', '--ticket', 'T1'], code);
  save();
  assert.equal(resume().needs_recheck, false);
  git('switch', '-qc', 'other');
  assert.ok(resume(3).drift.includes('branch'));
  git('switch', '-q', 'prod');
  note.unknown_effects = ['push'];
  save();
  assert.equal(resume(3).needs_recheck, true);
  fs.writeFileSync(evidence, 'changed');
  assert.ok(resume(3).drift.includes('runtime:proof.txt'));
  const gate = cli(['review','gate'], 1);
  assert.equal(gate.review_passed, false);
  assert.equal(gate.verify_passed, false);
  assert.ok(gate.blockers.some(b => b.code === 'REVIEW_EVIDENCE_STALE'));
  assert.equal(git('status', '--porcelain'), '');
  fs.unlinkSync(path.join(repo, '.owk/project.json'));
  cli(['verify', '--cmd', 'node ./app.cjs && node ./app.cjs']);
  assert.equal(cli(['verify', 'status']).passed, true);
  fs.appendFileSync(app, '\n');
  assert.equal(cli(['verify', 'status']).passed, false);
}

function monitor() {
  const expected = { branch:'prod', head:'a'.repeat(40), base:'b'.repeat(40), guard:'source', job_url:'bound' };
  const check = { name:'source', detailsUrl:'bound', conclusion:'SUCCESS' };
  const pr = { headRefOid:expected.head, baseRefOid:expected.base, baseRefName:'prod',
    state:'OPEN', mergeStateStatus:'CLEAN', statusCheckRollup:[check] };
  const read = (extra, options) => assess({ expected, pr: { ...pr, ...extra }, ...options });
  const ready = read();
  assert.equal(ready.state, 'ready');
  assert.equal(read({}, { previous:ready.key }).changed, false);
  assert.equal(read({ mergeStateStatus:'BLOCKED' }).exit_code, 3);
  assert.equal(read({ headRefOid:'old' }).state, 'stale');
  assert.equal(read({ baseRefOid:'old' }).state, 'stale');
  assert.equal(read({ statusCheckRollup:[] }).state, 'waiting_guard');
  assert.equal(read({ statusCheckRollup:[{ ...check, detailsUrl:'foreign' }] }).state, 'wrong_job');
  assert.equal(read({ statusCheckRollup:[{ ...check, conclusion:'SKIPPED' }] }).exit_code, 3);
  assert.equal(read({ statusCheckRollup:[check,{ conclusion:'FAILURE' }] }).state, 'failed');
  assert.equal(read({ state:'MERGED', mergeCommit:{ oid:'c'.repeat(40) } }).state, 'merged');
  for (const [msg, signal] of [['spending limit','billing'],['HTTP 403','permission'],['runner offline','runner_offline']]) {
    assert.equal(classify(msg), signal);
    assert.equal(read({}, { signal }).poll_after_ms, null);
  }
  assert.equal(read({}, { signal:'network', attempt:3 }).poll_after_ms, 16000);
  assert.equal(read({}, { signal:'network', attempt:8 }).poll_after_ms, null);
}
try {
  acceptance();
  monitor();
  for (const file of ['README.md', 'README.zh-CN.md', 'workflow/core/runtime/review.md', 'workflow/core/checklists/test-blind-spots.md']) {
    const doc = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(doc, /--allow-self-review/);
    assert.doesNotMatch(doc, /同一模型自审会直接被拒绝|必须引入一轮|通过的异构审查」|cannot approve its own patch/);
  }
  console.log('v3.4 journey, latest failure, high-risk, self-review, resume and PR regressions passed.');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
