const crypto = require('crypto');
const io = require('./workflow-io.cjs');
const storage = require('./workflow-storage.cjs');
const projectLoader = require('./owk-project.cjs');
const verify = require('./owk-verify.cjs');
const incidents = require('./owk-incidents.cjs');
const harden = require('./owk-harden.cjs');

const SMOKE_STATES = ['healthy', 'suspected', 'alerting', 'cooling_down', 'escalated_human'];
const PASS_STATUSES = new Set(['pass', 'resolved', 'ok', 'healthy']);
const FAIL_STATUSES = new Set(['fail', 'firing', 'error', 'alert']);
const FP_RE = /^[a-f0-9]{64}$/;

function smokeDir(p) {
  return io.inside(p.v3Root, 'smoke');
}

function stateFile(p) {
  return io.inside(smokeDir(p), 'state.json');
}

function historyFile(p) {
  return io.inside(smokeDir(p), 'history.jsonl');
}

function loadState(p) {
  const raw = io.readJson(stateFile(p), { schema_version: '3.0', patterns: {} });
  const patterns = Object.create(null);
  if (raw && raw.patterns && typeof raw.patterns === 'object' && !Array.isArray(raw.patterns)) {
    for (const [key, val] of Object.entries(raw.patterns)) {
      if (FP_RE.test(key) && val && typeof val === 'object') patterns[key] = val;
    }
  }
  return { schema_version: '3.0', patterns };
}

function saveState(p, state) {
  const plain = {};
  for (const [key, val] of Object.entries(state.patterns || {})) {
    if (FP_RE.test(key) && val && typeof val === 'object') plain[key] = val;
  }
  io.atomic(stateFile(p), {
    schema_version: '3.0',
    updated_at: new Date().toISOString(),
    patterns: plain
  });
}

function assertValidFingerprint(fp, label = 'pattern_fingerprint') {
  if (typeof fp !== 'string' || !FP_RE.test(fp)) {
    const err = new Error(`SMOKE_INVALID_FINGERPRINT: 非法 ${label}，必须为 64 位小写十六进制 SHA-256 字符串`);
    err.code = 'SMOKE_INVALID_FINGERPRINT';
    throw err;
  }
  return fp;
}

function resolvePolicy(contract, options = {}) {
  const cfg = contract?.smoke || {};

  let confirmCount;
  if (options.confirmCount !== undefined) {
    if (!Number.isInteger(options.confirmCount) || options.confirmCount < 1 || options.confirmCount > 10) {
      throw new Error('confirm-count 必须为 1 到 10 之间的整数');
    }
    confirmCount = options.confirmCount;
  } else {
    confirmCount = Number.isInteger(cfg.confirm_failures) && cfg.confirm_failures >= 1 ? cfg.confirm_failures : 2;
  }

  let cooldownMinutes;
  if (options.cooldownMinutes !== undefined) {
    if (typeof options.cooldownMinutes !== 'number' || !Number.isFinite(options.cooldownMinutes) || options.cooldownMinutes < 0) {
      throw new Error('cooldown-minutes 必须为非负有限数值');
    }
    cooldownMinutes = options.cooldownMinutes;
  } else {
    cooldownMinutes = Number.isFinite(cfg.cooldown_minutes) && cfg.cooldown_minutes >= 0 ? cfg.cooldown_minutes : 60;
  }

  let maxAutoFix;
  if (options.maxAutoFix !== undefined) {
    if (!Number.isInteger(options.maxAutoFix) || options.maxAutoFix < 1 || options.maxAutoFix > 10) {
      throw new Error('max-auto-fix 必须为 1 到 10 之间的整数');
    }
    maxAutoFix = options.maxAutoFix;
  } else {
    maxAutoFix = Number.isInteger(cfg.max_auto_fix_attempts) && cfg.max_auto_fix_attempts >= 1 ? cfg.max_auto_fix_attempts : 2;
  }

  return { confirm_count: confirmCount, cooldown_minutes: cooldownMinutes, max_auto_fix: maxAutoFix };
}

function computeSmokeFingerprint(envName, checkId, signature) {
  return io.hash({
    type: 'smoke',
    env: String(envName || 'production'),
    check_id: String(checkId || 'smoke'),
    signature: incidents.normalizeSignature(signature || checkId || 'smoke')
  });
}

function sanitizeEvidenceRefs(refs) {
  if (!Array.isArray(refs)) return [];
  return refs
    .filter(item => typeof item === 'string' && item.trim().length > 0)
    .map(item => io.redact(item.trim()));
}

function evaluatePattern(p, state, event, policy, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const fp = event.pattern_fingerprint
    ? assertValidFingerprint(event.pattern_fingerprint)
    : computeSmokeFingerprint(event.env, event.check_id, event.signature || event.summary);

  const hasExisting = Object.hasOwn(state.patterns, fp);
  const prev = hasExisting ? state.patterns[fp] : {
    pattern_fingerprint: fp,
    env: event.env,
    check_id: event.check_id,
    status: 'healthy',
    consecutive_failures: 0,
    auto_fix_attempts: 0,
    cooldown_until: null,
    last_alerted_at: null,
    last_checked_at: null,
    last_recovered_at: null,
    last_summary: null,
    incident_ids: [],
    ticket_ids: []
  };

  prev.env = event.env;
  prev.check_id = event.check_id;
  prev.last_checked_at = nowIso;
  prev.last_summary = io.redact(String(event.summary || '').trim());
  const evidenceRefs = sanitizeEvidenceRefs(event.evidence_refs);

  if (event.passed) {
    const wasUnhealthy = prev.status !== 'healthy' || prev.consecutive_failures > 0;
    prev.status = 'healthy';
    prev.consecutive_failures = 0;
    prev.auto_fix_attempts = 0;
    prev.cooldown_until = null;
    if (wasUnhealthy) prev.last_recovered_at = nowIso;
    if (hasExisting || !event.skipCreateIfUnknownPass) {
      state.patterns[fp] = prev;
    }
    return {
      pattern_fingerprint: fp,
      check_id: event.check_id,
      env: event.env,
      passed: true,
      recovered: wasUnhealthy,
      alert_state: 'healthy',
      consecutive_failures: 0,
      auto_fix_attempts: 0,
      should_open_ticket: false,
      escalate_human: false,
      circuit_open: false,
      action: wasUnhealthy ? 'mark_recovered' : 'none',
      incident_id: null,
      hardening_alert: null,
      ticket_payload: null,
      evidence_refs: evidenceRefs
    };
  }

  prev.consecutive_failures += 1;

  // 1. Circuit breaker FIRST: once escalated_human or attempts >= max_auto_fix, NEVER downgrade back to suspected!
  if (prev.status === 'escalated_human' || prev.auto_fix_attempts >= policy.max_auto_fix) {
    prev.status = 'escalated_human';
    state.patterns[fp] = prev;
    return {
      pattern_fingerprint: fp,
      check_id: event.check_id,
      env: event.env,
      passed: false,
      recovered: false,
      alert_state: 'escalated_human',
      consecutive_failures: prev.consecutive_failures,
      auto_fix_attempts: prev.auto_fix_attempts,
      max_auto_fix: policy.max_auto_fix,
      should_open_ticket: false,
      escalate_human: true,
      circuit_open: true,
      action: 'escalate_human',
      incident_id: null,
      hardening_alert: null,
      ticket_payload: null,
      evidence_refs: evidenceRefs
    };
  }

  // 2. Debounce: require confirm_count consecutive failures before paging or opening tickets
  if (prev.consecutive_failures < policy.confirm_count) {
    prev.status = 'suspected';
    state.patterns[fp] = prev;
    return {
      pattern_fingerprint: fp,
      check_id: event.check_id,
      env: event.env,
      passed: false,
      recovered: false,
      alert_state: 'suspected',
      consecutive_failures: prev.consecutive_failures,
      confirm_count: policy.confirm_count,
      auto_fix_attempts: prev.auto_fix_attempts,
      should_open_ticket: false,
      escalate_human: false,
      circuit_open: false,
      action: 'recheck_to_confirm',
      incident_id: null,
      hardening_alert: null,
      ticket_payload: null,
      evidence_refs: evidenceRefs
    };
  }

  // 3. Cooldown suppression: prevent alert storms within cooldown window
  const cooldownTs = prev.cooldown_until ? Date.parse(prev.cooldown_until) : 0;
  if (cooldownTs > nowMs) {
    prev.status = 'cooling_down';
    state.patterns[fp] = prev;
    return {
      pattern_fingerprint: fp,
      check_id: event.check_id,
      env: event.env,
      passed: false,
      recovered: false,
      alert_state: 'cooling_down',
      consecutive_failures: prev.consecutive_failures,
      auto_fix_attempts: prev.auto_fix_attempts,
      cooldown_until: prev.cooldown_until,
      should_open_ticket: false,
      escalate_human: false,
      circuit_open: false,
      action: 'suppress_cooldown',
      incident_id: null,
      hardening_alert: null,
      ticket_payload: null,
      evidence_refs: evidenceRefs
    };
  }

  // 4. Confirmed alert! Record scheduled_smoke_alert incident & emit ticket payload
  const effectiveSummary = prev.last_summary || 'smoke probe failed';
  const inc = incidents.recordIncident(p, {
    trigger: 'scheduled_smoke_alert',
    severity: event.severity || 'important',
    category: event.category || 'smoke',
    key_path: event.key_path || null,
    check_id: event.check_id,
    summary: `[${event.env}/${event.check_id}] ${effectiveSummary}`,
    pattern_fingerprint: fp,
    evidence_refs: evidenceRefs
  });
  const hardeningAlert = harden.buildHardeningAlert(p, inc);

  prev.status = 'alerting';
  prev.last_alerted_at = nowIso;
  prev.cooldown_until = policy.cooldown_minutes > 0
    ? new Date(nowMs + policy.cooldown_minutes * 60000).toISOString()
    : null;
  prev.incident_ids = [...new Set([...(prev.incident_ids || []), inc.incident_id])];
  state.patterns[fp] = prev;

  return {
    pattern_fingerprint: fp,
    check_id: event.check_id,
    env: event.env,
    passed: false,
    recovered: false,
    alert_state: 'alerting',
    consecutive_failures: prev.consecutive_failures,
    auto_fix_attempts: prev.auto_fix_attempts,
    remaining_auto_fix: Math.max(0, policy.max_auto_fix - prev.auto_fix_attempts),
    cooldown_until: prev.cooldown_until,
    should_open_ticket: true,
    escalate_human: false,
    circuit_open: false,
    action: 'open_fix_ticket',
    incident_id: inc.incident_id,
    hardening_alert: hardeningAlert,
    ticket_payload: {
      title: `[Smoke Alert][${event.env}] ${event.check_id}: ${effectiveSummary.slice(0, 80)}`,
      severity: inc.severity,
      env: event.env,
      check_id: event.check_id,
      pattern_fingerprint: fp,
      incident_id: inc.incident_id,
      suggested_ladder_level: inc.suggested_ladder_level,
      remaining_auto_fix: Math.max(0, policy.max_auto_fix - prev.auto_fix_attempts),
      evidence_refs: evidenceRefs
    },
    evidence_refs: evidenceRefs
  };
}

async function run(root, options = {}) {
  const p = storage.resolve(root);
  const envName = io.redact(String(options.env || 'production').trim() || 'production');
  const loaded = projectLoader.load(p.root);
  const policy = resolvePolicy(loaded.contract, options);

  const hasCmd = options.cmd !== undefined;
  const trimmedCmd = hasCmd ? String(options.cmd).trim() : '';
  if (hasCmd && !trimmedCmd) {
    throw new Error('--cmd 不能为空白字符串');
  }

  let checkIdsToRun = options.checkIds;
  if (!hasCmd) {
    const smokeChecks = (loaded.contract.verify?.checks || []).filter(c => c.suite === 'smoke');
    if (!smokeChecks.length) {
      throw new Error('未在 .owk/project.json 中找到 suite="smoke" 检查项；请配置或使用 --cmd "<只读探针命令>"');
    }
    const smokeById = new Map(smokeChecks.map(c => [c.id, c]));
    let targetChecks = smokeChecks;
    if (options.checkIds?.length) {
      const unknown = options.checkIds.filter(id => !smokeById.has(id));
      if (unknown.length) {
        const err = new Error(`SMOKE_CHECK_UNKNOWN: 未找到 smoke 检查项 ${unknown.join(', ')}`);
        err.code = 'SMOKE_CHECK_UNKNOWN';
        throw err;
      }
      targetChecks = options.checkIds.map(id => smokeById.get(id));
    }
    for (const c of targetChecks) {
      if (c.idempotent === false) {
        const err = new Error(`SMOKE_NON_IDEMPOTENT_CHECK: 烟测检查 ${c.id} 声明 idempotent=false，禁止用于线上定时烟测`);
        err.code = 'SMOKE_NON_IDEMPOTENT_CHECK';
        throw err;
      }
      if (c.binding?.type === 'host') {
        const err = new Error(`SMOKE_HOST_CHECK_UNSUPPORTED: 烟测检查 ${c.id} 为宿主交互检查（host），不可用于无状态定时烟测`);
        err.code = 'SMOKE_HOST_CHECK_UNSUPPORTED';
        throw err;
      }
    }
  } else {
    checkIdsToRun = undefined;
  }

  // Always force=true and recordIncidents=false (smoke state machine owns debounced incident creation)
  const verifyRes = await verify.run(p.root, {
    suite: 'smoke',
    checkIds: checkIdsToRun,
    cmd: hasCmd ? trimmedCmd : undefined,
    force: true,
    recordIncidents: false,
    environment: options.environment
  });

  if (!Array.isArray(verifyRes.checks) || !verifyRes.checks.length) {
    throw new Error('烟测未执行任何检查项');
  }

  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const adhocLabel = hasCmd
    ? (options.checkIds?.length === 1 ? io.redact(options.checkIds[0].trim()) : `cmd-${io.hash(trimmedCmd).slice(0, 8)}`)
    : null;

  return io.locked(p.v3Root, async () => {
    const state = loadState(p);
    const probeResults = [];
    let hasBlocked = false;

    for (const item of verifyRes.checks) {
      const checkLabel = hasCmd ? adhocLabel : item.check_id;
      const sig = hasCmd ? `cmd:${trimmedCmd}` : checkLabel;
      const evidenceRefs = [item.log_ref, ...(item.artifacts || []).map(a => a.path)].filter(Boolean);

      // Do not turn blocked/waiting_host infrastructure interrupts into production outage tickets!
      if (item.status === 'blocked' || item.status === 'waiting_host') {
        hasBlocked = true;
        const fp = computeSmokeFingerprint(envName, checkLabel, sig);
        probeResults.push({
          pattern_fingerprint: fp,
          check_id: checkLabel,
          env: envName,
          required: item.required !== false,
          passed: false,
          recovered: false,
          alert_state: 'suspected',
          should_open_ticket: false,
          escalate_human: false,
          circuit_open: false,
          action: 'recheck_to_confirm',
          blocked: true,
          summary: item.summary,
          run_id: item.run_id,
          evidence_refs: sanitizeEvidenceRefs(evidenceRefs)
        });
        continue;
      }

      const evaluated = evaluatePattern(p, state, {
        env: envName,
        check_id: checkLabel,
        passed: item.status === 'pass',
        summary: item.summary,
        signature: sig,
        evidence_refs: evidenceRefs
      }, policy, nowMs);
      probeResults.push({ ...evaluated, required: item.required !== false, run_id: item.run_id });
    }
    saveState(p, state);

    const runId = `smk-${crypto.randomBytes(6).toString('hex')}`;
    const requiredResults = probeResults.filter(r => r.required !== false);
    const hasEscalated = requiredResults.some(r => r.escalate_human);
    const allPassed = requiredResults.length > 0 && requiredResults.every(r => r.passed);
    const exitCode = (hasEscalated || hasBlocked) ? 3 : allPassed ? 0 : 1;

    const record = {
      schema_version: '3.0',
      smoke_run_id: runId,
      operation: 'smoke.run',
      env: envName,
      policy,
      passed: allPassed,
      escalate_human: hasEscalated,
      tickets_to_open: probeResults.filter(r => r.should_open_ticket).map(r => r.ticket_payload),
      results: probeResults,
      checked_at: new Date(nowMs).toISOString(),
      exit_code: exitCode
    };
    io.append(historyFile(p), {
      smoke_run_id: runId,
      env: envName,
      passed: allPassed,
      escalate_human: hasEscalated,
      checked_at: record.checked_at,
      states: probeResults.map(r => ({ check_id: r.check_id, fp: r.pattern_fingerprint, state: r.alert_state, action: r.action }))
    });
    return record;
  });
}

async function ingest(root, payload, options = {}) {
  const p = storage.resolve(root);
  const loaded = projectLoader.load(p.root);
  const policy = resolvePolicy(loaded.contract, options);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('smoke ingest 需要有效 JSON 对象负载');
  }
  const rawStatus = typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
  if (!PASS_STATUSES.has(rawStatus) && !FAIL_STATUSES.has(rawStatus)) {
    throw new Error(`smoke ingest 的 status 无效: "${payload.status ?? ''}"；必须为 ${[...PASS_STATUSES, ...FAIL_STATUSES].join(' | ')}`);
  }
  const passed = PASS_STATUSES.has(rawStatus);

  if (payload.pattern_fingerprint !== undefined && payload.pattern_fingerprint !== null) {
    assertValidFingerprint(payload.pattern_fingerprint);
  }

  const envName = io.redact(String(options.env || payload.env || 'production').trim() || 'production');
  const checkId = io.redact(String(payload.check_id || '').trim() || String(payload.source || '').trim() || 'external-alert');
  const source = io.redact(String(payload.source || 'external').trim() || 'external');
  const summary = io.redact(String(payload.summary || (passed ? 'external alert resolved' : 'external alert firing')).trim());

  return io.locked(p.v3Root, async () => {
    const state = loadState(p);
    const evaluated = evaluatePattern(p, state, {
      env: envName,
      check_id: checkId,
      passed,
      severity: ['important', 'minor'].includes(payload.severity) ? payload.severity : 'important',
      category: String(payload.category || 'smoke').trim() || 'smoke',
      key_path: payload.key_path ? io.redact(String(payload.key_path)) : null,
      summary,
      signature: payload.signature ? String(payload.signature) : `${checkId}:${summary}`,
      pattern_fingerprint: payload.pattern_fingerprint || null,
      evidence_refs: sanitizeEvidenceRefs(payload.evidence_refs),
      skipCreateIfUnknownPass: true
    }, policy, nowMs);
    saveState(p, state);

    const exitCode = evaluated.escalate_human ? 3 : evaluated.passed ? 0 : 1;
    io.append(historyFile(p), {
      smoke_run_id: `ing-${crypto.randomBytes(6).toString('hex')}`,
      env: envName,
      source,
      passed: evaluated.passed,
      escalate_human: evaluated.escalate_human,
      checked_at: new Date(nowMs).toISOString(),
      states: [{ check_id: checkId, fp: evaluated.pattern_fingerprint, state: evaluated.alert_state, action: evaluated.action }]
    });
    return {
      schema_version: '3.0',
      operation: 'smoke.ingest',
      env: envName,
      policy,
      result: evaluated,
      exit_code: exitCode
    };
  });
}

async function attempt(root, fingerprint, options = {}) {
  const p = storage.resolve(root);
  assertValidFingerprint(fingerprint, 'fingerprint');
  const loaded = projectLoader.load(p.root);
  const policy = resolvePolicy(loaded.contract, options);

  return io.locked(p.v3Root, async () => {
    const state = loadState(p);
    if (!Object.hasOwn(state.patterns, fingerprint)) {
      throw new Error(`未找到 smoke 指纹状态: ${fingerprint}`);
    }
    const entry = state.patterns[fingerprint];

    if (entry.status === 'healthy' || entry.status === 'suspected') {
      throw new Error(`模式当前状态为 ${entry.status}，尚未确认告警，不可消耗自动修复配额`);
    }

    if (entry.status === 'escalated_human' || entry.auto_fix_attempts >= policy.max_auto_fix) {
      entry.status = 'escalated_human';
      saveState(p, state);
      return {
        schema_version: '3.0',
        operation: 'smoke.attempt',
        pattern_fingerprint: fingerprint,
        allowed: false,
        circuit_open: true,
        escalate_human: true,
        status: 'escalated_human',
        auto_fix_attempts: entry.auto_fix_attempts,
        max_auto_fix: policy.max_auto_fix,
        summary: `自动修复已达熔断上限（${entry.auto_fix_attempts}/${policy.max_auto_fix}），停止自动重试并升级人工处理`,
        exit_code: 3
      };
    }

    entry.auto_fix_attempts += 1;
    if (options.ticket) {
      entry.ticket_ids = [...new Set([...(entry.ticket_ids || []), String(options.ticket).trim()])];
    }
    saveState(p, state);

    return {
      schema_version: '3.0',
      operation: 'smoke.attempt',
      pattern_fingerprint: fingerprint,
      allowed: true,
      circuit_open: false,
      escalate_human: false,
      status: entry.status,
      attempt_number: entry.auto_fix_attempts,
      max_auto_fix: policy.max_auto_fix,
      remaining_attempts: Math.max(0, policy.max_auto_fix - entry.auto_fix_attempts),
      exit_code: 0
    };
  });
}

function status(root, options = {}) {
  const p = storage.resolve(root);
  const state = loadState(p);
  let patterns = Object.values(state.patterns || {});
  if (options.env) patterns = patterns.filter(item => item.env === options.env);
  const counts = Object.fromEntries(SMOKE_STATES.map(s => [s, 0]));
  for (const item of patterns) counts[item.status] = (counts[item.status] || 0) + 1;
  const hasActiveFailure = counts.alerting > 0 || counts.suspected > 0 || counts.cooling_down > 0;
  return {
    schema_version: '3.0',
    operation: 'smoke.status',
    total_patterns: patterns.length,
    counts,
    patterns,
    exit_code: counts.escalated_human > 0 ? 3 : hasActiveFailure ? 1 : 0
  };
}

async function reset(root, fingerprint, options = {}) {
  const p = storage.resolve(root);
  assertValidFingerprint(fingerprint, 'fingerprint');
  const reason = io.redact(String(options.reason || '').trim());
  if (!reason) throw new Error('smoke reset 需要非空 --reason 说明人工介入/重置原因');

  return io.locked(p.v3Root, async () => {
    const state = loadState(p);
    if (!Object.hasOwn(state.patterns, fingerprint)) {
      throw new Error(`未找到 smoke 指纹状态: ${fingerprint}`);
    }
    const entry = state.patterns[fingerprint];
    const nowIso = new Date().toISOString();
    entry.status = 'healthy';
    entry.consecutive_failures = 0;
    entry.auto_fix_attempts = 0;
    entry.cooldown_until = null;
    entry.last_reset_at = nowIso;
    entry.last_reset_reason = reason;
    saveState(p, state);
    io.append(historyFile(p), {
      smoke_run_id: `rst-${crypto.randomBytes(6).toString('hex')}`,
      env: entry.env,
      action: 'manual_reset',
      reason,
      checked_at: nowIso,
      states: [{ check_id: entry.check_id, fp: fingerprint, state: 'healthy', action: 'manual_reset' }]
    });
    return {
      schema_version: '3.0',
      operation: 'smoke.reset',
      pattern: entry,
      exit_code: 0
    };
  });
}

module.exports = {
  SMOKE_STATES,
  PASS_STATUSES,
  FAIL_STATUSES,
  smokeDir,
  stateFile,
  historyFile,
  computeSmokeFingerprint,
  run,
  ingest,
  attempt,
  status,
  reset
};
