#!/usr/bin/env node
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkRepoPolicy, stripJsComments } = require('../scripts/check-repo-policy.cjs');

const REAL_WORKFLOW_ASSETS = fs.readFileSync(path.resolve(__dirname, '../bin/workflow-assets.cjs'), 'utf8');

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
  write(root, 'bin/run-api-tests.cjs', "const fetchImpl = globalThis.fetch;\nmodule.exports = { fetchImpl };\n");
  write(root, 'bin/workflow-assets.cjs', REAL_WORKFLOW_ASSETS);
  write(root, 'scripts/build-release.cjs', "runNpm(['run', 'check']);\nrunNpm(['run', 'check:history']);\n");
  write(root, 'workflow/core/README.md', '# Core\n');
  write(root, 'workflow/adapters/README.md', '# Adapters\n');
  write(root, 'INIT.md', 'Query storage with `owk.cjs storage`.\n');
  write(root, 'docs/release-checklist.md', '# Release\n');
}

function assertAllFindingsHaveHint(result) {
  for (const finding of result.findings) {
    assert.ok(typeof finding.fix_hint === 'string' && finding.fix_hint.length > 10, `Missing actionable fix_hint on ${finding.code}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owk-repo-policy-test-'));
let testCases = 0;

function runCase(name, fn) {
  fn();
  testCases++;
}

try {
  // 1. Clean synthetic repo passes (including allowlisted globalThis.fetch in bin/run-api-tests.cjs)
  runCase('clean repo passes', () => {
    const clean = path.join(tmp, 'clean');
    seedCleanRepo(clean);
    const ok = checkRepoPolicy(clean);
    assert.equal(ok.passed, true, JSON.stringify(ok.findings, null, 2));
  });

  // 2. Dirty repo fails closed on core policy violation classes
  runCase('core policy violation classes', () => {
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
    assertAllFindingsHaveHint(bad);
  });

  // 3. WORKFLOW_ASSET_LEAK: catches broadened roots, dropped temp filter, leaky lister, or missing module even on clean checkout
  runCase('WORKFLOW_ASSET_LEAK broadened WORKFLOW_ASSET_ROOTS on clean checkout', () => {
    const repo = path.join(tmp, 'leak-broad-root');
    seedCleanRepo(repo);
    write(repo, 'bin/workflow-assets.cjs', REAL_WORKFLOW_ASSETS.replace("['workflow/core', 'workflow/adapters']", "['workflow']"));
    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    assert.ok(res.findings.some((f) => f.code === 'WORKFLOW_ASSET_LEAK'), JSON.stringify(res.findings));
    assertAllFindingsHaveHint(res);
  });

  runCase('WORKFLOW_ASSET_LEAK dropped temp file filtering on clean checkout', () => {
    const repo = path.join(tmp, 'leak-no-temp-filter');
    seedCleanRepo(repo);
    write(repo, 'bin/workflow-assets.cjs', [
      "const fs = require('fs');",
      "const path = require('path');",
      "const WORKFLOW_ASSET_ROOTS = ['workflow/core', 'workflow/adapters'];",
      "function isGeneratedWorkflowPath(rel) {",
      "  const normalized = rel.split(path.sep).join('/');",
      "  return !WORKFLOW_ASSET_ROOTS.some(r => normalized.startsWith(`${r}/`));",
      "}",
      "function listWorkflowAssets(root) {",
      "  const files = [];",
      "  function visit(dir) {",
      "    if (!fs.existsSync(dir)) return;",
      "    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {",
      "      const full = path.join(dir, e.name);",
      "      if (e.isDirectory()) visit(full);",
      "      else if (e.isFile()) files.push(path.relative(root, full).split(path.sep).join('/'));",
      "    }",
      "  }",
      "  for (const r of WORKFLOW_ASSET_ROOTS) visit(path.join(root, r));",
      "  return files.sort();",
      "}",
      "module.exports = { WORKFLOW_ASSET_ROOTS, listWorkflowAssets, isGeneratedWorkflowPath };"
    ].join('\n'));
    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    assert.ok(res.findings.some((f) => f.code === 'WORKFLOW_ASSET_LEAK' && f.match.includes('.agent-workflow-new')), JSON.stringify(res.findings));
    assert.ok(res.findings.some((f) => f.code === 'WORKFLOW_ASSET_LEAK' && f.match.includes('.owk-tmp-1')), JSON.stringify(res.findings));
    assertAllFindingsHaveHint(res);
  });

  runCase('WORKFLOW_ASSET_LEAK listWorkflowAssets ignoring filter caught by synthetic probe', () => {
    const repo = path.join(tmp, 'leak-lister-bypasses-filter');
    seedCleanRepo(repo);
    write(repo, 'bin/workflow-assets.cjs', REAL_WORKFLOW_ASSETS.replace('if (!isGeneratedWorkflowPath(rel)) files.push(rel);', 'files.push(rel);'));
    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    assert.ok(res.findings.some((f) => f.code === 'WORKFLOW_ASSET_LEAK' && f.match.includes('probe leaked:')), JSON.stringify(res.findings));
    assertAllFindingsHaveHint(res);
  });

  runCase('WORKFLOW_ASSET_LEAK missing bin/workflow-assets.cjs fails closed', () => {
    const repo = path.join(tmp, 'leak-missing-module');
    seedCleanRepo(repo);
    fs.rmSync(path.join(repo, 'bin/workflow-assets.cjs'));
    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    assert.ok(res.findings.some((f) => f.code === 'WORKFLOW_ASSET_LEAK'), JSON.stringify(res.findings));
  });

  // 4. package.json files bypasses: leading slashes, backslashes, wildcards, root, bootstrap artifacts, exclusion order
  runCase('package.json files bypass entries all fail closed', () => {
    const bypassEntries = [
      '/workflow/local/',
      '/workflow/',
      '/.env',
      '/dist/',
      'workflow\\local\\',
      'workflow/**',
      'workflow/*',
      '.env*',
      '*',
      '**',
      '.',
      'workflow/WORKSPACE.md',
      'workflow/TOOLCHAIN_MCP_PLAN.md',
      'workflow/INSTALL_REPORT.md',
      'workflow/runtime-store.json',
      'AGENTS.md',
      'CLAUDE.md',
      '.agents/',
      '.claude/',
      '.cursor/',
      '.kiro/',
      '.trae/',
      '.codebuddy/',
      '.opencode/',
      '!!workflow/local/'
    ];
    const repo = path.join(tmp, 'pkg-files-bypasses');
    seedCleanRepo(repo);
    const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
    pkg.files = [
      ...bypassEntries,
      '!**/*.agent-workflow-new*',
      '!**/*.owk-tmp-*'
    ];
    write(repo, 'package.json', JSON.stringify(pkg, null, 2));

    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    const flagged = new Set(res.findings.filter((f) => f.code === 'DISTRIBUTION_FORBIDDEN_ENTRY').map((f) => f.match));
    for (const entry of bypassEntries) {
      assert.ok(flagged.has(entry), `Expected DISTRIBUTION_FORBIDDEN_ENTRY for ${JSON.stringify(entry)}, got: ${[...flagged].join(', ')}`);
    }
    assertAllFindingsHaveHint(res);
  });

  runCase('package.json required exclusions placed before positive entries fail closed', () => {
    const repo = path.join(tmp, 'pkg-exclusion-order');
    seedCleanRepo(repo);
    const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
    pkg.files = [
      '!**/*.agent-workflow-new*',
      '!**/*.owk-tmp-*',
      'workflow/core/',
      'workflow/adapters/'
    ];
    write(repo, 'package.json', JSON.stringify(pkg, null, 2));
    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    assert.ok(res.findings.some((f) => f.code === 'DISTRIBUTION_EXCLUSION_MISSING'), JSON.stringify(res.findings));
  });

  // 5. Outbound HTTP / env-configured fetch / http-https-http2 / additional LLM endpoints
  runCase('outbound fetch, globalThis.fetch, http/https/http2, and extra LLM endpoints fail closed', () => {
    const repo = path.join(tmp, 'network-and-llm-bypasses');
    seedCleanRepo(repo);
    write(repo, 'bin/env-llm.cjs', [
      'const base = process.env.LLM_BASE_URL;',
      'async function run() {',
      '  const a = await fetch(base + "/custom");',
      '  const b = await globalThis.fetch(base + ":generateContent");',
      '  const c = base + "/api/chat";',
      '  const d = base + "/api/generate";',
      '  const e = "https://api.deepseek.com/chat";',
      '  const f = "https://demo.openai.azure.com/deployments/x";',
      '  const g = "https://us-central1-aiplatform.googleapis.com/projects/p";',
      '  return [a, b, c, d, e, f, g];',
      '}',
      'module.exports = { run };'
    ].join('\n'));
    write(repo, 'scripts/raw-http.cjs', [
      "const http = require('http');",
      "const https = require('node:https');",
      "const http2 = require('http2');",
      'module.exports = { http, https, http2 };'
    ].join('\n'));
    write(repo, 'bin/run-api-tests.cjs', [
      "const https = require('https');",
      'module.exports = { https, f: globalThis.fetch };'
    ].join('\n'));

    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    const netHits = res.findings.filter((f) => f.code === 'OUTBOUND_NETWORK_FORBIDDEN');
    assert.ok(netHits.some((f) => f.file === 'bin/env-llm.cjs' && f.line === 3), 'Expected fetch() hit');
    assert.ok(netHits.some((f) => f.file === 'bin/env-llm.cjs' && f.line === 4), 'Expected globalThis.fetch hit');
    assert.ok(netHits.some((f) => f.file === 'scripts/raw-http.cjs' && f.match.includes('http')), 'Expected http require hit');
    assert.ok(netHits.some((f) => f.file === 'scripts/raw-http.cjs' && f.match.includes('node:https')), 'Expected node:https require hit');
    assert.ok(netHits.some((f) => f.file === 'scripts/raw-http.cjs' && f.match.includes('http2')), 'Expected http2 require hit');
    assert.ok(netHits.some((f) => f.file === 'bin/run-api-tests.cjs' && f.match.includes('https')), 'Expected https forbidden even in run-api-tests.cjs');

    const llmHits = res.findings.filter((f) => f.code === 'MODEL_CALL_FORBIDDEN');
    for (const expectedMatch of [':generateContent', '/api/chat', '/api/generate', 'api.deepseek.com', 'openai.azure.com', 'aiplatform.googleapis.com']) {
      assert.ok(llmHits.some((f) => f.match === expectedMatch), `Expected MODEL_CALL_FORBIDDEN for ${expectedMatch}, got: ${llmHits.map((h) => h.match).join(', ')}`);
    }
    assertAllFindingsHaveHint(res);
  });

  // 6. Non-.cjs files + comment/syntax bypasses (inline /* */, template require, dynamic import, static ESM, dynamic expr)
  runCase('non-.cjs scripts and comment/import/template require bypasses all fail closed', () => {
    const repo = path.join(tmp, 'syntax-and-ext-bypasses');
    seedCleanRepo(repo);
    write(repo, 'bin/sneaky.mjs', [
      "import OpenAI from 'openai';",
      "import{x}from'anthropic-sdk';",
      "import 'side-effect-pkg';",
      "export const status = 'native_verified';",
      'export { OpenAI, x };'
    ].join('\n'));
    write(repo, 'scripts/sneaky.js', [
      'export async function ping(u) { return fetch(u); }'
    ].join('\n'));
    write(repo, 'bin/tricky.cjs', [
      "/* harmless comment */ const a = require('comment-bypass-pkg');",
      "const b = require(/* inline */ 'inline-comment-pkg');",
      'const c = require(`template-literal-pkg`);',
      "const d = import('dynamic-import-pkg');",
      'const name = "runtime-var-pkg";',
      'const e = require(name);',
      'const f = import(name);',
      "const re = /['\"`)]/; const g = require('after-regex-pkg');",
      "const h = import('node:https');",
      "const { createRequire } = require('module'); const cr = createRequire(__filename);",
      'module.exports = { a, b, c, d, e, f, re, g, h, cr };'
    ].join('\n'));

    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);

    const nonCjs = res.findings.filter((f) => f.code === 'NON_CJS_SCRIPT_FORBIDDEN').map((f) => f.file);
    assert.ok(nonCjs.includes('bin/sneaky.mjs'), `Expected NON_CJS_SCRIPT_FORBIDDEN on bin/sneaky.mjs, got: ${nonCjs}`);
    assert.ok(nonCjs.includes('scripts/sneaky.js'), `Expected NON_CJS_SCRIPT_FORBIDDEN on scripts/sneaky.js, got: ${nonCjs}`);
    assert.ok(res.findings.some((f) => f.code === 'AUTO_CERTIFICATION_FORBIDDEN' && f.file === 'bin/sneaky.mjs'));
    assert.ok(res.findings.some((f) => f.code === 'OUTBOUND_NETWORK_FORBIDDEN' && f.file === 'scripts/sneaky.js'));
    assert.ok(res.findings.some((f) => f.code === 'OUTBOUND_NETWORK_FORBIDDEN' && f.file === 'bin/tricky.cjs' && f.match.includes('node:https')));

    const reqHits = res.findings.filter((f) => f.code === 'THIRD_PARTY_REQUIRE_FORBIDDEN');
    for (const needle of [
      'openai',
      'anthropic-sdk',
      'side-effect-pkg',
      'comment-bypass-pkg',
      'inline-comment-pkg',
      'template-literal-pkg',
      'dynamic-import-pkg',
      'after-regex-pkg',
      'require(name)',
      'import(name)',
      'createRequire('
    ]) {
      assert.ok(
        reqHits.some((f) => f.match.includes(needle)),
        `Expected THIRD_PARTY_REQUIRE_FORBIDDEN matching ${needle}, got: ${reqHits.map((h) => `${h.file}:${h.line}:${h.match}`).join(' | ')}`
      );
    }
    assertAllFindingsHaveHint(res);
  });

  // 7. stripJsComments unit check: preserves URLs, globs, regex quotes, and exact line numbers
  runCase('stripJsComments preserves strings, globs, regexes, and line counts', () => {
    const sample = [
      "const u = 'https://example.com'; // trailing comment",
      "const g = '!**/*.agent-workflow-new*';",
      "/* leading */ const r = /['\"`)]/; /* trailing */",
      'const t = `a ${/* inner */ 1} b`;'
    ].join('\n');
    const stripped = stripJsComments(sample);
    assert.equal(stripped.split('\n').length, sample.split('\n').length);
    assert.ok(stripped.includes("'https://example.com'"));
    assert.ok(stripped.includes("'!**/*.agent-workflow-new*'"));
    assert.ok(!stripped.includes('trailing comment'));
    assert.ok(!stripped.includes('leading'));
    assert.ok(!stripped.includes('inner'));
  });

  // 8. Release build script must invoke check:history (commented-out call fails closed)
  runCase('scripts/build-release.cjs missing or commented check:history fails closed', () => {
    const repo = path.join(tmp, 'missing-history-check');
    seedCleanRepo(repo);
    write(repo, 'scripts/build-release.cjs', "runNpm(['run', 'check']);\n// runNpm(['run', 'check:history']);\n");
    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    assert.ok(res.findings.some((f) => f.code === 'RELEASE_HISTORY_CHECK_MISSING'), JSON.stringify(res.findings));
    assertAllFindingsHaveHint(res);
  });

  // 9. INIT.md is covered by REMOVED_ARCH_DOC_PATTERNS and missing bin/owk.cjs fails closed
  runCase('INIT.md removed-architecture patterns and missing bin/owk.cjs fail closed', () => {
    const repo = path.join(tmp, 'init-doc-v2');
    seedCleanRepo(repo);
    write(repo, 'INIT.md', [
      'Legacy CLI: owk-task.cjs and owk.cjs nonexistent-cmd.',
      'Old layout: features/<feature>/plan.md.',
      '在 `/wf-03test` 与 `/wf-03test` 重复检查。'
    ].join('\n'));
    const res = checkRepoPolicy(repo);
    assert.equal(res.passed, false);
    for (const code of ['DOCS_DEAD_V2_CLI', 'DOCS_DEAD_V2_FEATURES_PATH', 'DOCS_DUPLICATE_RENAME_ARTIFACT', 'DOCS_UNKNOWN_OWK_SUBCOMMAND']) {
      assert.ok(
        res.findings.some((f) => f.code === code && f.file === 'INIT.md'),
        `Expected ${code} on INIT.md, got: ${JSON.stringify(res.findings)}`
      );
    }
    assertAllFindingsHaveHint(res);

    fs.rmSync(path.join(repo, 'bin/owk.cjs'));
    const missingOwk = checkRepoPolicy(repo);
    assert.equal(missingOwk.passed, false);
    assert.ok(missingOwk.findings.some((f) => f.code === 'OWK_CLI_MISSING'), JSON.stringify(missingOwk.findings));
  });

  console.log(`Repo policy unit tests passed (${testCases} test suites, all bypass negative cases covered).`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
