const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const io = require('./workflow-io.cjs');
const storage = require('./workflow-storage.cjs');
const incidents = require('./owk-incidents.cjs');
const verify = require('./owk-verify.cjs');
const projectLoader = require('./owk-project.cjs');
const logWriter = require('./workflow-log.cjs');

const PROPOSAL_STATES = ['open', 'in_progress', 'red_proven', 'verified_ready_for_approval', 'merged', 'dismissed'];
const PROTECTED_BRANCHES = new Set(['prod', 'main', 'master']);

function hardeningDir(p) {
  return io.inside(p.v3Root, 'hardening');
}

function proposalsDir(p) {
  return io.inside(hardeningDir(p), 'proposals');
}

function proposalFile(p, proposalId) {
  if (!/^[A-Za-z0-9._-]+$/.test(proposalId || '')) throw new Error(`非法 proposal_id: ${proposalId}`);
  return io.inside(proposalsDir(p), `${proposalId}.json`);
}

function indexFile(p) {
  return io.inside(hardeningDir(p), 'index.json');
}

function loadIndex(p) {
  return io.readJson(indexFile(p), { schema_version: '3.0', proposals: [] });
}

function saveProposal(p, proposal) {
  proposal.updated_at = new Date().toISOString();
  io.atomic(proposalFile(p, proposal.proposal_id), proposal);
  const idx = loadIndex(p);
  const summary = {
    proposal_id: proposal.proposal_id,
    pattern_fingerprint: proposal.pattern_fingerprint,
    status: proposal.status,
    ladder_level: proposal.ladder_level,
    branch: proposal.branch || null,
    requires_human_approval: proposal.requires_human_approval === true,
    updated_at: proposal.updated_at,
    closed_at: proposal.closed_at || null
  };
  const pos = idx.proposals.findIndex(item => item.proposal_id === proposal.proposal_id);
  if (pos >= 0) idx.proposals[pos] = summary;
  else idx.proposals.push(summary);
  io.atomic(indexFile(p), { schema_version: '3.0', updated_at: proposal.updated_at, proposals: idx.proposals });
  return proposal;
}

function loadProposal(p, proposalId) {
  const file = proposalFile(p, proposalId);
  const data = io.readJson(file, null);
  if (!data) throw new Error(`未找到硬化提案: ${proposalId}`);
  return data;
}

function loadAllProposals(p) {
  const idx = loadIndex(p);
  return idx.proposals
    .map(item => io.readJson(proposalFile(p, item.proposal_id), null))
    .filter(Boolean);
}

function currentGitContext(root) {
  const runGit = args => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  const inGit = runGit(['rev-parse', '--is-inside-work-tree']).status === 0;
  const snap = io.sourceSnapshot(root);
  if (!inGit) return { in_git: false, branch: null, commit: null, tree_sha: null, snapshot_sha256: snap.snapshot_sha256 };
  const branch = (runGit(['rev-parse', '--abbrev-ref', 'HEAD']).stdout || '').trim() || null;
  const commit = (runGit(['rev-parse', 'HEAD']).stdout || '').trim() || null;
  return { in_git: true, branch, commit, tree_sha: snap.tree_sha, snapshot_sha256: snap.snapshot_sha256 };
}

function buildHardeningAlert(p, entry) {
  if (!entry || !entry.hardening_candidate) return null;
  const proposalId = `hp-${entry.pattern_fingerprint.slice(0, 12)}`;
  const existing = io.readJson(proposalFile(p, proposalId), null);
  const regressed = Boolean(
    existing &&
    (existing.status === 'merged' || existing.status === 'dismissed') &&
    existing.closed_at &&
    Date.parse(entry.recorded_at) > Date.parse(existing.closed_at)
  );
  return {
    proposal_id: proposalId,
    pattern_fingerprint: entry.pattern_fingerprint,
    occurrences: entry.occurrences,
    severity: entry.severity,
    suggested_ladder_level: entry.suggested_ladder_level,
    existing_status: existing ? existing.status : 'new',
    regressed,
    next_command: `node workflow/bin/owk.cjs harden propose --root ${p.root} --fingerprint ${entry.pattern_fingerprint}`
  };
}

function scan(root, options = {}) {
  const p = storage.resolve(root);
  const base = incidents.scanProposals(p, options);
  const persistedByFp = new Map(loadAllProposals(p).map(prop => [prop.pattern_fingerprint, prop]));
  const includeClosed = options.includeClosed === true;

  const enriched = [];
  for (const item of base.proposals) {
    const existing = persistedByFp.get(item.pattern_fingerprint) || null;
    let status = existing ? existing.status : 'new';
    let regressed = false;
    let priority = item.priority;

    if (existing && (existing.status === 'merged' || existing.status === 'dismissed') && existing.closed_at) {
      const closedTs = Date.parse(existing.closed_at);
      const latestTs = Date.parse(item.latest_at);
      if (Number.isFinite(closedTs) && Number.isFinite(latestTs) && latestTs > closedTs) {
        status = 'regressed';
        regressed = true;
        priority = 'critical';
      } else if (!includeClosed) {
        continue;
      }
    }

    enriched.push({
      ...item,
      status,
      regressed,
      priority,
      persisted: Boolean(existing),
      branch: existing?.branch || null,
      red_proven: Boolean(existing?.red_proof),
      green_proven: Boolean(existing?.green_proof),
      requires_human_approval: existing?.requires_human_approval === true,
      action: regressed
        ? 'reopen_and_harden'
        : status === 'verified_ready_for_approval'
          ? 'await_human_approval'
          : status === 'merged' || status === 'dismissed'
            ? 'none'
            : 'propose_hardening'
    });
  }

  const priorityRank = { critical: 0, high: 1, medium: 2, low: 3 };
  enriched.sort((a, b) =>
    (priorityRank[a.priority] ?? 9) - (priorityRank[b.priority] ?? 9) ||
    b.occurrences - a.occurrences ||
    b.latest_at.localeCompare(a.latest_at)
  );

  return {
    schema_version: '3.0',
    total_incidents: base.total_incidents,
    proposal_count: enriched.length,
    regressed_count: enriched.filter(item => item.regressed).length,
    ready_for_approval_count: enriched.filter(item => item.status === 'verified_ready_for_approval').length,
    ladder_order: incidents.LADDER_LEVELS,
    proposals: enriched,
    exit_code: 0
  };
}

function propose(root, options = {}) {
  const p = storage.resolve(root);
  const allIncidents = incidents.readIncidents(p);
  let targetFp = options.fingerprint || null;

  if (!targetFp && options.incident) {
    const found = allIncidents.find(item => item.incident_id === options.incident);
    if (!found) throw new Error(`未找到缺陷记录: ${options.incident}`);
    targetFp = found.pattern_fingerprint;
  }
  if (!targetFp && options.proposal) {
    const existing = io.readJson(proposalFile(p, options.proposal), null);
    if (existing) targetFp = existing.pattern_fingerprint;
    else {
      const matched = allIncidents.find(item => `hp-${item.pattern_fingerprint.slice(0, 12)}` === options.proposal);
      if (matched) targetFp = matched.pattern_fingerprint;
    }
  }
  if (!targetFp) {
    const scanned = scan(root, { minOccurrences: 1 });
    const top = scanned.proposals.find(item => item.status === 'new' || item.status === 'regressed' || item.status === 'open');
    if (!top) throw new Error('当前缺陷池中没有待硬化的候选模式；请先通过 harden record 记录或指定 --fingerprint');
    targetFp = top.pattern_fingerprint;
  }

  const matching = allIncidents.filter(item => item.pattern_fingerprint === targetFp);
  if (!matching.length) throw new Error(`缺陷池中不存在 fingerprint=${targetFp} 的记录`);

  const latest = matching[matching.length - 1];
  const proposalId = `hp-${targetFp.slice(0, 12)}`;
  const existing = io.readJson(proposalFile(p, proposalId), null);

  const ladderLevel = options.level || existing?.ladder_level || latest.suggested_ladder_level || 'regression_test';
  if (!incidents.LADDER_LEVELS.includes(ladderLevel)) {
    throw new Error(`非法梯子层级: ${ladderLevel}；必须为 ${incidents.LADDER_LEVELS.join(' | ')}`);
  }
  if (ladderLevel === 'rule_or_doc' && !(options.rationale || existing?.ladder_rationale)) {
    throw new Error('选择最低层级 rule_or_doc 必须提供 --rationale 说明为何无法用类型/Lint/回归测试拦截');
  }

  const gitCtx = currentGitContext(p.root);
  const suggestedBranch = options.branch || existing?.branch || `harden-${targetFp.slice(0, 8)}`;
  const now = new Date().toISOString();
  const isReopen = existing && (existing.status === 'merged' || existing.status === 'dismissed');

  const proposal = {
    schema_version: '3.0',
    proposal_id: proposalId,
    pattern_fingerprint: targetFp,
    ticket_id: options.ticket || existing?.ticket_id || latest.ticket_id || null,
    title: io.redact(String(options.title || existing?.title || `[Harden] ${latest.category}: ${latest.summary.slice(0, 80)}`).trim()),
    status: isReopen ? 'open' : (existing?.status || 'open'),
    ladder_level: ladderLevel,
    ladder_rationale: options.rationale ? io.redact(String(options.rationale).trim()) : (existing?.ladder_rationale || null),
    category: latest.category,
    key_path: latest.key_path || null,
    severity: matching.some(m => m.severity === 'important') ? 'important' : 'minor',
    occurrences: matching.length,
    incident_ids: matching.map(m => m.incident_id),
    evidence_refs: [...new Set(matching.flatMap(m => m.evidence_refs || []))],
    branch: suggestedBranch,
    base_commit: existing?.base_commit || gitCtx.commit,
    guard_command: options.guardCmd || existing?.guard_command || null,
    guard_check_id: options.check || existing?.guard_check_id || null,
    red_proof: isReopen ? null : (existing?.red_proof || null),
    green_proof: isReopen ? null : (existing?.green_proof || null),
    regression_proof: isReopen ? null : (existing?.regression_proof || null),
    requires_human_approval: isReopen ? false : (existing?.requires_human_approval === true),
    auto_merge_prod: false,
    reopened_from: isReopen ? existing.status : (existing?.reopened_from || null),
    created_at: existing?.created_at || now,
    updated_at: now,
    closed_at: isReopen ? null : (existing?.closed_at || null),
    close_reason: isReopen ? null : (existing?.close_reason || null),
    merged_commit: isReopen ? null : (existing?.merged_commit || null)
  };

  if (options.branch && proposal.status === 'open') {
    proposal.status = 'in_progress';
  }

  saveProposal(p, proposal);
  return {
    schema_version: '3.0',
    operation: 'harden.propose',
    created: !existing,
    reopened: Boolean(isReopen),
    proposal,
    next_steps: [
      `在独立分支（建议 ${suggestedBranch}）新增防护检查（层级：${ladderLevel}）`,
      `运行 owk harden prove-red --root ${p.root} --proposal ${proposalId} --cmd "<防护检查命令>" 证明能抓出反例`,
      `完成修复后运行 owk harden verify --root ${p.root} --proposal ${proposalId} --cmd "<防护检查命令>" 产出人工审批包`
    ],
    exit_code: 0
  };
}

function listProposals(root, options = {}) {
  const p = storage.resolve(root);
  let proposals = loadAllProposals(p);
  if (options.status) {
    proposals = proposals.filter(item => item.status === options.status);
  }
  proposals.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  return {
    schema_version: '3.0',
    operation: 'harden.list',
    count: proposals.length,
    proposals,
    exit_code: 0
  };
}

async function runGuardCommand(p, execRoot, cmdString, options = {}) {
  const log = logWriter.create(p);
  const started = Date.now();
  const timeoutMs = Number(options.timeoutMs || 120000);
  const env = options.environment || process.env;

  const outcome = await new Promise(resolve => {
    let timedOut = false;
    const child = spawn(cmdString, {
      cwd: execRoot,
      env,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    child.stdout.on('data', chunk => log.write('stdout', chunk));
    child.stderr.on('data', chunk => log.write('stderr', chunk));
    child.on('error', err => {
      clearTimeout(timer);
      log.write('stderr', Buffer.from(err.message));
      resolve({ code: null, signal: null, timedOut, error: err.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, error: null });
    });
  });

  const finished = log.finish();
  return {
    command: cmdString,
    exit_code: outcome.code,
    signal: outcome.signal,
    timed_out: outcome.timedOut,
    duration_ms: Date.now() - started,
    log_ref: finished.full_log_ref,
    log_sha256: finished.full_log_sha256,
    excerpt: finished.excerpt
  };
}

async function proveRed(root, proposalId, options = {}) {
  const p = storage.resolve(root);
  const proposal = loadProposal(p, proposalId);
  const cmdString = options.cmd || proposal.guard_command;
  const checkId = options.check || proposal.guard_check_id;
  if (!cmdString && !checkId) {
    throw new Error('prove-red 需要提供 --cmd "<防护检查命令>" 或 --check <check_id>');
  }

  const gitCtx = currentGitContext(p.root);
  let proof;

  if (checkId) {
    const res = await verify.run(p.root, {
      suite: options.suite || 'development',
      checkIds: [checkId],
      force: true,
      recordIncidents: false,
      environment: options.environment
    });
    const item = res.checks[0];
    if (res.passed || item?.status === 'pass') {
      return {
        schema_version: '3.0',
        operation: 'harden.prove-red',
        proposal_id: proposal.proposal_id,
        passed: false,
        error_code: 'RED_PROOF_UNEXPECTED_PASS',
        summary: `防护检查 ${checkId} 在反例上意外通过，未能证明其可拦截目标缺陷`,
        exit_code: 1
      };
    }
    proof = {
      mode: 'project_check',
      check_id: checkId,
      run_id: item?.run_id || null,
      status: item?.status || 'fail',
      commit: gitCtx.commit,
      branch: gitCtx.branch,
      tree_sha: gitCtx.tree_sha,
      snapshot_sha256: gitCtx.snapshot_sha256,
      log_ref: item?.log_ref || null,
      note: options.note ? io.redact(String(options.note).trim()) : null,
      recorded_at: new Date().toISOString()
    };
  } else {
    const run = await runGuardCommand(p, p.root, cmdString, { environment: options.environment });
    if (run.timed_out || run.exit_code === null) {
      return {
        schema_version: '3.0',
        operation: 'harden.prove-red',
        proposal_id: proposal.proposal_id,
        passed: false,
        error_code: 'RED_PROOF_TIMEOUT_OR_ERROR',
        summary: '反例验证超时或无法启动防护命令',
        run,
        exit_code: 3
      };
    }
    if (run.exit_code === 0) {
      return {
        schema_version: '3.0',
        operation: 'harden.prove-red',
        proposal_id: proposal.proposal_id,
        passed: false,
        error_code: 'RED_PROOF_UNEXPECTED_PASS',
        summary: '防护命令在反例上返回退出码 0（意外通过），未能证明其能拦截该缺陷',
        run,
        exit_code: 1
      };
    }
    proof = {
      mode: 'command',
      command: cmdString,
      exit_code: run.exit_code,
      commit: gitCtx.commit,
      branch: gitCtx.branch,
      tree_sha: gitCtx.tree_sha,
      snapshot_sha256: gitCtx.snapshot_sha256,
      log_ref: run.log_ref,
      log_sha256: run.log_sha256,
      note: options.note ? io.redact(String(options.note).trim()) : null,
      recorded_at: new Date().toISOString()
    };
  }

  proposal.guard_command = cmdString || proposal.guard_command;
  proposal.guard_check_id = checkId || proposal.guard_check_id;
  if (gitCtx.branch && !PROTECTED_BRANCHES.has(gitCtx.branch)) {
    proposal.branch = gitCtx.branch;
  }
  proposal.red_proof = proof;
  proposal.green_proof = null;
  proposal.regression_proof = null;
  proposal.requires_human_approval = false;
  proposal.status = 'red_proven';
  saveProposal(p, proposal);

  return {
    schema_version: '3.0',
    operation: 'harden.prove-red',
    proposal_id: proposal.proposal_id,
    passed: true,
    status: proposal.status,
    red_proof: proof,
    exit_code: 0
  };
}

async function verifyHardening(root, proposalId, options = {}) {
  const p = storage.resolve(root);
  const proposal = loadProposal(p, proposalId);
  const gitCtx = currentGitContext(p.root);

  // Permission boundary: hardening changes must NEVER be verified/applied directly on prod/main!
  if (gitCtx.in_git && gitCtx.branch && PROTECTED_BRANCHES.has(gitCtx.branch)) {
    return {
      schema_version: '3.0',
      operation: 'harden.verify',
      proposal_id: proposal.proposal_id,
      passed: false,
      error_code: 'HARDEN_PROTECTED_BRANCH',
      summary: `禁止在受保护分支 ${gitCtx.branch} 直接执行硬化验证；请切换到独立开发/硬化分支（如 ${proposal.branch}）`,
      exit_code: 3
    };
  }

  // Top 3 ladder tiers strictly require red_proof first!
  if (proposal.ladder_level !== 'rule_or_doc' && !proposal.red_proof) {
    return {
      schema_version: '3.0',
      operation: 'harden.verify',
      proposal_id: proposal.proposal_id,
      passed: false,
      error_code: 'RED_PROOF_REQUIRED',
      summary: `层级 ${proposal.ladder_level} 必须先通过 harden prove-red 证明新增防护能拦截反例，再执行绿灯验证`,
      exit_code: 1
    };
  }

  // Ensure code actually changed between red_proof and green verify (prevent flaky-test false green)
  if (proposal.red_proof?.snapshot_sha256 && gitCtx.snapshot_sha256 && proposal.red_proof.snapshot_sha256 === gitCtx.snapshot_sha256) {
    return {
      schema_version: '3.0',
      operation: 'harden.verify',
      proposal_id: proposal.proposal_id,
      passed: false,
      error_code: 'NO_CHANGE_SINCE_RED_PROOF',
      summary: '当前代码快照与 red_proof 完全一致；请先完成修复后再运行 harden verify',
      exit_code: 1
    };
  }

  const cmdString = options.cmd || proposal.guard_command;
  const checkId = options.check || proposal.guard_check_id;
  let greenProof = null;

  if (checkId) {
    const res = await verify.run(p.root, {
      suite: options.suite || 'development',
      checkIds: [checkId],
      force: options.force === true,
      environment: options.environment
    });
    if (!res.passed) {
      return {
        schema_version: '3.0',
        operation: 'harden.verify',
        proposal_id: proposal.proposal_id,
        passed: false,
        error_code: 'GUARD_GREEN_FAILED',
        summary: `硬化防护检查 ${checkId} 尚未通过`,
        verify_result: res,
        exit_code: res.exit_code || 1
      };
    }
    const item = res.checks[0];
    greenProof = {
      mode: 'project_check',
      check_id: checkId,
      run_id: item?.run_id || null,
      status: 'pass',
      commit: gitCtx.commit,
      branch: gitCtx.branch,
      tree_sha: gitCtx.tree_sha,
      snapshot_sha256: gitCtx.snapshot_sha256,
      log_ref: item?.log_ref || null,
      recorded_at: new Date().toISOString()
    };
  } else if (cmdString) {
    const run = await runGuardCommand(p, p.root, cmdString, { environment: options.environment });
    if (run.timed_out || run.exit_code !== 0) {
      return {
        schema_version: '3.0',
        operation: 'harden.verify',
        proposal_id: proposal.proposal_id,
        passed: false,
        error_code: 'GUARD_GREEN_FAILED',
        summary: `硬化防护命令未通过（exit_code=${run.exit_code}）`,
        run,
        exit_code: run.timed_out ? 3 : 1
      };
    }
    greenProof = {
      mode: 'command',
      command: cmdString,
      exit_code: 0,
      commit: gitCtx.commit,
      branch: gitCtx.branch,
      tree_sha: gitCtx.tree_sha,
      snapshot_sha256: gitCtx.snapshot_sha256,
      log_ref: run.log_ref,
      log_sha256: run.log_sha256,
      recorded_at: new Date().toISOString()
    };
  } else if (proposal.ladder_level !== 'rule_or_doc') {
    throw new Error('harden verify 需要提供 --cmd "<防护检查命令>" 或 --check <check_id>');
  }

  // Run project regression suite if .owk/project.json exists and has checks in suite
  let regressionProof = null;
  const loaded = projectLoader.load(p.root);
  if (!loaded.zero_config) {
    const suiteName = options.suite || 'development';
    const suiteChecks = (loaded.contract.verify?.checks || []).filter(c => c.suite === suiteName && c.binding.type !== 'host');
    if (suiteChecks.length) {
      const reg = await verify.run(p.root, {
        suite: suiteName,
        checkIds: suiteChecks.map(c => c.id),
        force: options.force === true,
        environment: options.environment
      });
      if (!reg.passed) {
        return {
          schema_version: '3.0',
          operation: 'harden.verify',
          proposal_id: proposal.proposal_id,
          passed: false,
          error_code: 'REGRESSION_SUITE_FAILED',
          summary: `项目回归套件 ${suiteName} 未全部通过`,
          regression_result: reg,
          exit_code: reg.exit_code || 1
        };
      }
      regressionProof = {
        suite: suiteName,
        passed: true,
        check_ids: reg.checks.map(c => c.check_id),
        run_ids: reg.checks.map(c => c.run_id),
        commit: gitCtx.commit,
        tree_sha: gitCtx.tree_sha,
        recorded_at: new Date().toISOString()
      };
    }
  }

  if (gitCtx.branch) proposal.branch = gitCtx.branch;
  proposal.guard_command = cmdString || proposal.guard_command;
  proposal.guard_check_id = checkId || proposal.guard_check_id;
  proposal.green_proof = greenProof;
  proposal.regression_proof = regressionProof;
  proposal.status = 'verified_ready_for_approval';
  proposal.requires_human_approval = true;
  proposal.auto_merge_prod = false;
  saveProposal(p, proposal);

  return {
    schema_version: '3.0',
    operation: 'harden.verify',
    proposal_id: proposal.proposal_id,
    passed: true,
    status: proposal.status,
    requires_human_approval: true,
    auto_merge_prod: false,
    approval_packet: {
      proposal_id: proposal.proposal_id,
      title: proposal.title,
      ladder_level: proposal.ladder_level,
      branch: proposal.branch,
      commit: gitCtx.commit,
      red_proof: proposal.red_proof,
      green_proof: proposal.green_proof,
      regression_proof: proposal.regression_proof,
      target_branch: 'prod',
      guidance: '硬化改动已在独立分支完成红→绿证明与回归验证；请由人工审查并批准后再晋级合入 test / prod。'
    },
    exit_code: 0
  };
}

function closeProposal(root, proposalId, options = {}) {
  const p = storage.resolve(root);
  const proposal = loadProposal(p, proposalId);
  const nextStatus = options.status;
  if (!['merged', 'dismissed'].includes(nextStatus)) {
    throw new Error('close 的 --status 必须为 merged 或 dismissed');
  }
  if (nextStatus === 'merged' && proposal.status !== 'verified_ready_for_approval' && options.force !== true) {
    throw new Error(`提案当前状态为 ${proposal.status}，须先通过 harden verify 达到 verified_ready_for_approval 才可标记 merged`);
  }
  if (nextStatus === 'dismissed' && !options.reason) {
    throw new Error('dismissed 必须提供 --reason 说明忽略原因');
  }

  proposal.status = nextStatus;
  proposal.requires_human_approval = false;
  proposal.closed_at = new Date().toISOString();
  proposal.close_reason = options.reason ? io.redact(String(options.reason).trim()) : null;
  proposal.merged_commit = options.commit || (nextStatus === 'merged' ? currentGitContext(p.root).commit : null);
  saveProposal(p, proposal);

  return {
    schema_version: '3.0',
    operation: 'harden.close',
    proposal,
    exit_code: 0
  };
}

module.exports = {
  PROPOSAL_STATES,
  PROTECTED_BRANCHES,
  hardeningDir,
  proposalsDir,
  proposalFile,
  loadProposal,
  loadAllProposals,
  buildHardeningAlert,
  scan,
  propose,
  listProposals,
  proveRed,
  verifyHardening,
  closeProposal
};
