#!/usr/bin/env node
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const binDir = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '../../bin');
const owk = path.join(binDir, 'owk.cjs');
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owk-v3-demo-')));
const env = { ...process.env, OWK_STATE_HOME: path.join(base, 'state') };
const repo = path.join(base, 'demo-repo');

function git(cwd, ...args) {
  const res = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  return res.stdout.trim();
}

function runOwk(args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [owk, ...args], { encoding: 'utf8', env: { ...env, ...extraEnv } });
  const parsed = res.stdout.trim() ? JSON.parse(res.stdout) : JSON.parse(res.stderr);
  return { status: res.status, data: parsed };
}

try {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'config', 'user.name', 'OWK Demo');
  git(repo, 'config', 'user.email', 'demo@example.invalid');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\n.local/\n');
  fs.writeFileSync(path.join(repo, 'app.cjs'), 'module.exports = { ok: false };\n');
  fs.writeFileSync(path.join(repo, 'test.cjs'), 'if (!require("./app.cjs").ok) process.exit(1);\n');
  fs.writeFileSync(path.join(repo, 'deploy.cjs'), 'const fs = require("fs"); if (!fs.existsSync(process.argv[2])) process.exit(1);\n');
  fs.writeFileSync(path.join(repo, 'smoke.cjs'), 'console.log("smoke ok");\n');
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo-repo', version: '1.0.0', scripts: { test: 'node test.cjs' } }, null, 2));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'initial commit');
  git(repo, 'branch', '-M', 'prod');

  // 1. Scaffold + configure multi-step release
  const initRes = runOwk(['init-project', '--root', repo]);
  assert.equal(initRes.status, 0);
  const contractFile = path.join(repo, '.owk/project.json');
  const contract = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
  contract.verify.checks.push({ id: 'prod-smoke', kind: 'command', suite: 'post_deploy', idempotent: true, binding: { type: 'command', command: process.execPath, args: ['smoke.cjs'] } });
  contract.release = {
    target: 'production',
    steps: [
      { id: 'api', artifact: 'dist/api', secret_scan: true, command: { command: process.execPath, args: ['deploy.cjs', '{release_artifact}'] } },
      { id: 'web', artifact: 'dist/web', secret_scan: true, command: { command: process.execPath, args: ['deploy.cjs', '{release_artifact}'] } }
    ],
    post_deploy_suite: 'post_deploy'
  };
  fs.writeFileSync(contractFile, `${JSON.stringify(contract, null, 2)}\n`);
  git(repo, 'add', '.owk');
  git(repo, 'commit', '-qm', 'add project contract');

  // 2. Managed worktree isolation
  const wtRes = runOwk(['worktree', 'create', '--root', repo, '--branch', 'dev-demo', '--base', 'prod', '--ticket', 'DEMO-1']);
  assert.equal(wtRes.status, 0);
  const wtPath = wtRes.data.path;

  // 3. Fail -> auto incident -> fix -> pass -> cross-agent reuse
  const failVerify = runOwk(['verify', '--root', wtPath, '--suite', 'development', '--ticket', 'DEMO-1']);
  assert.equal(failVerify.status, 1);
  assert.equal(failVerify.data.incident_ids.length, 1);

  fs.writeFileSync(path.join(wtPath, 'app.cjs'), 'module.exports = { ok: true };\n');
  git(wtPath, 'add', 'app.cjs');
  git(wtPath, 'commit', '-qm', 'fix app');

  const passCodex = runOwk(['verify', '--root', wtPath, '--suite', 'development', '--ticket', 'DEMO-1'], { SHLVL: '1', CODEX_SESSION: 'c1' });
  assert.equal(passCodex.status, 0);
  assert.equal(passCodex.data.checks[0].reused, false);
  const passGemini = runOwk(['verify', '--root', wtPath, '--suite', 'development', '--ticket', 'DEMO-1'], { SHLVL: '7', AGY_SESSION: 'g2' });
  assert.equal(passGemini.status, 0);
  assert.equal(passGemini.data.checks[0].reused, true);

  // 4. Heterogeneous adversarial review gate
  const head = git(wtPath, 'rev-parse', 'HEAD');
  const verdictFile = path.join(base, 'verdict.json');
  fs.writeFileSync(verdictFile, JSON.stringify({
    target_commit: head,
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'antigravity', model: 'gemini-4' },
    verdict: 'approved',
    blast_radius: [{ caller: 'test.cjs', verified_fact: 'exports ok=true verified' }],
    summary: 'Heterogeneous review passed'
  }));
  assert.equal(runOwk(['review', 'record', '--root', wtPath, '--input', verdictFile, '--ticket', 'DEMO-1']).status, 0);
  assert.equal(runOwk(['review', 'gate', '--root', wtPath, '--ticket', 'DEMO-1']).status, 0);

  // 5. Multi-component release + secret scan + post_deploy convergence
  fs.mkdirSync(path.join(wtPath, 'dist/api'), { recursive: true });
  fs.mkdirSync(path.join(wtPath, 'dist/web'), { recursive: true });
  fs.writeFileSync(path.join(wtPath, 'dist/api/server.js'), 'console.log("api");\n');
  fs.writeFileSync(path.join(wtPath, 'dist/web/index.html'), '<h1>web</h1>\n');
  assert.equal(runOwk(['release', 'check', '--root', wtPath, '--ticket', 'DEMO-1']).status, 0);
  const deployRes = runOwk(['release', 'deploy', '--root', wtPath, '--ticket', 'DEMO-1']);
  assert.equal(deployRes.status, 0);
  assert.equal(deployRes.data.delivery_status, 'deployed');

  // 6. Hardening closed loop (scan -> propose -> prove-red -> fix -> verify -> close) + worktree cleanup
  const hardenScan = runOwk(['harden', 'scan', '--root', wtPath]);
  assert.equal(hardenScan.status, 0);
  assert.ok(hardenScan.data.proposal_count >= 1);
  const topFp = hardenScan.data.proposals[0].pattern_fingerprint;
  const proposed = runOwk(['harden', 'propose', '--root', wtPath, '--fingerprint', topFp, '--level', 'regression_test']);
  assert.equal(proposed.status, 0);
  const pid = proposed.data.proposal.proposal_id;
  // Re-introduce bug briefly on dev branch to prove red, then restore and prove green
  fs.writeFileSync(path.join(wtPath, 'app.cjs'), 'module.exports = { ok: false };\n');
  assert.equal(runOwk(['harden', 'prove-red', '--root', wtPath, '--proposal', pid, '--cmd', 'node test.cjs']).status, 0);
  fs.writeFileSync(path.join(wtPath, 'app.cjs'), 'module.exports = { ok: true };\n');
  const hardened = runOwk(['harden', 'verify', '--root', wtPath, '--proposal', pid, '--cmd', 'node test.cjs']);
  assert.equal(hardened.status, 0);
  assert.equal(hardened.data.requires_human_approval, true);
  assert.equal(runOwk(['harden', 'close', '--root', wtPath, '--proposal', pid, '--status', 'merged']).status, 0);

  // 7. Scheduled smoke probe (debounce + recovery) & worktree cleanup
  assert.equal(runOwk(['smoke', 'run', '--root', wtPath, '--env', 'production', '--cmd', 'node smoke.cjs']).status, 0);
  assert.equal(runOwk(['worktree', 'prune', '--root', repo]).status, 0);

  console.log('OWK v3 demo passed: worktree → fail/fix/reuse → heterogeneous review → multi-step release → harden red/green → smoke → prune.');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
