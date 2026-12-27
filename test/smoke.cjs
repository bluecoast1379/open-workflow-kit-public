#!/usr/bin/env node
require('./runtime-test-env.cjs');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const init = path.join(root, 'bin', 'init-workspace.cjs');
const commandCheck = path.join(root, 'bin', 'check-command-manifest.cjs');
const supportCheck = path.join(root, 'bin', 'check-support-matrix.cjs');
const sanitizedCheck = path.join(root, 'bin', 'check-sanitized.cjs');
const historyCheck = path.join(root, 'bin', 'check-history.cjs');
const { classifySourcePaths, toPortablePath } = require(init);
const { loadCommandManifest } = require(path.join(root, 'bin', 'command-manifest.cjs'));
const commands = loadCommandManifest(path.join(root, 'workflow/core/command-manifest.yaml')).commands;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-smoke-'));

// Windows path.relative() emits backslashes. Generated team-profile/toolchain
// paths are portable identifiers and must always use POSIX separators.
const windowsRepoPath = path.win32.relative('C:\\workspace', 'C:\\workspace\\apps\\web');
if (toPortablePath(windowsRepoPath) !== 'apps/web') {
  throw new Error(`Windows relative path was not normalized: ${windowsRepoPath}`);
}

function mkdir(rel) {
  fs.mkdirSync(path.join(tmp, rel), { recursive: true });
}

function write(rel, content) {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [init, ...args], {
    cwd: tmp,
    encoding: 'utf8',
    ...options
  });
  if (result.status !== 0) {
    throw new Error(`命令执行失败: ${result.stderr || result.stdout}`);
  }
  return result;
}

function assertFile(rel) {
  const file = path.join(tmp, rel);
  if (!fs.existsSync(file)) throw new Error(`missing file: ${rel}`);
}

function assertContains(rel, text) {
  const file = path.join(tmp, rel);
  const content = fs.readFileSync(file, 'utf8');
  if (!content.includes(text)) throw new Error(`${rel} does not contain ${text}`);
}

if (process.platform !== 'win32') {
  const symlinkWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-symlink-'));
  const outsideManagedPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-outside-'));
  fs.symlinkSync(outsideManagedPath, path.join(symlinkWorkspace, '.agents'));
  const unsafeInit = spawnSync(process.execPath, [init, '--target', symlinkWorkspace, '--tools', 'codex', '--yes'], { encoding: 'utf8' });
  if (unsafeInit.status === 0 || !/symbolic link/.test(unsafeInit.stderr)) throw new Error(`initializer 必须拒绝 managed path symlink:\n${unsafeInit.stdout}\n${unsafeInit.stderr}`);
  if (fs.readdirSync(outsideManagedPath).length !== 0) throw new Error('initializer 通过 managed path symlink 写出了工作区');
  if (fs.existsSync(path.join(symlinkWorkspace, 'workflow'))) throw new Error('symlink preflight 失败前不应留下部分 workflow 安装');
}

mkdir('docs/product');
write('docs/business-overview.md', '# Business overview\n');
write('docs/frontend-rules.md', '# Frontend rules\n');
write('apps/web/package.json', JSON.stringify({
  dependencies: { vue: 'latest', vite: 'latest', typescript: 'latest' }
}, null, 2));
write('services/api/pom.xml', '<project></project>\n');
// 工具链探测正向路径：CI + 配置中心 + 数据库 + git 平台信号（曾因 TDZ 崩溃且 smoke 未覆盖，勿删）。
write('services/api/Jenkinsfile', 'pipeline { agent any }\n');
write('services/api/application.yml', 'spring:\n  cloud:\n    nacos:\n      server-addr: placeholder\n  datasource:\n    url: jdbc:mysql://localhost:3306/demo\n');
// 安全回归：remote URL 含 userinfo 凭证时，凭证绝不能进入任何生成文件（曾为 P0 泄漏，勿删）。
// 夹具 URL 用拼接构造，避免 kit 自身的 check-sanitized（URL userinfo 模式）误报本测试文件。
const fakeTokenUrl = 'https://SMOKE_FAKE_' + 'TOKEN_9f3@' + 'github.com/example/demo.git';
write('services/api/.git/config', `[remote "origin"]\n\turl = ${fakeTokenUrl}\n`);
write('apps/web/.git/config', '[remote "origin"]\n\turl = git@gitlab.example-selfhost.com:team/web.git\n');

run([
  '--target', tmp,
  '--tools', 'codex,claude,cursor,copilot,codebuddy,kiro,trea,opencode',
  '--yes'
]);

for (const rel of ['AGENTS.md', 'CLAUDE.md', 'workflow/team-profile.yaml', 'workflow/TOOLCHAIN_MCP_PLAN.md', 'workflow/bin/owk.cjs']) assertFile(rel);
if(commands.length !== 6) throw new Error('默认入口必须恰好六个');
for (const command of commands) {
  for (const rel of [`.agents/skills/${command.skill_slug}/SKILL.md`, `.agents/skills/${command.skill_slug}/agents/openai.yaml`, `.claude/commands/${command.skill_slug}.md`, `.cursor/commands/${command.skill_slug}.md`, `.github/prompts/${command.skill_slug}.prompt.md`, `.codebuddy/commands/${command.skill_slug}.md`, `.kiro/steering/${command.skill_slug}.md`, `.kiro/skills/${command.skill_slug}/SKILL.md`, `.trae/commands/${command.skill_slug}.md`, `.opencode/commands/${command.skill_slug}.md`]) assertFile(rel);
  assertContains(`.agents/skills/${command.skill_slug}/agents/openai.yaml`, 'allow_implicit_invocation: true');
  assertContains(`.agents/skills/${command.skill_slug}/agents/openai.yaml`, `$${command.skill_slug}`);
  const cursor = fs.readFileSync(path.join(tmp, `.cursor/commands/${command.skill_slug}.md`), 'utf8');
  if(!cursor.startsWith(`# /${command.skill_slug}`)) throw new Error('Cursor 菜单必须首先显示命令标题');
}
if(fs.existsSync(path.join(tmp, '.agents/skills/agent-workflow'))) throw new Error('不得增加第七个总入口');
assertContains('workflow/team-profile.yaml', 'apps/web');
assertContains('workflow/team-profile.yaml', 'vue');
assertContains('workflow/team-profile.yaml', 'java-maven');
assertContains('workflow/team-profile.yaml', 'services/api');
assertContains('workflow/team-profile.yaml', 'nacos');
assertContains('workflow/team-profile.yaml', 'mysql');
assertContains('workflow/TOOLCHAIN_MCP_PLAN.md', 'jenkins');
assertContains('workflow/TOOLCHAIN_MCP_PLAN.md', 'github');
assertContains('workflow/TOOLCHAIN_MCP_PLAN.md', 'not_configured');
assertContains('workflow/INSTALL_REPORT.md', '初始化器没有执行远程 Git 命令');
const agents = fs.readFileSync(path.join(tmp, 'AGENTS.md'), 'utf8');
if(Buffer.byteLength(agents)>4096) throw new Error('常驻 AGENTS 超过 4 KiB');
if(fs.existsSync(path.join(tmp, 'workflow/INITIALIZATION_QUESTIONS.md'))) throw new Error('默认不应要求补齐全部资料');
// P0 回归：凭证 userinfo 绝不出现在任何生成文件；scp 形式自建域名 host 正常提取。
{
  const generated = ['workflow/team-profile.yaml', 'workflow/TOOLCHAIN_MCP_PLAN.md', 'AGENTS.md', 'workflow/INSTALL_REPORT.md'];
  for (const rel of generated) {
    const content = fs.readFileSync(path.join(tmp, rel), 'utf8');
    if (content.includes('SMOKE_FAKE_TOKEN')) {
      throw new Error(`credential leaked into generated file: ${rel}`);
    }
  }
  assertContains('workflow/team-profile.yaml', 'gitlab');
  for (const rel of ['workflow/team-profile.yaml', 'workflow/TOOLCHAIN_MCP_PLAN.md']) {
    const content = fs.readFileSync(path.join(tmp, rel), 'utf8');
    if (content.includes('gitlab.example-selfhost.com')) {
      throw new Error(`private git host leaked into committed artifact: ${rel}`);
    }
  }
}

// A fresh installation must not create runtime state or credentials in the repository.
if (fs.existsSync(path.join(tmp,'workflow/local'))) throw new Error('安装不应创建项目内运行状态');

// 可提交 profile 只允许工作区内相对路径；外部路径、URL 和 home 缩写必须分流到 local profile。
{
  const outside = path.join(path.dirname(tmp), 'outside-private-docs');
  const insideAbsolute = path.join(tmp, 'docs', 'business-overview.md');
  const classified = classifySourcePaths(tmp, [
    'docs/frontend-rules.md',
    insideAbsolute,
    outside,
    '../outside-relative',
    'https://private.example.invalid/spec',
    '~/private-specs'
  ]);
  if (!classified.shared.includes('docs/frontend-rules.md') || !classified.shared.includes('docs/business-overview.md')) {
    throw new Error('工作区内路径未规范化为相对路径');
  }
  if (classified.shared.some((value) => path.isAbsolute(value) || value.includes('private.example.invalid'))) {
    throw new Error('可提交 source path 泄漏了绝对路径或私有 URL');
  }
  if (classified.local.length !== 4) throw new Error('本地私有路径分流数量不正确');
}

assertContains('workflow/adapters/support-matrix.yaml', 'claim: "8 official project-level adapters; generated conformance is not real-tool certification"');
assertContains('workflow/adapters/support-matrix.yaml', 'support_level: "native"');
assertContains('workflow/adapters/support-matrix.yaml', 'invocation_style: "slash_fuzzy"');
assertContains('workflow/adapters/support-matrix.yaml', 'invocation_style: "skill_picker_fuzzy"');
assertContains('workflow/adapters/support-matrix.yaml', 'exact_command_id_slash: "unsupported"');
assertContains('workflow/adapters/support-matrix.yaml', 'multi_tool_coexistence_note: "Codex requires shared .agents/skills');
assertContains('workflow/adapters/support-matrix.yaml', 'Codex .agents/skills entries may additionally appear in Cursor');
assertContains('workflow/adapters/support-matrix.yaml', 'Codex .agents/skills entries may additionally appear in Trae');
assertContains('workflow/adapters/support-matrix.yaml', 'Codex .agents/skills entries may additionally appear in OpenCode');
assertContains('workflow/adapters/support-matrix.yaml', 'invocation_style: "prompt_fuzzy"');
{
  const generatedCommandCheck = path.join(tmp, 'workflow/bin/check-command-manifest.cjs');
  const commandResult = spawnSync(process.execPath, [generatedCommandCheck], { cwd: tmp, encoding: 'utf8' });
  if (commandResult.status !== 0) {
    throw new Error(`生成物命令清单校验失败:\n${commandResult.stdout}\n${commandResult.stderr}`);
  }

  const generatedSupportCheck = path.join(tmp, 'workflow/bin/check-support-matrix.cjs');
  const result = spawnSync(process.execPath, [generatedSupportCheck], { cwd: tmp, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`生成物 adapter 支持矩阵校验失败:\n${result.stdout}\n${result.stderr}`);

  const invalidMatrixRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-matrix-'));
  const matrixDir = path.join(invalidMatrixRoot, 'workflow/adapters');
  fs.mkdirSync(matrixDir, { recursive: true });
  const matrix = fs
    .readFileSync(path.join(tmp, 'workflow/adapters/support-matrix.yaml'), 'utf8')
    .replace('verification_status: "native_not_yet_manually_certified"', 'verification_status: "native_verified"');
  fs.writeFileSync(path.join(matrixDir, 'support-matrix.yaml'), matrix);
  const invalid = spawnSync(process.execPath, [supportCheck, '--root', invalidMatrixRoot], { encoding: 'utf8' });
  if (invalid.status === 0) throw new Error('无人工验收证据的 native_verified 必须被阻断');
}

// manifest 自身是命令单一事实源，声明数量与实际条目不一致必须阻断。
{
  const invalidCommandRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-command-manifest-'));
  fs.cpSync(path.join(tmp, 'workflow'), path.join(invalidCommandRoot, 'workflow'), { recursive: true });
  const manifestFile = path.join(invalidCommandRoot, 'workflow/core/command-manifest.yaml');
  const invalidManifest = fs
    .readFileSync(manifestFile, 'utf8')
    .replace(`command_count: ${commands.length}`, `command_count: ${commands.length - 1}`);
  fs.writeFileSync(manifestFile, invalidManifest);
  const invalid = spawnSync(process.execPath, [commandCheck, '--root', invalidCommandRoot], { encoding: 'utf8' });
  if (invalid.status === 0) throw new Error('command_count 与实际命令数不一致时必须阻断');

  const invalidGateManifest = fs
    .readFileSync(path.join(tmp, 'workflow/core/command-manifest.yaml'), 'utf8')
    .replace('    argument_hint:', '    implementation_gate: true\n    argument_hint:');
  fs.writeFileSync(manifestFile, invalidGateManifest);
  const invalidGate = spawnSync(process.execPath, [commandCheck, '--root', invalidCommandRoot], { encoding: 'utf8' });
  if (invalidGate.status === 0) throw new Error('未知 implementation_gate 字段必须拒绝');
}

{
  const generatedLinkCheck = path.join(tmp, 'workflow/bin/check-markdown-links.cjs');
  const result = spawnSync(process.execPath, [generatedLinkCheck], { cwd: tmp, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`生成物 Markdown 链接校验失败:\n${result.stdout}\n${result.stderr}`);
}

// 生成的 team-profile.yaml 最小结构校验：无 tab、缩进为偶数空格、行内引号成对。
{
  const yamlText = fs.readFileSync(path.join(tmp, 'workflow/team-profile.yaml'), 'utf8');
  yamlText.split('\n').forEach((line, i) => {
    if (line.includes('\t')) throw new Error(`team-profile.yaml:${i + 1} 含 tab`);
    const indent = line.match(/^ */)[0].length;
    if (line.trim() && indent % 2 !== 0) throw new Error(`team-profile.yaml:${i + 1} 缩进非偶数: ${JSON.stringify(line)}`);
    const quotes = (line.match(/"/g) || []).length;
    if (quotes % 2 !== 0) throw new Error(`team-profile.yaml:${i + 1} 引号不成对: ${JSON.stringify(line)}`);
  });
}
// 脱敏反例：.env.production 中的无引号 PASSWORD 必须命中，且输出不回显值。
{
  const sanitizeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-sanitize-'));
  const secretValue = 'NOT_A_REAL_' + 'PASSWORD_VALUE_12345';
  const envLine = 'PASS' + 'WORD=' + secretValue + '\n';
  fs.writeFileSync(path.join(sanitizeTmp, '.env.production'), envLine);
  const result = spawnSync(process.execPath, [sanitizedCheck, '--root', sanitizeTmp], { encoding: 'utf8' });
  if (result.status === 0) throw new Error('.env.production 无引号 PASSWORD 反例未命中');
  if (`${result.stdout}\n${result.stderr}`.includes(secretValue)) throw new Error('脱敏扫描输出泄漏了命中值');
}

// 私有 denylist 命中时只能输出类别，不得回显词表原文。
{
  const sanitizeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-private-term-'));
  const denylistTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-denylist-'));
  const privateTerm = 'PRIVATE_' + 'ORGANIZATION_TERM_7f19';
  const denylistFile = path.join(denylistTmp, 'denylist.txt');
  fs.writeFileSync(path.join(sanitizeTmp, 'README.md'), `reference: ${privateTerm}\n`);
  fs.mkdirSync(path.join(sanitizeTmp, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(sanitizeTmp, 'docs', `${privateTerm}.md`), '# synthetic fixture\n');
  fs.writeFileSync(denylistFile, `${privateTerm}\n`);
  const result = spawnSync(
    process.execPath,
    [sanitizedCheck, '--root', sanitizeTmp, '--extra-banned', denylistFile],
    { encoding: 'utf8' }
  );
  if (result.status === 0) throw new Error('私有 denylist 反例未命中');
  const output = `${result.stdout}\n${result.stderr}`;
  if (output.includes(privateTerm)) throw new Error('脱敏扫描输出泄漏了私有 denylist 原文');
  if (!output.includes('private denylist term')) throw new Error('私有 denylist 命中缺少可诊断类别');
}

// Git 历史扫描同样不得回显私有词原文。
{
  const historyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-history-'));
  const denylistTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workflow-history-denylist-'));
  const privateTerm = 'HISTORY_PRIVATE_' + 'TERM_46a8';
  const denylistFile = path.join(denylistTmp, 'denylist.txt');
  const privateFile = `${privateTerm}.md`;
  fs.writeFileSync(path.join(historyTmp, privateFile), `reference: ${privateTerm}\n`);
  fs.writeFileSync(denylistFile, `${privateTerm}\n`);
  for (const args of [
    ['init', '-q'],
    ['config', 'user.name', 'Smoke Test'],
    ['config', 'user.email', 'smoke@example.invalid'],
    ['add', privateFile],
    ['commit', '-q', '-m', 'test fixture']
  ]) {
    const command = spawnSync('git', args, { cwd: historyTmp, encoding: 'utf8' });
    if (command.status !== 0) throw new Error(`历史扫描夹具初始化失败: git ${args.join(' ')}\n${command.stderr}`);
  }
  const reportFile = path.join(denylistTmp, 'history-report.md');
  const result = spawnSync(
    process.execPath,
    [historyCheck, '--repo', historyTmp, '--extra-banned', denylistFile, '--report', reportFile],
    { encoding: 'utf8' }
  );
  if (result.status === 0) throw new Error('Git 历史私有 denylist 反例未命中');
  const output = `${result.stdout}\n${result.stderr}`;
  if (output.includes(privateTerm)) throw new Error('Git 历史扫描输出泄漏了私有 denylist 原文');
  if (!output.includes('私有词')) throw new Error('Git 历史 denylist 命中缺少可诊断类别');
  const report = fs.readFileSync(reportFile, 'utf8');
  if (report.includes(historyTmp) || report.includes(privateTerm)) {
    throw new Error('Git 历史扫描报告泄漏了绝对路径或私有词');
  }
}

console.log('Smoke test passed.');
