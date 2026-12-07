# 托管 Worktree 隔离与候选树校验

用于多 Agent 并行开发、隔离构建以及 `dev → test → prod` 合并前的候选树验证，所有托管目录统一放在外部状态库的 `worktrees/<repo>-<hash>/` 下，避免在 `/tmp` 残留临时副本。

```bash
node workflow/bin/owk.cjs worktree create --root <项目> --branch dev-2026-12-02 --base prod --ticket T-101
node workflow/bin/owk.cjs worktree list --root <项目>
node workflow/bin/owk.cjs worktree verify-candidate --root <项目> --branch dev-2026-12-02 --target prod
node workflow/bin/owk.cjs worktree prune --root <项目> --merged-only --clean-only
```

- `create` 禁止直接为 `main`/`master`/`prod`/`test` 创建开发 worktree，并记录创建时的 `base_commit`；同名分支已检出时安全复用。请优先使用托管创建，避免在项目同级散落 `<项目>-worktrees/` 目录。
- `verify-candidate` 自动创建临时候选 worktree 模拟合并并执行验证，完成后在 `finally` 中无条件清理。
- `prune` 清理注册表内的托管 Worktree 前先解除内部符号链接（不跟随外部目标），再执行 `git worktree remove` 与 `git worktree prune`，并报告仓库上仍存在的外部非托管 Worktree（`unmanaged_worktrees`）。**注意**：未指定 `--clean-only` 时，对注册表内符合条件的托管 Worktree 会使用 `git worktree remove --force` 强制删除（可能丢弃未提交或未跟踪改动）；加上 `--clean-only` 时，有未提交或未跟踪文件的脏 Worktree 一律跳过。
- `prune` 同时扫描托管目录下的孤儿 `_candidate-*` 目录：凡包含 `.git` 条目（或仍在 Git worktree 列表中）的候选目录，无论是否传入 `--clean-only`，一律先检查工作区干净状态（含未跟踪文件）且**不使用 `--force`**；工作区脏（`dirty_worktree`）、无法判断状态或被 Git 拒绝移除（`unverifiable`，不回退到强删目录）的候选目录一律跳过并记录在 `kept_candidates`（不写回注册表 `kept`，`--dry-run` 同样跳过且不计入 `removed`/`reclaimed_bytes`），需手动处理。仅对确实不含 `.git` 条目且未登记为 Git worktree 的残留孤儿目录保留常规目录清理。
- **04 部署后自动清理**：当 `owk.cjs release deploy`（含异步宿主 `post_deploy` 验证收敛）进入 `deployed` 状态时，默认自动回收已合入 `prod`、相对 `base_commit` 确有独立提交且工作区干净的托管 Worktree，防止误删刚从 `prod` 切出尚未提交的并发开发 Worktree 或当前执行目录。
