require('./runtime-test-env.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const storage = require('../bin/workflow-storage.cjs');
const incidents = require('../bin/owk-incidents.cjs');
const verify = require('../bin/owk-verify.cjs');
const review = require('../bin/owk-review.cjs');
const harden = require('../bin/owk-harden.cjs');
const owkCli = path.resolve(__dirname, '../bin/owk.cjs');

const dirs = [];
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function tempDir(prefix = 'owk-harden-v3-') {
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
  git('config', 'user.name', 'Harden Test');
  git('config', 'user.email', 'harden@example.invalid');
  return git;
}

function runOwk(args) {
  const res = spawnSync(process.execPath, [owkCli, ...args], { encoding: 'utf8' });
  const body = res.stdout.trim() ? JSON.parse(res.stdout) : JSON.parse(res.stderr);
  return { status: res.status, data: body };
}

test('事件驱动提醒：verify 失败与 review 打回自动产出 hardening_alerts', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'app.js'), 'process.exit(1);\n');
  fs.writeFileSync(path.join(repo, 'evidence.log'), 'repro failure\n');
  git('add', '.');
  git('commit', '-qm', 'seed');
  git('branch', '-M', 'dev-harden');

  const vRes = await verify.run(repo, { cmd: 'node app.js' });
  assert.equal(vRes.passed, false);
  assert.equal(vRes.hardening_alerts.length, 1);
  assert.equal(vRes.hardening_alerts[0].occurrences, 1);
  assert.equal(vRes.hardening_alerts[0].existing_status, 'new');

  const head = git('rev-parse', 'HEAD');
  const rRes = await review.record(repo, {
    target_commit: head,
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'claude', model: 'claude-opus-4-6' },
    verdict: 'changes_requested',
    summary: 'missing input schema guard',
    findings: [{
      id: 'f-1',
      severity: 'important',
      category: 'schema',
      key_path: 'app.js',
      summary: 'missing schema validation',
      evidence_ref: 'evidence.log'
    }]
  });
  assert.equal(rRes.exit_code, 1);
  assert.equal(rRes.hardening_alerts.length, 1);
  assert.equal(rRes.hardening_alerts[0].suggested_ladder_level, 'architecture_or_type');
});

test('四级梯子约束：rule_or_doc 必须提供 rationale', () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n');
  git('add', '.');
  git('commit', '-qm', 'seed');

  const p = storage.resolve(repo);
  const inc = incidents.recordIncident(p, {
    trigger: 'manual',
    severity: 'important',
    category: 'docs',
    summary: 'unclear runbook step'
  });

  assert.throws(
    () => harden.propose(repo, { incident: inc.incident_id, level: 'rule_or_doc' }),
    /rule_or_doc 必须提供 --rationale/
  );

  const ok = harden.propose(repo, {
    incident: inc.incident_id,
    level: 'rule_or_doc',
    rationale: 'external vendor portal click sequence cannot be expressed in code or lint'
  });
  assert.equal(ok.created, true);
  assert.equal(ok.proposal.ladder_level, 'rule_or_doc');
});

test('完整红→绿证明闭环、受保护分支拦截与人工审批包', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'slug.cjs'), 'module.exports = s => s;\n');
  fs.writeFileSync(path.join(repo, 'guard.cjs'), 'const fn = require("./slug.cjs"); if (fn("A B") !== "a-b") process.exit(1);\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    name: 'harden-demo',
    version: '1.0.0',
    scripts: { test: 'node guard.cjs' }
  }));
  fs.mkdirSync(path.join(repo, '.owk'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.owk/project.json'), JSON.stringify({
    schema_version: '3.0',
    project: 'harden-demo',
    verify: {
      checks: [{
        id: 'unit',
        kind: 'command',
        suite: 'development',
        binding: { type: 'command', command: process.execPath, args: ['guard.cjs'] }
      }]
    }
  }, null, 2));
  git('add', '.');
  git('commit', '-qm', 'seed buggy slug');
  git('branch', '-M', 'prod');

  // Record incident on prod
  const p = storage.resolve(repo);
  const inc = incidents.recordIncident(p, {
    trigger: 'review_rejection',
    severity: 'important',
    category: 'lint',
    key_path: 'slug.cjs',
    summary: 'slug does not normalize spaces'
  });

  const proposed = harden.propose(repo, {
    incident: inc.incident_id,
    level: 'regression_test',
    guardCmd: 'node guard.cjs'
  });
  const pid = proposed.proposal.proposal_id;

  // Verify on protected branch `prod` MUST be blocked with exit_code 3!
  const blockedProd = await harden.verifyHardening(repo, pid);
  assert.equal(blockedProd.exit_code, 3);
  assert.equal(blockedProd.error_code, 'HARDEN_PROTECTED_BRANCH');

  // Switch to hardening branch
  git('switch', '-c', proposed.proposal.branch);

  // Verify before prove-red MUST fail with RED_PROOF_REQUIRED!
  const missingRed = await harden.verifyHardening(repo, pid);
  assert.equal(missingRed.exit_code, 1);
  assert.equal(missingRed.error_code, 'RED_PROOF_REQUIRED');

  // Tautological green command on prove-red MUST fail with RED_PROOF_UNEXPECTED_PASS!
  const fakeRed = await harden.proveRed(repo, pid, { cmd: 'node -e "process.exit(0)"' });
  assert.equal(fakeRed.exit_code, 1);
  assert.equal(fakeRed.error_code, 'RED_PROOF_UNEXPECTED_PASS');

  // Real failing guard on buggy code -> red_proven!
  const realRed = await harden.proveRed(repo, pid, { cmd: 'node guard.cjs', note: 'catches unnormalized slug' });
  assert.equal(realRed.exit_code, 0);
  assert.equal(realRed.status, 'red_proven');
  assert.equal(realRed.red_proof.exit_code, 1);

  // Verify without changing code -> NO_CHANGE_SINCE_RED_PROOF!
  const unchanged = await harden.verifyHardening(repo, pid);
  assert.equal(unchanged.exit_code, 1);
  assert.equal(unchanged.error_code, 'NO_CHANGE_SINCE_RED_PROOF');

  // Fix the bug, commit, then verify -> verified_ready_for_approval!
  fs.writeFileSync(path.join(repo, 'slug.cjs'), 'module.exports = s => String(s).trim().toLowerCase().replace(/\\s+/g, "-");\n');
  git('add', 'slug.cjs');
  git('commit', '-qm', 'fix slug normalization');

  const verified = await harden.verifyHardening(repo, pid);
  assert.equal(verified.exit_code, 0);
  assert.equal(verified.status, 'verified_ready_for_approval');
  assert.equal(verified.requires_human_approval, true);
  assert.equal(verified.auto_merge_prod, false);
  assert.equal(verified.approval_packet.regression_proof.passed, true);

  // Close as merged -> hidden from default scan
  const closed = harden.closeProposal(repo, pid, { status: 'merged', commit: git('rev-parse', 'HEAD') });
  assert.equal(closed.proposal.status, 'merged');
  const scanAfterMerge = harden.scan(repo);
  assert.equal(scanAfterMerge.proposal_count, 0);
  assert.equal(harden.scan(repo, { includeClosed: true }).proposal_count, 1);

  // Regression detection: same defect recurring AFTER merged_at resurfaces as critical regressed!
  await new Promise(r => setTimeout(r, 15));
  incidents.recordIncident(p, {
    trigger: 'verify_failure',
    severity: 'important',
    category: 'lint',
    key_path: 'slug.cjs',
    summary: 'slug does not normalize spaces',
    pattern_fingerprint: inc.pattern_fingerprint
  });
  const scanRegressed = harden.scan(repo);
  assert.equal(scanRegressed.proposal_count, 1);
  assert.equal(scanRegressed.regressed_count, 1);
  assert.equal(scanRegressed.proposals[0].status, 'regressed');
  assert.equal(scanRegressed.proposals[0].priority, 'critical');
  assert.equal(scanRegressed.proposals[0].action, 'reopen_and_harden');
});

test('CLI 端到端：harden record → scan → propose → list → close(dismissed)', () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(1);\n');
  git('add', '.');
  git('commit', '-qm', 'init');

  const incFile = path.join(repo, 'inc.json');
  fs.writeFileSync(incFile, JSON.stringify({
    trigger: 'manual',
    severity: 'minor',
    category: 'naming',
    summary: 'typo in cli help'
  }));
  const rec = runOwk(['harden', 'record', '--root', repo, '--input', incFile]);
  assert.equal(rec.status, 0);

  const prop = runOwk(['harden', 'propose', '--root', repo, '--incident', rec.data.incident.incident_id, '--level', 'lint_with_fix_hint']);
  assert.equal(prop.status, 0);
  const pid = prop.data.proposal.proposal_id;

  const listed = runOwk(['harden', 'list', '--root', repo, '--status', 'open']);
  assert.equal(listed.status, 0);
  assert.equal(listed.data.count, 1);

  const dismissed = runOwk(['harden', 'close', '--root', repo, '--proposal', pid, '--status', 'dismissed', '--reason', 'one-off typo']);
  assert.equal(dismissed.status, 0);
  assert.equal(dismissed.data.proposal.status, 'dismissed');

  const scanAfter = runOwk(['harden', 'scan', '--root', repo]);
  assert.equal(scanAfter.status, 0);
  assert.equal(scanAfter.data.proposal_count, 0);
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
  console.log(`v3 hardening scenarios: ${tests.length - failed}/${tests.length} passed`);
  if (!failed) for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
})();
