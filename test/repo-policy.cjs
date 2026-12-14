#!/usr/bin/env node
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkRepoPolicy } = require('../scripts/check-repo-policy.cjs');

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function seedCleanRepo(root) {
  write(root, 'LICENSE', 'Apache License 2.0\n');
  write(root, 'package.json', JSON.stringify({
    name: 'open-workflow-kit',
    version: '3.2.1',
    private: true,
    license: 'Apache-2.0',
    files: [
      'README.md',
      'INIT.md',
      'bin/',
      'scripts/',
      'workflow/core/',
      'workflow/adapters/',
      'docs/',
      '!**/*.agent-workflow-new*',
      '!**/*.owk-tmp-*'
    ]
  }, null, 2));
  write(root, 'bin/owk.cjs', "switch (args.command) { case 'storage': break; case 'verify': break; }\n");
  write(root, 'bin/check-support-matrix.cjs', "const allowed = ['native_not_yet_manually_certified', 'native_verified'];\n");
  write(root, 'workflow/core/README.md', '# Core\n');
  write(root, 'workflow/adapters/README.md', '# Adapters\n');
  write(root, 'INIT.md', 'Query storage with `owk.cjs storage`.\n');
  write(root, 'docs/release-checklist.md', '# Release\n');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owk-repo-policy-test-'));
try {
  // 1. Clean synthetic repo passes
  const clean = path.join(tmp, 'clean');
  seedCleanRepo(clean);
  const ok = checkRepoPolicy(clean);
  assert.equal(ok.passed, true, JSON.stringify(ok.findings, null, 2));

  // 2. Dirty repo fails closed on all 9 policy violation classes
  const dirty = path.join(tmp, 'dirty');
  seedCleanRepo(dirty);
  write(dirty, 'package.json', JSON.stringify({
    name: 'open-workflow-kit',
    version: '3.2.1',
    private: false,
    license: 'MIT',
    dependencies: { 'fake-llm-sdk': '^1.0.0' },
    files: ['workflow/', 'workflow/local/', '.env']
  }, null, 2));
  write(dirty, 'bin/bad-runtime.cjs', [
    "const sdk = require('fake-llm-sdk');",
    "const url = 'https://api.openai.com/v1/chat/completions';",
    "const status = 'native_verified';",
    'module.exports = { sdk, url, status };'
  ].join('\n'));
  write(dirty, 'docs/stale.md', [
    'Use owk-task.cjs and owk.cjs removed-subcmd.',
    'Check features/<feature>/plan.md.',
    '在 `/wf-03test` 与 `/wf-03test` 重复检查。'
  ].join('\n'));

  const bad = checkRepoPolicy(dirty);
  assert.equal(bad.passed, false);
  const codes = new Set(bad.findings.map((f) => f.code));
  const expectedCodes = [
    'PACKAGE_PRIVATE_REQUIRED',
    'PACKAGE_LICENSE_MISMATCH',
    'ZERO_RUNTIME_DEPENDENCIES',
    'DISTRIBUTION_FORBIDDEN_ENTRY',
    'DISTRIBUTION_EXCLUSION_MISSING',
    'THIRD_PARTY_REQUIRE_FORBIDDEN',
    'MODEL_CALL_FORBIDDEN',
    'AUTO_CERTIFICATION_FORBIDDEN',
    'DOCS_DEAD_V2_CLI',
    'DOCS_DEAD_V2_FEATURES_PATH',
    'DOCS_DUPLICATE_RENAME_ARTIFACT',
    'DOCS_UNKNOWN_OWK_SUBCOMMAND'
  ];
  for (const expected of expectedCodes) {
    assert.ok(codes.has(expected), `Expected finding ${expected}, got: ${[...codes].join(', ')}`);
  }
  for (const finding of bad.findings) {
    assert.ok(typeof finding.fix_hint === 'string' && finding.fix_hint.length > 10, `Missing actionable fix_hint on ${finding.code}`);
  }

  console.log(`Repo policy unit tests passed (clean + ${expectedCodes.length} negative rules).`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
