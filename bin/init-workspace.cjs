#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { loadCommandManifest } = require('./command-manifest.cjs');
const { applyInstallTransaction, recoverIncompleteTransaction, buildPreflight } = require('./install-transaction-core.cjs');
const { isUnmodifiedManaged } = require('./install-merge.cjs');
const { listWorkflowAssets } = require('./workflow-assets.cjs');
const { isIndexableSourcePath, inspectPathSensitivity, isNoiseSourcePath } = require('./source-index-policy.cjs');

const KIT_ROOT = path.resolve(__dirname, '..');
const COMMAND_MANIFEST = loadCommandManifest(path.join(KIT_ROOT, 'workflow/core/command-manifest.yaml'));
const COMMANDS = COMMAND_MANIFEST.commands;
const SUPPORTED_TOOLS = ['codex', 'claude', 'cursor', 'copilot', 'codebuddy', 'kiro', 'trae', 'opencode'];
const TOOL_ALIASES = {
  trea: 'trae',
  claude_code: 'claude',
  'claude-code': 'claude',
  github_copilot: 'copilot',
  'github-copilot': 'copilot',
  open_code: 'opencode',
  'open-code': 'opencode'
};
const GENERATED_BY = `open-workflow-kit ${readPackageVersion()}`;
const { makeAgentsEntry, makeClaudeEntry, makeWorkflowSkill, makeWorkflowSkillMetadata, makeSlashCommand, makeCursorCommand, makeTraeCommand, makeCopilotPrompt, makeCodeBuddyCommand, makeOpenCodeCommand, makeKiroManualSteering, makeGenericInstructions, makeKiroRootSteering, makeCursorRule } = require('./adapter-renderers.cjs').createRenderers(COMMANDS);

const REQUIRED_SOURCES = [
  {
    key: 'business_intro',
    label: '业务介绍',
    question: '请提供业务介绍或产品概览文件路径',
    match: /(业务介绍|业务概览|产品介绍|company|business|overview|readme)/i
  },
  {
    key: 'project_docs',
    label: '项目资料',
    question: '请提供项目资料、PRD、需求或架构文档目录',
    match: /(项目资料|需求|prd|product|docs|architecture|spec)/i
  },
  {
    key: 'ui_specs',
    label: 'UI 设计文件',
    question: '请提供 UI 规范、设计稿、原型或设计系统文件路径',
    match: /(ui|design|figma|prototype|mockup|原型|设计|视觉|规范)/i
  },
  {
    key: 'frontend_rules',
    label: '前端开发规范',
    question: '请提供前端开发规范目录或文件路径',
    match: /(frontend|front-end|前端|web.*规范|ui.*规范)/i
  },
  {
    key: 'backend_rules',
    label: '后端开发规范',
    question: '请提供后端开发规范目录或文件路径',
    match: /(backend|back-end|server|后端|服务端)/i
  },
  {
    key: 'testing_rules',
    label: '测试规范',
    question: '请提供测试规范、测试用例或 QA 资料路径',
    match: /(test|testing|qa|测试|用例|验收)/i
  },
  {
    key: 'security_privacy_rules',
    label: '安全、隐私与合规规范',
    question: '请提供安全、隐私、合规或威胁模型资料路径',
    match: /(security|privacy|compliance|threat|安全|隐私|合规|威胁)/i
  },
  {
    key: 'operations_rules',
    label: '可观测性、值班与恢复规范',
    question: '请提供日志、指标、告警、值班、灾备或恢复资料路径',
    match: /(observability|monitor|alert|oncall|runbook|recovery|日志|指标|告警|值班|灾备|恢复)/i
  }
];

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.idea',
  '.vscode',
  '_worktrees',
  'open-workflow-kit',
  'open-workflow-kit-public',
  'workflow'
]);

const TOOLCHAIN_SLOTS = [
  ['runtime_logs', '运行日志'],
  ['ci_cd', 'CI/CD 流水线'],
  ['deploy_runtime', '部署运行态'],
  ['config_center', '配置中心'],
  ['database', '数据库查询'],
  ['git_platform', '代码托管平台']
];

if (require.main === module) {
  main().catch((error) => {
    console.error(error && error.stack ? error.stack : String(error));
    process.exit(1);
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const requestedTarget = path.resolve(options.target || process.cwd());
  if (!fs.existsSync(requestedTarget) || !fs.statSync(requestedTarget).isDirectory()) {
    throw new Error(`目标目录不存在: ${requestedTarget}`);
  }
  const target = fs.realpathSync(requestedTarget);
  require('./install-merge.cjs').registry(target);
  if (options.upgrade && !options.dryRun) recoverIncompleteTransaction(target);

  const detectedTools = detectTools(target);
  let enabledTools = options.tools ? normalizeTools(options.tools) : detectedTools;
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !options.yes && !options.dryRun;

  if (!enabledTools.length && interactive) {
    const answer = await promptLine(
      `请选择 AI 工具（${SUPPORTED_TOOLS.join(', ')}）。留空会生成全部薄 adapter: `
    );
    enabledTools = normalizeTools(answer || SUPPORTED_TOOLS.join(','));
  }
  if (!enabledTools.length) enabledTools = SUPPORTED_TOOLS.slice();

  const repos = scanRepos(target);
  const sources = scanRequiredSources(target);
  const toolchain = detectToolchain(target, repos);
  const missing = REQUIRED_SOURCES.filter((item) => sources[item.key].status === 'missing');

  const profile = {
    target,
    enabledTools,
    detectedTools,
    repos,
    sources,
    localSourcePaths: {},
    toolchain,
    missing
  };

  if (interactive && options.collectSources && missing.length) {
    for (const item of missing) {
      const answer = await promptLine(`${item.question} (optional, comma separated): `);
      if (answer.trim()) {
        const classified = classifySourcePaths(
          target,
          answer.split(',').map((v) => v.trim()).filter(Boolean)
        );
        if (classified.local.length) profile.localSourcePaths[item.key] = classified.local;
        sources[item.key] = {
          status: classified.shared.length
            ? (classified.local.length ? 'provided_by_user_with_local_paths' : 'provided_by_user')
            : 'provided_local_only',
          paths: classified.shared
        };
      }
    }
    profile.missing = REQUIRED_SOURCES.filter((item) => sources[item.key].status === 'missing');
  }

  const plannedWrites = buildInstallPlan(target, profile, options);
  const cleanupPlan = planManagedCleanup(target, options, plannedWrites, profile.enabledTools);
  if (options.dryRun) {
    printDryRun(target, profile, plannedWrites, cleanupPlan, options);
    return;
  }

  assertSafeWritePlan(target, plannedWrites);
  const transaction = applyInstallTransaction({
    target,
    writes: plannedWrites,
    removes: cleanupPlan.remove,
    cleanupDirs: cleanupPlan.dirs,
    options,
    kitVersion: readPackageVersion()
  });
  for (const item of cleanupPlan.keep) {
    console.log(`kept-unrecognized ${item.file}（内容不匹配 kit 指纹，疑似用户自定义，请手动确认后删除）`);
  }
  console.log(`install-transaction ${transaction.transaction_id} ${transaction.status} (${transaction.action_count} actions)`);
  for (const rel of transaction.proposals) console.log(`保留当前文件；新版候选: ${rel}`);
  for (const rel of transaction.kept || []) console.log(`保留用户内容: ${rel}`);

  if (Object.keys(profile.localSourcePaths).length) {
    const location = require('./workflow-storage.cjs').location(target);
    const file = path.join(location.runtimeRoot,'team-profile.local.yaml');
    if (!fs.existsSync(file)) require('./workflow-io.cjs').atomic(file,makeLocalTeamProfileYaml(profile));
    else console.log(`保留已有本地资料索引: ${file}`);
  }
  console.log(`已在 ${target} 初始化 agent 工作流`);
  console.log(`启用工具: ${enabledTools.join(', ')}`);
  if (options.collectSources && profile.missing.length) {
    console.log('可选资料索引见 workflow/INITIALIZATION_QUESTIONS.md；缺少无关资料不会阻止任务。');
  }
}

function parseArgs(argv) {
  const options = { target: '', tools: '', yes: false, force: false, upgrade: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--target') options.target = argv[++i] || '';
    else if (arg === '--tools') options.tools = argv[++i] || '';
    else if (arg === '--yes' || arg === '-y') options.yes = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--collect-sources') options.collectSources = true;
    else if (arg === '--upgrade') options.upgrade = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    else throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

module.exports = {
  classifySourcePaths,
  extractGitHost,
  toPortablePath
};

// Paths persisted in generated workflow artifacts are workspace-relative
// identifiers, not host-OS paths. Keep them stable across Windows/macOS/Linux.
function toPortablePath(value) {
  return String(value).replace(/\\/g, '/');
}

function printHelp() {
  console.log(`用法: node bin/init-workspace.cjs [options]

选项:
  --target <dir>       目标工作区根目录，默认是当前目录。
  --tools <list>       逗号分隔的工具列表: ${SUPPORTED_TOOLS.join(', ')}。
  --yes, -y            非交互模式，默认不收集缺失资料。
  --force              新安装可覆盖；升级仍保护用户修改。
  --upgrade            三方合并生成文件；冲突保留原文件并输出候选。
  --collect-sources    显式补充可选资料索引与问题清单。
  --dry-run            只展示计划写入的文件，不修改磁盘。
  --help, -h           显示帮助。

该命令不会执行远程 Git 操作，不会创建分支，不会 push 代码，
也不会触发构建、部署或数据库写入。`);
}

function normalizeTools(value) {
  const raw = Array.isArray(value) ? value : String(value).split(',');
  const normalized = [];
  for (const item of raw) {
    const input = item.trim().toLowerCase();
    const tool = TOOL_ALIASES[input] || input;
    if (!tool) continue;
    if (!SUPPORTED_TOOLS.includes(tool)) {
      throw new Error(`不支持的工具: ${tool}。支持的工具: ${SUPPORTED_TOOLS.join(', ')}`);
    }
    if (!normalized.includes(tool)) normalized.push(tool);
  }
  return normalized;
}

function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function detectTools(root) {
  const hits = [];
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  if (exists('.codex') || exists('AGENTS.md')) hits.push('codex');
  if (exists('.claude') || exists('CLAUDE.md')) hits.push('claude');
  if (exists('.cursor')) hits.push('cursor');
  if (exists('.github/copilot-instructions.md') || exists('.github/prompts')) hits.push('copilot');
  if (exists('.codebuddy')) hits.push('codebuddy');
  if (exists('.kiro')) hits.push('kiro');
  if (exists('.trae') || exists('.trae-cn')) hits.push('trae');
  if (exists('.opencode')) hits.push('opencode');
  return hits;
}

function scanRepos(root) {
  const repos = [];
  const seen = new Set();

  function visit(dir, depth) {
    if (depth > 2) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const rel = toPortablePath(path.relative(root, dir)) || '.';
    const marker = detectRepoMarker(dir);
    if (marker && !seen.has(rel)) {
      seen.add(rel);
      repos.push({
        path: rel,
        marker,
        tech_stack: detectTechStack(dir)
      });
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      visit(path.join(dir, entry.name), depth + 1);
    }
  }

  visit(root, 0);
  return repos.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function detectRepoMarker(dir) {
  const markers = [
    ['.git', 'git'],
    ['package.json', 'node'],
    ['pom.xml', 'maven'],
    ['build.gradle', 'gradle'],
    ['go.mod', 'go'],
    ['Cargo.toml', 'rust'],
    ['pyproject.toml', 'python'],
    ['requirements.txt', 'python']
  ];
  for (const [file, marker] of markers) {
    if (fs.existsSync(path.join(dir, file))) return marker;
  }
  return '';
}

function detectTechStack(dir) {
  const stack = [];
  const has = (file) => fs.existsSync(path.join(dir, file));
  if (has('pom.xml')) stack.push('java-maven');
  if (has('build.gradle')) stack.push('java-gradle');
  if (has('package.json')) {
    stack.push('node');
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const deps = Object.assign({}, pkg.dependencies || {}, pkg.devDependencies || {});
      if (deps.vue) stack.push('vue');
      if (deps.react) stack.push('react');
      if (deps.next) stack.push('nextjs');
      if (deps.vite) stack.push('vite');
      if (deps.typescript) stack.push('typescript');
    } catch {
      stack.push('package-json-unreadable');
    }
  }
  if (has('go.mod')) stack.push('go');
  if (has('pyproject.toml') || has('requirements.txt')) stack.push('python');
  return stack.length ? stack : ['unknown'];
}

// Ignored build outputs and local notes must not change a shared index on upgrade.
// Git keeps already tracked files visible even when an ignore rule matches them.
function sharedSources(root, candidates) {
  const git = path.join(root, '.git');
  if (!candidates.length || !fs.existsSync(git) ||
      !(fs.existsSync(path.join(git, 'HEAD')) || fs.lstatSync(git).isFile())) return candidates;
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[key];
  // List visible files once. Passing paths inside a submodule to check-ignore aborts the entire batch.
  const result = require('child_process').spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024
  });
  if (result.status !== 0) {
    throw new Error('无法核对 Git 忽略规则，已停止生成共享文档索引。请检查目标仓库与 Git 环境。');
  }
  const visible = new Set(result.stdout.split('\0'));
  return candidates.filter(rel => visible.has(rel));
}

function scanRequiredSources(root) {
  const candidates = [];
  walkFiles(root, 4, (file) => {
    const ext = path.extname(file).toLowerCase();
    if (!['.md', '.txt', '.docx', '.pdf', '.yaml', '.yml', '.json'].includes(ext)) return;
    const rel = toPortablePath(path.relative(root, file));
    if (!isIndexableSourcePath(root, rel)) return;
    candidates.push(rel);
  });

  const visible = sharedSources(root, candidates);
  const result = {};
  for (const source of REQUIRED_SOURCES) {
    const matches = visible.filter((rel) => source.match.test(rel)).slice(0, 20);
    result[source.key] = matches.length
      ? { status: 'detected', paths: matches }
      : { status: 'missing', paths: [] };
  }
  return result;
}

function walkFiles(root, maxDepth, visitor) {
  function visit(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        visit(full, depth + 1);
      } else if (entry.isFile()) {
        visitor(full);
      }
    }
  }
  visit(root, 0);
}

function buildInstallPlan(target, profile, options) {
  const writes = [];
  const add = (rel, content, opts) =>
    writes.push({ file: path.join(target, rel), content, preserveOnUpgrade: !!(opts && opts.preserveOnUpgrade), managedLines: (opts && opts.managedLines) || [] });

  // 项目配置允许三方合并；冲突或未知基线时保留当前值并生成候选，但 enabled_tools 始终与本次安装同步。
  add('workflow/team-profile.yaml', makeLightTeamProfile(profile), {
    preserveOnUpgrade: true,
    managedLines: [`enabled_tools: ${JSON.stringify(profile.enabledTools)}`]
  });
  // Runtime configuration and credentials live outside the target repository.
  add('workflow/WORKSPACE.md', makeWorkflowReadme());

  // Static workflow assets are directory-driven. Commands, schemas,
  // capabilities and task templates are therefore installable without maintaining
  // a second hard-coded list in the initializer.
  for (const rel of listWorkflowAssets(KIT_ROOT)) {
    add(rel, readKitFile(rel));
  }

  // Ship every workspace-safe runtime/checker. init-workspace itself is package-scoped:
  // copying it under workflow/bin would change KIT_ROOT and make it unusable.
  for (const rel of listKitFiles('bin')) {
    if (path.basename(rel) === 'init-workspace.cjs') continue;
    add(path.join('workflow/bin', path.relative('bin', rel)), readKitFile(rel));
  }
  add('workflow/TOOLCHAIN_MCP_PLAN.md', makeToolchainPlan(profile));
  add('workflow/INSTALL_REPORT.md', makeInstallReport(profile, options, target));
  if (options.collectSources && profile.missing.length) add('workflow/INITIALIZATION_QUESTIONS.md', makeQuestions(profile));

  // AGENTS.md is the short tool-neutral entry and on-demand index.
  // Generate it regardless of selected tools so every adapter can point to it.
  add('AGENTS.md', makeAgentsEntry(profile, {
    hasTemplateGuide: fs.existsSync(path.join(target, 'docs/TEMPLATE_AGENTS.md'))
  }));
  if (profile.enabledTools.includes('codex')) {
    // Codex 项目级机制是根 AGENTS.md（自动读取）与 .agents/skills/。
    // 项目级 .codex/prompts/ 不会被加载。
    for (const command of COMMANDS) {
      const base = `.agents/skills/${command.skill_slug}`;
      add(`${base}/SKILL.md`, makeWorkflowSkill(command));
      add(`${base}/agents/openai.yaml`, makeWorkflowSkillMetadata(command));
    }
  }
  if (profile.enabledTools.includes('claude')) {
    add('CLAUDE.md', makeClaudeEntry());
    for (const command of COMMANDS) {
      add(`.claude/commands/${command.skill_slug}.md`, makeSlashCommand('Claude Code', command, '$ARGUMENTS'));
    }
  }
  if (profile.enabledTools.includes('cursor')) {
    add('.cursor/rules/agent-workflow-core.mdc', makeCursorRule());
    // Cursor 1.6+ supports custom slash commands from .cursor/commands/*.md.
    for (const command of COMMANDS) {
      add(`.cursor/commands/${command.skill_slug}.md`, makeCursorCommand(command));
    }
  }
  if (profile.enabledTools.includes('copilot')) {
    add('.github/copilot-instructions.md', makeGenericInstructions('GitHub Copilot'));
    for (const command of COMMANDS) {
      add(`.github/prompts/${command.skill_slug}.prompt.md`, makeCopilotPrompt(command));
    }
  }
  if (profile.enabledTools.includes('codebuddy')) {
    // CodeBuddy 项目规则与自定义 slash commands 都使用官方项目级目录。
    add('.codebuddy/rules/agent-workflow.md', makeGenericInstructions('CodeBuddy'));
    for (const command of COMMANDS) {
      add(`.codebuddy/commands/${command.skill_slug}.md`, makeCodeBuddyCommand(command));
    }
  }
  if (profile.enabledTools.includes('kiro')) {
    // Kiro IDE 会把 inclusion: manual 的 workspace steering 暴露为 slash command；
    // Kiro CLI 会把 .kiro/skills/ 中的 skills 暴露为 slash command。
    add('.kiro/steering/agent-workflow.md', makeKiroRootSteering());
    for (const command of COMMANDS) {
      add(`.kiro/steering/${command.skill_slug}.md`, makeKiroManualSteering(command));
      add(`.kiro/skills/${command.skill_slug}/SKILL.md`, makeWorkflowSkill(command));
    }
  }
  if (profile.enabledTools.includes('trae')) {
    // Trae（含 Trae CN）的项目级手动命令统一从 .trae/commands/ 读取。
    // 每阶段只生成一份 Command，避免 Commands 与 Skills 分组出现重复入口。
    for (const command of COMMANDS) {
      add(`.trae/commands/${command.skill_slug}.md`, makeTraeCommand(command));
    }
  }
  if (profile.enabledTools.includes('opencode')) {
    // OpenCode 默认读取根 AGENTS.md，并通过 .opencode/commands/ 提供项目级斜杠命令。
    for (const command of COMMANDS) {
      add(`.opencode/commands/${command.skill_slug}.md`, makeOpenCodeCommand(command));
    }
  }

  return writes;
}

function readKitFile(rel) {
  return fs.readFileSync(path.join(KIT_ROOT, rel), 'utf8');
}

function listKitFiles(relativeRoot) {
  const files = [];
  const absoluteRoot = path.join(KIT_ROOT, relativeRoot);

  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.DS_Store' || entry.name.endsWith('.agent-workflow-new')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(path.relative(KIT_ROOT, full));
    }
  }

  visit(absoluteRoot);
  return files.sort();
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : 'development';
  } catch {
    return 'development';
  }
}

function assertSafeWritePlan(target, writes) {
  for (const write of writes) assertSafeManagedPath(target, write.file);
}

function assertSafeManagedPath(target, file) {
  const root = path.resolve(target);
  const resolved = path.resolve(file);
  const relative = path.relative(root, resolved);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`拒绝写入工作区外路径: ${file}`);
  let current = root;
  const parts = relative.split(path.sep).filter(Boolean);
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    let stat;
    try { stat = fs.lstatSync(current); } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`拒绝通过 symbolic link 写入 managed path: ${current}`);
    if (index < parts.length - 1 && !stat.isDirectory()) throw new Error(`managed path 的父路径不是目录: ${current}`);
  }
}

function printDryRun(target, profile, writes, cleanupPlan, options = {}) {
  console.log(`Dry run 目标目录: ${target}`);
  console.log(`已识别工具: ${profile.detectedTools.join(', ') || '(无)'}`);
  console.log(`启用工具: ${profile.enabledTools.join(', ')}`);
  console.log(`已识别仓库: ${profile.repos.length}`);
  console.log(`缺失资料组: ${profile.missing.map((item) => item.key).join(', ') || '(无)'}`);
  console.log('计划写入:');
  for (const write of writes) console.log(`- ${path.relative(target, write.file)}`);
  if (cleanupPlan && (cleanupPlan.remove.length || cleanupPlan.keep.length)) {
    console.log('新版受管理文件清理计划（--upgrade 时执行）:');
    for (const item of cleanupPlan.remove) console.log(`- 将删除 ${path.relative(target, item.file)}（kit 指纹匹配；${item.reason}）`);
    for (const item of cleanupPlan.keep) console.log(`- 保留 ${path.relative(target, item.file)}（内容不匹配 kit 指纹，疑似用户自定义，请手动确认）`);
  }
  const journalFile = path.join(target, 'workflow/.open-workflow-kit-transaction.json');
  if (fs.existsSync(journalFile)) {
    const journal = JSON.parse(fs.readFileSync(journalFile, 'utf8'));
    if (['planned','applying','validating','rolling_back'].includes(journal.status)) console.log(`实际应用时需要恢复事务: ${journal.transaction_id} (${journal.status})；本次预览不修改文件。`);
  }
  const preview = buildPreflight(target, writes.map(write => ({...write,rel:toPortablePath(path.relative(target,write.file))})), (cleanupPlan?.remove || []).map(item=>({...item,rel:toPortablePath(path.relative(target,item.file))})), options);
  console.log(JSON.stringify({actions:preview.actions.length,proposals:preview.proposals,conflicts:preview.conflicts,kept:preview.kept}));
}

// Remove only retired files registered by this architecture and unchanged by the user.
function planManagedCleanup(target, options, plannedWrites) {
  const plan = {remove: [], keep: [], dirs: []};
  if (!options.upgrade) return plan;
  const expected = new Set(plannedWrites.map(write => path.resolve(write.file)));
  const records = require('./install-merge.cjs').registry(target).files || {};
  for (const rel of Object.keys(records)) {
    const file = path.resolve(target, rel);
    assertSafeManagedPath(target, file);
    if (expected.has(file) || !fs.existsSync(file)) continue;
    const item = {file, reason: '新版不再生成此受管理文件'};
    // Runtime and local settings must be migrated, never retired as templates.
    if (rel === 'workflow/config.json' || rel.startsWith('workflow/local/')) { plan.keep.push(item); continue; }
    if (isUnmodifiedManaged(target, file)) {
      plan.remove.push(item);
      plan.dirs.push(path.dirname(file));
    } else plan.keep.push(item);
  }
  return plan;
}

function classifySourcePaths(target, values) {
  const shared = [];
  const local = [];
  for (const value of values) {
    // URL、home 缩写与工作区外路径都属本地私有信息。
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value === '~' || value.startsWith('~/')) {
      local.push(value);
      continue;
    }
    const resolved = path.resolve(target, value);
    const rel = path.relative(target, resolved);
    const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    if (outside) {
      local.push(value);
      continue;
    }
    const portable = toPortablePath(rel) || '.';
    if (portable !== '.') {
      if (inspectPathSensitivity(target, portable).sensitive) {
        local.push(value);
        continue;
      }
      if (isNoiseSourcePath(portable)) continue;
    }
    shared.push(portable);
  }
  return { shared: [...new Set(shared)], local: [...new Set(local)] };
}

function makeLocalTeamProfileYaml(profile) {
  const lines = [
    'schema_version: "3.0"',
    'local_only: true',
    '# External runtime private configuration. Never commit it.',
    'absolute_paths:'
  ];
  const sourceEntries = Object.entries((profile && profile.localSourcePaths) || {});
  if (!sourceEntries.length) {
    lines.push('  {}');
  } else {
    lines.push('  source_materials:');
    for (const [key, values] of sourceEntries) {
      lines.push(`    ${key}:`);
      for (const value of values) lines.push(`      - ${yamlString(value)}`);
    }
  }
  lines.push('private_endpoints: {}');
  lines.push('local_accounts: {}');
  lines.push('credential_env_names: []');
  lines.push('');
  return lines.join('\n');
}

function extractGitHost(rawUrl) {
  // 支持 scheme URL（https/ssh/git+ssh）与 scp 形式（git@host:org/repo）。
  // 无论哪种形式，先剥离 userinfo（含凭证），只返回纯 host；解析失败返回空串。
  let host = '';
  const schemeMatch = rawUrl.match(/^[a-z][a-z0-9+.-]*:\/\/([^\/\s]+)/i);
  if (schemeMatch) {
    host = schemeMatch[1];
  } else {
    const scpMatch = rawUrl.match(/^([^\/\s]+?):[^\s]/);
    host = scpMatch ? scpMatch[1] : '';
  }
  if (!host) return '';
  // 剥离 userinfo（user 或 user:token）与端口
  host = host.split('@').pop();
  host = host.split(':')[0];
  host = host.toLowerCase().trim();
  // host 合法性兜底：只允许字母数字、点、连字符
  if (!/^[a-z0-9.-]+$/.test(host)) return '';
  return host;
}

function safeReadFile(file, maxBytes) {
  try {
    const stat = fs.statSync(file);
    if (stat.size > maxBytes) return '';
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function detectToolchain(root, repos) {
  const slots = {};
  for (const [key] of TOOLCHAIN_SLOTS) slots[key] = { detected: false, tools: [], evidence: [] };
  const addHit = (slotKey, tool, evidence) => {
    const slot = slots[slotKey];
    slot.detected = true;
    if (!slot.tools.includes(tool)) slot.tools.push(tool);
    if (evidence && !slot.evidence.includes(evidence) && slot.evidence.length < 8) slot.evidence.push(evidence);
  };
  const existsRel = (rel) => fs.existsSync(path.join(root, rel));

  // 根目录 + 各识别仓库目录的文件信号
  const bases = ['.'];
  for (const repo of repos) if (!bases.includes(repo.path)) bases.push(repo.path);
  for (const base of bases) {
    const p = (rel) => toPortablePath(base === '.' ? rel : path.join(base, rel));
    if (existsRel(p('Jenkinsfile'))) addHit('ci_cd', 'jenkins', p('Jenkinsfile'));
    if (existsRel(p('.github/workflows'))) addHit('ci_cd', 'github-actions', p('.github/workflows/'));
    if (existsRel(p('.gitlab-ci.yml'))) addHit('ci_cd', 'gitlab-ci', p('.gitlab-ci.yml'));
    if (existsRel(p('.circleci'))) addHit('ci_cd', 'circleci', p('.circleci/'));
    if (existsRel(p('Dockerfile'))) addHit('deploy_runtime', 'docker', p('Dockerfile'));
    if (existsRel(p('docker-compose.yml'))) {
      addHit('deploy_runtime', 'docker-compose', p('docker-compose.yml'));
    } else if (existsRel(p('docker-compose.yaml'))) {
      addHit('deploy_runtime', 'docker-compose', p('docker-compose.yaml'));
    }
    for (const dir of ['k8s', 'kubernetes', 'helm', 'charts', 'deploy/k8s']) {
      if (existsRel(p(dir))) addHit('deploy_runtime', 'kubernetes', p(dir + '/'));
    }
    if (existsRel(p('vercel.json'))) addHit('deploy_runtime', 'vercel', p('vercel.json'));
    if (existsRel(p('netlify.toml'))) addHit('deploy_runtime', 'netlify', p('netlify.toml'));

    // git 平台：读 .git/config 的 remote host（本地只读）。
    // 安全：remote URL 的 userinfo 段（@ 之前）可能携带凭证，
    // 必须先剥离 userinfo 再取 host，任何情况下不得把原始 URL 写入生成文件。
    const gitConfig = path.join(root, base === '.' ? '.git/config' : path.join(base, '.git/config'));
    const configText = safeReadFile(gitConfig, 64 * 1024);
    if (configText) {
      const match = configText.match(/url\s*=\s*(\S+)/);
      if (match) {
        const host = extractGitHost(match[1]);
        if (host) {
          let tool = 'self-hosted-git';
          if (host.includes('github.com')) tool = 'github';
          else if (host.includes('gitlab')) tool = 'gitlab';
          else if (host.includes('bitbucket')) tool = 'bitbucket';
          else if (host.includes('gitee')) tool = 'gitee';
          else if (host.includes('gitea')) tool = 'gitea';
          // 可提交的 team-profile 只记 provider 类型和仓库相对证据，
          // 不记自建 host；真实端点属于外部 runtime_root/team-profile.local.yaml。
          addHit(
            'git_platform',
            tool,
            `${base === '.' ? '.git/config' : base + '/.git/config'} -> ${tool} (host redacted)`
          );
        }
      }
    }
  }

  // 配置内容信号：轻量扫描常见配置文件（深度 4，单文件 <=200KB）
  // 同时兜底 monorepo 场景：根目录是 git 仓库时，scanRepos 不会下钻子目录，
  // 子目录里的 CI / 容器文件靠这里的按名扫描补检。
  walkFiles(root, 4, (file) => {
    const name = path.basename(file).toLowerCase();
    const rel = toPortablePath(path.relative(root, file));
    if (name === 'jenkinsfile') addHit('ci_cd', 'jenkins', rel);
    if (name === '.gitlab-ci.yml') addHit('ci_cd', 'gitlab-ci', rel);
    if (name === 'dockerfile') addHit('deploy_runtime', 'docker', rel);
    if (name === 'docker-compose.yml' || name === 'docker-compose.yaml') {
      addHit('deploy_runtime', 'docker-compose', rel);
    }
    if (/^(application|bootstrap)[^\/]*\.(yml|yaml|properties)$/.test(name)) {
      const text = safeReadFile(file, 200 * 1024);
      if (!text) return;
      if (/nacos/i.test(text)) addHit('config_center', 'nacos', rel);
      if (/apollo\b/i.test(text)) addHit('config_center', 'apollo', rel);
      if (/consul/i.test(text)) addHit('config_center', 'consul', rel);
      if (/jdbc:mysql/i.test(text)) addHit('database', 'mysql', rel);
      if (/jdbc:postgresql/i.test(text)) addHit('database', 'postgresql', rel);
      if (/mongodb(\+srv)?:\/\//i.test(text)) addHit('database', 'mongodb', rel);
      if (/logging\.|logstash|elasticsearch/i.test(text)) addHit('runtime_logs', 'app-logging-config', rel);
    }
    if (/^(logback|log4j2?)[^\/]*\.(xml|yml|yaml|properties)$/.test(name)) {
      addHit('runtime_logs', 'logback-or-log4j', rel);
    }
    if (name === 'prisma.schema' || name === 'schema.prisma') addHit('database', 'prisma', rel);
    if (name === 'package.json') {
      const text = safeReadFile(file, 200 * 1024);
      if (!text) return;
      try {
        const pkg = JSON.parse(text);
        const deps = Object.assign({}, pkg.dependencies || {}, pkg.devDependencies || {});
        if (deps.winston) addHit('runtime_logs', 'winston', rel);
        if (deps.pino) addHit('runtime_logs', 'pino', rel);
        if (deps.prisma || deps['@prisma/client']) addHit('database', 'prisma', rel);
        if (deps.mongoose) addHit('database', 'mongodb', rel);
        if (deps.mysql || deps.mysql2) addHit('database', 'mysql', rel);
        if (deps.pg) addHit('database', 'postgresql', rel);
        if (deps.typeorm) addHit('database', 'typeorm', rel);
        if (deps.sequelize) addHit('database', 'sequelize', rel);
      } catch {
        /* 忽略不可解析的 package.json */
      }
    }
  });

  return slots;
}

function makeToolchainPlan(profile) {
  const lines = ['# 工具连接索引', '', `由 ${GENERATED_BY} 从本地文件探测。检测到配置痕迹不代表连接可用。`, '', '仅在当前任务需要时检查连接、执行器和权限。已有授权有效；凭证放本地环境或密钥管理器，共享文档只记录环境变量名。', ''];
  for (const [key, label] of TOOLCHAIN_SLOTS) {
    const slot = profile.toolchain?.[key] || { detected: false, tools: [], evidence: [] };
    lines.push(`## ${label}（${key}）`, '', `- 状态：${slot.detected ? 'proposed' : 'not_configured'}（可选）`);
    if(slot.detected) lines.push(`- 检测：${slot.tools.join(', ')}`, `- 来源：${slot.evidence.join(', ')}`);
    lines.push('- 使用时确认：实际执行器、目标环境、任务授权及有效连接；缺口只影响依赖该连接的检查。', '');
  }
  return lines.join('\n');
}

function yamlString(value) {
  return JSON.stringify(String(value));
}

function makeWorkflowReadme() {
  return `# Workflow

本目录由 ${GENERATED_BY} 生成。直接描述目标，或使用六个编号入口：wf-00plan、wf-01design、wf-02build、wf-03test、wf-04deploy、wf-05maintain。

- core/command-manifest.yaml 是六个入口的唯一事实源；它们可以独立调用。
- core/execution-policy.md 定义控制面/执行面边界、任务范围与验证条件。
- core/runtime-guide.md 说明统一 CLI（workflow/bin/owk.cjs）、.owk/project.json 契约、Worktree 隔离、实测验证、异构审查、多组件发布与教训硬化。
- team-profile.yaml 是可选项目资料索引；业务仓库可按需放置版本化的 .owk/project.json（严禁密钥）。
- 不可变验证证据、审查回执、Worktree 注册表与待硬化缺陷池保存在外部状态库（通过 \`node workflow/bin/owk.cjs storage --root <项目>\` 查询），不写入业务代码仓。
- TOOLCHAIN_MCP_PLAN.md 仅记录工具痕迹；真实连接在需要时检查。
- core/capabilities/ 和 core/checklists/ 是按实际影响选择的参考资料，不默认全量加载。

默认用简体中文沟通，代码标识符与工具原名保留。真实凭证、私有端点和工作区外绝对路径只保留在本地配置。未执行、失败或失效的检查不能算通过。
`;
}

function makeInstallReport(profile, options, target) {
  const render = (ts) => `# 安装报告

- 生成器: ${GENERATED_BY}
- 生成时间: ${ts}
- 启用工具: ${profile.enabledTools.join(', ')}
- 已识别工具: ${profile.detectedTools.join(', ') || '(无)'}
- 已识别仓库: ${profile.repos.length}
- 强制覆盖: ${options.force ? '是' : '否'}
- 升级模式: ${options.upgrade ? '是' : '否'}

## 缺失资料组

${profile.missing.length ? profile.missing.map((item) => `- ${item.label} (${item.key})`).join('\n') : '- 无'}

## 安全边界

初始化器没有执行远程 Git 命令、创建分支、push 代码、触发构建 / 部署任务，也没有执行数据库写入。
`;
  if (options.upgrade && target) {
    const existingFile = path.join(target, 'workflow/INSTALL_REPORT.md');
    if (fs.existsSync(existingFile)) {
      try {
        const existing = fs.readFileSync(existingFile, 'utf8');
        const m = existing.match(/^- 生成时间:\s*(.+)$/m);
        if (m && render(m[1]) === existing) return existing;
      } catch {
        /* ignore unreadable existing report */
      }
    }
  }
  return render(new Date().toISOString());
}

function makeQuestions(profile) {
  return `# 初始化待补资料

这是显式选择生成的可选资料清单，仅在任务相关时补充。也可手动更新 \`workflow/team-profile.yaml\`。

${profile.missing.map((item) => `## ${item.label}\n\n${item.question}\n\n- path: <TODO>\n`).join('\n')}
`;
}

function makeCommandTable() {
  const header = '| 命令 | 阶段 | 作用 |\n| --- | --- | --- |';
  const rows = COMMANDS.map(
    (command) => `| \`/${command.skill_slug}\` | ${command.title} | ${command.description} |`
  );
  return [header, ...rows].join('\n');
}

function makeToolUsage(profile) {
  return profile.enabledTools.map(tool => `### ${tool}\n\n直接描述任务，或在原生选择器中使用 ${COMMANDS.map(c => c.skill_slug).join(' / ')}。各工具调用差异见 workflow/adapters/support-matrix.yaml。结构测试不代表客户端人工认证。`).join('\n\n');
}

function makeLightTeamProfile(profile) {
  return `# 项目资料索引：按任务需要读取，不要求填满。
schema_version: "3.0"
workflow_mode: "lightweight"
enabled_tools: ${JSON.stringify(profile.enabledTools)}
repositories: ${JSON.stringify(profile.repos.map(repo => ({ path: repo.relativePath || repo.path || repo.name || '.', tech_stack: repo.tech_stack || repo.techStack || [] })))}
source_index: ${JSON.stringify(profile.sources)}
toolchain: ${JSON.stringify(profile.toolchain)}
# 可选 Agent 参考：见 workflow/core/guides/agent-applications.md；未配置时关闭。
# agent_applications: { enabled: false, preferences: {}, references: {} }
# 可选建站模板选型与去推广参考：见 workflow/core/guides/starter-templates.md；未配置时关闭。
# starter_templates: { enabled: false, options: [], references: {} }
# 团队补充约定写在这里；升级保留用户内容。
`;
}
