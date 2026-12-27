const MARKER = 'generated-by: open-workflow-kit; managed-adapter: true';
const quote = value => JSON.stringify(String(value));

function createRenderers(commands) {
  function body(command, argumentSource = '命令后附加的自然语言', hasDescription = false) {
    return `<!-- ${MARKER} -->\n\n# /${command.skill_slug} ${command.title}\n\n${hasDescription ? '' : command.description + '\n\n'}参数：${argumentSource}；\`${command.argument_hint}\`。\n\n先按 description 判断是否适用；显式调用仍服从本次“只讨论/只审查”等范围。适用时读取 \`workflow/core/commands/${command.id}.md\`，按其中条件选择文档或脚本；不适用则直接处理请求，不加载工作流。当前入口内的必要子步骤不重复触发其他入口。\n`;
  }
  function makeAgentsEntry(profile, { hasTemplateGuide = false } = {}) {
    const tools = profile.enabledTools;
    const names = prefix => commands.map(c => `\`${prefix}${c.skill_slug}\``).join(' ');
    const entries = [];
    if (tools.includes('codex')) entries.push('Codex ' + names('$'));
    if (tools.some(tool => tool !== 'codex')) entries.push(names('/'));
    return [
      '# Agent Workflow',
      '',
      `<!-- ${MARKER} -->`,
      '',
      '- 只读请求不改文件。明确要求实施时连续完成实现和验证，已有授权不重复询问。',
      '- 默认由当前对话模型和 Agent 完成，未经指定不外派。不得伪造审查身份，未执行、失败或失效的检查不得报通过。',
      '- 修改前读 `workflow/core/runtime/branches.md`，保留用户改动，不直改 `prod` 或 `main`。提交、推送、合入生产和部署分别按授权执行。',
      '- 验收使用仓内测试。有 `.owk/project.json` 时执行适用检查，缺失时使用项目已有验证命令。运行证据存外部状态库，凭据不入库。',
      '- 普通问答直接处理。按需查 `workflow/core/command-manifest.yaml`、`workflow/core/runtime-guide.md` 和 `workflow/team-profile.yaml`。',
      `- 入口 ${entries.join('，其他工具 ')}`,
      ...(hasTemplateGuide ? ['- 遵守 `docs/TEMPLATE_AGENTS.md` 的架构与安全约束，禁止模板推广、返佣外链和厂商回传。'] : []),
      ''
    ].join('\n');
  }
  function makeClaudeEntry() { return '@AGENTS.md\n'; }
  function makeWorkflowSkill(command) {
    return `---\nname: ${command.skill_slug}\ndescription: ${quote(command.description)}\n---\n\n${body(command, undefined, true).replace(`# /${command.skill_slug}`, `# $${command.skill_slug}`)}`;
  }
  function makeWorkflowSkillMetadata(command) {
    const short = command.description.length < 25 ? `${command.description} 按当前任务范围执行并提供明确结果。` : command.description;
    return `# ${MARKER}\ninterface:\n  display_name: ${quote(`${command.skill_slug} ${command.title}`)}\n  short_description: ${quote(short.slice(0, 64))}\n  default_prompt: ${quote(`使用 $${command.skill_slug} 处理以下请求，并保持我要求的工作范围。`)}\npolicy:\n  allow_implicit_invocation: true\n`;
  }
  function makeSlashCommand(tool, command, args) {
    return `---\ndescription: ${quote(command.description)}\nargument-hint: ${quote(command.argument_hint)}\n---\n\n${body(command, args, true)}`;
  }
  function makeCursorCommand(command) {
    return body(command).replace(`<!-- ${MARKER} -->\n\n`, '') + `\n<!-- ${MARKER} -->\n`;
  }
  function makeTraeCommand(command) {
    return `---\nname: ${quote(command.skill_slug)}\ndescription: ${quote(command.description)}\n---\n\n${body(command, undefined, true)}`;
  }
  function makeCopilotPrompt(command) {
    return `---\ndescription: ${quote(command.description)}\n---\n\n${body(command, undefined, true)}`;
  }
  function makeCodeBuddyCommand(command) { return makeSlashCommand('CodeBuddy', command, '$ARGUMENTS'); }
  function makeOpenCodeCommand(command) { return `---\ndescription: ${quote(command.description)}\n---\n\n${body(command, '$ARGUMENTS', true)}`; }
  function makeKiroManualSteering(command) { return `---\ninclusion: manual\n---\n\n${body(command)}`; }
  function makeGenericInstructions(tool) {
    return `<!-- ${MARKER} -->\n\n# ${tool} 工作流\n\n遵循根 AGENTS.md，按用户意图选择六个 workflow/core/commands 入口。只读取当前任务所需上下文；明确实施请求可连续完成实现和验证，只读请求保持只读。\n`;
  }
  function makeKiroRootSteering() { return `---\ninclusion: always\n---\n\n${makeGenericInstructions('Kiro')}`; }
  function makeCursorRule() { return `---\ndescription: "按用户意图实现、验证和交付任务"\nalwaysApply: true\n---\n\n${makeGenericInstructions('Cursor')}`; }
  return {
    makeAgentsEntry, makeClaudeEntry, makeWorkflowSkill, makeWorkflowSkillMetadata, makeSlashCommand,
    makeCursorCommand, makeTraeCommand, makeCopilotPrompt, makeCodeBuddyCommand,
    makeOpenCodeCommand, makeKiroManualSteering, makeGenericInstructions, makeKiroRootSteering, makeCursorRule
  };
}

module.exports = { createRenderers, MARKER };
