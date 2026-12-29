const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const io = require('./workflow-io.cjs');
const storage = require('./workflow-storage.cjs');
const incidents = require('./owk-incidents.cjs');
const verifyEngine = require('./owk-verify.cjs');

function reviewsDir(p) {
  return io.inside(p.v3Root, 'reviews');
}

function reviewFile(p, reviewId) {
  if (!/^[A-Za-z0-9._-]+$/.test(reviewId || '')) throw new Error(`非法 review_id: ${reviewId}`);
  return io.inside(reviewsDir(p), `${reviewId}.json`);
}

function indexFile(p) {
  return io.inside(reviewsDir(p), 'index.json');
}

function loadIndex(p) {
  return io.readJson(indexFile(p), { schema_version: '3.0', reviews: [] });
}

function saveIndex(p, idx) {
  io.atomic(indexFile(p), { schema_version: '3.0', updated_at: new Date().toISOString(), reviews: idx.reviews });
}

function normalizeIdentity(actor, label) {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) {
    throw new Error(`${label} 必须是包含 agent 与 model 的对象`);
  }
  const agent = String(actor.agent || '').trim();
  const model = String(actor.model || '').trim();
  if (!agent || !model) throw new Error(`${label} 必须同时提供非空 agent 与 model`);
  return { agent, model };
}

function isHeterogeneous(author, reviewer) {
  return author.agent.toLowerCase() !== reviewer.agent.toLowerCase()
    || author.model.toLowerCase() !== reviewer.model.toLowerCase();
}

function validateFinding(finding, execRoot, storageCtx) {
  if (!finding || typeof finding !== 'object' || Array.isArray(finding)) throw new Error('finding 必须是对象');
  const id = String(finding.id || '').trim();
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`finding.id 非法: ${id || '(empty)'}`);
  if (!['important', 'minor'].includes(finding.severity)) throw new Error(`finding ${id} severity 必须为 important 或 minor`);
  const status = finding.status || 'open';
  if (!['open', 'resolved'].includes(status)) throw new Error(`finding ${id} status 必须为 open 或 resolved`);
  const summary = String(finding.summary || '').trim();
  if (!summary) throw new Error(`finding ${id} 需要非空 summary`);

  let evidenceSha256 = null;
  if (finding.evidence_ref) {
    const resolved = storage.resolveArtifact({ ...storageCtx, root: execRoot }, finding.evidence_ref);
    if (!fs.existsSync(resolved)) throw new Error(`finding ${id} 引用的证据文件不存在: ${finding.evidence_ref}`);
    evidenceSha256 = proof(finding.evidence_ref, execRoot, storageCtx);
  }

  const repro = typeof finding.repro === 'string' ? finding.repro.trim() : '';
  if (finding.severity === 'important' && !evidenceSha256 && !repro) {
    throw new Error(`important finding ${id} 必须附带可证实证据 (evidence_ref 或 repro 复现命令/输出)`);
  }

  return {
    id,
    severity: finding.severity,
    status,
    category: String(finding.category || 'review').trim() || 'review',
    key_path: finding.key_path ? io.portable(finding.key_path) : null,
    summary: io.redact(summary),
    repro: repro ? io.redact(repro) : null,
    evidence_ref: finding.evidence_ref || null,
    evidence_sha256: evidenceSha256
  };
}

function proof(ref, execRoot, storageCtx) {
  const file = storage.resolveArtifact({ ...storageCtx, root: execRoot }, ref);
  const stat = fs.statSync(file);
  if (!stat.isFile() || !stat.size) throw new Error('审查证据需要非空普通文件');
  return io.hashFile(file).sha256;
}

function validateBlastRadius(entries, execRoot, storageCtx, scope, highRisk) {
  if (highRisk && (!entries?.length || scope === 'isolated_leaf')) {
    throw new Error('高风险通过结论不能省略 blast_radius 或声明 isolated_leaf');
  }
  if (!Array.isArray(entries)) throw new Error('blast_radius 必须是数组');
  if (!entries.length && scope !== 'isolated_leaf') {
    throw new Error('approved 审查必须提供至少 1 条 blast_radius 核验项，或显式声明 blast_radius_scope: "isolated_leaf"');
  }
  return entries.map((item, idx) => {
    if (!item || typeof item !== 'object') throw new Error(`blast_radius[${idx}] 必须是对象`);
    const caller = typeof item.caller === 'string' ? item.caller.trim() : '';
    const verifiedFact = typeof item.verified_fact === 'string' ? item.verified_fact.trim() : '';
    if (!caller || !verifiedFact) throw new Error(`blast_radius[${idx}] 需要 caller 与 verified_fact`);
    const assumption = item.safety_assumption;
    const counterexample = item.counterexample;
    if (highRisk && (![assumption, counterexample, item.evidence_ref].every(s => typeof s === 'string' && s.trim()) ||
        assumption.trim() === counterexample.trim())) {
      throw new Error('高风险 blast_radius 需要 safety_assumption、counterexample 与 evidence_ref');
    }
    let evidenceSha256 = null;
    if (item.evidence_ref) {
      const resolved = storage.resolveArtifact({ ...storageCtx, root: execRoot }, item.evidence_ref);
      if (!fs.existsSync(resolved)) throw new Error(`blast_radius[${idx}] 证据文件不存在: ${item.evidence_ref}`);
      evidenceSha256 = proof(item.evidence_ref, execRoot, storageCtx);
    }
    return {
      caller: io.redact(caller),
      ...(assumption ? { safety_assumption: io.redact(assumption) } : {}),
      ...(counterexample ? { counterexample: io.redact(counterexample) } : {}),
      verified_fact: io.redact(verifiedFact),
      evidence_ref: item.evidence_ref || null,
      evidence_sha256: evidenceSha256
    };
  });
}

async function record(root, input, options = {}) {
  const execRoot = fs.realpathSync(path.resolve(root));
  const storageCtx = storage.resolve(options.storageRoot || execRoot);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('review 输入必须是 JSON 对象');

  const author = normalizeIdentity(input.author, 'author');
  const reviewer = normalizeIdentity(input.reviewer, 'reviewer');
  const heterogeneous = isHeterogeneous(author, reviewer);
  const policy = require('./owk-project.cjs').load(execRoot).contract.review;
  if (input.high_risk !== undefined && typeof input.high_risk !== 'boolean') throw new Error('high_risk 必须是布尔值');
  const highRisk = policy.high_risk === true || input.high_risk === true;
  if (!heterogeneous && (options.allowSelfReview !== true || policy.require_heterogeneous ||
      options.requireHeterogeneous || input.requires_heterogeneous_review === true)) {
    const err = new Error('SELF_REVIEW_FORBIDDEN: 异构对抗审查要求 author 与 reviewer 使用不同的 Agent 或不同的模型');
    err.code = 'SELF_REVIEW_FORBIDDEN';
    throw err;
  }

  if (!['approved', 'changes_requested'].includes(input.verdict)) {
    throw new Error('verdict 必须为 approved 或 changes_requested');
  }

  const snapshot = io.sourceSnapshot(execRoot);
  if (snapshot.is_git) {
    if (!input.target_commit) throw new Error('Git 仓库审查必须指定 target_commit');
    if (input.target_commit !== snapshot.commit) {
      const err = new Error(`REVIEW_COMMIT_MISMATCH: target_commit (${input.target_commit}) 与当前 HEAD (${snapshot.commit}) 不一致`);
      err.code = 'REVIEW_COMMIT_MISMATCH';
      throw err;
    }
  }

  const normalizedFindings = (Array.isArray(input.findings) ? input.findings : [])
    .map(f => validateFinding(f, execRoot, storageCtx));
  const openImportant = normalizedFindings.filter(f => f.severity === 'important' && f.status === 'open');
  if (input.verdict === 'approved' && openImportant.length > 0) {
    throw new Error('存在未解决的 important finding 时不能签发 approved');
  }

  const blastRadius = validateBlastRadius(
    input.blast_radius || [],
    execRoot,
    storageCtx,
    input.verdict === 'approved' ? input.blast_radius_scope : 'isolated_leaf',
    highRisk && input.verdict === 'approved'
  );

  const summary = String(input.summary || '').trim();
  if (!summary) throw new Error('review 需要非空 summary');

  return io.locked(storageCtx.v3Root, async () => {
    const reviewId = `rv-${crypto.randomUUID().slice(0, 12)}`;
    const ticketId = options.ticket || input.ticket_id || null;
    const incidentIds = [];
    const hardeningAlerts = [];

    for (const f of openImportant) {
      const inc = incidents.recordIncident(storageCtx, {
        trigger: 'review_rejection',
        severity: 'important',
        category: f.category,
        key_path: f.key_path,
        ticket_id: ticketId,
        commit: snapshot.commit,
        summary: `[${f.id}] ${f.summary}`,
        signature: `${f.category}:${f.key_path || ''}:${f.summary}`,
        evidence_refs: [f.evidence_ref].filter(Boolean)
      });
      incidentIds.push(inc.incident_id);
      const alert = require('./owk-harden.cjs').buildHardeningAlert(storageCtx, inc);
      if (alert) hardeningAlerts.push(alert);
    }

    const verdictRecord = {
      schema_version: '3.0',
      review_id: reviewId,
      ticket_id: ticketId,
      base_commit: input.base_commit || null,
      target_commit: snapshot.commit,
      tree_sha: snapshot.tree_sha,
      snapshot_sha256: snapshot.snapshot_sha256,
      dirty: snapshot.dirty,
      author,
      reviewer,
      heterogeneous,
      high_risk: highRisk,
      ...(heterogeneous ? {} : { self_review_authorized: true }),
      blast_radius_scope: input.blast_radius_scope || 'checked',
      blast_radius: blastRadius,
      findings: normalizedFindings,
      open_important_count: openImportant.length,
      verdict: input.verdict,
      summary: io.redact(summary),
      incident_ids: incidentIds,
      recorded_at: new Date().toISOString()
    };

    io.atomic(reviewFile(storageCtx, reviewId), verdictRecord);
    const idx = loadIndex(storageCtx);
    idx.reviews.push({
      review_id: reviewId,
      ticket_id: ticketId,
      target_commit: verdictRecord.target_commit,
      snapshot_sha256: verdictRecord.snapshot_sha256,
      verdict: verdictRecord.verdict,
      open_important_count: openImportant.length,
      recorded_at: verdictRecord.recorded_at
    });
    saveIndex(storageCtx, idx);

    return {
      schema_version: '3.0',
      operation: 'review.record',
      review: verdictRecord,
      hardening_alerts: hardeningAlerts,
      exit_code: input.verdict === 'approved' ? 0 : 1
    };
  });
}

function gate(root, options = {}) {
  const execRoot = fs.realpathSync(path.resolve(root));
  const storageCtx = storage.resolve(options.storageRoot || execRoot);
  const snapshot = io.sourceSnapshot(execRoot);
  const idx = loadIndex(storageCtx);
  const matchingReviews = idx.reviews
    .filter(r => (!snapshot.is_git || r.target_commit === snapshot.commit)
      && r.snapshot_sha256 === snapshot.snapshot_sha256
      && (!options.ticket || r.ticket_id === options.ticket))
    .map(r => io.readJson(reviewFile(storageCtx, r.review_id), null))
    .filter(Boolean);

  const latestReview = matchingReviews.at(-1) || null;
  const verifyStatus = verifyEngine.status(execRoot, {
    suite: options.suite || 'development', storageRoot: options.storageRoot,
    ticket: options.ticket || latestReview?.ticket_id, expectedCommand: options.cmd
  });
  const blockers = [];
  const policy = require('./owk-project.cjs').load(execRoot).contract.review;

  if (!verifyStatus.passed) {
    blockers.push({ code: 'VERIFY_NOT_PASSED', message: '当前 HEAD 缺少全部通过且新鲜的实测验证证据' });
  }
  if (!latestReview) {
    blockers.push({ code: 'REVIEW_MISSING_OR_STALE', message: '当前代码快照尚无匹配的审查回执' });
  } else {
    const identityOk = isHeterogeneous(latestReview.author, latestReview.reviewer) ||
      (!options.requireHeterogeneous && !policy.require_heterogeneous && latestReview.self_review_authorized === true);
    if (latestReview.verdict === 'approved') {
      try {
        const blast = validateBlastRadius(latestReview.blast_radius, execRoot, storageCtx,
          latestReview.blast_radius_scope, policy.high_risk || latestReview.high_risk);
        if (blast.some((b, i) => b.evidence_sha256 !== (latestReview.blast_radius[i].evidence_sha256 || null)) ||
            latestReview.findings.some(f => f.evidence_ref && proof(f.evidence_ref, execRoot, storageCtx) !== f.evidence_sha256)) {
          throw new Error('证据摘要已变化');
        }
      } catch {
        blockers.push({ code: 'REVIEW_EVIDENCE_STALE', message: '审查证据缺失、已变更或不符合当前风险要求' });
      }
    }
    if (!identityOk) {
      blockers.push({ code: 'SELF_REVIEW_FORBIDDEN', message: '审查回执未满足异构 Agent/模型约束' });
    }
    if (latestReview.verdict !== 'approved' || latestReview.open_important_count > 0) {
      blockers.push({ code: 'REVIEW_CHANGES_REQUESTED', message: `存在 ${latestReview.open_important_count} 项未解决的重要审查发现` });
    }
  }

  const passed = blockers.length === 0;
  return {
    schema_version: '3.0',
    operation: 'review.gate',
    commit: snapshot.commit,
    snapshot_sha256: snapshot.snapshot_sha256,
    dirty: snapshot.dirty,
    verify_passed: verifyStatus.passed,
    review_passed: blockers.every(b => b.code === 'VERIFY_NOT_PASSED'),
    passed,
    blockers,
    latest_review: latestReview,
    verify_status: {
      suite: verifyStatus.suite,
      passed: verifyStatus.passed,
      pending_host_checks: verifyStatus.pending_host_checks,
      checks: verifyStatus.checks
    },
    exit_code: passed ? 0 : 1
  };
}

module.exports = {
  record,
  gate,
  isHeterogeneous
};
