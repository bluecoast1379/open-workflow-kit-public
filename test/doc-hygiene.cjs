#!/usr/bin/env node
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkDocHygiene } = require('../bin/check-doc-hygiene.cjs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owk-doc-hygiene-test-'));
try {
  // 1. Clean synthetic repo passes
  const clean = path.join(tmp, 'clean');
  fs.mkdirSync(path.join(clean, 'workflow/core/runtime'), { recursive: true });
  fs.mkdirSync(path.join(clean, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(clean, 'bin/owk.cjs'), "switch (args.command) { case 'verify': break; case 'doctor': break; }");
  fs.writeFileSync(path.join(clean, 'workflow/core/runtime/verification.md'), '# Verify\nRun `node workflow/bin/owk.cjs verify --root .`.\n');
  fs.writeFileSync(path.join(clean, 'workflow/team-profile.yaml'), 'source_index: {"project_docs":{"status":"detected","paths":["docs/architecture.md"]}}\n');
  const ok = checkDocHygiene(clean);
  assert.equal(ok.passed, true, JSON.stringify(ok.findings));

  // 2. Dirty repo fails closed on all 6 defect classes
  const dirty = path.join(tmp, 'dirty');
  fs.mkdirSync(path.join(dirty, 'workflow/core/capabilities'), { recursive: true });
  fs.mkdirSync(path.join(dirty, 'workflow/core/checklists'), { recursive: true });
  fs.mkdirSync(path.join(dirty, 'workflow/core/templates'), { recursive: true });
  fs.mkdirSync(path.join(dirty, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dirty, 'bin/owk.cjs'), "switch (args.command) { case 'verify': break; }");
  fs.writeFileSync(path.join(dirty, 'workflow/core/capabilities/bad.md'), 'Use refine-knowledge and owk.cjs nonexistent-cmd.');
  fs.writeFileSync(path.join(dirty, 'workflow/core/checklists/dup.md'), '在 `/wf-03test` 与 `/wf-03test` 检查。');
  fs.writeFileSync(path.join(dirty, 'workflow/core/templates/ui-test-plan.md'), '小程序方案见 `workflow/core/testing-automation-guide.md`\nfeatures/{feature}/s.png');
  fs.writeFileSync(path.join(dirty, 'workflow/core/testing-automation-guide.md'), '# Testing\n');
  fs.writeFileSync(path.join(dirty, 'workflow/team-profile.yaml'), 'source_index: {"project_docs":{"status":"detected","paths":["app/Configuration/Private/production-secrets.json",".envrc"]}}\n');
  const bad = checkDocHygiene(dirty);
  assert.equal(bad.passed, false);
  const codes = new Set(bad.findings.map(f => f.code));
  for (const expected of ['DEAD_V2_CLI', 'UNKNOWN_OWK_SUBCOMMAND', 'DUPLICATE_RENAME_ARTIFACT', 'DEAD_V2_FEATURES_PATH', 'PHANTOM_TOPIC_REFERENCE', 'SENSITIVE_SOURCE_INDEX_PATH']) {
    assert.ok(codes.has(expected), `Expected finding ${expected}, got ${[...codes].join(', ')}`);
  }
  console.log('Doc hygiene unit tests passed (clean + 6 negative rules).');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
