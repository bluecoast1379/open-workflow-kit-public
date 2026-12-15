#!/usr/bin/env node
'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkInitParams } = require('../scripts/check-init-params.cjs');

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function makeCli(helpLines) {
  return [
    '#!/usr/bin/env node',
    'if (process.argv.includes("--help") || process.argv.includes("-h")) {',
    `  console.log(${JSON.stringify(['用法: node bin/init-workspace.cjs [options]', '', '选项:', ...helpLines, '', '结束说明。'].join('\n'))});`,
    '  process.exit(0);',
    '}',
    'process.exit(1);'
  ].join('\n');
}

function seedCleanRepo(root) {
  write(root, 'bin/init-workspace.cjs', makeCli([
    '  --target <dir>       目标目录。',
    '  --yes, -y            非交互模式。',
    '  --dry-run            只读预览。',
    '  --help, -h           显示帮助。'
  ]));
  write(root, 'INIT.md', [
    '# 安装与升级',
    '',
    '## 参数',
    '',
    '| 参数 | 作用 |',
    '| --- | --- |',
    '| `--target <dir>` | 目标目录 |',
    '| `--yes, -y` | 非交互模式 |',
    '| `--dry-run` | 只读预览 |',
    '| `--help, -h` | 显示帮助 |',
    ''
  ].join('\n'));
}

function assertAllFindingsHaveHint(res) {
  for (const f of res.findings) {
    assert.ok(typeof f.fix_hint === 'string' && f.fix_hint.length > 10, `Missing fix_hint for ${f.code}`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'owk-init-params-test-'));
let count = 0;
function runCase(fn) {
  fn();
  count++;
}

try {
  // 1. Clean repo passes
  runCase(() => {
    const repo = path.join(tmp, 'clean');
    seedCleanRepo(repo);
    const res = checkInitParams(repo);
    assert.equal(res.passed, true, JSON.stringify(res.findings, null, 2));
    assert.deepEqual(res.help_flags, ['--target', '--yes', '-y', '--dry-run', '--help', '-h']);
  });

  // 2. Missing flag in INIT.md fails with INIT_PARAM_MISSING_IN_DOC
  runCase(() => {
    const repo = path.join(tmp, 'missing-in-doc');
    seedCleanRepo(repo);
    write(repo, 'INIT.md', [
      '# 安装与升级',
      '',
      '## 参数',
      '',
      '| 参数 | 作用 |',
      '| --- | --- |',
      '| `--target <dir>` | 目标目录 |',
      '| `--yes` | 非交互模式 |',
      '| `--help, -h` | 显示帮助 |',
      ''
    ].join('\n'));
    const res = checkInitParams(repo);
    assert.equal(res.passed, false);
    const missing = res.findings.filter((f) => f.code === 'INIT_PARAM_MISSING_IN_DOC').map((f) => f.match);
    assert.deepEqual(missing.sort(), ['--dry-run', '-y']);
    assertAllFindingsHaveHint(res);
  });

  // 3. Extra flag in INIT.md fails with INIT_PARAM_EXTRA_IN_DOC
  runCase(() => {
    const repo = path.join(tmp, 'extra-in-doc');
    seedCleanRepo(repo);
    const doc = fs.readFileSync(path.join(repo, 'INIT.md'), 'utf8') + '| `--legacy-mode` | 已移除参数 |\n';
    write(repo, 'INIT.md', doc);
    const res = checkInitParams(repo);
    assert.equal(res.passed, false);
    assert.ok(res.findings.some((f) => f.code === 'INIT_PARAM_EXTRA_IN_DOC' && f.match === '--legacy-mode'));
    assertAllFindingsHaveHint(res);
  });

  // 4. Flag added to --help without updating INIT.md fails with INIT_PARAM_MISSING_IN_DOC
  runCase(() => {
    const repo = path.join(tmp, 'extra-in-help');
    seedCleanRepo(repo);
    write(repo, 'bin/init-workspace.cjs', makeCli([
      '  --target <dir>       目标目录。',
      '  --yes, -y            非交互模式。',
      '  --dry-run            只读预览。',
      '  --verbose, -v        详细输出。',
      '  --help, -h           显示帮助。'
    ]));
    const res = checkInitParams(repo);
    assert.equal(res.passed, false);
    const missing = res.findings.filter((f) => f.code === 'INIT_PARAM_MISSING_IN_DOC').map((f) => f.match);
    assert.deepEqual(missing.sort(), ['--verbose', '-v']);
    assertAllFindingsHaveHint(res);
  });

  // 5. Duplicate flag in INIT.md and invalid row fail closed
  runCase(() => {
    const repo = path.join(tmp, 'dup-and-invalid');
    seedCleanRepo(repo);
    const doc = fs.readFileSync(path.join(repo, 'INIT.md'), 'utf8')
      + '| `--dry-run` | 重复声明 |\n'
      + '| 无效参数列 | 缺少连字符 |\n';
    write(repo, 'INIT.md', doc);
    const res = checkInitParams(repo);
    assert.equal(res.passed, false);
    assert.ok(res.findings.some((f) => f.code === 'INIT_PARAMS_DUPLICATE' && f.match === '--dry-run'));
    assert.ok(res.findings.some((f) => f.code === 'INIT_PARAMS_ROW_INVALID'));
    assertAllFindingsHaveHint(res);
  });

  // 6. Missing section / missing table / broken CLI fail closed
  runCase(() => {
    const repoNoSection = path.join(tmp, 'no-section');
    seedCleanRepo(repoNoSection);
    write(repoNoSection, 'INIT.md', '# 安装与升级\n');
    const r1 = checkInitParams(repoNoSection);
    assert.equal(r1.passed, false);
    assert.ok(r1.findings.some((f) => f.code === 'INIT_PARAMS_SECTION_MISSING'));
    assertAllFindingsHaveHint(r1);

    const repoBrokenCli = path.join(tmp, 'broken-cli');
    seedCleanRepo(repoBrokenCli);
    write(repoBrokenCli, 'bin/init-workspace.cjs', 'process.stderr.write("boom\\n"); process.exit(2);\n');
    const r2 = checkInitParams(repoBrokenCli);
    assert.equal(r2.passed, false);
    assert.ok(r2.findings.some((f) => f.code === 'INIT_HELP_EXEC_FAILED'));
    assertAllFindingsHaveHint(r2);
  });

  console.log(`INIT.md CLI params unit tests passed (${count} test suites).`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
