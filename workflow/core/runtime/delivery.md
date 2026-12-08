# 多组件安全发布与状态收敛

在仓库 `.owk/project.json` 的 `release.steps[]` 中按顺序声明多组件发布步骤（例如数据库迁移 → 后端 Worker → 前端 Web），不再手工备份或覆写临时发布配置。

```bash
node workflow/bin/owk.cjs release check --root <项目> --ticket T-101
node workflow/bin/owk.cjs release deploy --root <项目> --ticket T-101
node workflow/bin/owk.cjs release rollback --root <项目> --step api-service --ticket T-101
```

- **强制前置门禁**：发布前自动复核干净 Git 提交、源码、全历史与每个启用 `secret_scan` 步骤的最终产物，并通过临时目录原子拷贝固定上传副本（`{release_artifact}`）。
- **上线后检查自动收敛**：发布步骤完成后自动执行 `post_deploy`（或 `post_rollback`）套件；若包含需要宿主浏览器确认的后置检查，后续通过 `owk.cjs verify --suite post_deploy` 或 `owk.cjs verify record` 补齐通过证据后，发布回执自动收敛为 `deployed` / `rolled_back`。
- **部署后自动回收 Worktree**：当 `deploy` 收敛为 `deployed`（同步或异步宿主验证通过）时，默认自动执行安全清理（回收登记分支与实际 `HEAD` 均已合入 `prod`、确有独立提交且工作区干净、未锁定、扫描范围内无嵌套 `.git` 且扫描完整、私有 gitdir 无 `modules/` 子模块数据的托管 Worktree，以及超过 `OWK_CANDIDATE_MIN_AGE_MS` 默认 10 分钟保护窗口且干净未锁定无嵌套 `.git`/子模块数据的孤儿 `_candidate-*` Worktree、空非 Git `_candidate-*` 目录，并在无受保护/不可验证/扫描不完整跳过项且不存在标记 `prunable` 但目录仍在磁盘的登记时执行过期 Git 登记清理；10 分钟窗口仅为启发式保护，无法覆盖暂停超过窗口的 `verify-candidate`，部署清理期间请勿并行运行 `verify-candidate` 或其他会改动 worktree 的进程；非空非 Git 候选目录一律保留待人工处理），并在回执 `worktree_cleanup` 中报告释放空间、跳过原因（含 `kept_candidates`）、`candidate_scan_error`、`git_prune_skipped`、`git_prune_error` 及外部非托管 Worktree 提醒（若 `status` 为 `error`，请勿仅凭 `removed_count` 判断清理结果，先用 `git worktree list` 与外部状态目录核对）；失败、待验证或 `rollback` 不触发自动清理。可在 `.owk/project.json` 中设置 `release.auto_prune_worktrees: false` 关闭（禁用时回执为 `status: "skipped"`、`reason: "disabled_by_contract"`，其中的 `git_prune_skipped: false` 并不代表已做在盘检查，勿据此补跑裸 `git worktree prune`）；更多清理边界与规避建议见 [托管隔离](worktrees.md)。
- **未配置发布契约的项目收尾**：未使用 `owk.cjs release deploy` 的项目在部署并线上验收通过后，建议先用 `owk.cjs worktree prune --root <项目> --merged-only --clean-only --dry-run` 预览，再执行 `owk.cjs worktree prune --root <项目> --merged-only --clean-only`。**不要在 `owk.cjs` 清理之后额外运行裸 `git worktree prune`**（正常完成时 OWK 已自行执行或跳过）；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree（任何报错/退出码非 `0`、字段缺失或 `git_prune_skipped: true` 均不要补跑，也不要仅凭退出码 `0` 与 `git_prune_skipped: false` 补跑）。清理期间不要并行运行 `verify-candidate` 或其他会改动 worktree 的进程，并仅清理本次任务创建、工作区干净且无其他活跃进程占用的临时 Worktree，不误删并发开发目录。
- 任何步骤被超时或信号中断时返回退出码 `3`（未知结果需先核对远端），不盲目重试。
