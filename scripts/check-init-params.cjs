#!/usr/bin/env node
'use strict';
/**
 * Deterministic check ensuring the CLI parameter table in INIT.md stays in sync
 * with the actual options printed by `node bin/init-workspace.cjs --help`.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function extractFlags(text) {
  const normalized = String(text).replace(/`/g, '');
  const flags = [];
  const regex = /(?:^|[\s,/|、，(（])(--[a-zA-Z0-9][a-zA-Z0-9-]*|-[a-zA-Z0-9])(?=$|[\s,/|、，)）<\[=])/g;
  for (const match of normalized.matchAll(regex)) {
    flags.push(match[1]);
  }
  return flags;
}

function parseHelpParams(helpText) {
  const lines = String(helpText).split(/\r?\n/);
  const headerIdx = lines.findIndex((line) => /^(?:选项|Options)\s*[:：]?\s*$/i.test(line.trim()));
  const start = headerIdx >= 0 ? headerIdx + 1 : 0;
  const flags = [];
  const seen = new Set();
  const duplicates = [];

  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (headerIdx >= 0) {
      if (!line.trim()) {
        if (flags.length > 0) break;
        continue;
      }
      if (!/^\s+/.test(line)) break;
    }
    if (!/^\s+(?:--[a-zA-Z0-9]|-[a-zA-Z0-9])/.test(line)) continue;
    const specPart = line.trim().split(/\s{2,}|\t+/)[0];
    for (const flag of extractFlags(specPart)) {
      if (seen.has(flag)) duplicates.push({ flag, line: i + 1 });
      else {
        seen.add(flag);
        flags.push(flag);
      }
    }
  }

  return { flags, duplicates };
}

function parseTableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i++;
    } else if (trimmed[i] === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

function parseInitDocParams(markdownText) {
  const lines = String(markdownText).split(/\r?\n/);
  let inFence = false;
  let sectionIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^##\s+参数\s*$/.test(line.trim())) {
      sectionIdx = i;
      break;
    }
  }

  if (sectionIdx === -1) {
    return {
      sectionLine: 0,
      tableLine: 0,
      flags: [],
      flagLines: new Map(),
      duplicates: [],
      invalidRows: []
    };
  }

  let tableLine = 0;
  const flags = [];
  const flagLines = new Map();
  const duplicates = [];
  const invalidRows = [];

  inFence = false;
  for (let i = sectionIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/^#{1,2}\s+/.test(line.trim())) break;

    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      tableLine = i + 1;
      for (let j = i + 2; j < lines.length; j++) {
        const row = lines[j];
        if (!row.trim() || !row.includes('|')) break;
        const firstCell = parseTableCells(row)[0] || '';
        const rowFlags = extractFlags(firstCell);
        if (!rowFlags.length) {
          invalidRows.push({ line: j + 1, text: firstCell });
          continue;
        }
        for (const flag of rowFlags) {
          if (flagLines.has(flag)) duplicates.push({ flag, line: j + 1 });
          else {
            flagLines.set(flag, j + 1);
            flags.push(flag);
          }
        }
      }
      break;
    }
  }

  return {
    sectionLine: sectionIdx + 1,
    tableLine,
    flags,
    flagLines,
    duplicates,
    invalidRows
  };
}

function checkInitParams(root) {
  const findings = [];
  const cliPath = path.join(root, 'bin/init-workspace.cjs');
  const docPath = path.join(root, 'INIT.md');

  const hasCli = fs.existsSync(cliPath) && fs.statSync(cliPath).isFile();
  const hasDoc = fs.existsSync(docPath) && fs.statSync(docPath).isFile();

  if (!hasCli) {
    findings.push({
      code: 'INIT_CLI_MISSING',
      file: 'bin/init-workspace.cjs',
      line: 1,
      match: 'bin/init-workspace.cjs',
      fix_hint: '恢复 bin/init-workspace.cjs，确保可通过 `node bin/init-workspace.cjs --help` 获取参数列表。'
    });
  }

  if (!hasDoc) {
    findings.push({
      code: 'INIT_DOC_MISSING',
      file: 'INIT.md',
      line: 1,
      match: 'INIT.md',
      fix_hint: '恢复仓库根目录的 INIT.md，并在「## 参数」表格中维护与 `bin/init-workspace.cjs --help` 一致的参数列表。'
    });
  }

  let help = { flags: [], duplicates: [] };
  if (hasCli) {
    const result = spawnSync(process.execPath, [cliPath, '--help'], {
      cwd: root,
      encoding: 'utf8',
      shell: false
    });
    if (result.error || result.status !== 0) {
      findings.push({
        code: 'INIT_HELP_EXEC_FAILED',
        file: 'bin/init-workspace.cjs',
        line: 1,
        match: (result.error && result.error.message) || (result.stderr || '').trim() || `exit ${result.status}`,
        fix_hint: '修复 `node bin/init-workspace.cjs --help`，确保其正常输出帮助文本并以退出码 0 结束。'
      });
    } else {
      help = parseHelpParams(result.stdout || '');
      if (!help.flags.length) {
        findings.push({
          code: 'INIT_HELP_PARAMS_EMPTY',
          file: 'bin/init-workspace.cjs',
          line: 1,
          match: '选项:',
          fix_hint: '确保 `node bin/init-workspace.cjs --help` 在「选项:」下列出至少一个 CLI 参数（如 `--target <dir>`）。'
        });
      }
      for (const dup of help.duplicates) {
        findings.push({
          code: 'INIT_HELP_PARAM_DUPLICATE',
          file: 'bin/init-workspace.cjs',
          line: dup.line,
          match: dup.flag,
          fix_hint: `在 bin/init-workspace.cjs 的 printHelp 输出中移除重复参数 "${dup.flag}"。`
        });
      }
    }
  }

  let doc = { sectionLine: 0, tableLine: 0, flags: [], flagLines: new Map(), duplicates: [], invalidRows: [] };
  if (hasDoc) {
    doc = parseInitDocParams(fs.readFileSync(docPath, 'utf8'));
    if (!doc.sectionLine) {
      findings.push({
        code: 'INIT_PARAMS_SECTION_MISSING',
        file: 'INIT.md',
        line: 1,
        match: '## 参数',
        fix_hint: '在 INIT.md 中保留「## 参数」章节及参数表格，并与 `node bin/init-workspace.cjs --help` 保持一致。'
      });
    } else if (!doc.tableLine || (!doc.flags.length && !doc.invalidRows.length)) {
      findings.push({
        code: 'INIT_PARAMS_TABLE_MISSING',
        file: 'INIT.md',
        line: doc.sectionLine,
        match: '## 参数',
        fix_hint: '在 INIT.md 的「## 参数」章节下补充 Markdown 参数表，列出 `node bin/init-workspace.cjs --help` 中的全部参数。'
      });
    } else {
      for (const bad of doc.invalidRows) {
        findings.push({
          code: 'INIT_PARAMS_ROW_INVALID',
          file: 'INIT.md',
          line: bad.line,
          match: bad.text || '(empty)',
          fix_hint: 'INIT.md 参数表第一列未识别到有效 CLI 参数（如 `--target <dir>` 或 `--yes, -y`），请修正该行格式或删除无效行。'
        });
      }
      for (const dup of doc.duplicates) {
        findings.push({
          code: 'INIT_PARAMS_DUPLICATE',
          file: 'INIT.md',
          line: dup.line,
          match: dup.flag,
          fix_hint: `INIT.md 参数表中重复声明了 "${dup.flag}"，请合并或删除重复行。`
        });
      }
    }
  }

  if (help.flags.length && doc.tableLine) {
    const helpSet = new Set(help.flags);
    const docSet = new Set(doc.flags);

    for (const flag of help.flags) {
      if (!docSet.has(flag)) {
        findings.push({
          code: 'INIT_PARAM_MISSING_IN_DOC',
          file: 'INIT.md',
          line: doc.tableLine,
          match: flag,
          fix_hint: `INIT.md 的「## 参数」表格缺少 bin/init-workspace.cjs --help 中声明的参数 "${flag}"。请在 INIT.md 参数表中补充 "${flag}" 及其作用说明；若该参数已废弃，请同步从 bin/init-workspace.cjs 的 printHelp 与 parseArgs 中移除。`
        });
      }
    }

    for (const flag of doc.flags) {
      if (!helpSet.has(flag)) {
        findings.push({
          code: 'INIT_PARAM_EXTRA_IN_DOC',
          file: 'INIT.md',
          line: doc.flagLines.get(flag) || doc.tableLine,
          match: flag,
          fix_hint: `INIT.md 的「## 参数」表格包含未出现在 bin/init-workspace.cjs --help 中的参数 "${flag}"。请从 INIT.md 参数表移除 "${flag}"；若这是新增参数，请在 bin/init-workspace.cjs 的 parseArgs 与 printHelp 中实现并补充说明。`
        });
      }
    }
  }

  return {
    passed: findings.length === 0,
    help_flags: help.flags,
    doc_flags: doc.flags,
    findings
  };
}

function parseCliArgs(argv) {
  let root = path.resolve(__dirname, '..');
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') {
      const value = argv[++i];
      if (!value) throw new Error('--root 需要指定目录路径');
      root = path.resolve(value);
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('用法: node scripts/check-init-params.cjs [--root <dir>] [--json]');
      process.exit(0);
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return { root, json };
}

if (require.main === module) {
  const { root, json } = parseCliArgs(process.argv.slice(2));
  const res = checkInitParams(root);
  if (json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (!res.passed) {
    console.error(`INIT.md CLI params check FAILED (${res.findings.length} finding(s)):`);
    for (const f of res.findings) {
      console.error(`- [${f.code}] ${f.file}:${f.line} (${f.match}) -> ${f.fix_hint}`);
    }
  } else {
    console.log(`INIT.md CLI params check passed (${res.help_flags.length} flags matched bin/init-workspace.cjs --help).`);
  }
  process.exit(res.passed ? 0 : 1);
}

module.exports = {
  checkInitParams,
  extractFlags,
  parseHelpParams,
  parseInitDocParams
};
