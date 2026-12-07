# 外部运行状态与 v3 隔离目录

所有运行证据、审查回执、Worktree 注册表、发布副本与缺陷信号池都保存在目标代码仓库之外的外部状态库，绝不污染业务仓库。

```bash
node workflow/bin/owk.cjs storage --root <目标项目>
```

- 从项目向上查找 `workflow/runtime-store.json`（未配置时默认 `~/.local/state/open-workflow-kit`，可用 `OWK_STATE_HOME` 绝对路径覆盖）。
- v3 运行态统一存放于 `<store_root>/<repo>-<hash>/v3/`（含 `receipts/`、`reviews/`、`releases/`、`incidents/`、`hardening/`、`smoke/`、`logs/`、`worktrees.json`），托管 Worktree 位于 `<store_root>/worktrees/<repo>-<hash>/`。
- **v2 历史兼容切割**：若同一目录存在旧版 v2 的 `tasks/` 等文件，v3 将其完整保留为只读归档（`legacy_v2_archive: true`），不自动改写、不产生冲突。
- 证据路径支持三类统一引用：仓内相对路径、`runtime:<相对 v3 根目录路径>`，以及启用外部文档仓时的 `docs:<相对版本目录路径>`。
