#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { loadData } = require('./data-codec.cjs');

const args = parseArgs(process.argv.slice(2));
const root = path.resolve(args.root || inferRoot());
const schemaDir = path.join(root, 'workflow/core/schemas');
const templateDir = path.join(root, 'workflow/core/templates');
const errors = [];
const allowedKeywords = new Set([
  '$schema', '$id', '$ref', '$defs', 'title', 'description', 'type', 'const', 'enum', 'properties',
  'additionalProperties', 'required', 'items', 'contains', 'minContains', 'minItems', 'maxItems',
  'uniqueItems', 'minLength', 'pattern', 'format', 'minimum', 'maximum', 'exclusiveMinimum',
  'minProperties', 'oneOf', 'anyOf', 'allOf', 'not', 'if', 'then', 'else'
]);

const schemaFiles = fs.readdirSync(schemaDir).filter((name) => name.endsWith('.schema.json')).sort();
if (!schemaFiles.length) errors.push('没有 workflow schemas');
const schemas = new Map();
for (const name of schemaFiles) {
  let schema;
  try { schema = JSON.parse(fs.readFileSync(path.join(schemaDir, name), 'utf8')); }
  catch (error) { errors.push(`${name} 不是有效 JSON: ${error.message}`); continue; }
  schemas.set(name, schema);
  if (schema.$schema !== 'https://json-schema.org/draft/2020-12/schema') errors.push(`${name} 必须声明 Draft 2020-12`);
  if (schema.type !== 'object') errors.push(`${name} 根 type 必须为 object`);
  inspectSchema(schema, name, schema);
}

try {
  const now = new Date().toISOString();
  const contract = loadData(path.join(templateDir, 'project-contract.example.json'));
  assertInstance(contract, schemas.get('project-contract.schema.json'), 'v3 project contract');

  const projectSchema = schemas.get('project-contract.schema.json');
  const broken = JSON.parse(JSON.stringify(contract));
  delete broken.verify.journeys[0].ready;
  if (!schemaErrors(broken, projectSchema, projectSchema, '$').length) errors.push('journey 缺少 ready');
  const receipt = {
    schema_version: '3.0',
    run_id: 'vr-1234567890ab',
    suite: 'development',
    check_id: 'unit',
    kind: 'command',
    status: 'pass',
    input_fingerprint: 'a'.repeat(64),
    environment_fingerprint: 'b'.repeat(64),
    started_at: now,
    finished_at: now
  };
  assertInstance(receipt, schemas.get('evidence-receipt.schema.json'), 'v3 evidence receipt');
  const receiptSchema = schemas.get('evidence-receipt.schema.json');
  if (!schemaErrors({ ...receipt, status: 'probably-pass' }, receiptSchema, receiptSchema, '$').length) {
    errors.push('v3 evidence receipt 必须拒绝未知结果状态');
  }

  const verdict = {
    schema_version: '3.0',
    review_id: 'rv-1234567890ab',
    target_commit: 'c'.repeat(40),
    snapshot_sha256: 'd'.repeat(64),
    author: { agent: 'codex', model: 'gpt-5' },
    reviewer: { agent: 'antigravity', model: 'gemini-4' },
    heterogeneous: true,
    verdict: 'approved',
    open_important_count: 0,
    summary: 'verified',
    blast_radius: [{ caller: 'bin/owk.cjs', verified_fact: 'checked' }],
    findings: [],
    recorded_at: now
  };
  assertInstance(verdict, schemas.get('review-verdict.schema.json'), 'v3 review verdict');
  const reviewSchema = schemas.get('review-verdict.schema.json');
  if (!schemaErrors({ ...verdict, heterogeneous: false }, reviewSchema, reviewSchema, '$').length) {
    errors.push('v3 review verdict 必须拒绝未显式标记 self_review_authorized=true 的 heterogeneous=false');
  }
  if (!schemaErrors({ ...verdict, heterogeneous: false, self_review_authorized: false }, reviewSchema, reviewSchema, '$').length) {
    errors.push('v3 review verdict 必须拒绝 self_review_authorized=false 的单模型自审回执');
  }
  assertInstance({ ...verdict, heterogeneous: false, self_review_authorized: true }, reviewSchema, 'v3 review verdict (authorized self-review)');

  const risky = { ...verdict, high_risk: true };
  if (!schemaErrors(risky, reviewSchema, reviewSchema, '$').length) errors.push('高风险审查缺少反例证据');
  assertInstance({ ...risky, blast_radius: [{ ...verdict.blast_radius[0], safety_assumption: 'owner only',
    counterexample: 'other tenant denied', evidence_ref: 'runtime:proof.txt', evidence_sha256: 'a'.repeat(64) }] },
  reviewSchema, 'high risk review');

  const releaseReceipt = {
    schema_version: '3.0',
    release_id: 'rel-1234567890ab',
    action: 'deploy',
    target: 'production',
    commit: 'c'.repeat(40),
    tree: 'd'.repeat(40),
    steps_completed: true,
    delivery_status: 'deployed',
    steps: [],
    post_verify: null,
    auto_prune_worktrees: true,
    worktree_cleanup: {
      enabled: true,
      status: 'completed',
      removed_count: 0,
      reclaimed_bytes: 0,
      removed: [],
      kept: [],
      kept_candidates: [{ path: '/tmp/worktrees/_candidate-1', reason: 'dirty_worktree' }],
      candidate_scan_error: null,
      git_prune_skipped: false,
      git_prune_reason: 'executed',
      would_skip_git_prune: false,
      git_prune_error: null,
      unmanaged_worktrees: [],
      cleaned_at: now
    },
    started_at: now,
    updated_at: now
  };
  const releaseSchema = schemas.get('release-receipt.schema.json');
  assertInstance(releaseReceipt, releaseSchema, 'v3 release receipt');
  assertInstance({
    ...releaseReceipt,
    worktree_cleanup: {
      ...releaseReceipt.worktree_cleanup,
      candidate_scan_error: 'EACCES: permission denied',
      git_prune_skipped: true,
      git_prune_reason: 'candidate_scan_error',
      notice: '候选目录根目录扫描失败（扫描不完整，详见 candidate_scan_error）'
    }
  }, releaseSchema, 'v3 release receipt (with candidate_scan_error and git_prune_skipped)');
  assertInstance({
    ...releaseReceipt,
    worktree_cleanup: {
      ...releaseReceipt.worktree_cleanup,
      status: 'error',
      error: 'fatal: git worktree prune failed',
      git_prune_skipped: false,
      git_prune_reason: 'executed_error',
      git_prune_error: 'fatal: git worktree prune failed',
      notice: '全仓 git worktree prune 执行失败（详见 git_prune_error）'
    }
  }, releaseSchema, 'v3 release receipt (with git_prune_error)');
  const {
    kept_candidates: _omitted,
    candidate_scan_error: _omittedScanErr,
    git_prune_skipped: _omittedSkip,
    git_prune_reason: _omittedPruneReason,
    would_skip_git_prune: _omittedWouldSkip,
    git_prune_error: _omittedPruneErr,
    ...legacyCleanup
  } = releaseReceipt.worktree_cleanup;
  assertInstance({ ...releaseReceipt, worktree_cleanup: legacyCleanup }, releaseSchema, 'v3 release receipt (legacy without optional cleanup fields)');
  assertInstance({ ...releaseReceipt, worktree_cleanup: null }, releaseSchema, 'v3 release receipt (null cleanup)');
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, kept_candidates: 123 } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝数字类型的 worktree_cleanup.kept_candidates');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, kept_candidates: [{ path: '/tmp/worktrees/_candidate-1' }] } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝缺少 reason 的 kept_candidates 元素');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, kept_candidates: [{ reason: 'dirty_worktree' }] } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝缺少 path 的 kept_candidates 元素');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, kept_candidates: [{ path: 42, reason: 'dirty_worktree' }] } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝非字符串 path 的 kept_candidates 元素');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, candidate_scan_error: 123 } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝非字符串/null 的 candidate_scan_error');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, candidate_scan_error: '' } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝空字符串 candidate_scan_error');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, git_prune_skipped: 'true' } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝非布尔类型的 git_prune_skipped');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, git_prune_skipped: 1 } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝数字类型的 git_prune_skipped');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, git_prune_reason: '' } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝空字符串 git_prune_reason');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, git_prune_reason: 123 } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝非字符串/null 的 git_prune_reason');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, would_skip_git_prune: 'false' } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝非布尔类型的 would_skip_git_prune');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, git_prune_error: 123 } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝非字符串/null 的 git_prune_error');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, git_prune_error: '' } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝空字符串 git_prune_error');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, git_prune_error: true } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝布尔类型的 git_prune_error');
  }
  if (!schemaErrors({ ...releaseReceipt, worktree_cleanup: { ...releaseReceipt.worktree_cleanup, notice: 42 } }, releaseSchema, releaseSchema, '$').length) {
    errors.push('v3 release receipt 必须拒绝非字符串类型的 worktree_cleanup.notice');
  }

  const incident = {
    schema_version: '3.0',
    incident_id: 'inc-1234567890ab',
    trigger: 'review_rejection',
    severity: 'important',
    category: 'state',
    summary: 'missing slug check',
    pattern_fingerprint: 'e'.repeat(64),
    occurrences: 2,
    hardening_candidate: true,
    suggested_ladder_level: 'lint_with_fix_hint',
    evidence_refs: [],
    recorded_at: now
  };
  assertInstance(incident, schemas.get('incident-record.schema.json'), 'v3 incident record');

  const proposal = {
    schema_version: '3.0',
    proposal_id: 'hp-' + 'e'.repeat(12),
    pattern_fingerprint: 'e'.repeat(64),
    ticket_id: null,
    title: '[Harden] state: missing slug check',
    status: 'verified_ready_for_approval',
    ladder_level: 'lint_with_fix_hint',
    ladder_rationale: null,
    category: 'state',
    key_path: 'src/slug.ts',
    severity: 'important',
    occurrences: 2,
    incident_ids: ['inc-1234567890ab'],
    evidence_refs: [],
    branch: 'harden-eeeeeeee',
    base_commit: 'c'.repeat(40),
    guard_command: 'node scripts/check-slug.cjs',
    guard_check_id: null,
    red_proof: { mode: 'command', exit_code: 1 },
    green_proof: { mode: 'command', exit_code: 0 },
    regression_proof: null,
    requires_human_approval: true,
    auto_merge_prod: false,
    reopened_from: null,
    created_at: now,
    updated_at: now,
    closed_at: null,
    close_reason: null,
    merged_commit: null
  };
  const proposalSchema = schemas.get('hardening-proposal.schema.json');
  assertInstance(proposal, proposalSchema, 'v3 hardening proposal');
  if (!schemaErrors({ ...proposal, auto_merge_prod: true }, proposalSchema, proposalSchema, '$').length) {
    errors.push('v3 hardening proposal 必须禁止 auto_merge_prod=true');
  }

  const smokeReport = {
    schema_version: '3.0',
    smoke_run_id: 'smk-1234567890ab',
    operation: 'smoke.run',
    env: 'production',
    policy: { confirm_count: 2, cooldown_minutes: 60, max_auto_fix: 2 },
    passed: true,
    escalate_human: false,
    tickets_to_open: [],
    results: [{
      pattern_fingerprint: 'f'.repeat(64),
      check_id: 'healthz',
      env: 'production',
      passed: true,
      alert_state: 'healthy',
      should_open_ticket: false,
      escalate_human: false,
      action: 'none'
    }],
    checked_at: now,
    exit_code: 0
  };
  const smokeSchema = schemas.get('smoke-report.schema.json');
  assertInstance(smokeReport, smokeSchema, 'v3 smoke report');
  if (!schemaErrors({ ...smokeReport, results: [{ ...smokeReport.results[0], alert_state: 'unknown_state' }] }, smokeSchema, smokeSchema, '$').length) {
    errors.push('v3 smoke report 必须拒绝未知 alert_state');
  }

  const install = schemas.get('install-state.schema.json');
  const base = { schema_version: '3.0', kit_version: '3.0.0', command_count: 6, committed_transaction_id: 'a'.repeat(24) };
  assertInstance({ ...base, files: {} }, install, 'v3 install state');
  if (!schemaErrors(base, install, install, '$').length) errors.push('v3 安装必须包含逐文件记录');

  const taskBrief = loadData(path.join(templateDir, 'task-brief.example.json'));
  const taskBriefSchema = schemas.get('task-brief.schema.json');
  assertInstance(taskBrief, taskBriefSchema, 'v3 task brief');
  const { failing_checks: _omitChecks, ...briefMissingChecks } = taskBrief;
  if (!schemaErrors(briefMissingChecks, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须要求 failing_checks');
  }
  if (!schemaErrors({ ...taskBrief, failing_checks: [] }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝空 failing_checks');
  }
  if (!schemaErrors({ ...taskBrief, unknown_field: true }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝未知字段');
  }
  if (!schemaErrors({ ...taskBrief, task_id: 'invalid id with spaces' }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝非法 task_id');
  }
  if (!schemaErrors({
    ...taskBrief,
    failing_checks: [{ id: 'cmd-no-command', kind: 'command', assertion: 'must fail without command' }]
  }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须要求 kind=command 提供 command');
  }
  if (!schemaErrors({ ...taskBrief, expected_evidence: ['looks_good_to_me'] }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝未知 expected_evidence');
  }
  assertInstance({
    ...taskBrief,
    failing_checks: [
      { id: 'ui-flow', kind: 'browser', target: 'https://example.com/settings', assertion: 'Settings saves cleanly.' }
    ]
  }, taskBriefSchema, 'v3 task brief (non-command failing_checks without command)');
  if (!schemaErrors({ ...taskBrief, expected_evidence: ['verify_receipt', 'verify_receipt'] }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝重复 expected_evidence');
  }
  if (!schemaErrors({ ...taskBrief, boundaries: { ...taskBrief.boundaries, in_scope: [] } }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝空 boundaries.in_scope');
  }
  if (!schemaErrors({ ...taskBrief, boundaries: { ...taskBrief.boundaries, max_changed_files: 0 } }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝 max_changed_files < 1');
  }
  if (!schemaErrors({ ...taskBrief, boundaries: { ...taskBrief.boundaries, extra_scope: true } }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝 boundaries 下的未知字段');
  }
  if (!schemaErrors({
    ...taskBrief,
    failing_checks: [{ id: 'ui-extra', kind: 'browser', assertion: 'ok', extra_check_field: true }]
  }, taskBriefSchema, taskBriefSchema, '$').length) {
    errors.push('v3 task brief 必须拒绝 failing_checks 下的未知字段');
  }
} catch (error) {
  errors.push(`v3 schema fixtures: ${error.message}`);
}

if (errors.length) {
  console.error(`Workflow schema 校验失败（${errors.length} 项）:`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(`Workflow schema 校验通过：${schemas.size} schemas / v3 fixtures passed.`);

function inspectSchema(node, label, rootSchema) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return;
  for (const key of Object.keys(node)) if (!allowedKeywords.has(key)) errors.push(`${label} 使用未登记 JSON Schema keyword: ${key}`);
  if (node.required !== undefined) {
    if (!Array.isArray(node.required) || node.required.some((item) => typeof item !== 'string') || new Set(node.required).size !== node.required.length) errors.push(`${label}.required 必须是唯一字符串数组`);
    if (node.properties && typeof node.properties === 'object') for (const field of node.required || []) if (!Object.hasOwn(node.properties, field)) errors.push(`${label}.required 引用未声明 property: ${field}`);
  }
  if (node.pattern !== undefined) {
    try { new RegExp(node.pattern); } catch (error) { errors.push(`${label}.pattern 无效: ${error.message}`); }
  }
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/$defs/')) {
    const name = node.$ref.slice('#/$defs/'.length);
    if (!rootSchema.$defs || !Object.hasOwn(rootSchema.$defs, name)) errors.push(`${label} 引用不存在的 local $ref: ${node.$ref}`);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' || key === '$defs') for (const [child, childValue] of Object.entries(value || {})) inspectSchema(childValue, `${label}.${key}.${child}`, rootSchema);
    else if (['items', 'contains', 'additionalProperties', 'not', 'if', 'then', 'else'].includes(key) && value && typeof value === 'object') inspectSchema(value, `${label}.${key}`, rootSchema);
    else if (['oneOf', 'anyOf', 'allOf'].includes(key) && Array.isArray(value)) value.forEach((child, index) => inspectSchema(child, `${label}.${key}[${index}]`, rootSchema));
  }
}

function assertInstance(value, schema, label) {
  if (!schema) { errors.push(`${label} 缺少 schema`); return; }
  const failures = schemaErrors(value, schema, schema, '$');
  for (const failure of failures) errors.push(`${label}: ${failure}`);
}

function schemaErrors(value, schema, rootSchema, location) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return [];
  if (schema.$ref) {
    if (!schema.$ref.startsWith('#/$defs/')) return [`${location} 不支持 external $ref ${schema.$ref}`];
    return schemaErrors(value, rootSchema.$defs && rootSchema.$defs[schema.$ref.slice('#/$defs/'.length)], rootSchema, location);
  }
  const failures = [];
  if (schema.allOf) for (const child of schema.allOf) failures.push(...schemaErrors(value, child, rootSchema, location));
  if (schema.anyOf && !schema.anyOf.some((child) => schemaErrors(value, child, rootSchema, location).length === 0)) failures.push(`${location} 不匹配 anyOf`);
  if (schema.oneOf && schema.oneOf.filter((child) => schemaErrors(value, child, rootSchema, location).length === 0).length !== 1) failures.push(`${location} 必须且只能匹配 oneOf 一个分支`);
  if (schema.not && schemaErrors(value, schema.not, rootSchema, location).length === 0) failures.push(`${location} 命中 not`);
  if (schema.if) {
    const branch = schemaErrors(value, schema.if, rootSchema, location).length === 0 ? schema.then : schema.else;
    if (branch) failures.push(...schemaErrors(value, branch, rootSchema, location));
  }
  if (Object.hasOwn(schema, 'const') && !deepEqual(value, schema.const)) failures.push(`${location} 不等于 const`);
  if (schema.enum && !schema.enum.some((item) => deepEqual(value, item))) failures.push(`${location} 不在 enum 中`);
  if (schema.type && !matchesType(value, schema.type)) {
    failures.push(`${location} 类型不匹配 ${JSON.stringify(schema.type)}`);
    return failures;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) failures.push(`${location} 长度小于 ${schema.minLength}`);
    if (schema.pattern && !(new RegExp(schema.pattern).test(value))) failures.push(`${location} 不匹配 pattern`);
    if (schema.format === 'date-time' && !Number.isFinite(Date.parse(value))) failures.push(`${location} 不是 date-time`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) failures.push(`${location} 小于 minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) failures.push(`${location} 大于 maximum`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) failures.push(`${location} 不大于 exclusiveMinimum`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) failures.push(`${location} items 少于 ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) failures.push(`${location} items 多于 ${schema.maxItems}`);
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) failures.push(`${location} items 不唯一`);
    if (schema.items) value.forEach((item, index) => failures.push(...schemaErrors(item, schema.items, rootSchema, `${location}[${index}]`)));
    if (schema.contains) {
      const count = value.filter((item) => schemaErrors(item, schema.contains, rootSchema, location).length === 0).length;
      if (count < (schema.minContains === undefined ? 1 : schema.minContains)) failures.push(`${location} contains 数量不足`);
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) failures.push(`${location} properties 少于 ${schema.minProperties}`);
    for (const field of schema.required || []) if (!Object.hasOwn(value, field)) failures.push(`${location}.${field} 缺失`);
    for (const [field, child] of Object.entries(schema.properties || {})) if (Object.hasOwn(value, field)) failures.push(...schemaErrors(value[field], child, rootSchema, `${location}.${field}`));
    const declared = new Set(Object.keys(schema.properties || {}));
    const extras = Object.keys(value).filter((field) => !declared.has(field));
    if (schema.additionalProperties === false && extras.length) failures.push(`${location} 存在未知字段 ${extras.join(',')}`);
    else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') for (const field of extras) failures.push(...schemaErrors(value[field], schema.additionalProperties, rootSchema, `${location}.${field}`));
  }
  return failures;
}

function matchesType(value, type) {
  const types = Array.isArray(type) ? type : [type];
  return types.some((candidate) => (
    candidate === 'null' ? value === null
      : candidate === 'array' ? Array.isArray(value)
        : candidate === 'object' ? Boolean(value) && typeof value === 'object' && !Array.isArray(value)
          : candidate === 'integer' ? Number.isInteger(value)
            : candidate === 'number' ? typeof value === 'number' && Number.isFinite(value)
              : candidate === 'string' ? typeof value === 'string'
                : candidate === 'boolean' ? typeof value === 'boolean' : false
  ));
}

function deepEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function parseArgs(argv) {
  const output = {};
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--root') output.root = argv[++index];
    else if (argv[index] === '--help') { console.log('用法: node bin/check-schemas.cjs [--root dir]'); process.exit(0); }
    else throw new Error(`未知参数: ${argv[index]}`);
  }
  return output;
}

function inferRoot() {
  return fs.existsSync(path.resolve(__dirname, '../workflow/core/schemas')) ? path.resolve(__dirname, '..') : path.resolve(__dirname, '../..');
}
