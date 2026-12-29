const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const io = require('./workflow-io.cjs');
const storage = require('./workflow-storage.cjs');
const projectLoader = require('./owk-project.cjs');
const scan = require('./release-secret-scan.cjs');
const verifyEngine = require('./owk-verify.cjs');
const incidents = require('./owk-incidents.cjs');

function releasesDir(p) {
  return io.inside(p.v3Root, 'releases');
}

function checkReceiptFile(p, action) {
  return io.inside(releasesDir(p), `release-check-${action}.json`);
}

function latestReleaseFile(p, action) {
  return io.inside(releasesDir(p), `latest-${action}.json`);
}

// The active delivery spans both directions. A rollback must invalidate a
// pending deployment before any of its external steps can take effect.
function activeFile(p) {
  return io.inside(releasesDir(p), 'active-delivery.json');
}

function pendingDelivery(ctx, contract, suite, snapshot) {
  const cfg = contract.release;
  if (!cfg || snapshot.dirty ||
      (suite !== cfg.post_deploy_suite && suite !== cfg.post_rollback_suite)) return null;
  const ref = io.readJson(activeFile(ctx), null);
  if (!ref?.release_id || !['deploy', 'rollback'].includes(ref.action)) return null;
  const receipt = io.readJson(releaseReceiptFile(ctx, ref.release_id), null);
  const expected = ref.action === 'deploy' ? cfg.post_deploy_suite : cfg.post_rollback_suite;
  if (!receipt?.steps_completed || !receipt.steps?.at(-1)?.finished_at ||
      receipt.delivery_status !== 'pending_post_verify' ||
      receipt.release_id !== ref.release_id || receipt.action !== ref.action ||
      receipt.post_suite !== suite || suite !== expected || receipt.target !== cfg.target ||
      receipt.commit !== snapshot.commit || receipt.tree !== snapshot.tree_sha) return null;
  return receipt;
}

function releaseReceiptFile(p, releaseId) {
  if (!/^[A-Za-z0-9._-]+$/.test(releaseId || '')) throw new Error(`非法 release_id: ${releaseId}`);
  return io.inside(releasesDir(p), `${releaseId}.json`);
}

function scannerHash() {
  return io.hash(['release-secret-scan.cjs', 'owk-release.cjs'].map(f => io.hashFile(path.join(__dirname, f)).sha256));
}

function selectSteps(contract, stepIds, action) {
  if (!contract.release || !contract.release.steps.length) {
    throw new Error('RELEASE_STEPS_MISSING: 请在 .owk/project.json 中声明 release.steps');
  }
  let steps = contract.release.steps;
  if (stepIds && stepIds.length) {
    const wanted = new Set(stepIds);
    steps = steps.filter(s => wanted.has(s.id));
    if (steps.length !== wanted.size) throw new Error('RELEASE_STEP_UNKNOWN: 指定了不存在的发布步骤');
  }
  if (action === 'rollback') {
    for (const step of steps) {
      if (!step.rollback) throw new Error(`RELEASE_ROLLBACK_BINDING_MISSING: 步骤 ${step.id} 未配置 rollback 命令`);
    }
  }
  return steps;
}

function resolveStepArtifact(root, step, action) {
  if (!step.secret_scan) return null;
  const raw = action === 'rollback' ? step.rollback_artifact : step.artifact;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`RELEASE_ARTIFACT_REQUIRED: 步骤 ${step.id} (${action}) 缺少产物路径`);
  }
  return io.assertSafeAbsolutePath(path.resolve(root, raw));
}

function inspectRelease(root, steps, action) {
  const id = scan.identity(root);
  if (id.dirty) throw new Error('RELEASE_SOURCE_DIRTY');
  const pol = scan.policy(root);
  const policyHash = io.hash(pol);
  const scanHash = scannerHash();

  const sourceScan = scan.source(root, 'worktree');
  const historyScan = scan.source(root, 'history');

  const stepScans = [];
  for (const step of steps) {
    const artPath = resolveStepArtifact(root, step, action);
    if (!artPath) {
      stepScans.push({
        id: step.id,
        secret_scan: false,
        artifact: null,
        artifact_sha256: null,
        passed: true,
        step_hash: io.hash({ action, step })
      });
      continue;
    }
    const first = scan.artifact(artPath, pol);
    const second = scan.artifact(artPath, pol);
    if (first.artifact_sha256 !== second.artifact_sha256) throw new Error('RELEASE_INPUT_CHANGED');
    stepScans.push({
      id: step.id,
      secret_scan: true,
      artifact: first.artifact,
      artifact_sha256: first.artifact_sha256,
      scanned_files: first.scanned_files,
      scanned_bytes: first.scanned_bytes,
      passed: first.passed,
      findings: first.findings,
      step_hash: io.hash({ action, step })
    });
  }

  const afterId = scan.identity(root);
  if (afterId.dirty || afterId.commit !== id.commit || afterId.tree !== id.tree) {
    throw new Error('RELEASE_INPUT_CHANGED');
  }

  const passed = sourceScan.passed && historyScan.passed && stepScans.every(s => s.passed);
  return {
    schema_version: '3.0',
    action,
    commit: id.commit,
    tree: id.tree,
    scanner_hash: scanHash,
    policy_hash: policyHash,
    steps_hash: io.hash(stepScans.map(s => ({ id: s.id, step_hash: s.step_hash, artifact: s.artifact, artifact_sha256: s.artifact_sha256 }))),
    checked_at: new Date().toISOString(),
    passed,
    source: sourceScan,
    history: historyScan,
    steps: stepScans
  };
}

// Atomic temp-dir staging so interrupted copies never poison future releases!
function stageArtifactAtomically(p, sourceArtifact, expectedSha256, pol) {
  const parentDir = io.inside(p.v3Root, `release-artifacts/${expectedSha256}`);
  const finalPath = path.join(parentDir, path.basename(sourceArtifact));

  if (fs.existsSync(finalPath)) {
    const existing = scan.artifact(finalPath, pol);
    if (existing.passed && existing.artifact_sha256 === expectedSha256) {
      return finalPath;
    }
    // Self-heal stale or partial directory by replacing atomically
    fs.rmSync(finalPath, { recursive: true, force: true });
  }

  fs.mkdirSync(parentDir, { recursive: true });
  const tempPath = path.join(parentDir, `.staging-${crypto.randomBytes(6).toString('hex')}-${path.basename(sourceArtifact)}`);
  try {
    fs.cpSync(sourceArtifact, tempPath, { recursive: true, force: false, errorOnExist: true });
    const stagedScan = scan.artifact(tempPath, pol);
    if (!stagedScan.passed || stagedScan.artifact_sha256 !== expectedSha256) {
      throw new Error('RELEASE_STAGED_ARTIFACT_CHANGED');
    }
    fs.renameSync(tempPath, finalPath);
    return finalPath;
  } catch (error) {
    if (fs.existsSync(tempPath)) fs.rmSync(tempPath, { recursive: true, force: true });
    throw error;
  }
}

async function check(root, options = {}) {
  const execRoot = fs.realpathSync(path.resolve(root));
  const action = options.action || 'deploy';
  if (!['deploy', 'rollback'].includes(action)) throw new Error('action 必须为 deploy 或 rollback');
  const p = storage.resolve(options.storageRoot || execRoot);
  const loaded = projectLoader.load(execRoot);

  return io.locked(p.v3Root, async () => {
    let report;
    try {
      const steps = selectSteps(loaded.contract, options.stepIds, action);
      report = inspectRelease(execRoot, steps, action);
    } catch (error) {
      const reasonCode = /^RELEASE_[A-Z_]+/.test(error.message) ? error.message.split(':')[0] : 'RELEASE_SCAN_INCOMPLETE';
      report = {
        schema_version: '3.0',
        action,
        passed: false,
        checked_at: new Date().toISOString(),
        reason_code: reasonCode,
        reason: io.redact(error.message)
      };
    }
    io.atomic(checkReceiptFile(p, action), report);
    return {
      ...report,
      operation: 'release.check',
      ticket_id: options.ticket || null,
      exit_code: report.passed ? 0 : 3
    };
  });
}

async function deliver(root, action = 'deploy', options = {}) {
  if (!['deploy', 'rollback'].includes(action)) throw new Error('未知发布动作');
  const execRoot = fs.realpathSync(path.resolve(root));
  const p = storage.resolve(options.storageRoot || execRoot);
  const loaded = projectLoader.load(execRoot);
  const contract = loaded.contract;
  const steps = selectSteps(contract, options.stepIds, action);
  const postSuite = action === 'deploy' ? contract.release.post_deploy_suite : contract.release.post_rollback_suite;

  // Enforce development verification gate before deploy (when development checks exist)
  if (action === 'deploy' && (contract.verify?.checks || []).some(c => (c.suite || 'development') === 'development')) {
    const devVerify = await verifyEngine.run(execRoot, {
      suite: 'development',
      ticket: options.ticket,
      storageRoot: options.storageRoot
    });
    if (!devVerify.passed || devVerify.exit_code !== 0) {
      return {
        schema_version: '3.0',
        operation: `release.${action}`,
        delivery_status: 'not_deployed',
        passed: false,
        reason_code: 'DEVELOPMENT_VERIFY_FAILED',
        dev_verify: devVerify,
        exit_code: devVerify.exit_code || 1
      };
    }
  }

  // Enforce post-delivery checks are declared
  const postChecks = (contract.verify?.checks || []).filter(c => c.suite === postSuite);
  if (!postChecks.length) {
    return {
      schema_version: '3.0',
      operation: `release.${action}`,
      delivery_status: 'not_deployed',
      passed: false,
      blockers: [{ code: 'POST_DELIVERY_CHECK_MISSING', suite: postSuite }],
      exit_code: 3
    };
  }

  // Re-verify secret-scan check receipt and run steps inside lock
  const executed = await io.locked(p.v3Root, async () => {
    const previous = io.readJson(checkReceiptFile(p, action), null);
    const age = Date.now() - Date.parse(previous?.checked_at);
    if (!previous?.passed || !Number.isFinite(age) || age < 0 || age > 24 * 60 * 60 * 1000) {
      return { blocked: true, reason_code: 'RELEASE_SCAN_MISSING_FAILED_OR_EXPIRED', exit_code: 3 };
    }

    let current;
    try {
      current = inspectRelease(execRoot, steps, action);
    } catch (error) {
      const code = /^RELEASE_[A-Z_]+/.test(error.message) ? error.message.split(':')[0] : 'RELEASE_SCAN_INCOMPLETE';
      return { blocked: true, reason_code: code, message: io.redact(error.message), exit_code: 3 };
    }

    for (const key of ['commit', 'tree', 'scanner_hash', 'policy_hash', 'steps_hash']) {
      if (current[key] !== previous[key]) {
        return { blocked: true, reason_code: 'RELEASE_SCAN_STALE', exit_code: 3 };
      }
    }
    if (!current.passed) {
      return { blocked: true, reason_code: 'RELEASE_SECRET_DETECTED', exit_code: 3 };
    }

    const pol = scan.policy(execRoot);
    const stepReceipts = [];
    const releaseId = `rel-${crypto.randomUUID().slice(0, 12)}`;
    const startedAt = new Date().toISOString();
    let overallStepExit = 0;

    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx];
      const stepScan = current.steps[idx];
      const baseBinding = action === 'rollback' ? step.rollback : step.command;
      let stagedPath = null;
      if (step.secret_scan) {
        try {
          stagedPath = stageArtifactAtomically(p, stepScan.artifact, stepScan.artifact_sha256, pol);
        } catch (error) {
          return { blocked: true, reason_code: error.message.split(':')[0], exit_code: 3 };
        }
      }

      const binding = {
        ...baseBinding,
        type: 'command',
        args: (baseBinding.args || []).map(arg => (arg === '{release_artifact}' && stagedPath ? stagedPath : arg)),
        env: {
          ...(baseBinding.env || {}),
          OWK_RELEASE_ACTION: action,
          OWK_RELEASE_STEP: step.id,
          OWK_RELEASE_COMMIT: current.commit,
          ...(stagedPath ? { OWK_RELEASE_ARTIFACT: stagedPath, OWK_RELEASE_SHA256: stepScan.artifact_sha256 } : {})
        }
      };

      const logWriter = require('./workflow-log.cjs');
      const { spawn } = require('child_process');
      if (idx === 0) io.atomic(activeFile(p), { release_id: releaseId, action });
      const stepRes = await runStepCommand(binding, execRoot, p, logWriter, options);
      const stepExit = stepRes.status === 'blocked' ? 3 : stepRes.status === 'error' ? 2 : stepRes.status === 'pass' ? 0 : 1;

      stepReceipts.push({
        step_id: step.id,
        target: step.target,
        status: stepRes.status,
        failure_class: stepRes.failure_class,
        artifact_sha256: stepScan.artifact_sha256,
        staged_artifact: stagedPath,
        summary: io.redact(stepRes.summary),
        log_ref: stepRes.full_log_ref,
        log_sha256: stepRes.full_log_sha256,
        finished_at: new Date().toISOString()
      });

      if (stepExit !== 0) {
        overallStepExit = stepExit;
        break;
      }
    }

    const receipt = {
      schema_version: '3.0',
      release_id: releaseId,
      ticket_id: options.ticket || null,
      action,
      target: contract.release.target,
      commit: current.commit,
      tree: current.tree,
      post_suite: postSuite,
      auto_prune_worktrees: contract.release.auto_prune_worktrees !== false,
      steps_completed: stepReceipts.every(s => s.status === 'pass') && stepReceipts.length === steps.length,
      delivery_status: overallStepExit === 0 ? 'pending_post_verify' : 'deployment_failed',
      steps: stepReceipts,
      post_verify: null,
      worktree_cleanup: null,
      started_at: startedAt,
      updated_at: new Date().toISOString()
    };
    io.atomic(releaseReceiptFile(p, releaseId), receipt);
    io.atomic(latestReleaseFile(p, action), { release_id: releaseId, action, post_suite: postSuite });
    return { blocked: false, receipt, exit_code: overallStepExit };
  });

  if (executed.blocked) {
    return {
      schema_version: '3.0',
      operation: `release.${action}`,
      delivery_status: 'not_deployed',
      passed: false,
      blockers: [{ code: executed.reason_code, message: executed.message || executed.reason_code }],
      exit_code: executed.exit_code
    };
  }

  if (executed.exit_code !== 0) {
    return {
      schema_version: '3.0',
      operation: `release.${action}`,
      delivery_status: 'deployment_failed',
      passed: false,
      receipt: executed.receipt,
      exit_code: executed.exit_code
    };
  }

  // Run post_deploy / post_rollback verification (which automatically calls reconcilePostVerify!)
  const postVerify = await verifyEngine.run(execRoot, {
    suite: postSuite,
    ticket: options.ticket,
    force: true,
    releaseId: executed.receipt.release_id,
    storageRoot: options.storageRoot
  });

  const finalReceipt = io.readJson(releaseReceiptFile(p, executed.receipt.release_id));
  const passed = finalReceipt.delivery_status === (action === 'deploy' ? 'deployed' : 'rolled_back');
  return {
    schema_version: '3.0',
    operation: `release.${action}`,
    delivery_status: finalReceipt.delivery_status,
    passed,
    receipt: finalReceipt,
    post_verify: postVerify,
    worktree_cleanup: finalReceipt.worktree_cleanup || null,
    exit_code: passed ? 0 : postVerify.exit_code || 3
  };
}

function runPostDeployWorktreeCleanup(storageCtx, receipt, options = {}) {
  const autoPruneSetting = options.contract?.release?.auto_prune_worktrees ?? receipt.auto_prune_worktrees;
  const enabled = autoPruneSetting !== false;
  if (!enabled) {
    return {
      enabled: false,
      status: 'skipped',
      reason: 'disabled_by_contract',
      removed_count: 0,
      reclaimed_bytes: 0,
      removed: [],
      kept: [],
      kept_candidates: [],
      candidate_scan_error: null,
      git_prune_skipped: true,
      git_prune_reason: 'disabled_by_contract',
      git_prune_error: null,
      unmanaged_worktrees: [],
      cleaned_at: new Date().toISOString()
    };
  }
  try {
    const wtEngine = require('./owk-worktree.cjs');
    const targetRoot = options.execRoot || storageCtx.root;
    const repoRoot = wtEngine.requireGitRepo(targetRoot);
    const pruned = wtEngine.pruneUnlocked(repoRoot, storageCtx, {
      mergedOnly: true,
      cleanOnly: true,
      requireCommits: true,
      excludePaths: [targetRoot, process.cwd()],
      ...(typeof options.runGit === 'function' ? { runGit: options.runGit } : {})
    });
    const gitPruneError = pruned.git_prune_error ?? null;
    return {
      enabled: true,
      status: gitPruneError ? 'error' : 'completed',
      ...(gitPruneError ? { error: gitPruneError } : {}),
      removed_count: pruned.removed_count,
      reclaimed_bytes: pruned.reclaimed_bytes,
      removed: pruned.removed,
      kept: pruned.kept.map(item => ({
        id: item.id,
        branch: item.branch,
        path: item.path,
        reason: item.reason,
        ...(item.merged_into_origin_prod === true ? { merged_into_origin_prod: true } : {})
      })),
      kept_candidates: pruned.kept_candidates || [],
      candidate_scan_error: pruned.candidate_scan_error ?? null,
      git_prune_skipped: pruned.git_prune_skipped === true,
      ...(pruned.git_prune_reason ? { git_prune_reason: pruned.git_prune_reason } : {}),
      git_prune_error: gitPruneError,
      ...(pruned.notice ? { notice: pruned.notice } : {}),
      unmanaged_worktrees: pruned.unmanaged_worktrees,
      cleaned_at: new Date().toISOString()
    };
  } catch (error) {
    const partial = error?.partialCleanup || null;
    return {
      enabled: true,
      status: 'error',
      error: io.redact(error?.message || String(error)),
      removed_count: partial ? partial.removed_count : 0,
      reclaimed_bytes: partial ? partial.reclaimed_bytes : 0,
      removed: partial ? partial.removed : [],
      kept: partial ? partial.kept : [],
      kept_candidates: partial ? partial.kept_candidates : [],
      candidate_scan_error: partial ? (partial.candidate_scan_error ?? null) : null,
      git_prune_skipped: partial ? (partial.git_prune_skipped === true) : true,
      git_prune_reason: partial?.git_prune_reason || 'cleanup_error',
      git_prune_error: partial ? (partial.git_prune_error ?? null) : null,
      unmanaged_worktrees: partial ? partial.unmanaged_worktrees : [],
      cleaned_at: new Date().toISOString()
    };
  }
}

// Called only under the verification lock. Standalone observations and
// completed receipts are immutable from the perspective of this operation.
function reconcilePostVerify(storageCtx, suite, options) {
  const { execRoot, releaseId } = options;
  if (!releaseId) return null;
  const contract = projectLoader.load(execRoot).contract;
  const snapshot = io.sourceSnapshot(execRoot);
  const receipt = pendingDelivery(storageCtx, contract, suite, snapshot);
  if (receipt?.release_id !== releaseId) return null;
  const file = releaseReceiptFile(storageCtx, releaseId);
  // Re-read all required checks for this delivery. Never trust a caller's
  // partial selection, cached boolean, or an observation of another build.
  const state = verifyEngine.status(execRoot, {
    suite, storageRoot: storageCtx.root, releaseId, environment: options.environment,
    stepsFinishedAt: receipt.steps.at(-1).finished_at
  });
  if (state.dirty || state.commit !== receipt.commit || state.tree_sha !== receipt.tree) return null;
  const incomplete = state.checks.filter(c => c.required && c.status !== 'pass');
  const waiting = incomplete.length > 0 && incomplete.every(c =>
    c.status === 'waiting_host' || c.failure_class === 'host_required');
  const success = state.passed;
  receipt.delivery_status = success
    ? (receipt.action === 'deploy' ? 'deployed' : 'rolled_back')
    : waiting ? 'pending_post_verify' : 'deployment_failed';
  receipt.post_verify = {
    suite,
    passed: success,
    checks: state.checks.map(c => ({ check_id: c.check_id, status: c.status, run_id: c.run_id || null })),
    reconciled_at: new Date().toISOString()
  };

  if (receipt.action === 'deploy' && success && !receipt.worktree_cleanup) {
    receipt.worktree_cleanup = runPostDeployWorktreeCleanup(storageCtx, receipt, options);
  }

  receipt.updated_at = new Date().toISOString();
  io.atomic(file, receipt);
  return {
    release_id: receipt.release_id,
    delivery_status: receipt.delivery_status,
    worktree_cleanup: receipt.worktree_cleanup || null
  };
}

async function runStepCommand(binding, execRoot, storageCtx, logWriter, options = {}) {
  const { spawn } = require('child_process');
  const cwd = io.inside(execRoot, binding.cwd || '.');
  const cmd = path.isAbsolute(binding.command)
    ? binding.command
    : (binding.command.includes('/') || binding.command.includes('\\'))
      ? io.inside(execRoot, binding.command)
      : binding.command;
  const env = { ...(options.environment || process.env), ...(binding.env || {}) };
  const fullLog = logWriter.create(storageCtx, options, binding);

  return new Promise(resolve => {
    let child;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let spawnError = null;
    try {
      child = spawn(cmd, binding.args || [], { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ status: 'error', failure_class: 'infrastructure', summary: error.message, ...fullLog.finish() });
      return;
    }
    const timeoutMs = binding.timeout_ms || 300000;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
    const forceTimer = setTimeout(() => { if (timedOut) child.kill('SIGKILL'); }, timeoutMs + 1000);
    timer.unref?.();
    forceTimer.unref?.();

    child.stdout.on('data', chunk => { fullLog.write('stdout', chunk); if (stdout.length < 4096) stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { fullLog.write('stderr', chunk); if (stderr.length < 4096) stderr += chunk.toString('utf8'); });
    child.once('error', error => { spawnError = error; });
    child.once('exit', () => { clearTimeout(timer); clearTimeout(forceTimer); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(forceTimer);
      if (spawnError) {
        resolve({ status: 'error', failure_class: 'infrastructure', summary: spawnError.message, ...fullLog.finish() });
      } else if (timedOut || signal) {
        resolve({ status: 'blocked', failure_class: 'unknown_outcome', summary: `非幂等发布步骤被中断 (timedOut=${timedOut}, signal=${signal})，需先核对远端状态`, ...fullLog.finish() });
      } else if (code === 0) {
        resolve({ status: 'pass', failure_class: null, summary: '发布步骤执行成功', ...fullLog.finish() });
      } else {
        resolve({ status: 'fail', failure_class: 'assertion', summary: (stderr || stdout || `退出码 ${code}`).trim().slice(0, 1200), ...fullLog.finish() });
      }
    });
  });
}

module.exports = {
  check,
  deploy: (root, opts) => deliver(root, 'deploy', opts),
  rollback: (root, opts) => deliver(root, 'rollback', opts),
  deliver,
  pendingDelivery,
  reconcilePostVerify
};
