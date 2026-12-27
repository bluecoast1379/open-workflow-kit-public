#!/usr/bin/env node
require('./runtime-test-env.cjs');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const kitRoot = path.resolve(__dirname, '..');
const init = path.join(kitRoot, 'bin/init-workspace.cjs');
const supportCheck = path.join(kitRoot, 'bin/check-support-matrix.cjs');
const { loadCommandManifest } = require(path.join(kitRoot, 'bin/command-manifest.cjs'));
const commands = loadCommandManifest(path.join(kitRoot, 'workflow/core/command-manifest.yaml')).commands;
const profileTemplateKeys = topLevelYamlKeys(
  fs.readFileSync(path.join(kitRoot, 'workflow/core/templates/team-profile.template.yaml'), 'utf8')
);
const staticWorkflowEntries = require('../bin/workflow-assets.cjs').listWorkflowAssets(kitRoot);
const workspaceRuntimeEntries = listFiles(path.join(kitRoot, 'bin'))
  .filter((file) => path.basename(file) !== 'init-workspace.cjs')
  .map((file) => path.join('workflow/bin', path.relative(path.join(kitRoot, 'bin'), file)));

const toolSpecs = {
  codex: {
    staticEntries: ['AGENTS.md'],
    commandEntries: (command) => [
      `.agents/skills/${command.skill_slug}/SKILL.md`,
      `.agents/skills/${command.skill_slug}/agents/openai.yaml`
    ],
    primaryEntry: (command) => `.agents/skills/${command.skill_slug}/SKILL.md`
  },
  claude: {
    staticEntries: ['AGENTS.md', 'CLAUDE.md'],
    commandEntries: (command) => [`.claude/commands/${command.skill_slug}.md`],
    primaryEntry: (command) => `.claude/commands/${command.skill_slug}.md`
  },
  cursor: {
    staticEntries: ['AGENTS.md', '.cursor/rules/agent-workflow-core.mdc'],
    commandEntries: (command) => [`.cursor/commands/${command.skill_slug}.md`],
    primaryEntry: (command) => `.cursor/commands/${command.skill_slug}.md`
  },
  copilot: {
    staticEntries: ['AGENTS.md', '.github/copilot-instructions.md'],
    commandEntries: (command) => [`.github/prompts/${command.skill_slug}.prompt.md`],
    primaryEntry: (command) => `.github/prompts/${command.skill_slug}.prompt.md`
  },
  codebuddy: {
    staticEntries: ['AGENTS.md', '.codebuddy/rules/agent-workflow.md'],
    commandEntries: (command) => [`.codebuddy/commands/${command.skill_slug}.md`],
    primaryEntry: (command) => `.codebuddy/commands/${command.skill_slug}.md`
  },
  kiro: {
    staticEntries: ['AGENTS.md', '.kiro/steering/agent-workflow.md'],
    commandEntries: (command) => [
      `.kiro/steering/${command.skill_slug}.md`,
      `.kiro/skills/${command.skill_slug}/SKILL.md`
    ],
    primaryEntry: (command) => `.kiro/steering/${command.skill_slug}.md`
  },
  trae: {
    staticEntries: ['AGENTS.md'],
    commandEntries: (command) => [`.trae/commands/${command.skill_slug}.md`],
    primaryEntry: (command) => `.trae/commands/${command.skill_slug}.md`
  },
  opencode: {
    staticEntries: ['AGENTS.md'],
    commandEntries: (command) => [`.opencode/commands/${command.skill_slug}.md`],
    primaryEntry: (command) => `.opencode/commands/${command.skill_slug}.md`
  }
};

function run() {
  if (!commands.length) throw new Error('command manifest 不能为空');

  const support = spawnSync(process.execPath, [supportCheck], { cwd: kitRoot, encoding: 'utf8' });
  if (support.status !== 0) {
    throw new Error(`support matrix 校验失败:\n${support.stdout}\n${support.stderr}`);
  }

  for (const tool of Object.keys(toolSpecs)) {
    const target = installTool(tool);
    const errors = validateAdapterRoot(target, tool, commands);
    if (errors.length) throw new Error(`${tool} adapter conformance 失败:\n- ${errors.join('\n- ')}`);
    runGeneratedCheck(target, 'check-command-manifest.cjs');
    runGeneratedCheck(target, 'check-capabilities.cjs');
    runGeneratedCheck(target, 'check-support-matrix.cjs');
    runGeneratedCheck(target, 'check-doc-hygiene.cjs');
  }

  // 反例：入口数量检查必须真的覆盖 manifest，而不是只验证几个样例文件。
  const negativeTarget = installTool('claude');
  const missing = toolSpecs.claude.primaryEntry(commands[0]);
  fs.unlinkSync(path.join(negativeTarget, missing));
  const negativeErrors = validateAdapterRoot(negativeTarget, 'claude', commands);
  if (!negativeErrors.some((message) => message.includes(missing))) {
    throw new Error('删除一个 manifest 命令入口后，conformance 未能捕获缺失文件');
  }

  verifyManagedCleanup();

  console.log(`Adapter conformance passed: 8 tools × ${commands.length} manifest commands; negative case covered.`);
}

function verifyManagedCleanup() {
  const target = installTool('trae');
  const obsolete = path.join(target, '.trae/commands/retired.md');
  fs.writeFileSync(obsolete, '# retired generated command');
  const custom = path.join(target, '.trae/commands/custom.md');
  fs.writeFileSync(custom, '# user command');
  const stateFile = path.join(target, 'workflow/.open-workflow-kit-install.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const bytes = fs.readFileSync(obsolete);
  state.files['.trae/commands/retired.md'] = require('../bin/install-merge.cjs').record(bytes, bytes);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  runUpgrade(target, 'trae');
  if (fs.existsSync(obsolete)) throw new Error('新版不再生成的受管理命令未清理');
  if (!fs.existsSync(custom)) throw new Error('用户命令被误删');
}

function runUpgrade(target, tool) {
  const result = spawnSync(
    process.execPath,
    [init, '--target', target, '--tools', tool, '--upgrade', '--force', '--yes'],
    { cwd: target, encoding: 'utf8' }
  );
  if (result.status !== 0) throw new Error(`${tool} upgrade 失败:\n${result.stdout}\n${result.stderr}`);
}

function installTool(tool) {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), `open-workflow-${tool}-`));
  const result = spawnSync(process.execPath, [init, '--target', target, '--tools', tool, '--yes'], {
    cwd: target,
    encoding: 'utf8'
  });
  if (result.status !== 0) {
    throw new Error(`${tool} 初始化失败:\n${result.stdout}\n${result.stderr}`);
  }
  return target;
}

function runGeneratedCheck(target, scriptName) {
  const script = path.join(target, 'workflow/bin', scriptName);
  const result = spawnSync(process.execPath, [script], { cwd: target, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`生成工作区 ${scriptName} 失败:\n${result.stdout}\n${result.stderr}`);
  }
}

function validateAdapterRoot(target, tool, commandList = commands) {
  const spec = toolSpecs[tool];
  if (!spec) return [`未知工具: ${tool}`];
  const errors = [];

  for (const rel of [
    'workflow/core/command-manifest.yaml',
    'workflow/team-profile.yaml',
    'workflow/adapters/support-matrix.yaml',
    ...staticWorkflowEntries,
    ...workspaceRuntimeEntries,
    ...spec.staticEntries
  ]) {
    if (!isFile(target, rel)) errors.push(`缺少 ${rel}`);
  }

  if (isFile(target, 'workflow/team-profile.yaml')) {
    const generatedKeys = topLevelYamlKeys(fs.readFileSync(path.join(target, 'workflow/team-profile.yaml'), 'utf8'));
    for (const key of profileTemplateKeys) {
      if (!generatedKeys.has(key)) errors.push(`生成的 team-profile.yaml 缺少模板顶层字段 ${key}`);
    }
  }

  const shared = fs.readFileSync(path.join(target, 'AGENTS.md'), 'utf8');
  for (const ref of ['workflow/core/command-manifest.yaml', 'workflow/team-profile.yaml',
    'workflow/core/runtime-guide.md', 'workflow/core/runtime/branches.md']) {
    if (!shared.includes(ref) || !isFile(target, ref)) errors.push(`AGENTS.md 共享路由无效 ${ref}`);
  }
  if (tool === 'claude' && isFile(target, 'CLAUDE.md') &&
      fs.readFileSync(path.join(target, 'CLAUDE.md'), 'utf8') !== '@AGENTS.md\n') {
    errors.push('CLAUDE.md 应直接引用 AGENTS.md');
  }
  for (const command of commandList) {
    const core = `workflow/core/commands/${command.id}.md`;
    if (!isFile(target, core)) errors.push(`缺少 ${core}`);

    for (const rel of spec.commandEntries(command)) {
      if (!isFile(target, rel)) {
        errors.push(`缺少 ${rel}`);
        continue;
      }
      const content = fs.readFileSync(path.join(target, rel), 'utf8');
      if (content.includes('allowed-tools:')) errors.push(`${rel} 不得声明 allowed-tools`);
      if(rel.endsWith('SKILL.md')) {
        const frontmatter=content.match(/^---\n([\s\S]*?)\n---\n/);
        if(!frontmatter)errors.push(`${rel} 缺少 Skill frontmatter`);
        else {const data=require('../bin/data-codec.cjs').parseData(frontmatter[1],'skill.yaml');if(data.name!==command.skill_slug || typeof data.description!=='string' || !data.description.length || data.description.length>1024)errors.push(`${rel} Skill name/description 无效`);}
      }
      if(rel.endsWith('agents/openai.yaml')) {
        const data=require('../bin/data-codec.cjs').parseData(content,'openai.yaml');
        if(data.policy?.allow_implicit_invocation!==true || !data.interface?.default_prompt?.includes(`$${command.skill_slug}`) || data.interface.short_description.length<25 || data.interface.short_description.length>64 || /\/wf-\d{2}/.test(data.interface.short_description))errors.push(`${rel} Skill metadata 无效`);
      }

      if (content.includes('.codex/prompts') || content.includes('.trae/instructions.md')) {
        errors.push(`${rel} 引用了已废弃路径`);
      }
      if (tool === 'cursor' && content.startsWith('---\n')) errors.push(`${rel} Cursor 项目命令必须是纯 Markdown，不能注入 frontmatter`);
      if (content.includes('allow_implicit_invocation: false')) errors.push(`${rel} 不应禁止按意图使用 Skill`);
      if (tool === 'trae' && !content.includes(`name: "${command.skill_slug}"`)) {
        errors.push(`${rel} Trae 命令必须声明与文件名一致的 Unicode name`);
      }
    }

    const primary = spec.primaryEntry(command);
    if (!isFile(target, primary)) continue;
    const content = fs.readFileSync(path.join(target, primary), 'utf8');
    for (const required of [core, command.description, command.argument_hint]) {
      if (!content.includes(required)) errors.push(`${primary} 缺少 manifest/core 引用 ${required}`);
    }
  }

  if (fs.existsSync(path.join(target, '.codex/prompts'))) errors.push('不得生成项目级 .codex/prompts');
  if (fs.existsSync(path.join(target, '.trae/instructions.md'))) errors.push('不得保留旧 .trae/instructions.md');
  if (tool === 'trae' && fs.existsSync(path.join(target, '.trae-cn'))) errors.push('不得生成项目级 .trae-cn 镜像');
  if (tool === 'trae') {
    for (const command of commandList) {
      if (fs.existsSync(path.join(target, `.trae/skills/${command.skill_slug}`))) {
        errors.push(`Trae 不得为 ${command.id} 重复生成阶段 Skill`);
      }
    }
  }

  const expectedPrimary = new Set(commandList.map((command) => spec.primaryEntry(command)));
  if (expectedPrimary.size !== commandList.length) {
    errors.push(`${tool} 主入口路径发生冲突，无法一一映射 manifest commands`);
  }

  return errors;
}

function isFile(root, rel) {
  try {
    return fs.statSync(path.join(root, rel)).isFile();
  } catch {
    return false;
  }
}

function listFiles(root) {
  const files = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile() && entry.name !== '.DS_Store') files.push(file);
    }
  }
  visit(root);
  return files.sort((a, b) => a.localeCompare(b));
}

function topLevelYamlKeys(source) {
  return new Set(
    source
      .split(/\r?\n/)
      .map((line) => line.match(/^([a-z][a-z0-9_]*):(?:\s|$)/))
      .filter(Boolean)
      .map((match) => match[1])
  );
}

if (require.main === module) run();

module.exports = {
  toolSpecs,
  validateAdapterRoot
};
