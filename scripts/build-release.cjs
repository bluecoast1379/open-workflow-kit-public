#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const localNpmCache = path.join(dist, '.npm-cache');
const localMiseCache = path.join(dist, '.mise-cache');
const sourceCommit = gitOutput(['rev-parse', 'HEAD']);
const sourceTree = gitOutput(['rev-parse', 'HEAD^{tree}']);
if (gitOutput(['status', '--porcelain=v1', '--untracked-files=all'])) {
  throw new Error('发布包必须从干净提交构建，请先审查并提交变更');
}
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
console.log('Validating source...');
runNpm(['run', 'check']);
runNpm(['run', 'check:history']);
const packed = JSON.parse(runNpm(['pack', '--pack-destination', dist, '--json']).stdout)[0];
const paths = new Set(packed.files.map(file => file.path));
for (const rel of ['bin/init-workspace.cjs', 'bin/owk.cjs', 'bin/data-codec.cjs', 'workflow/core/capability-map.json', 'workflow/core/command-manifest.yaml', 'docs/shareable-install.md']) {
  if (!paths.has(rel)) throw new Error(`发布包缺少 ${rel}`);
}
for (const rel of paths) {
  if (/(?:^|\/)(?:legacy|policy-packs|definition-to-done|prototype-targets)(?:\/|$)|(?:owk-task|workflow-task|workflow-runtime|workflow-evals|export-editable-prototype|render-html-prototype)/.test(rel)) {
    throw new Error(`发布包包含已移除架构: ${rel}`);
  }
}
for (const rel of Object.values(pkg.bin)) if (!paths.has(rel)) throw new Error(`发布包 CLI 缺失: ${rel}`);
const tarball = path.join(dist, packed.filename);
const secretScan = require('../bin/release-secret-scan.cjs');
const sourceSecrets = secretScan.source(root, 'worktree');
const historySecrets = secretScan.source(root, 'history');
const artifactSecrets = secretScan.artifact(tarball, secretScan.policy(root));
if (!sourceSecrets.passed || !historySecrets.passed || !artifactSecrets.passed) {
  throw new Error('发布密钥检查失败；不生成发布清单');
}
const smoke = path.join(dist, '.install-smoke');
const prefix = path.join(smoke, 'package');
const target = path.join(smoke, 'workspace');
fs.mkdirSync(target, { recursive: true });
console.log('Installing tarball and validating generated workspace...');
runNpm(['install', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', tarball]);
const installed = path.join(prefix, 'node_modules', pkg.name);
run(process.execPath, [path.join(installed, 'bin/init-workspace.cjs'), '--target', target, '--tools', 'codex,claude,cursor,copilot,codebuddy,kiro,trae,opencode', '--yes']);
for (const check of ['check-command-manifest', 'check-capabilities', 'check-architecture', 'check-schemas', 'check-support-matrix', 'check-markdown-links']) {
  run(process.execPath, [path.join(target, 'workflow/bin', `${check}.cjs`), '--root', target]);
}
run(process.execPath, [path.join(installed, 'examples/workflow-v3/demo.cjs'), path.join(target, 'workflow/bin')]);
const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
fs.writeFileSync(path.join(dist, 'SHA256SUMS'), `${sha256}  ${packed.filename}\n`);
const manifest = [
  '# 发布清单', '',
  `- package: ${pkg.name}`, `- version: ${pkg.version}`, `- tarball: ${packed.filename}`,
  `- size: ${packed.size}`, `- unpacked_size: ${packed.unpackedSize}`, `- sha256: ${sha256}`,
  `- source_commit: ${sourceCommit}`, `- source_tree: ${sourceTree}`,
  '- release_secret_scan: passed (source, full history, final tarball)', '- source_dirty: false', '- source_checks: passed', '- install_smoke: passed',
  '- generated_runtime_demo: passed (init-project → worktree create from prod → verify fail/fix/reuse → heterogeneous review → multi-step release + post_deploy → harden red/green/close → smoke run → worktree prune)', `- generated_at: ${new Date().toISOString()}`,
  '', '## 文件', '', ...packed.files.map(file => `- ${file.path} (${file.size} bytes)`), ''
].join('\n');
fs.writeFileSync(path.join(dist, 'RELEASE_MANIFEST.md'), manifest);
for (const dir of [smoke, localNpmCache, localMiseCache]) fs.rmSync(dir, { recursive: true, force: true });
console.log(`Release ready: ${packed.filename} (${packed.size} bytes); ${packed.files.length} files; sha256 ${sha256}`);

function run(cmd, args) {
  const result = spawnSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    env: Object.assign({}, process.env, {
      npm_config_cache: localNpmCache,
      MISE_CACHE_DIR: localMiseCache
    })
  });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} 执行失败\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`);
  }
  return result;
}

function runNpm(args) {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '..', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ].filter(Boolean);
  const cli = candidates.find((candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; }
  });
  if (cli) return run(process.execPath, [cli, ...args]);
  if (process.platform === 'win32') throw new Error('Windows 上找不到 npm-cli.js；请通过 npm run build:release 启动发布构建');
  return run('npm', args);
}

function gitOutput(args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} 执行失败: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}
