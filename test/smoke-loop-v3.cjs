require('./runtime-test-env.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const storage = require('../bin/workflow-storage.cjs');
const incidents = require('../bin/owk-incidents.cjs');
const smoke = require('../bin/owk-smoke.cjs');
const owkCli = path.resolve(__dirname, '../bin/owk.cjs');
const smokeSchema = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../workflow/core/schemas/smoke-report.schema.json'), 'utf8'));

const dirs = [];
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function tempDir(prefix = 'owk-smoke-v3-') {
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
  git('config', 'user.name', 'Smoke Test');
  git('config', 'user.email', 'smoke@example.invalid');
  return git;
}

function runOwk(args) {
  const res = spawnSync(process.execPath, [owkCli, ...args], { encoding: 'utf8' });
  const body = res.stdout.trim() ? JSON.parse(res.stdout) : JSON.parse(res.stderr);
  return { status: res.status, data: body };
}

test('IMP-7 幂等与非自治门禁：拒绝 idempotent=false、host 检查及未知 --check ID', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.mkdirSync(path.join(repo, '.owk'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.owk/project.json'), JSON.stringify({
    schema_version: '3.0',
    project: 'smoke-demo',
    verify: {
      checks: [
        {
          id: 'mutating-check',
          kind: 'command',
          suite: 'smoke',
          idempotent: false,
          binding: { type: 'command', command: process.execPath, args: ['-e', 'process.exit(0)'] }
        },
        {
          id: 'host-browser',
          kind: 'browser',
          suite: 'smoke',
          idempotent: true,
          binding: { type: 'host', tool: 'chrome-devtools-mcp' }
        },
        {
          id: 'ok-probe',
          kind: 'command',
          suite: 'smoke',
          idempotent: true,
          binding: { type: 'command', command: process.execPath, args: ['-e', 'process.exit(0)'] }
        }
      ]
    }
  }, null, 2));
  git('add', '.');
  git('commit', '-qm', 'init');

  await assert.rejects(
    () => smoke.run(repo, { env: 'production', checkIds: ['mutating-check'] }),
    /SMOKE_NON_IDEMPOTENT_CHECK/
  );
  await assert.rejects(
    () => smoke.run(repo, { env: 'production', checkIds: ['host-browser'] }),
    /SMOKE_HOST_CHECK_UNSUPPORTED/
  );
  await assert.rejects(
    () => smoke.run(repo, { env: 'production', checkIds: ['ok-probe', 'typo-check'] }),
    /SMOKE_CHECK_UNKNOWN/
  );
});

test('IMP-1/2/3/8 防抖确认、零重复事故、Schema 合规、cooling_down 退出码、熔断不降级与恢复归零', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'probe.cjs'), 'if (process.env.SITE_DOWN === "1") process.exit(1);\n');
  fs.mkdirSync(path.join(repo, '.owk'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.owk/project.json'), JSON.stringify({
    schema_version: '3.0',
    project: 'smoke-demo',
    verify: {
      checks: [{
        id: 'healthz',
        kind: 'command',
        suite: 'smoke',
        idempotent: true,
        binding: { type: 'command', command: process.execPath, args: ['probe.cjs'] }
      }]
    },
    smoke: {
      confirm_failures: 2,
      cooldown_minutes: 60,
      max_auto_fix_attempts: 2
    }
  }, null, 2));
  git('add', '.');
  git('commit', '-qm', 'init');

  const p = storage.resolve(repo);
  const t0 = Date.parse('2026-12-03T10:00:00.000Z');
  const downEnv = { ...process.env, SITE_DOWN: '1' };
  const upEnv = { ...process.env, SITE_DOWN: '0' };
  const runIdRe = new RegExp(smokeSchema.properties.smoke_run_id.pattern);
  const fpRe = new RegExp(smokeSchema.properties.results.items.properties.pattern_fingerprint.pattern);

  // 1st failure -> suspected (debounce: NO ticket, NO incident in incidents.jsonl! IMP-1)
  const r1 = await smoke.run(repo, { env: 'production', nowMs: t0, environment: downEnv });
  assert.equal(r1.exit_code, 1);
  assert.match(r1.smoke_run_id, runIdRe); // IMP-2: matches ^smk-[a-f0-9]{12}$
  assert.match(r1.results[0].pattern_fingerprint, fpRe);
  assert.equal(r1.results[0].alert_state, 'suspected');
  assert.equal(r1.results[0].should_open_ticket, false);
  assert.equal(incidents.readIncidents(p).length, 0);

  // 2nd consecutive failure -> confirmed alerting + EXACTLY 1 scheduled_smoke_alert incident!
  const r2 = await smoke.run(repo, { env: 'production', nowMs: t0 + 60000, environment: downEnv });
  assert.equal(r2.exit_code, 1);
  assert.match(r2.smoke_run_id, runIdRe);
  assert.equal(r2.results[0].alert_state, 'alerting');
  assert.equal(r2.results[0].should_open_ticket, true);
  assert.equal(r2.tickets_to_open.length, 1);
  assert.ok(r2.results[0].incident_id);
  const incsAfterR2 = incidents.readIncidents(p);
  assert.equal(incsAfterR2.length, 1);
  assert.equal(incsAfterR2[0].trigger, 'scheduled_smoke_alert');
  const fp = r2.results[0].pattern_fingerprint;

  // 3rd failure within 60-min cooldown -> cooling_down, still 1 incident, status exit_code MUST be 1 (IMP-3)!
  const r3 = await smoke.run(repo, { env: 'production', nowMs: t0 + 120000, environment: downEnv });
  assert.equal(r3.exit_code, 1);
  assert.equal(r3.results[0].alert_state, 'cooling_down');
  assert.equal(r3.results[0].action, 'suppress_cooldown');
  assert.equal(incidents.readIncidents(p).length, 1);
  const stCool = smoke.status(repo, { env: 'production' });
  assert.equal(stCool.counts.cooling_down, 1);
  assert.equal(stCool.exit_code, 1);

  // Control plane attempts auto-fix #1 and #2 -> allowed; #3 -> circuit breaker trips!
  assert.equal((await smoke.attempt(repo, fp, { ticket: 'GROK-101' })).attempt_number, 1);
  assert.equal((await smoke.attempt(repo, fp, { ticket: 'GROK-102' })).attempt_number, 2);
  const a3 = await smoke.attempt(repo, fp, { ticket: 'GROK-103' });
  assert.equal(a3.exit_code, 3);
  assert.equal(a3.circuit_open, true);
  assert.equal(a3.escalate_human, true);

  // Even with higher confirm_count=5, escalated_human MUST NOT downgrade to suspected! (IMP-8)
  const r4 = await smoke.run(repo, { env: 'production', confirmCount: 5, nowMs: t0 + 4000000, environment: downEnv });
  assert.equal(r4.exit_code, 3);
  assert.equal(r4.escalate_human, true);
  assert.equal(r4.results[0].alert_state, 'escalated_human');
  assert.equal(incidents.readIncidents(p).length, 1);

  // Probe recovers -> resets counters & circuit automatically!
  const r5 = await smoke.run(repo, { env: 'production', nowMs: t0 + 4060000, environment: upEnv });
  assert.equal(r5.exit_code, 0);
  assert.equal(r5.passed, true);
  assert.equal(r5.results[0].recovered, true);
  assert.equal(r5.results[0].alert_state, 'healthy');
  assert.equal(r5.results[0].auto_fix_attempts, 0);
});

test('IMP-8 零配置 --cmd 不同探针不冲突，不同外部签名恢复不误清 escalated_human', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(1);\n');
  git('add', '.');
  git('commit', '-qm', 'init');

  // Two distinct ad-hoc --cmd probes MUST get distinct pattern_fingerprints
  const c1 = await smoke.run(repo, { env: 'production', cmd: 'node -e "process.exit(1)"' });
  const c2 = await smoke.run(repo, { env: 'production', cmd: 'node -e "process.exit(0)"' });
  assert.notEqual(c1.results[0].pattern_fingerprint, c2.results[0].pattern_fingerprint);
  // c2 passing must NOT clear c1's suspected state
  assert.equal(smoke.status(repo, { env: 'production' }).counts.suspected, 1);

  // Two distinct Sentry alerts sharing source="sentry": resolving B must NOT clear A's escalated_human!
  const aFail = { source: 'sentry', env: 'production', signature: 'checkout-500', status: 'fail', summary: 'checkout 500' };
  await smoke.ingest(repo, aFail, { confirmCount: 1, maxAutoFix: 1 });
  const fpA = (await smoke.ingest(repo, aFail, { confirmCount: 1, maxAutoFix: 1 })).result.pattern_fingerprint;
  await smoke.attempt(repo, fpA, { maxAutoFix: 1 });
  assert.equal((await smoke.attempt(repo, fpA, { maxAutoFix: 1 })).exit_code, 3);

  await smoke.ingest(repo, { source: 'sentry', env: 'production', signature: 'search-timeout', status: 'resolved', summary: 'search ok' });
  const st = smoke.status(repo, { env: 'production' });
  assert.equal(st.counts.escalated_human, 1);
  assert.equal(st.exit_code, 3);
});

test('IMP-4/5/6 输入安全与参数强校验：原型键、非法指纹、非法 ingest 负载、脱敏与非法 CLI 数字参数', async () => {
  const repo = tempDir();
  const git = initGitRepo(repo);
  fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(1);\n');
  git('add', '.');
  git('commit', '-qm', 'init');

  // IMP-4: prototype keys & traversal fingerprints rejected cleanly
  await assert.rejects(() => smoke.ingest(repo, { status: 'fail', summary: 'x', pattern_fingerprint: 'toString' }), /SMOKE_INVALID_FINGERPRINT/);
  await assert.rejects(() => smoke.ingest(repo, { status: 'fail', summary: 'x', pattern_fingerprint: '../../evil' }), /SMOKE_INVALID_FINGERPRINT/);
  await assert.rejects(() => smoke.reset(repo, 'constructor', { reason: 'bad' }), /SMOKE_INVALID_FINGERPRINT/);
  assert.equal(Object.status, undefined);

  // IMP-5: arrays, empty objects, and unrecognized statuses rejected; secrets in evidence_refs redacted
  await assert.rejects(() => smoke.ingest(repo, []), /有效 JSON 对象/);
  await assert.rejects(() => smoke.ingest(repo, {}), /status 无效/);
  await assert.rejects(() => smoke.ingest(repo, { status: 'up', summary: 'ok' }), /status 无效/);
  const secretToken = 'gh' + 'p_' + 'smokeSecretRef1234567890123456789012';
  const ing = await smoke.ingest(repo, {
    source: 'betterstack',
    env: 'production',
    check_id: 'api-5xx',
    status: 'firing',
    summary: '502 on /api',
    evidence_refs: [`https://ops.example/e?token=${secretToken}`]
  }, { confirmCount: 1 });
  assert.equal(ing.result.alert_state, 'alerting');
  assert.ok(!JSON.stringify(ing.result).includes(secretToken));

  // IMP-6: invalid CLI numeric flags & whitespace --cmd / --reason rejected with exit_code 2
  assert.equal(runOwk(['smoke', 'run', '--root', repo, '--cmd', '   ']).status, 2);
  assert.equal(runOwk(['smoke', 'run', '--root', repo, '--cmd', 'node index.js', '--confirm-count', '0']).status, 2);
  assert.equal(runOwk(['smoke', 'run', '--root', repo, '--cmd', 'node index.js', '--confirm-count', 'abc']).status, 2);
  assert.equal(runOwk(['smoke', 'run', '--root', repo, '--cmd', 'node index.js', '--cooldown-minutes', '']).status, 2);
  assert.equal(runOwk(['smoke', 'run', '--root', repo, '--cmd', 'node index.js', '--cooldown-minutes', '-5']).status, 2);
  assert.equal(runOwk(['smoke', 'attempt', '--root', repo, '--fingerprint', ing.result.pattern_fingerprint, '--max-auto-fix', '0']).status, 2);
  assert.equal(runOwk(['smoke', 'reset', '--root', repo, '--fingerprint', ing.result.pattern_fingerprint, '--reason', '   ']).status, 2);

  // Valid reset works and appends audit entry to history.jsonl
  const rst = runOwk(['smoke', 'reset', '--root', repo, '--fingerprint', ing.result.pattern_fingerprint, '--reason', 'origin restarted']);
  assert.equal(rst.status, 0);
  assert.equal(rst.data.pattern.status, 'healthy');
  const hist = fs.readFileSync(smoke.historyFile(storage.resolve(repo)), 'utf8');
  assert.match(hist, /manual_reset/);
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
  console.log(`v3 smoke loop scenarios: ${tests.length - failed}/${tests.length} passed`);
  if (!failed) for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  process.exitCode = failed ? 1 : 0;
})();
