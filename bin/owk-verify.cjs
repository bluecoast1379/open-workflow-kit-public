const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const io = require('./workflow-io.cjs');
const storage = require('./workflow-storage.cjs');
const projectLoader = require('./owk-project.cjs');
const incidents = require('./owk-incidents.cjs');
const journeys = require('./owk-journeys.cjs');
const logWriter = require('./workflow-log.cjs');

const GLOBAL_FILES = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|Cargo\.toml|go\.(?:sum|mod)|requirements[^/]*\.txt|pyproject\.toml|uv\.lock|.*config\.[^/]+|\.nvmrc|\.node-version|\.owk\/project\.json)$/;

function receiptsDir(p) {
  return io.inside(p.v3Root, 'receipts');
}

function receiptFile(p, runId) {
  if (!/^[A-Za-z0-9._-]+$/.test(runId || '')) throw new Error(`非法 run_id: ${runId}`);
  return io.inside(receiptsDir(p), `${runId}.json`);
}

function indexFile(p) {
  return io.inside(receiptsDir(p), 'index.json');
}

function loadIndex(p) {
  return io.readJson(indexFile(p), { schema_version: '3.0', runs: [] });
}

function saveIndex(p, index) {
  io.atomic(indexFile(p), { schema_version: '3.0', updated_at: new Date().toISOString(), runs: index.runs });
}

function envValue(env, key) {
  if (!env) return undefined;
  if (process.platform !== 'win32') return env[key];
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) return env[key];
  const lower = key.toLowerCase();
  let found;
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower && env[k] !== undefined) found = env[k];
  }
  return found;
}

function executable(command, environment = process.env) {
  if (path.isAbsolute(command)) return fs.existsSync(command) ? command : null;
  if (command.includes('/') || command.includes('\\')) return null;
  const suffixes = process.platform === 'win32' ? ['', ...(envValue(environment, 'PATHEXT') || '.EXE;.CMD;.BAT').split(';')] : [''];
  for (const directory of (envValue(environment, 'PATH') || '').split(path.delimiter)) {
    for (const suffix of suffixes) {
      const candidate = path.join(directory, command + suffix);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

function windowsNpmCli(commandName, env = process.env) {
  if (process.platform !== 'win32' || typeof commandName !== 'string' || !/^npm(?:\.cmd)?$/i.test(commandName)) {
    return null;
  }
  const resolved = executable(commandName, env);
  if (!resolved) return null;
  const ext = path.extname(resolved).toLowerCase();
  if (ext === '.exe' || ext === '.com') return null;
  const cli = path.join(path.dirname(resolved), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  try {
    return fs.statSync(cli).isFile() ? cli : null;
  } catch {
    return null;
  }
}

function resolveCommand(root, command, environment = process.env) {
  if (path.isAbsolute(command)) return executable(command, environment);
  return command.includes('/') || command.includes('\\')
    ? io.inside(root, command)
    : executable(command, environment);
}

// Denoised environment fingerprint: NEVER hashes ambient terminal/agent session vars
// (SHLVL, TERM_SESSION_ID, CODEX_*, CLAUDE_*, AGY_*, etc.) so Codex/Gemini/Claude/other agents
// seamlessly share and trust valid evidence receipts.
function computeFingerprints(execRoot, storageCtx, contract, check, snapshot, options = {}) {
  const deps = check.dependencies;
  const selected = {};
  for (const [file, info] of Object.entries(snapshot.files)) {
    if (!deps?.complete || deps.paths.some(pattern => io.matches(file, pattern)) || GLOBAL_FILES.test(file)) {
      selected[file] = info.sha256;
    }
  }
  for (const rel of [check.binding?.path, check.binding?.plan].filter(Boolean)) {
    try {
      const resolved = storage.resolveArtifact({ ...storageCtx, root: execRoot }, rel);
      selected[rel] = fs.existsSync(resolved) ? io.hashFile(resolved).sha256 : null;
    } catch {
      selected[rel] = null;
    }
  }

  // A declared partial dependency set cannot omit the actual journey driver or entry point.
  for (const journey of contract.verify?.journeys || []) {
    if (!journey.checks.includes(check.id)) continue;
    for (const name of journey.paths) selected[name] = io.hashFile(io.inside(execRoot, name)).sha256;
  }
  const env = options.environment || process.env;
  const envKeys = [...new Set([
    'NODE_ENV',
    ...(contract.verify?.env_keys || []),
    ...(deps?.env_keys || []),
    ...Object.keys(check.binding?.env || {})
  ])].sort();
  const denoisedEnv = Object.fromEntries(envKeys.map(key => [
    key,
    io.hash(String(check.binding?.env?.[key] ?? env[key] ?? ''))
  ]));

  const cmd = check.binding?.command;
  const cmdEnv = process.platform === 'win32' && check.binding?.env
    ? { ...env, ...check.binding.env }
    : env;
  const npmCli = cmd && check.binding?.shell !== true ? windowsNpmCli(cmd, cmdEnv) : null;
  const shell = process.platform === 'win32' ? env.ComSpec || env.COMSPEC || 'cmd.exe' : '/bin/sh';
  const resolvedCmd = check.binding?.shell === true && cmd === options.cmd
    ? executable(shell, env)
    : npmCli || (cmd ? resolveCommand(execRoot, cmd, env) : null);
  let cmdIdentity = null;
  if (resolvedCmd && fs.existsSync(resolvedCmd)) {
    const stat = fs.statSync(resolvedCmd);
    // Avoid hashing huge system binaries (>32 MiB) on every status check; bind path + size + mtime
    cmdIdentity = stat.size <= 32 * 1024 * 1024
      ? io.hashFile(resolvedCmd).sha256
      : io.hash({ path: path.basename(resolvedCmd), size: stat.size, mtimeMs: stat.mtimeMs });
  }

  const runnerFiles = ['owk-verify.cjs', 'owk-journeys.cjs', 'workflow-io.cjs', 'workflow-storage.cjs', ...(check.kind === 'api' ? ['run-api-tests.cjs'] : [])];
  const runnerHash = io.hash(runnerFiles.map(name => {
    const f = path.join(__dirname, name);
    return [name, fs.existsSync(f) ? io.hashFile(f).sha256 : null];
  }));

  const inputFingerprint = io.hash({
    source: selected,
    check,
    runner: runnerHash
  });
  const environmentFingerprint = io.hash({
    env: denoisedEnv,
    runtime: process.version,
    platform: process.platform,
    arch: process.arch,
    executor_identity: cmdIdentity,
    context: options.environment_context || {}
  });

  return {
    input_fingerprint: inputFingerprint,
    environment_fingerprint: environmentFingerprint,
    dependency_mode: deps?.complete ? 'declared' : 'git_filtered',
    env_keys: envKeys
  };
}

function diagnostic(text) {
  return String(text || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\b\d{4}-\d\d-\d\d[T ][\d:.+Z-]+\b/g, '<time>')
    .replace(/\b(?:duration|elapsed)[:= ]+\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, 'duration=<time>')
    .trim();
}

function getDotted(object, dotted) {
  return String(dotted).replace(/^\$\.?/, '').split('.').filter(Boolean).reduce((value, key) => value?.[key], object);
}

function evaluateMetric(check, raw, data) {
  const metric = check.metric;
  const value = getDotted(data, metric.path);
  const observed = metric.observed_at_path ? Date.parse(getDotted(data, metric.observed_at_path)) : Date.now();
  const fresh = Number.isFinite(observed) && observed <= Date.now() && Date.now() - observed <= check.ttl_ms;
  const ops = { eq: (a, b) => a === b, gt: (a, b) => a > b, gte: (a, b) => a >= b, lt: (a, b) => a < b, lte: (a, b) => a <= b };
  const passed = Number.isFinite(value) && fresh && ops[metric.operator](value, metric.expected);
  return {
    ...raw,
    status: raw.status === 'pass' ? (passed ? 'pass' : 'fail') : raw.status,
    failure_class: passed ? raw.failure_class : 'assertion',
    summary: `指标 ${metric.path}: ${JSON.stringify(value) ?? 'unavailable'}，期望 ${metric.operator} ${metric.expected}${fresh ? '' : '（观测已过期或无效）'}`,
    assertions: [...(raw.assertions || []), { id: 'metric-threshold', expected: metric.expected, actual: value ?? null, passed }]
  };
}

async function runCommand(binding, execRoot, storageCtx, options = {}) {
  const cwd = io.inside(execRoot, binding.cwd || '.');
  const commandName = binding.command;
  // An explicit --cmd is a complete shell expression. Its arguments may contain paths.
  const cmd = (binding.shell === true && options.cmd === commandName) || path.isAbsolute(commandName)
    ? commandName
    : (commandName.includes('/') || commandName.includes('\\'))
      ? io.inside(execRoot, commandName)
      : commandName;
  const env = { ...(options.environment || process.env), ...(binding.env || {}) };
  const rawArgs = binding.args || [];
  const npmCli = process.platform === 'win32' && binding.shell !== true
    ? windowsNpmCli(commandName, env)
    : null;
  const spawnCmd = npmCli ? process.execPath : cmd;
  const spawnArgs = npmCli ? [npmCli, ...rawArgs] : rawArgs;
  const maxBytes = binding.max_output_bytes || 4 * 1024 * 1024;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > 64 * 1024 * 1024) {
    throw new Error('max_output_bytes 必须为 1–67108864');
  }
  const fullLog = logWriter.create(storageCtx, options, binding);

  return new Promise(resolve => {
    let child;
    let stdout = '';
    let stderr = '';
    let retained = 0;
    let truncated = false;
    let timedOut = false;
    let spawnError = null;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        cwd,
        env,
        shell: binding.shell === true,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      resolve({
        status: 'error',
        failure_class: 'infrastructure',
        summary: error.message,
        assertions: [],
        stdout,
        stderr,
        ...fullLog.finish()
      });
      return;
    }

    const timeoutMs = binding.timeout_ms || 120000;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    const forceTimer = setTimeout(() => {
      if (timedOut) child.kill('SIGKILL');
    }, timeoutMs + 1000);
    timer.unref?.();
    forceTimer.unref?.();

    const retain = (chunk, channel) => {
      fullLog.write(channel, chunk);
      const available = Math.max(0, maxBytes - retained);
      const kept = chunk.subarray(0, available).toString('utf8');
      retained += Buffer.byteLength(kept);
      if (channel === 'stdout') stdout += kept;
      else stderr += kept;
      if (chunk.length > available) truncated = true;
    };

    child.stdout.on('data', chunk => retain(chunk, 'stdout'));
    child.stderr.on('data', chunk => retain(chunk, 'stderr'));
    child.once('error', error => { spawnError = error; });
    child.once('exit', () => { clearTimeout(timer); clearTimeout(forceTimer); });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      clearTimeout(forceTimer);
      const expected = binding.expect || {};
      const assertions = [{
        id: 'exit-code',
        expected: expected.exit_code ?? 0,
        actual: exitCode,
        passed: exitCode === (expected.exit_code ?? 0)
      }];
      if (expected.stdout_contains !== undefined) {
        assertions.push({ id: 'stdout-contains', passed: stdout.includes(String(expected.stdout_contains)), expected: expected.stdout_contains });
      }
      if (expected.stderr_not_contains !== undefined) {
        assertions.push({ id: 'stderr-not-contains', passed: !stderr.includes(String(expected.stderr_not_contains)), expected: expected.stderr_not_contains });
      }
      const incompleteAssertion = truncated && (expected.stdout_contains !== undefined || expected.stderr_not_contains !== undefined);
      const status = spawnError || timedOut || signal || incompleteAssertion ? 'error' : assertions.every(a => a.passed) ? 'pass' : 'fail';
      const failureClass = status === 'pass' ? null : status === 'error' ? 'infrastructure' : 'assertion';
      const summary = spawnError?.message
        || (incompleteAssertion ? '输出被截断，无法完整判断输出断言' : null)
        || (timedOut ? `命令超过 ${timeoutMs}ms` : status === 'pass' ? '命令检查通过' : diagnostic(stderr || stdout).slice(0, 1800) || `命令退出 ${exitCode}`);
      resolve({
        status,
        failure_class: failureClass,
        summary,
        assertions,
        stdout,
        stderr,
        exit_code: exitCode,
        signal,
        execution_outcome_unknown: !spawnError && (timedOut || Boolean(signal)),
        output_truncated: truncated,
        ...fullLog.finish()
      });
    });
  });
}

function validateHostResult(result, check) {
  if (!result || !['pass', 'fail', 'blocked', 'error'].includes(result.status) || typeof result.summary !== 'string' || !result.summary.trim()) {
    throw new Error('宿主结果需要明确 status (pass/fail/blocked/error) 与非空 summary');
  }
  if (['pass', 'fail'].includes(result.status) && (!Array.isArray(result.assertions) || !result.assertions.length || result.assertions.some(a => !a.id || typeof a.passed !== 'boolean'))) {
    throw new Error('宿主验证结果需要至少一条真实断言 (id + passed)');
  }
  if (result.status === 'pass' && result.assertions.some(a => !a.passed)) {
    throw new Error('存在失败断言时不能记录为 pass');
  }
  if (result.status === 'pass' && ['browser', 'manual'].includes(check.kind) && (!result.tool || !Array.isArray(result.artifacts) || !result.artifacts.length)) {
    throw new Error('browser/manual 通过结果需要 tool 与至少一个真实证据文件 artifacts');
  }
  if (result.status === 'pass' && check.binding?.type === 'host' && result.tool !== check.binding.tool) {
    throw new Error(`宿主结果工具 (${result.tool}) 与绑定 (${check.binding.tool}) 不一致`);
  }
  if (result.status === 'pass' && check.kind === 'metric' && !result.data) {
    throw new Error('metric 通过结果需要观测 data');
  }
}

async function executeCheck(check, execRoot, storageCtx, options = {}) {
  if (check.binding?.type === 'command') {
    let raw = await runCommand(check.binding, execRoot, storageCtx, options);
    if (check.kind === 'metric' && raw.status === 'pass') {
      try { raw = evaluateMetric(check, raw, JSON.parse(raw.stdout)); }
      catch { raw = { ...raw, status: 'error', failure_class: 'protocol', summary: 'metric 命令必须输出有效 JSON' }; }
    }
    return raw;
  }
  if (check.kind === 'file') {
    const file = storage.resolveArtifact({ ...storageCtx, root: execRoot }, check.binding.path);
    const expected = check.binding.expect;
    const exists = fs.existsSync(file);
    const assertions = [];
    if (expected.exists !== undefined) assertions.push({ id: 'file-exists', passed: exists === expected.exists });
    if (expected.contains !== undefined) assertions.push({ id: 'file-contains', passed: exists && fs.readFileSync(file, 'utf8').includes(expected.contains) });
    if (expected.sha256 !== undefined) assertions.push({ id: 'file-sha256', passed: exists && io.hashFile(file).sha256 === expected.sha256 });
    if (!assertions.length) throw new Error('file expect 不包含支持的属性');
    const passed = assertions.every(a => a.passed);
    return { status: passed ? 'pass' : 'fail', failure_class: passed ? null : 'assertion', assertions, summary: `文件属性检查: ${check.binding.path}` };
  }
  if (check.kind === 'api') {
    const api = require('./run-api-tests.cjs');
    const plan = io.readJson(io.inside(execRoot, check.binding.plan));
    const detail = await api.executePlan(plan, {
      environment: plan.environment.name,
      allowHosts: check.binding.allow_hosts,
      env: options.environment || process.env,
      fetchImpl: options.fetchImpl
    });
    const passed = detail.summary.failed === 0;
    return {
      status: passed ? 'pass' : 'fail',
      failure_class: passed ? null : 'assertion',
      summary: `API ${detail.summary.passed}/${detail.summary.total} 通过`,
      assertions: detail.cases.map(c => ({ id: c.id, passed: c.status === 'pass' })),
      detail,
      stdout: JSON.stringify(detail, null, 2),
      passed_after_retry: detail.cases.some(c => c.attempts > 1)
    };
  }
  if (typeof options.executors?.[check.kind] === 'function') {
    let raw = await options.executors[check.kind](check, { root: execRoot });
    validateHostResult(raw, check);
    if (check.kind === 'metric') raw = evaluateMetric(check, raw, raw.data);
    return raw;
  }
  return {
    status: 'blocked',
    failure_class: 'host_required',
    summary: `需要宿主工具 (${check.binding?.tool || check.kind}) 执行并通过 owk verify begin/record 回传证据`,
    assertions: []
  };
}

function collectSecrets(check, options = {}) {
  return [
    ...Object.entries({ ...process.env, ...options.environment, ...check.binding?.env })
      .filter(([key]) => /token|secret|password|passwd|api.?key|authorization/i.test(key))
      .map(([, value]) => value),
    ...(options.secrets || [])
  ];
}

function persistCheckReceipt(execRoot, storageCtx, check, fingerprints, raw, meta = {}, options = {}) {
  const secrets = collectSecrets(check, options);
  let logRef = raw.full_log_ref || null;
  let logSha256 = raw.full_log_sha256 || null;

  if (!logRef) {
    logRef = storage.reference(storageCtx, `logs/${meta.run_id}.log`);
    const text = `${raw.stdout || ''}\n${raw.stderr || ''}${raw.output_truncated ? '\n[OUTPUT_TRUNCATED]\n' : ''}`;
    const target = storage.resolveReference(storageCtx, logRef);
    io.atomic(target, io.redact(text, secrets));
    logSha256 = io.hashFile(target).sha256;
  }

  const artifacts = [];
  for (const item of raw.artifacts || []) {
    const ref = typeof item === 'string' ? item : item.path;
    const resolved = storage.resolveArtifact({ ...storageCtx, root: execRoot }, ref);
    if (!fs.existsSync(resolved)) throw new Error(`证据文件不存在: ${ref}`);
    artifacts.push({ path: ref, sha256: io.hashFile(resolved).sha256 });
  }

  // Structural value-only redaction on diagnostic text fields — never mutates status/enums/JSON structure.
  const receipt = {
    schema_version: '3.0',
    run_id: meta.run_id,
    ticket_id: meta.ticket_id || null,
    commit: meta.commit || null,
    tree_sha: meta.tree_sha || null,
    ...(meta.release_id ? { release_id: meta.release_id } : {}),
    ...(meta.adhoc_context ? { adhoc_context: meta.adhoc_context, command_hash: meta.command_hash } : {}),
    suite: check.suite || 'development',
    check_id: check.id,
    kind: check.kind,
    required: check.required !== false,
    status: raw.status,
    failure_class: raw.failure_class || null,
    summary: io.redact(raw.summary || '', secrets),
    assertions: io.redactValue(raw.assertions || [], secrets),
    tool: raw.tool || check.binding?.tool || null,
    input_fingerprint: fingerprints.input_fingerprint,
    environment_fingerprint: fingerprints.environment_fingerprint,
    dependency_mode: fingerprints.dependency_mode,
    env_keys: fingerprints.env_keys,
    log_ref: logRef,
    log_sha256: logSha256,
    log_complete: raw.log_complete ?? !raw.output_truncated,
    output_truncated: raw.output_truncated === true,
    redacted_oversized_lines: raw.redacted_oversized_lines || 0,
    artifacts,
    passed_after_retry: raw.passed_after_retry === true,
    detail: raw.detail ? io.redactValue(raw.detail, secrets) : undefined,
    started_at: meta.started_at,
    finished_at: new Date().toISOString()
  };

  if (receipt.status !== 'pass') {
    receipt.failure_fingerprint = io.hash({
      check_id: receipt.check_id,
      failure_class: receipt.failure_class,
      failed_assertions: receipt.assertions.filter(a => !a.passed),
      diagnostic: diagnostic(receipt.summary)
    });
  }

  io.atomic(receiptFile(storageCtx, receipt.run_id), receipt);
  return receipt;
}

function isReceiptFresh(receipt, currentFp, check, execRoot, storageCtx, now = Date.now()) {
  if (!receipt) return false;
  if (receipt.input_fingerprint !== currentFp.input_fingerprint) return false;
  if (receipt.environment_fingerprint !== currentFp.environment_fingerprint) return false;
  if (check.ttl_ms) {
    const fin = Date.parse(receipt.finished_at);
    if (!Number.isFinite(fin) || fin > now || now - fin > check.ttl_ms) return false;
  }
  if (receipt.log_ref) {
    try {
      const f = storage.resolveReference(storageCtx, receipt.log_ref);
      if (io.hashFile(f).sha256 !== receipt.log_sha256) return false;
    } catch { return false; }
  }
  for (const art of receipt.artifacts || []) {
    try {
      const f = storage.resolveArtifact({ ...storageCtx, root: execRoot }, art.path);
      if (io.hashFile(f).sha256 !== art.sha256) return false;
    } catch { return false; }
  }
  return true;
}

// Compare source, runtime and environment without persisting an arbitrary shell command.
function adhocContext(root, ctx, contract, snapshot, options) {
  return io.hash(computeFingerprints(root, ctx, contract, { kind: 'command' }, snapshot, options));
}

function selectChecks(contract, options = {}) {
  const journey = journeys.select(contract, options);
  if (journey) options = { ...options, checkIds: journey.checks };
  if (options.cmd) {
    if (options.checkIds?.length) throw new Error('--cmd 与 --check 不能合用');
    const adhoc = {
      id: options.checkId || 'adhoc-cmd',
      kind: 'command',
      suite: options.suite || 'development',
      required: true,
      idempotent: true,
      binding: { type: 'command', command: options.cmd, args: [], shell: true }
    };
    return [adhoc];
  }
  const suite = options.suite || 'development';
  let list = (contract.verify?.checks || []).filter(c => (c.suite || 'development') === suite);
  if (options.checkIds && options.checkIds.length) {
    const wanted = new Set(options.checkIds);
    const unknown = [...wanted].filter(id => !list.some(c => c.id === id));
    if (unknown.length) throw new Error('未知检查项 (' + suite + '): ' + unknown.join(', '));
    list = list.filter(c => wanted.has(c.id));
  }
  return list;
}

function loadAllReceipts(storageCtx) {
  const idx = loadIndex(storageCtx);
  const out = [];
  for (const item of idx.runs) {
    const file = receiptFile(storageCtx, item.run_id);
    if (fs.existsSync(file)) out.push(io.readJson(file));
  }
  return out;
}

function upsertIndexEntry(storageCtx, receipt) {
  const idx = loadIndex(storageCtx);
  const nextEntry = {
    run_id: receipt.run_id,
    ticket_id: receipt.ticket_id || null,
    commit: receipt.commit || null,
    suite: receipt.suite,
    check_id: receipt.check_id,
    status: receipt.status,
    finished_at: receipt.finished_at || receipt.started_at
  };
  const pos = idx.runs.findIndex(r => r.run_id === receipt.run_id);
  // Host completions arrive independently of the order in which they began.
  if (pos >= 0) idx.runs.splice(pos, 1);
  idx.runs.push(nextEntry);
  saveIndex(storageCtx, idx);
}

function waitingFor(r, check, fp, releaseId) {
  return r.status === 'waiting_host' && check.binding?.type === 'host' &&
    r.check_id === check.id && r.suite === check.suite &&
    (r.release_id || null) === (releaseId || null) &&
    r.input_fingerprint === fp.input_fingerprint && r.environment_fingerprint === fp.environment_fingerprint;
}

function pendingId(ctx, contract, suite, snapshot) {
  if (!contract.release) return null;
  return require('./owk-release.cjs').pendingDelivery(ctx, contract, suite, snapshot)?.release_id || null;
}

async function run(root, options = {}) {
  const execRoot = fs.realpathSync(path.resolve(root));
  const storageCtx = storage.resolve(options.storageRoot || execRoot);
  const loaded = projectLoader.load(execRoot);
  const contract = loaded.contract;
  const selected = selectChecks(contract, options);
  const suite = options.suite || 'development';

  if (!selected.length) {
    return {
      schema_version: '3.0',
      operation: 'verify',
      suite,
      zero_config: loaded.zero_config,
      passed: false,
      checks: [],
      message: loaded.zero_config
        ? '未找到 .owk/project.json；请传 --cmd "<命令>" 临时验证，或运行 owk init-project 生成项目契约。'
        : `suite "${suite}" 下未声明检查项。`,
      exit_code: 3
    };
  }

  return io.locked(storageCtx.v3Root, async () => {
    const snapshot = io.sourceSnapshot(execRoot);
    const fullSuite = !options.cmd && !options.checkIds?.length && !options.journey;
    const releaseId = fullSuite ? pendingId(storageCtx, contract, suite, snapshot) : null;
    if (options.releaseId && options.releaseId !== releaseId) {
      return { operation: 'verify', suite, passed: false, checks: [], message: '发布基线已变化，停止回写', exit_code: 3 };
    }
    const existingReceipts = loadAllReceipts(storageCtx).filter(r =>
      r.suite === suite && (!releaseId || r.release_id === releaseId) &&
      (!loaded.zero_config || (r.ticket_id === (options.ticket || null) &&
        r.commit === snapshot.commit && r.tree_sha === snapshot.tree_sha &&
        r.command_hash === io.hash(options.cmd))));
    const results = [];
    const incidentIds = [];
    const hardeningAlerts = [];

    for (const check of selected) {
      const fp = computeFingerprints(execRoot, storageCtx, contract, check, snapshot, options);
      // Check for waiting_host pending run
      const pending = existingReceipts.find(r => waitingFor(r, check, fp, releaseId));
      if (pending) {
        results.push({
          check_id: check.id,
          kind: check.kind,
          required: check.required !== false,
          status: 'waiting_host',
          run_id: pending.run_id,
          reused: false,
          summary: '存在待回传宿主验证，请通过 owk verify record 提交真实证据'
        });
        continue;
      }

      // Reuse valid fresh passing receipt unless --force
      const freshPass = !options.force && existingReceipts.filter(r => r.check_id === check.id).at(-1);
      if (freshPass?.status === 'pass' && isReceiptFresh(freshPass, fp, check, execRoot, storageCtx)) {
        results.push({
          check_id: check.id,
          kind: check.kind,
          required: check.required !== false,
          status: 'pass',
          run_id: freshPass.run_id,
          reused: true,
          summary: freshPass.summary,
          log_ref: freshPass.log_ref,
          artifacts: freshPass.artifacts
        });
        continue;
      }

      const attempts = check.retry?.attempts || 1;
      let latestReceipt = null;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const runId = `vr-${crypto.randomUUID().slice(0, 12)}`;
        const startedAt = new Date().toISOString();
        let raw;
        try {
          raw = await executeCheck(check, execRoot, storageCtx, options);
        } catch (error) {
          raw = { status: 'error', failure_class: 'infrastructure', summary: error.message, assertions: [] };
        }
        // Re-check input stability after execution
        const afterSnapshot = io.sourceSnapshot(execRoot);
        const afterFp = computeFingerprints(execRoot, storageCtx, contract, check, afterSnapshot, options);
        if (afterFp.input_fingerprint !== fp.input_fingerprint) {
          raw = { ...raw, status: 'blocked', failure_class: 'input_changed', summary: '验证执行期间相关源码或配置发生变化，需要复验' };
        }
        latestReceipt = persistCheckReceipt(execRoot, storageCtx, check, fp, raw, {
          run_id: runId,
          ticket_id: options.ticket || null,
          commit: snapshot.commit,
          tree_sha: snapshot.tree_sha,
          release_id: releaseId,
          command_hash: options.cmd ? io.hash(options.cmd) : null,
          adhoc_context: loaded.zero_config && options.cmd
            ? adhocContext(execRoot, storageCtx, contract, snapshot, options) : null,
          started_at: startedAt
        }, options);
        upsertIndexEntry(storageCtx, latestReceipt);
        if (latestReceipt.status === 'pass' || latestReceipt.failure_class !== 'infrastructure' || attempt === attempts) break;
      }

      if (options.recordIncidents !== false && latestReceipt.required && ['fail', 'error'].includes(latestReceipt.status)) {
        const inc = incidents.recordIncident(storageCtx, {
          trigger: suite === 'post_deploy' ? 'deploy_smoke_failure' : 'verify_failure',
          severity: 'important',
          category: latestReceipt.failure_class || 'verification',
          key_path: check.binding?.path || check.binding?.plan || null,
          ticket_id: options.ticket || null,
          commit: snapshot.commit,
          check_id: check.id,
          summary: `${check.id}: ${latestReceipt.summary}`,
          evidence_refs: [latestReceipt.log_ref, ...(latestReceipt.artifacts || []).map(a => a.path)].filter(Boolean)
        });
        incidentIds.push(inc.incident_id);
        const alert = require('./owk-harden.cjs').buildHardeningAlert(storageCtx, inc);
        if (alert) hardeningAlerts.push(alert);
      }

      results.push({
        check_id: check.id,
        kind: check.kind,
        required: check.required !== false,
        status: latestReceipt.status,
        failure_class: latestReceipt.failure_class,
        run_id: latestReceipt.run_id,
        reused: false,
        summary: latestReceipt.summary,
        log_ref: latestReceipt.log_ref,
        artifacts: latestReceipt.artifacts
      });
    }

    const requiredResults = results.filter(r => r.required);
    const hasBlocked = requiredResults.some(r => ['blocked', 'waiting_host'].includes(r.status));
    const hasError = requiredResults.some(r => r.status === 'error');
    const passed = requiredResults.length > 0 && requiredResults.every(r => r.status === 'pass');
    const exitCode = hasBlocked ? 3 : hasError ? 2 : passed ? 0 : 1;

    const releaseReconciled = releaseId
      ? require('./owk-release.cjs').reconcilePostVerify(storageCtx, suite, { ...options, execRoot, releaseId })
      : null;

    return {
      schema_version: '3.0',
      operation: 'verify',
      project: contract.project,
      zero_config: loaded.zero_config,
      ticket_id: options.ticket || null,
      commit: snapshot.commit,
      tree_sha: snapshot.tree_sha,
      dirty: snapshot.dirty,
      suite,
      passed,
      checks: results,
      journeys: options.cmd ? [] : journeys.report(contract, results, suite)
        .filter(j => !options.journey || j.id === options.journey),
      incident_ids: incidentIds,
      hardening_alerts: hardeningAlerts,
      release_reconciled: releaseReconciled,
      exit_code: exitCode
    };
  });
}

async function begin(root, checkId, options = {}) {
  const execRoot = fs.realpathSync(path.resolve(root));
  const storageCtx = storage.resolve(options.storageRoot || execRoot);
  const loaded = projectLoader.load(execRoot);
  const check = (loaded.contract.verify?.checks || []).find(c => c.id === checkId);
  if (!check || check.binding?.type !== 'host') {
    throw new Error(`begin 仅用于已在 .owk/project.json 中声明的 host 检查: ${checkId}`);
  }
  return io.locked(storageCtx.v3Root, async () => {
    const snapshot = io.sourceSnapshot(execRoot);
    const fp = computeFingerprints(execRoot, storageCtx, loaded.contract, check, snapshot, options);
    const releaseId = pendingId(storageCtx, loaded.contract, check.suite, snapshot);
    const pending = loadAllReceipts(storageCtx).find(r => waitingFor(r, check, fp, releaseId));
    if (pending) throw new Error('HOST_ALREADY_PENDING: 请先回传或取消 ' + pending.run_id);
    const runId = `vr-${crypto.randomUUID().slice(0, 12)}`;
    const startedAt = new Date().toISOString();
    const pendingReceipt = {
      schema_version: '3.0',
      run_id: runId,
      ticket_id: options.ticket || null,
      commit: snapshot.commit,
      tree_sha: snapshot.tree_sha,
      suite: check.suite || 'development',
      check_id: check.id,
      kind: check.kind,
      required: check.required !== false,
      status: 'waiting_host',
      release_id: releaseId,
      tool: check.binding.tool,
      input_fingerprint: fp.input_fingerprint,
      environment_fingerprint: fp.environment_fingerprint,
      dependency_mode: fp.dependency_mode,
      env_keys: fp.env_keys,
      started_at: startedAt,
      finished_at: null
    };
    io.atomic(receiptFile(storageCtx, runId), pendingReceipt);
    upsertIndexEntry(storageCtx, pendingReceipt);
    return {
      schema_version: '3.0',
      operation: 'verify.begin',
      release_id: releaseId,
      run_id: runId,
      check_id: check.id,
      suite: check.suite,
      tool: check.binding.tool,
      guide: check.binding.guide || null,
      journeys: io.redactValue(loaded.contract.verify.journeys.filter(j => j.checks.includes(check.id))),
      fingerprints: fp,
      exit_code: 0
    };
  });
}

async function cancel(root, runId, reason, options = {}) {
  if (typeof reason !== 'string' || !reason.trim()) throw new Error('取消需要 --reason');
  const ctx = storage.resolve(options.storageRoot || root);
  return io.locked(ctx.v3Root, async () => {
    const file = receiptFile(ctx, runId);
    const pending = io.readJson(file);
    if (pending.status !== 'waiting_host') throw new Error('只能取消待回传检查');
    const receipt = { ...pending, status: 'blocked', failure_class: 'cancelled',
      finished_at: new Date().toISOString(), summary: io.redact(reason.trim()) };
    io.atomic(file, receipt);
    upsertIndexEntry(ctx, receipt);
    return { operation: 'verify.cancel', receipt, exit_code: 0 };
  });
}

async function record(root, runId, rawInput, options = {}) {
  const execRoot = fs.realpathSync(path.resolve(root));
  const storageCtx = storage.resolve(options.storageRoot || execRoot);
  const loaded = projectLoader.load(execRoot);

  return io.locked(storageCtx.v3Root, async () => {
    const file = receiptFile(storageCtx, runId);
    if (!fs.existsSync(file)) throw new Error(`找不到对应的宿主验证 run_id: ${runId}`);
    const existing = io.readJson(file);
    if (existing.status !== 'waiting_host') {
      throw new Error(`run_id ${runId} 状态为 ${existing.status}，不可重复提交`);
    }
    const check = (loaded.contract.verify?.checks || []).find(c => c.id === existing.check_id);
    if (!check) throw new Error(`检查定义已从 .owk/project.json 移除: ${existing.check_id}`);

    validateHostResult(rawInput, check);
    let evaluatedRaw = rawInput;
    if (check.kind === 'metric' && evaluatedRaw.status === 'pass') {
      evaluatedRaw = evaluateMetric(check, evaluatedRaw, evaluatedRaw.data);
    }

    const afterSnapshot = io.sourceSnapshot(execRoot);
    const afterFp = computeFingerprints(execRoot, storageCtx, loaded.contract, check, afterSnapshot, options);
    const releaseId = pendingId(storageCtx, loaded.contract, check.suite, afterSnapshot);
    if ((existing.release_id || null) !== releaseId ||
        afterFp.input_fingerprint !== existing.input_fingerprint ||
        afterFp.environment_fingerprint !== existing.environment_fingerprint) {
      evaluatedRaw = { ...evaluatedRaw, status: 'blocked', failure_class: 'input_changed', summary: '宿主验证期间相关源码或配置已变化，需要复验' };
    }

    const committed = persistCheckReceipt(execRoot, storageCtx, check, {
      input_fingerprint: existing.input_fingerprint,
      environment_fingerprint: existing.environment_fingerprint,
      dependency_mode: existing.dependency_mode,
      env_keys: existing.env_keys
    }, evaluatedRaw, {
      run_id: existing.run_id,
      ticket_id: existing.ticket_id,
      release_id: existing.release_id,
      commit: existing.commit,
      tree_sha: existing.tree_sha,
      started_at: existing.started_at
    }, options);
    upsertIndexEntry(storageCtx, committed);

    let incidentId = null;
    if (committed.required && ['fail', 'error'].includes(committed.status)) {
      const inc = incidents.recordIncident(storageCtx, {
        trigger: committed.suite === 'post_deploy' ? 'deploy_smoke_failure' : 'verify_failure',
        severity: 'important',
        category: committed.failure_class || 'host_verification',
        ticket_id: committed.ticket_id,
        commit: committed.commit,
        check_id: committed.check_id,
        summary: `${committed.check_id}: ${committed.summary}`,
        evidence_refs: [committed.log_ref, ...(committed.artifacts || []).map(a => a.path)].filter(Boolean)
      });
      incidentId = inc.incident_id;
    }

    const releaseReconciled = releaseId && existing.release_id === releaseId
      ? require('./owk-release.cjs').reconcilePostVerify(storageCtx, committed.suite, { ...options, execRoot, releaseId })
      : null;

    const exitCode = committed.status === 'blocked' ? 3 : committed.status === 'error' ? 2 : committed.status === 'pass' ? 0 : 1;
    return {
      schema_version: '3.0',
      operation: 'verify.record',
      receipt: committed,
      incident_id: incidentId,
      release_reconciled: releaseReconciled,
      exit_code: exitCode
    };
  });
}

function status(root, options = {}) {
  const execRoot = fs.realpathSync(path.resolve(root));
  const storageCtx = storage.resolve(options.storageRoot || execRoot);
  const loaded = projectLoader.load(execRoot);
  const contract = loaded.contract;
  const suite = options.suite || 'development';
  const snapshot = io.sourceSnapshot(execRoot);
  const allReceipts = loadAllReceipts(storageCtx);
  const selected = (contract.verify?.checks || []).filter(c => (c.suite || 'development') === suite);

  const releaseId = options.releaseId || pendingId(storageCtx, contract, suite, snapshot);
  const pendingHostChecks = [];
  const obsoleteHostChecks = [];
  const fingerprints = new Map(selected.map(c => [c.id,
    computeFingerprints(execRoot, storageCtx, contract, c, snapshot, options)]));
  for (const r of allReceipts) {
    if (r.status !== 'waiting_host' || r.suite !== suite) continue;
    const check = selected.find(c => c.id === r.check_id);
    const active = check && waitingFor(r, check, fingerprints.get(check.id), releaseId);
    (active ? pendingHostChecks : obsoleteHostChecks).push({
      run_id: r.run_id, check_id: r.check_id, suite: r.suite, tool: r.tool, started_at: r.started_at
    });
  }

  const checks = selected.map(check => {
    const fp = fingerprints.get(check.id);
    const matching = allReceipts.filter(r => r.suite === suite && r.check_id === check.id &&
      r.status !== 'waiting_host' && (!releaseId || r.release_id === releaseId) &&
      (r.failure_class !== 'cancelled' || (r.input_fingerprint === fp.input_fingerprint &&
        r.environment_fingerprint === fp.environment_fingerprint)));
    const pending = pendingHostChecks.find(r => r.check_id === check.id);
    if (pending) {
      return { check_id: check.id, kind: check.kind, required: check.required !== false, status: 'waiting_host', run_id: pending.run_id, fresh: false, summary: '宿主验证在途，等待 record 回传' };
    }
    const fresh = matching.at(-1);
    const matchesDelivery = !options.stepsFinishedAt || (fresh &&
      fresh.commit === snapshot.commit && fresh.tree_sha === snapshot.tree_sha &&
      Date.parse(fresh.started_at) >= Date.parse(options.stepsFinishedAt));
    if (matchesDelivery && isReceiptFresh(fresh, fp, check, execRoot, storageCtx)) {
      return { check_id: check.id, kind: check.kind, required: check.required !== false, status: fresh.status, failure_class: fresh.failure_class, run_id: fresh.run_id, fresh: true, summary: fresh.summary, log_ref: fresh.log_ref, artifacts: fresh.artifacts };
    }
    const last = fresh;
    return {
      check_id: check.id,
      kind: check.kind,
      required: check.required !== false,
      status: last ? 'stale' : 'not_run',
      run_id: last?.run_id || null,
      fresh: false,
      summary: last ? '上次验证证据已因源码/环境/TTL 失效，需要复验' : '尚无验证记录'
    };
  });

  // Also include recent ad-hoc receipts for zero-config repos when no contract checks exist
  const adhocRecent = loaded.zero_config
    ? allReceipts.filter(r => r.adhoc_context && r.suite === suite && r.ticket_id === (options.ticket || null) &&
        r.commit === snapshot.commit && r.tree_sha === snapshot.tree_sha &&
        (!options.cmd || r.command_hash === io.hash(options.cmd)))
    : [];

  // In a named ticket a second, different command cannot clear a failed
  // check. Re-running that check replaces only its own previous outcome.
  const context = adhocRecent.length && adhocContext(execRoot, storageCtx, contract, snapshot, options);
  const latest = new Map();
  for (const r of adhocRecent) {
    if (r.adhoc_context === context && r.command_hash) latest.set(options.ticket ? r.command_hash : 'latest', r);
  }
  // A gate may require an additional command, but never narrow the ticket to
  // that one success. A filtered status query is informational only.
  const expected = options.expectedCommand && io.hash(options.expectedCommand);
  const adhocPassed = latest.size > 0 && adhocRecent.at(-1).adhoc_context === context &&
    (!expected || [...latest.values()].some(r => r.command_hash === expected)) &&
    [...latest.values()].every(r => r.status === 'pass' && isReceiptFresh(r, r, {}, execRoot, storageCtx));
  const requiredChecks = checks.filter(c => c.required);
  const passed = requiredChecks.length > 0
    ? requiredChecks.every(c => c.status === 'pass') && pendingHostChecks.length === 0
    : (adhocPassed && pendingHostChecks.length === 0);

  return {
    schema_version: '3.0',
    operation: 'verify.status',
    project: contract.project,
    zero_config: loaded.zero_config,
    commit: snapshot.commit,
    tree_sha: snapshot.tree_sha,
    dirty: snapshot.dirty,
    suite,
    passed,
    pending_host_checks: pendingHostChecks,
    obsolete_host_checks: obsoleteHostChecks,
    journeys: journeys.report(contract, checks, suite),
    checks,
    adhoc_receipts: adhocRecent.map(r => ({ run_id: r.run_id, check_id: r.check_id, status: r.status, summary: r.summary, finished_at: r.finished_at })),
    exit_code: 0
  };
}

module.exports = {
  run,
  begin,
  cancel,
  record,
  status,
  computeFingerprints,
  isReceiptFresh,
  validateHostResult,
  loadAllReceipts,
  receiptFile
};
