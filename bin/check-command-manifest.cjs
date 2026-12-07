#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { loadCommandManifest } = require('./command-manifest.cjs');

const root = path.resolve(parseRoot(process.argv.slice(2)) || inferWorkspaceRoot());
const manifestFile = path.join(root, 'workflow/core/command-manifest.yaml');
const commandsDir = path.join(root, 'workflow/core/commands');
const errors = [];
let manifest;

const transactionFile = path.join(root, 'workflow/.open-workflow-kit-transaction.json');
if (fs.existsSync(transactionFile)) {
  try {
    const transaction = JSON.parse(fs.readFileSync(transactionFile, 'utf8'));
    if (['planned', 'applying', 'validating', 'rolling_back'].includes(transaction.status)) {
      errors.push(`安装事务仍处于 ${transaction.status}，请先运行升级 recovery`);
    }
  } catch (error) {
    errors.push(`安装事务标记无法解析: ${error.message}`);
  }
}

try {
  manifest = loadCommandManifest(manifestFile);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const expectedFiles = new Set(manifest.commands.map((command) => `${command.id}.md`));
const requiredHeadingGroups = [
  ['## 输入与范围'],
  ['## 执行'],
  ['## 完成']
];
for (const command of manifest.commands) {
  const file = path.join(commandsDir, `${command.id}.md`);
  if (!fs.existsSync(file)) {
    errors.push(`缺少 core command: ${command.id}.md`);
    continue;
  }
  const content = fs.readFileSync(file, 'utf8');
  if (!content.includes(`# /${command.skill_slug}`)) errors.push(`${command.id}.md 缺少匹配标题`);
  for (const headings of requiredHeadingGroups) {
    if (!headings.some((heading) => content.includes(heading))) {
      errors.push(`${command.id}.md 缺少 ${headings.join(' 或 ')}`);
    }
  }

}

for (const name of fs.readdirSync(commandsDir)) {
  if (!name.endsWith('.md') || name === 'README.md') continue;
  if (!expectedFiles.has(name)) errors.push(`core command 未登记到 manifest: ${name}`);
}

for (const requiredId of ['wf-plan','wf-design','wf-build','wf-test','wf-deploy','wf-maintain']) {
  const command = manifest.commands.find((item) => item.id === requiredId);
  if (!command) errors.push(`命令清单缺少 ${requiredId}`);
}
if (manifest.commandCount !== 6) errors.push('默认入口必须为六个独立轻量命令');

if (errors.length) {
  console.error(`命令清单校验失败（${errors.length} 项）:`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`命令清单校验通过：${manifest.commands.length} 个独立轻量入口。`);

function parseRoot(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root') return argv[++i] || '';
    if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('用法: node bin/check-command-manifest.cjs [--root dir]');
      process.exit(0);
    }
    throw new Error(`未知参数: ${argv[i]}`);
  }
  return '';
}

function inferWorkspaceRoot() {
  const generatedManifest = path.resolve(__dirname, '../core/command-manifest.yaml');
  return fs.existsSync(generatedManifest) ? path.resolve(__dirname, '../..') : path.resolve(__dirname, '..');
}
