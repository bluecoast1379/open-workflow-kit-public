# 多组件安全发布与状态收敛

在仓库 `.owk/project.json` 的 `release.steps[]` 中按顺序声明多组件发布步骤（例如数据库迁移 → 后端 Worker → 前端 Web），不再手工备份或覆写临时发布配置。

```bash
node workflow/bin/owk.cjs release check --root <项目> --ticket T-101
node workflow/bin/owk.cjs release deploy --root <项目> --ticket T-101
node workflow/bin/owk.cjs release rollback --root <项目> --step api-service --ticket T-101
```

- **强制前置门禁**：发布前自动复核干净 Git 提交、源码、全历史与每个启用 `secret_scan` 步骤的最终产物，并通过临时目录原子拷贝固定上传副本（`{release_artifact}`）。
- **上线后检查自动收敛**：发布步骤完成后自动执行 `post_deploy`（或 `post_rollback`）套件；若包含需要宿主浏览器确认的后置检查，后续通过 `owk.cjs verify --suite post_deploy` 或 `owk.cjs verify record` 补齐通过证据后，发布回执自动收敛为 `deployed` / `rolled_back`。
- **部署后自动回收 Worktree**：当 `deploy` 收敛为 `deployed`（同步或异步宿主验证通过）时，默认自动执行安全清理（回收已合入 `prod`、确有独立提交且工作区干净、未锁定、无嵌套 `.git`/子模块的托管 Worktree，超过 `OWK_CANDIDATE_MIN_AGE_MS` 默认 10 分钟保护窗口且干净未锁定无嵌套 `.git` 的孤儿 `_candidate-*` Worktree、空非 Git `_candidate-*` 目录，以及在无受保护/不可验证跳过项时的过期 Git 登记；非空非 Git 候选目录一律保留待人工处理），并在回执 `worktree_cleanup` 中报告释放空间、跳过原因（含 `kept_candidates`）、`candidate_scan_error`、`git_prune_skipped` 及外部非托管 Worktree 提醒；失败、待验证或 `rollback` 不触发自动清理。可在 `.owk/project.json` 中设置 `release.auto_prune_worktrees: false` 关闭。
- **未配置发布契约的项目收尾**：未使用 `owk.cjs release deploy` 的项目在部署并线上验收通过后，仍应执行 `owk.cjs worktree prune --root <项目> --merged-only --clean-only` 与 `git worktree prune`，并仅清理本次任务创建的、工作区干净且无其他活跃进程占用的临时 Worktree，不误删并发开发目录。
- 任何步骤被超时或信号中断时返回退出码 `3`（未知结果需先核对远端），不盲目重试。
