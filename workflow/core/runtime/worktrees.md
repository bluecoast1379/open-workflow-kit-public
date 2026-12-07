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
- `prune` 清理注册表内的托管 Worktree 前，未指定 `--clean-only` 时先解除内部符号链接（不跟随外部目标），再执行 `git worktree remove --force`（目录仍存在时兜底清理）与 `git worktree prune`，并报告仓库上仍存在的外部非托管 Worktree（`unmanaged_worktrees`）。**注意**：未指定 `--clean-only` 时，对注册表内符合条件的托管 Worktree 会使用 `git worktree remove --force` 强制删除（可能丢弃未提交或未跟踪改动）；加上 `--clean-only` 时，有未提交或未跟踪文件的脏 Worktree 一律跳过，且删除改用不带 `--force` 的 `git worktree remove`，若 Git 拒绝（例如被锁定）或目录仍存在则保留该条目（`kept`，原因 `remove_failed`），不回退到强删目录。
- `prune` 同时扫描托管目录下的孤儿 `_candidate-*` 目录（排除所有注册表条目路径，避免误删以 `_candidate-` 命名的托管 Worktree）：顶层符号链接先经 `lstat` 跳过并记为 `symlink`（不抛错、不中断前序删除的注册表写回）；若 `git worktree list --porcelain` 失败，所有顶层 `_candidate-*` 目录一律标记 `unverifiable` 保留，一个不删；与任一已登记 Git Worktree 路径相等、位于其内部或包含其（嵌套）或含 `.git` 条目的候选目录，无论是否传入 `--clean-only`，仅对工作区干净且未锁定的精确登记 Worktree 执行不带 `--force` 的 `git worktree remove`，任何脏工作区（`dirty_worktree`）、被锁定（`locked`）、缺 `.git`、嵌套或无法验证/移除失败情形（`unverifiable`）一律跳过并记录在 `kept_candidates`（不写回注册表 `kept`，`--dry-run` 同样读取 `locked` 并与实跑一致，跳过项不计入 `removed`/`reclaimed_bytes`）。既非 Git Worktree 也无任何登记关系的非 Git 目录，**仅在空目录时**用 `fs.rmdirSync` 清理，非空一律保留待人工处理（`not_a_git_worktree`，内部扫描若发现 `.git` 条目则记为 `unverifiable`），不再递归删除。
- **04 部署后自动清理**：当 `owk.cjs release deploy`（含异步宿主 `post_deploy` 验证收敛）进入 `deployed` 状态时，默认自动回收已合入 `prod`、相对 `base_commit` 确有独立提交且工作区干净的托管 Worktree，防止误删刚从 `prod` 切出尚未提交的并发开发 Worktree 或当前执行目录。
