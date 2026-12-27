# 入口发现与安装诊断

排查斜杠命令/Skill 未出现、安装文件变化、外部存储或 `.owk/project.json` 契约错误时，运行只读诊断：

```bash
node workflow/bin/owk.cjs doctor --root .
```

- 巡检全部 8 个支持平台（Codex / Claude Code / Cursor / Copilot / CodeBuddy / Kiro / Trae / OpenCode）的生成入口、安装清单、外部状态库与 `.owk/project.json`。
- `ENTRY_DOC_ERROR` 会阻止验收。按 `path`、`line`、`rule` 修复根目录 AGENTS.md 和 CLAUDE.md 中失效的本地引用、入口命令、显式运行的包脚本或重复规则。用 `node workflow/bin/check-doc-hygiene.cjs --root .` 查看详情。
- 文件存在不代表宿主客户端已加载；未出现时请在安装目录新建聊天，必要时重启客户端，不擅自覆盖或复制到全局目录。
