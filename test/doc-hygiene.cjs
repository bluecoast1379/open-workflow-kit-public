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
  // Installed entries reference actual assets, not hypothetical paths in examples.
  fs.copyFileSync(path.resolve(__dirname, '../workflow/core/command-manifest.yaml'), path.join(clean, 'workflow/core/command-manifest.yaml'));
  fs.writeFileSync(path.join(clean, 'package.json'), '{"scripts":{"verify:local":"node test.js"}}');
  const agents = path.join(clean, 'AGENTS.md');
  const claude = path.join(clean, 'CLAUDE.md');
  fs.writeFileSync(agents, [
    '- Use `$wf-02build` or `/wf-03test` and `pnpm run verify:local`.',
    '- Read [the guide](workflow/core/runtime/verification.md#verify).',
    '- Optional `.owk/project.json`, `docs/<name>.md`, [external](https://example.org/guide).',
    '- Preserve the private inputs.',
    '```sh', '`docs/example.md`', '```'
  ].join('\n') + '\n');
  fs.writeFileSync(claude, '@AGENTS.md\n');
  assert.deepEqual(checkDocHygiene(clean).findings, []);
  fs.appendFileSync(agents, '1. Preserve   the private inputs.\n- `docs/old.md` and `npm run removed` and `pnpm check:retired`\n- `$wf-99missing`\n');
  fs.writeFileSync(claude, '@OLD.md\n- Preserve the private inputs.\n- See [old](./missing.md#section) and `/wf-retired`.\n');
  const issues = checkDocHygiene(clean, { entriesOnly: true }).findings;
  assert.deepEqual(issues.map(f => f.code).sort(), [
    'DUPLICATE_ENTRY_RULE', 'DUPLICATE_ENTRY_RULE', 'MISSING_ENTRY_PATH', 'MISSING_ENTRY_PATH',
    'MISSING_ENTRY_PATH', 'UNKNOWN_ENTRY_COMMAND', 'UNKNOWN_ENTRY_COMMAND', 'UNKNOWN_PACKAGE_SCRIPT', 'UNKNOWN_PACKAGE_SCRIPT'
  ]);
  assert.ok(issues.every(f => f.line > 0 && f.file && f.fix_hint));
  assert.ok(!JSON.stringify(issues).includes('private inputs'));
  console.log('Doc hygiene unit tests passed (workflow, installed entries and negative cases).');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
