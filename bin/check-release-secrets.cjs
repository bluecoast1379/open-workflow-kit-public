#!/usr/bin/env node
const path = require('path');
const io = require('./workflow-io.cjs');
const scan = require('./release-secret-scan.cjs');

function main(argv) {
  let root = process.cwd();
  let mode = 'worktree';
  let artifact;
  let report;
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--help' || key === '-h') {
      console.log('用法: node bin/check-release-secrets.cjs [--root dir] [--mode staged|worktree|history] [--artifact path] [--report file]');
      return 0;
    }
    const value = argv[++i];
    if (!value) throw Object.assign(new Error('Missing option value'), { code: 'SCAN_INVALID_ARG' });
    if (key === '--root') root = path.resolve(value);
    else if (key === '--mode') mode = value;
    else if (key === '--artifact') artifact = path.resolve(value);
    else if (key === '--report') report = path.resolve(value);
    else throw Object.assign(new Error(`Unknown scan option: ${key}`), { code: 'SCAN_INVALID_ARG' });
  }
  const result = artifact ? scan.artifact(artifact, scan.policy(root)) : scan.source(root, mode);
  if (report) io.atomic(report, result);
  console.log(JSON.stringify(result, null, 2));
  return result.passed ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    const code = typeof error?.code === 'string' && error.code.startsWith('SCAN_') ? error.code : 'SCAN_INCOMPLETE';
    const safeReason = io.redact(String(error?.message || 'scan failed')).slice(0, 240);
    console.error(JSON.stringify({
      passed: false,
      error_code: code,
      error: `${code}: ${safeReason}; no release allowed`
    }));
    process.exitCode = 2;
  }
}

module.exports = { main };
