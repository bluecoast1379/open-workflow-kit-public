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
- `prune` 处理注册表内的托管 Worktree 前先对路径执行 `lstat`：若路径本身已变成符号链接（有效或悬空）一律跳过（`kept`，原因 `symlink`），保留注册表条目且不调用解除符号链接、`git worktree remove` 或 `fs.rmSync`；若路径不存在（离线），仅当未被 Git 登记或未锁定时才清理注册表条目，若 `git worktree list --porcelain` 仍显示已锁定或列表查询失败则保留登记（原因 `locked_or_unverifiable_offline`）。未指定 `--clean-only` 时，对符合条件的正常托管目录先解除内部符号链接（不跟随外部目标），再执行 `git worktree remove --force`（目录仍存在时兜底清理），可能丢弃未提交或未跟踪改动；加上 `--clean-only` 时，预览与实跑使用同一套判定：脏工作区（`dirty_worktree`）、已锁定（`locked`）、含嵌套 `.git`/子模块（`has_nested_git`，不跟随符号链接、深度≤4、有数量上限）、无法读取（`unreadable`）或无法验证（`unverifiable`）均跳过，删除改用不带 `--force` 的 `git worktree remove`，运行时若 Git 拒绝或目录仍存在则保留条目（原因 `remove_failed`），不回退到强删目录。只要本轮存在任何因不可验证/缺 `.git`/锁定/嵌套 `.git`/不可读/符号链接/离线锁定/近期活跃而保留的条目或候选目录扫描失败，末尾会跳过全仓 `git worktree prune`（返回 `git_prune_skipped: true` 并在 `notice` 说明）以保护私有 index 与 Git 登记，仅在干净情形下执行，同时报告外部非托管 Worktree（`unmanaged_worktrees`）。
- `prune` 同时扫描托管目录下的孤儿 `_candidate-*` 目录：先排除所有注册表条目路径（含悬空/有效符号链接形态，避免误删或重复报告以 `_candidate-` 命名的托管 Worktree），再对候选条目执行 `lstat`：顶层符号链接记为 `symlink`（不抛错、不中断注册表写回），单条 `lstat`/扫描出错记为 `unreadable`，托管根目录 `readdir` 失败则记录于 `candidate_scan_error`（非 `null` 即表示扫描不完整）并跳过全仓 `git worktree prune`；若目录的 `max(mtimeMs, ctimeMs)` 距今小于 `OWK_CANDIDATE_MIN_AGE_MS`（默认 `600000` 即 10 分钟，环境变量可覆盖，`0` 表示不限制，非法值回退默认）则跳过并记为 `recent`，避免误删并发进程正在 `verify-candidate` 的候选；若 `git worktree list --porcelain` 失败，所有未排除的顶层 `_candidate-*` 目录一律标记 `unverifiable` 保留。与任一已登记 Git Worktree 路径相等/嵌套或含 `.git` 条目的候选目录，无论是否传入 `--clean-only`，预览与实跑使用同一套判定，仅对工作区干净、未锁定且无嵌套 `.git`/子模块的精确登记 Worktree 执行不带 `--force` 的 `git worktree remove`，脏（`dirty_worktree`）、锁定（`locked`）、含嵌套 `.git`（`has_nested_git`）、缺 `.git`/嵌套/无法验证（`unverifiable`）或不可读（`unreadable`）一律跳过并记入 `kept_candidates`（不写回注册表 `kept`，不计入 `removed`/`reclaimed_bytes`）。既非 Git Worktree 也无任何登记关系的非 Git 目录，**仅在空目录时**用 `fs.rmdirSync` 清理，非空一律保留待人工处理（`not_a_git_worktree`，内部扫描若发现 `.git` 条目记为 `unverifiable`，扫描失败记为 `unreadable`），不再递归删除。
- **04 部署后自动清理**：当 `owk.cjs release deploy`（含异步宿主 `post_deploy` 验证收敛）进入 `deployed` 状态时，默认自动回收已合入 `prod`、相对 `base_commit` 确有独立提交且工作区干净的托管 Worktree，防止误删刚从 `prod` 切出尚未提交的并发开发 Worktree 或当前执行目录。
