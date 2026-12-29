# 多组件安全发布与状态收敛

在仓库 `.owk/project.json` 的 `release.steps[]` 中按顺序声明多组件发布步骤（例如数据库迁移 → 后端 Worker → 前端 Web），不再手工备份或覆写临时发布配置。

```bash
node workflow/bin/owk.cjs release check --root <项目> --ticket T-101
node workflow/bin/owk.cjs release deploy --root <项目> --ticket T-101
node workflow/bin/owk.cjs release rollback --root <项目> --step api-service --ticket T-101
```

- **强制前置门禁**：发布前自动复核干净 Git 提交、源码、全历史与每个启用 `secret_scan` 步骤的最终产物，并通过临时目录原子拷贝固定上传副本（`{release_artifact}`）。
- 每次发布或回滚完成后，OWK 重新执行对应的后置检查，按发布编号、动作、目标、提交和文件树核验结果。混合套件等待宿主时，用同一提交的 `verify begin` 和 `verify record` 补齐证据，或重跑完整后置套件。只有当前仍待验证的发布可以更新，局部检查、临时命令、旧回传和其他提交不会替它放行。
- 发布记录结束后，单独复测只产生新的检查记录。升级前没有发布绑定的旧等待项需要人工核实，避免重复执行外部操作。
- **部署后自动回收 Worktree**：当 `deploy` 收敛为 `deployed`（同步或异步宿主验证通过）时，默认自动执行安全清理（回收登记分支与实际 `HEAD` 均已合入 `prod`、确有独立提交且工作区干净、未锁定、无嵌套 `.git`/子 worktree 或 `modules/` 子模块数据的托管 Worktree，以及符合条件的孤儿 `_candidate-*` 目录，并在安全前提下清理过期 Git 登记），在回执 `worktree_cleanup` 中报告释放空间、跳过原因（含 `kept_candidates`）、`candidate_scan_error`、`git_prune_skipped`、`git_prune_reason`、`git_prune_error` 及外部非托管 Worktree 提醒；失败、待验证或 `rollback` 不触发自动清理。可在 `.owk/project.json` 中设置 `release.auto_prune_worktrees: false` 关闭（禁用时回执为 `status: "skipped"`、`reason: "disabled_by_contract"`、`git_prune_skipped: true`、`git_prune_reason: "disabled_by_contract"`）；更多边界见 [托管隔离](worktrees.md)。
- **未配置发布契约的项目收尾**：未使用 `owk.cjs release deploy` 的项目在部署并线上验收通过后，建议先用 `owk.cjs worktree prune --root <项目> --merged-only --clean-only --dry-run` 预览，再执行 `owk.cjs worktree prune --root <项目> --merged-only --clean-only`。**不要在 `owk.cjs` 清理之后额外运行裸 `git worktree prune`**；确需手动处理时先用 `git worktree list` 核对无在盘 `prunable` worktree。
- 任何步骤被超时或信号中断时返回退出码 `3`（未知结果需先核对远端），不盲目重试。
