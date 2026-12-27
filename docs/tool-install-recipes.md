# 平台入口与调用

| 工具           | 生成路径                                                            | 调用                                               |
| -------------- | ------------------------------------------------------------------- | -------------------------------------------------- |
| Codex          | `.agents/skills/wf-*/SKILL.md`、`agents/openai.yaml`、AGENTS        | Skill 选择器或 `$wf-02build`；描述支持自然语言匹配 |
| Claude Code    | `.claude/commands/wf-*.md`、CLAUDE                                  | `/wf-02build <请求>` 或自然语言                    |
| Cursor         | `.cursor/commands/wf-*.md`、`.cursor/rules/agent-workflow-core.mdc` | Agent 命令菜单或自然语言                           |
| GitHub Copilot | `.github/prompts/wf-*.prompt.md`、copilot-instructions              | Prompt picker；slash 支持由客户端决定              |
| CodeBuddy      | `.codebuddy/commands/wf-*.md`、rules                                | 命令菜单或自然语言                                 |
| Kiro           | `.kiro/steering/wf-*.md`、`.kiro/skills/wf-*/SKILL.md`              | IDE manual steering 或 CLI Skill                   |
| Trae           | `.trae/commands/wf-*.md`、AGENTS                                    | Skills & Commands 中的命令入口                     |
| OpenCode       | `.opencode/commands/wf-*.md`、AGENTS                                | `/wf-02build <请求>` 或自然语言                    |

Kiro 的 IDE 与 CLI 使用不同发现路径；同时启用 Codex 等客户端时，共享 `.agents/skills/` 可能额外显示在其他工具的 Skills 分组中，不要把文件数量直接当作 UI 菜单数量。

官方路径依据与真实客户端认证状态见 [支持矩阵](../workflow/adapters/support-matrix.yaml)。
