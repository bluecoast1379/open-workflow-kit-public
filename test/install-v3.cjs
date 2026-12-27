require('./runtime-test-env.cjs');
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const io = require('../bin/workflow-io.cjs');
const merge = require('../bin/install-merge.cjs');
const { listWorkflowAssets } = require('../bin/workflow-assets.cjs');

const kit = path.resolve(__dirname, '..');
const directories = [];
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function temp() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'owk-install-v3-')));
  directories.push(dir);
  return dir;
}

function install(target, args = [], options = {}) {
  return spawnSync(process.execPath, [
    path.join(options.kit || kit, 'bin/init-workspace.cjs'),
    '--target', target,
    '--tools', options.tools || 'codex',
    '--yes',
    ...args
  ], { encoding: 'utf8', env: { ...process.env, ...options.env }, maxBuffer: 8 * 1024 * 1024 });
}

function success(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result;
}

function cloneKit() {
  const dir = temp();
  for (const item of ['bin', 'package.json']) fs.cpSync(path.join(kit, item), path.join(dir, item), { recursive: true });
  for (const rel of listWorkflowAssets(kit)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(kit, rel), file);
  }
  return dir;
}

test('全新安装生成六个编号 Codex Skill 且 schema_version 为 3.0', () => {
  const root = temp();
  success(install(root));
  assert.deepEqual(fs.readdirSync(path.join(root, '.agents/skills')).sort(), [
    'wf-00plan', 'wf-01design', 'wf-02build', 'wf-03test', 'wf-04deploy', 'wf-05maintain'
  ]);
  const state = io.readJson(path.join(root, 'workflow/.open-workflow-kit-install.json'));
  assert.equal(state.schema_version, '3.0');
  assert.ok(fs.existsSync(path.join(root, 'workflow/bin/owk.cjs')));
  assert.equal(fs.existsSync(path.join(root, 'workflow/bin/owk-task.cjs')), false);
});

test('Bug #7 回归：team-profile.yaml 正确填充仓库 tech_stack，WORKSPACE.md 使用 v3 说明', () => {
  const { loadData } = require('../bin/data-codec.cjs');
  const root = temp();
  fs.mkdirSync(path.join(root, 'web-app'), { recursive: true });
  fs.writeFileSync(path.join(root, 'web-app/package.json'), JSON.stringify({ dependencies: { react: '19.0.0', typescript: '5.0.0' } }));
  success(install(root));
  const profile = loadData(path.join(root, 'workflow/team-profile.yaml'));
  assert.equal(profile.schema_version, '3.0');
  const repo = profile.repositories.find(r => r.path === 'web-app');
  assert.ok(repo, 'web-app repo detected');
  assert.ok(repo.tech_stack.includes('react') && repo.tech_stack.includes('typescript'), `tech_stack should be populated: ${JSON.stringify(repo.tech_stack)}`);
  const wsDoc = fs.readFileSync(path.join(root, 'workflow/WORKSPACE.md'), 'utf8');
  assert.match(wsDoc, /wf-00plan/);
  assert.match(wsDoc, /owk\.cjs/);
  assert.doesNotMatch(wsDoc, /local\/ 保存状态/);
});

test('Bug #16 & #8 回归：doctor 识别全部 8 平台入口且配置损坏时不崩溃', () => {
  const root = temp();
  success(install(root, [], { tools: 'claude,cursor,copilot,codebuddy,kiro,trae,opencode' }));
  // Write invalid .owk/project.json and invalid workflow/config.json to ensure doctor reports finding instead of crashing
  fs.mkdirSync(path.join(root, '.owk'), { recursive: true });
  fs.writeFileSync(path.join(root, '.owk/project.json'), '{ broken');
  const docRes = spawnSync(process.execPath, [path.join(root, 'workflow/bin/owk.cjs'), 'doctor', '--root', root], { encoding: 'utf8' });
  const parsed = JSON.parse(docRes.stdout);
  assert.ok(parsed.entries.length >= 42, `expected >=42 entries across 7 non-codex tools, got ${parsed.entries.length}`);
  assert.ok(parsed.entries.some(e => e.tool === 'claude' && e.invocation === '/wf-02build'));
  assert.ok(parsed.entries.some(e => e.tool === 'cursor' && e.invocation === '/wf-02build'));
  assert.ok(parsed.entries.some(e => e.tool === 'trae' && e.invocation === '/wf-02build'));
  assert.ok(parsed.entries.some(e => e.tool === 'opencode' && e.invocation === '/wf-02build'));
  assert.ok(parsed.findings.some(f => f.code === 'INVALID_PROJECT_CONTRACT'));
  assert.equal(docRes.status, 1);

  // Fix .owk/project.json -> doctor exits 0
  fs.rmSync(path.join(root, '.owk'), { recursive: true, force: true });
  const okRes = spawnSync(process.execPath, [path.join(root, 'workflow/bin/owk.cjs'), 'doctor', '--root', root], { encoding: 'utf8' });
  assert.equal(okRes.status, 0, okRes.stdout);

  fs.appendFileSync(path.join(root, 'CLAUDE.md'), '- See [retired](docs/retired.md).\n');
  const stale = spawnSync(process.execPath, [path.join(root, 'workflow/bin/owk.cjs'), 'doctor', '--root', root], { encoding: 'utf8' });
  assert.equal(stale.status, 1);
  assert.ok(JSON.parse(stale.stdout).findings.some(f =>
    f.code === 'ENTRY_DOC_ERROR' && f.rule === 'MISSING_ENTRY_PATH' && f.path === 'CLAUDE.md' && f.line === 2));
});

test('Bug #13 回归：升级保留修改的 team-profile.yaml 后刷新基线，不反复堆叠 .agent-workflow-new-N', () => {
  const root = temp();
  success(install(root, [], { tools: 'codex,claude' }));
  const profile = path.join(root, 'workflow/team-profile.yaml');
  // Modify first line so 3-way merge conflicts when upgraded with a new repo added
  fs.writeFileSync(profile, fs.readFileSync(profile, 'utf8').replace('workflow_mode: "lightweight"', 'workflow_mode: "lightweight"\ncustom_note: "keep"'));
  // Drop baseline to force preserveOnUpgrade path with unchanged enabled_tools
  const regFile = path.join(root, 'workflow/.open-workflow-kit-install.json');
  const reg = io.readJson(regFile);
  delete reg.files['workflow/team-profile.yaml'].base_content;
  io.atomic(regFile, reg);

  success(install(root, ['--upgrade'], { tools: 'codex,claude' }));
  // Second upgrade with no new changes should NOT create -1 candidate because baseline was refreshed!
  success(install(root, ['--upgrade'], { tools: 'codex,claude' }));
  assert.equal(fs.existsSync(path.join(root, 'workflow/team-profile.yaml.agent-workflow-new-1')), false);
});

test('干净切割：v2 旧安装记录在任何写入前被拒绝，不破坏用户文件', () => {
  const root = temp();
  fs.mkdirSync(path.join(root, 'workflow'));
  io.atomic(path.join(root, 'workflow/.open-workflow-kit-install.json'), { schema_version: '2.0', files: {} });
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'user instructions');
  const before = io.manifest(root);
  const result = install(root, ['--upgrade']);
  assert.notEqual(result.status, 0);
  // 去掉调用栈行，避免仓库位于 .workflow-state/worktrees/ 路径下时触发误报。
  const errorMessage = result.stderr
    .split(/\r?\n/)
    .filter((line) => !/^\s+at\s+/.test(line))
    .join('\n')
    .trim();
  assert.match(errorMessage, /schema_version 3\.0/);
  assert.match(errorMessage, /外部状态目录中的历史 v2 任务/);
  assert.doesNotMatch(errorMessage, /\.workflow-state/);
  assert.deepEqual(io.manifest(root), before);
});

test('SKIP_DIRS 排除 open-workflow-kit-public 与 open-workflow-kit，避免误索引 kit 自身', () => {
  const { loadData } = require('../bin/data-codec.cjs');
  const root = temp();
  fs.mkdirSync(path.join(root, 'web-app'), { recursive: true });
  fs.writeFileSync(path.join(root, 'web-app/package.json'), JSON.stringify({ name: 'web-app', dependencies: { react: '19.0.0' } }));
  fs.mkdirSync(path.join(root, 'open-workflow-kit-public/docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'open-workflow-kit-public/package.json'), JSON.stringify({ name: 'open-workflow-kit' }));
  fs.writeFileSync(path.join(root, 'open-workflow-kit-public/README.md'), '# Kit\n');
  fs.writeFileSync(path.join(root, 'open-workflow-kit-public/docs/architecture.md'), '# Kit Arch\n');
  fs.mkdirSync(path.join(root, 'open-workflow-kit/docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'open-workflow-kit/package.json'), JSON.stringify({ name: 'open-workflow-kit' }));
  fs.writeFileSync(path.join(root, 'open-workflow-kit/README.md'), '# Kit\n');

  success(install(root));
  const profile = loadData(path.join(root, 'workflow/team-profile.yaml'));
  const repoPaths = (profile.repositories || []).map(r => r.path);
  assert.equal(repoPaths.includes('web-app'), true);
  assert.equal(repoPaths.includes('open-workflow-kit-public'), false);
  assert.equal(repoPaths.includes('open-workflow-kit'), false);
  const allIndexed = Object.values(profile.source_index || {}).flatMap(v => (v && v.paths) || []);
  assert.equal(allIndexed.some(p => p.includes('open-workflow-kit-public') || p.includes('open-workflow-kit')), false);
});

test('同架构三方合并保留 AGENTS、Skill 与配置的用户补充', () => {
  const root = temp();
  success(install(root));
  const files = ['AGENTS.md', '.agents/skills/wf-02build/SKILL.md', 'workflow/team-profile.yaml', 'workflow/TOOLCHAIN_MCP_PLAN.md'];
  for (const file of files) fs.appendFileSync(path.join(root, file), '\n# 用户补充：保持现有业务术语。\n');
  const newer = cloneKit();
  const renderer = path.join(newer, 'bin/adapter-renderers.cjs');
  fs.writeFileSync(renderer, fs.readFileSync(renderer, 'utf8').replace('# Agent Workflow', '# Agent Workflow vNext'));
  success(install(root, ['--upgrade'], { kit: newer }));
  for (const file of files) assert.match(fs.readFileSync(path.join(root, file), 'utf8'), /用户补充/);
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /# Agent Workflow vNext/);
});

test('冲突保持当前安装并在外部 v3/upgrade-proposals 写出候选文件', () => {
  const root = temp();
  success(install(root));
  const agents = path.join(root, 'AGENTS.md');
  fs.writeFileSync(agents, fs.readFileSync(agents, 'utf8').replace('# Agent Workflow', '# 用户的工作流'));
  const before = io.manifest(root);
  const newer = cloneKit();
  const renderer = path.join(newer, 'bin/adapter-renderers.cjs');
  fs.writeFileSync(renderer, fs.readFileSync(renderer, 'utf8').replace('# Agent Workflow', '# Agent Workflow vNext'));
  const result = install(root, ['--upgrade'], { kit: newer });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /新版候选/);
  assert.deepEqual(io.manifest(root), before);
  const proposals = path.join(require('../bin/workflow-storage.cjs').location(root).v3Root, 'upgrade-proposals');
  assert.equal(fs.readdirSync(proposals).length, 1);
});

test('安装故障自动回滚，正常重试可完成更新', () => {
  const root = temp();
  success(install(root));
  const before = fs.readFileSync(path.join(root, 'AGENTS.md'));
  const newer = cloneKit();
  const renderer = path.join(newer, 'bin/adapter-renderers.cjs');
  fs.writeFileSync(renderer, fs.readFileSync(renderer, 'utf8').replace('# Agent Workflow', '# Agent Workflow vNext'));
  const failed = install(root, ['--upgrade'], { kit: newer, env: { OWK_INSTALL_FAIL_AFTER: '1' } });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(fs.readFileSync(path.join(root, 'AGENTS.md')), before);
  success(install(root, ['--upgrade'], { kit: newer }));
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /# Agent Workflow vNext/);
});

test('清理已停用工具和退役文件，保留受管理文件中的用户修改', () => {
  const root = temp();
  success(install(root, [], { tools: 'codex,trae' }));
  const edited = path.join(root, '.trae/commands/wf-00plan.md');
  fs.appendFileSync(edited, '\nuser note\n');
  success(install(root, ['--upgrade'], { tools: 'codex' }));
  assert.equal(fs.existsSync(path.join(root, '.trae/commands/wf-02build.md')), false);
  assert.match(fs.readFileSync(edited, 'utf8'), /user note/);
});

test('常驻规则按启用工具压缩为一行入口，保留权限和验证边界', () => {
  for (const tools of ['codex', 'claude', 'codex,claude,cursor,codebuddy,opencode']) {
    const root = temp();
    success(install(root, [], { tools }));
    const text = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    const prefix = tools === 'codex' ? ['$'] : tools === 'claude' ? ['/'] : ['$', '/'];
    const manifest = require('../bin/command-manifest.cjs').loadCommandManifest(
      path.join(root, 'workflow/core/command-manifest.yaml'));
    assert.deepEqual(text.match(/[$/]wf-\w+/g), prefix.flatMap(p => manifest.commands.map(c => p + c.skill_slug)));
    assert.equal(text.split('\n').filter(line => /[$/]wf-/.test(line)).length, 1);
    assert.ok(Buffer.byteLength(text) < 1200);
    assert.doesNotMatch(text, /workflow\/core\/commands\/|open-workflow-kit \d|TEMPLATE_AGENTS/);
    for (const rule of ['只读', '不重复询问', '不外派', '不得伪造', '失效', '保留用户改动',
      '提交、推送、合入生产和部署', '缺失时使用项目已有验证命令', '外部状态库', '凭据不入库']) {
      assert.ok(text.includes(rule), rule);
    }
    assert.equal(fs.existsSync(path.join(root, 'CLAUDE.md')), tools.includes('claude'));
  }
});

test('旧版双入口升级保留项目红线和 Claude 补充，按需加载模板约束', () => {
  const root = temp();
  const tools = 'codex,claude';
  success(install(root, [], { tools }));
  const registry = path.join(root, 'workflow/.open-workflow-kit-install.json');
  const state = io.readJson(registry);
  const extra = '\n## 项目约束\n\n- 禁止上传原始资料。\n';
  for (const [name, old] of Object.entries({
    'AGENTS.md': '# Agent Workflow\n\n## 入口\n\n- 旧版列表\n\n## 约束\n\n- 旧版正文\n',
    'CLAUDE.md': '# Claude Code 工作流\n\n遵循根 AGENTS.md。\n'
  })) {
    const current = Buffer.from(old + extra);
    fs.writeFileSync(path.join(root, name), current);
    state.files[name] = merge.record(Buffer.from(old), current);
  }
  fs.writeFileSync(registry, JSON.stringify(state));
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/TEMPLATE_AGENTS.md'), '# 安全规则\n');
  success(install(root, ['--upgrade'], { tools }));
  const agents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.ok(agents.endsWith(extra));
  assert.match(agents, /docs\/TEMPLATE_AGENTS\.md.*安全.*禁止.*推广.*返佣.*回传/);
  assert.doesNotMatch(agents, /旧版/);
  assert.equal(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n' + extra);
  assert.match(success(install(root, ['--upgrade'], { tools })).stdout, /\(0 actions\)/);
});

test('source_index 排除 Git 忽略的产物，保留已跟踪文档，构建后升级无变化', () => {
  const root = temp();
  const git = (...args) => success(spawnSync('git', args, { cwd: root, encoding: 'utf8' }));
  git('init', '-q');
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(docs, 'design.md'), '# Design\n');
  git('add', '-f', 'docs/design.md');
  fs.writeFileSync(path.join(root, 'README.md'), '# Public\n');
  fs.writeFileSync(path.join(root, '.gitignore'), 'docs/\n');
  success(install(root));
  success(install(root, ['--upgrade'])); // Settle the initial adapter discovery report.
  const file = path.join(root, 'workflow/team-profile.yaml');
  const before = fs.readFileSync(file, 'utf8');
  assert.ok(before.includes('docs/design.md'));
  assert.ok(before.includes('README.md'));
  fs.writeFileSync(path.join(docs, 'local build.md'), '# Generated\n');
  const after = success(install(root, ['--upgrade', '--dry-run']));
  assert.equal(JSON.parse(after.stdout.trim().split('\n').at(-1)).actions, 0);
  success(install(root, ['--upgrade']));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('source_index 黄金分类回归与私密/噪声/符号链接全链路拦截（含 doctor 检测）', () => {
  const { loadData } = require('../bin/data-codec.cjs');
  const root = temp();
  const fakeSecret = 'gh' + 'p_syntheticSecretToken9876543210abcdef';
  const fixtures = {
    // 合法文档（含 CamelCase 与复数目录，防止分类回归）
    'README.md': '# Demo\n',
    'docs/architecture.md': '# Arch\n',
    'docs/DesignSystem.md': '# UI Design System\n',
    'docs/SecurityPolicy.md': '# Security\n',
    'tests/guide.md': '# Test Guide\n',
    'runbooks/restore.md': '# Restore Runbook\n',
    // 私密/敏感文件（含 .envrc、混合大小写、嵌套段子串）
    'app/Configuration/Private/prod-secrets.json': JSON.stringify({ token: fakeSecret }),
    'SECRETS/PROD_API_KEY.JSON': '{"key":"x"}',
    'docs/customer-Secrets/overview.md': '# should not index\n',
    'docs/ServiceCredentials/arch.md': '# should not index\n',
    '.envrc': `export TOKEN=${fakeSecret}\n`,
    '.env-production': `TOKEN=${fakeSecret}\n`,
    'tls/server.pem': 'fake-pem\n',
    // 噪声/锁文件/构建输出
    'backend/requirements.txt': 'fastapi==0.100.0\n',
    'app/.secret-scan.json': '{"allowlist":[]}\n',
    'ui/packages.lock.json': '{"version":1}\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'app/drizzle/meta/0000_snapshot.json': '{}\n',
    'app/output/playwright/summary.json': '{}\n'
  };
  for (const [rel, body] of Object.entries(fixtures)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  // 无害文件名的叶符号链接与目录符号链接（证明并非靠文件名假绿）
  fs.symlinkSync('../app/Configuration/Private/prod-secrets.json', path.join(root, 'docs/guide.md'));
  fs.symlinkSync('../app/Configuration/Private', path.join(root, 'docs/alias'));

  success(install(root, [], { tools: 'claude' }));
  const profileRaw = fs.readFileSync(path.join(root, 'workflow/team-profile.yaml'), 'utf8');
  assert.equal(profileRaw.includes(fakeSecret), false, 'team-profile must never echo secret contents');
  const profile = loadData(path.join(root, 'workflow/team-profile.yaml'));
  const allIndexed = Object.values(profile.source_index || {}).flatMap((v) => (v && v.paths) || []);

  // 1. 合法文档（含 CamelCase 与复数目录）完整保留
  assert.ok(profile.source_index.business_intro.paths.includes('README.md'));
  assert.ok(profile.source_index.project_docs.paths.includes('docs/architecture.md'));
  assert.ok(profile.source_index.ui_specs.paths.includes('docs/DesignSystem.md'));
  assert.ok(profile.source_index.security_privacy_rules.paths.includes('docs/SecurityPolicy.md'));
  assert.ok(profile.source_index.testing_rules.paths.includes('tests/guide.md'));
  assert.ok(profile.source_index.operations_rules.paths.includes('runbooks/restore.md'));

  // 2. 所有私密、噪声、锁文件、符号链接均被排除
  for (const forbidden of [
    'prod-secrets.json', 'PROD_API_KEY.JSON', 'customer-Secrets', 'ServiceCredentials',
    '.envrc', '.env-production', 'server.pem', 'requirements.txt', '.secret-scan.json',
    'packages.lock.json', 'pnpm-lock.yaml', 'drizzle/meta', 'output/playwright',
    'docs/guide.md', 'docs/alias'
  ]) {
    assert.equal(allIndexed.some((p) => p.includes(forbidden)), false, `should exclude ${forbidden}, got ${JSON.stringify(allIndexed)}`);
  }

  // 3. 干净安装 doctor 通过
  const cleanDoc = spawnSync(process.execPath, [path.join(root, 'workflow/bin/owk.cjs'), 'doctor', '--root', root], { encoding: 'utf8' });
  assert.equal(cleanDoc.status, 0, cleanDoc.stdout);

  // 4. 注入多种敏感路径（含 .envrc、无害名叶符号链接、目录符号链接下文件、嵌套段子串）→ doctor 阻断且不回显内容
  const tainted = profileRaw.replace(
    /^source_index:.*$/m,
    'source_index: {"project_docs":{"status":"detected","paths":["docs/architecture.md",".envrc","docs/guide.md","docs/alias/prod-secrets.json","docs/ServiceCredentials/arch.md"]}}'
  );
  fs.writeFileSync(path.join(root, 'workflow/team-profile.yaml'), tainted);
  const dirtyDoc = spawnSync(process.execPath, [path.join(root, 'workflow/bin/owk.cjs'), 'doctor', '--root', root], { encoding: 'utf8' });
  assert.equal(dirtyDoc.status, 1, 'doctor must exit 1 on sensitive source_index paths');
  assert.equal(dirtyDoc.stdout.includes(fakeSecret), false, 'doctor must never echo secret contents');
  const report = JSON.parse(dirtyDoc.stdout);
  const sensFindings = report.findings.filter((f) => f.code === 'SENSITIVE_SOURCE_INDEX_PATH');
  assert.equal(sensFindings.length, 4, `expected 4 SENSITIVE_SOURCE_INDEX_PATH findings, got ${JSON.stringify(sensFindings)}`);
});

test('无实质变化重复 --upgrade 保持幂等（含用户自定义 AGENTS/team-profile 时也不刷新时间戳与事务文件）', () => {
  const root = temp();
  success(install(root, [], { tools: 'codex,claude,opencode' }));
  fs.appendFileSync(path.join(root, 'AGENTS.md'), '\n## 项目特定约束\n\n- 保留业务补充。\n');
  fs.appendFileSync(path.join(root, 'workflow/team-profile.yaml'), '\n# 保留团队自定义补充\n');
  // 首次 --upgrade 会将 INSTALL_REPORT 的「升级模式」从 否 更新为 是，并登记用户修改基线
  success(install(root, ['--upgrade'], { tools: 'codex,claude,opencode' }));
  const beforeManifest = io.manifest(root);
  const second = success(install(root, ['--upgrade'], { tools: 'codex,claude,opencode' }));
  assert.match(second.stdout, /\(0 actions\)/);
  assert.deepEqual(io.manifest(root), beforeManifest);
});

let failed = 0;
for (const item of tests) {
  try {
    item.fn();
    console.log(`PASS ${item.name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${item.name}\n${error.stack}`);
  }
}
console.log(`v3 install scenarios: ${tests.length - failed}/${tests.length} passed`);
if (!failed) for (const dir of directories) fs.rmSync(dir, { recursive: true, force: true });
process.exitCode = failed ? 1 : 0;
