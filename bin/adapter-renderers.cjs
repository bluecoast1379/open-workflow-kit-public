const MARKER = 'generated-by: open-workflow-kit; managed-adapter: true';
const quote = value => JSON.stringify(String(value));

function createRenderers(version, commands) {
  function body(command, argumentSource = '命令后附加的自然语言', hasDescription = false) {
    return `<!-- ${MARKER} -->\n\n# /${command.skill_slug} ${command.title}\n\n${hasDescription ? '' : command.description + '\n\n'}参数：${argumentSource}；\`${command.argument_hint}\`。\n\n先按 description 判断是否适用；显式调用仍服从本次“只讨论/只审查”等范围。适用时读取 \`workflow/core/commands/${command.id}.md\`，按其中条件选择文档或脚本；不适用则直接处理请求，不加载工作流。当前入口内的必要子步骤不重复触发其他入口。\n`;
  }
  // 所有工具共用带编号的 skill_slug；Codex 以 $ 调用，其他工具以 / 调用。
  function entryNames(tools, c) {
    const names = [];
    if (tools.includes('codex')) names.push(`\`$${c.skill_slug}\``);
    if (tools.some(t => t !== 'codex')) names.push(`\`/${c.skill_slug}\``);
    return tools.includes('codex') && names.length > 1 ? `${names[0]}（Codex）/ ${names[1]}（其他工具）` : names.join('');
  }
  function makeAgentsEntry(profile) {
    return `# Agent Workflow\n\n<!-- ${MARKER} -->\n\nopen-workflow-kit ${version}（工具：${profile.enabledTools.join(', ')}）。仅在命中意图或显式调用时读取对应入口；普通问答直接处理。\n\n## 入口\n\n${commands.map(c => `- ${entryNames(profile.enabledTools, c)}：${c.title}（\`workflow/core/commands/${c.id}.md\`）`).join('\n')}\n\n## 约束\n\n- 代码修改前读 \`workflow/core/runtime/branches.md\`：从 \`prod\` 切开发分支，不直改 \`prod\`/\`main\`，未授权不合入 \`prod\` 或部署。\n- 唯一 CLI：\`workflow/bin/owk.cjs\`（纯协议、零模型调用；详见 \`workflow/core/runtime-guide.md\`）；未显式指定其他模型时默认由当前对话的模型与 Agent 直接执行（不暂停追问、不擅自外派），失败/未执行/失效证据不能算通过，禁伪造异构审查身份。\n- 验收以代码仓内测试与 \`.owk/project.json\` 为准；运行态写入外部状态库（不建 \`workflow/local\`）；按需查 \`workflow/team-profile.yaml\`。\n- 若仓库存在 \`docs/TEMPLATE_AGENTS.md\`（基座模板工程规范），实现与验证时一并遵守其架构与安全不变量，但一律剥离模板厂商的页脚软链、推广文案与返佣外链。\n`;
  }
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
    makeAgentsEntry, makeWorkflowSkill, makeWorkflowSkillMetadata, makeSlashCommand,
    makeCursorCommand, makeTraeCommand, makeCopilotPrompt, makeCodeBuddyCommand,
    makeOpenCodeCommand, makeKiroManualSteering, makeGenericInstructions, makeKiroRootSteering, makeCursorRule
  };
}

module.exports = { createRenderers, MARKER };
