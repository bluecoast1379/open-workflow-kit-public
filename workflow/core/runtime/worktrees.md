# 托管 Worktree 隔离与候选树校验

用于多 Agent 并行开发、隔离构建以及 `dev → test → prod` 合并前的候选树验证，所有托管目录统一放在外部状态库的 `worktrees/<repo>-<hash>/` 下，避免在 `/tmp` 残留临时副本。

```bash
node workflow/bin/owk.cjs worktree create --root <项目> --branch dev-2026-12-02 --base prod --ticket T-101
node workflow/bin/owk.cjs worktree list --root <项目>
node workflow/bin/owk.cjs worktree verify-candidate --root <项目> --branch dev-2026-12-02 --target prod
node workflow/bin/owk.cjs worktree prune --root <项目> --merged-only --clean-only
```

- `create` 禁止直接为 `main`/`master`/`prod`/`test` 创建开发 worktree，并记录创建时的 `base_commit`；同名分支已检出时安全复用。请优先使用托管创建，避免在项目同级散落 `<项目>-worktrees/` 目录。
- `verify-candidate` 自动创建临时候选 worktree 模拟合并并执行验证，完成后在 `finally` 中安全清理自身目录并复用受保护的 `runProtectedGitPrune`（存在仍在磁盘但 `.git` 丢失的 `prunable` worktree 或列表查询失败时跳过全仓 prune）。
- `prune` 统一通过 `git worktree list --porcelain -z`（NUL 分隔，支持含换行路径；Git 不支持 `-z` 或查询失败时 `list`/`create` 直接失败关闭，`prune` 视为 `unverifiable` 不删）核对 Git 登记。处理注册表内的托管 Worktree 前先对路径执行 `lstat`：若路径本身已变成符号链接一律跳过（`symlink`）；若路径离线不存在，仅当未被 Git 登记或未锁定时清理登记条目（否则记为 `locked_or_unverifiable_offline`）。删除任何父目录前检查是否存在嵌套的已登记子 worktree（`has_nested_worktree`）；传入 `--merged-only` 时除核对登记分支外还校验实际 `HEAD` 已合入 `prod`（未合入记为 `head_not_merged`；若仅合入本地 `origin/prod` 会附带 `merged_into_origin_prod: true` 提示，不自动 fetch 也不放宽判定）。加上 `--clean-only` 时，预览与实跑使用同一套判定：已锁定（`locked`）、扫描范围内（不跟随符号链接，默认深度≤12、条目上限 200000，大小写不敏感匹配 `.git`）发现嵌套 `.git`（`has_nested_git`）或扫描不完整（`scan_incomplete`）、私有 gitdir 下存在 `modules/` 目录（`has_submodule_modules`）、无法读取（`unreadable`）或无法验证（`unverifiable`）均跳过；执行删除前一刻再复检干净状态与 `HEAD`（若启用 `--merged-only`），并以 `git -c status.showUntrackedFiles=normal worktree remove` 执行非强制移除。未传 `--clean-only` 时仍对正常托管目录先解除内部符号链接再执行强删兜底，日常手工清理请始终加 `--clean-only`（通常配 `--merged-only`）并先 `--dry-run` 预览。
- **`git_prune_skipped` 语义（Fail-Closed）**：只要本次未真正执行全仓 `git worktree prune`（含 `dry_run`、`disabled_by_contract`、列表失败、扫描异常、存在受保护跳过项或在盘 `prunable` worktree），`git_prune_skipped` 均为 `true`，并附 `git_prune_reason` 说明原因；仅 `dry_run: true` 时额外返回 `would_skip_git_prune` 表示模拟是否预计跳过。注册表写回失败（如 `ENOSPC`）时报错透出 `git_prune_skipped`，且 `partialCleanup.removed_count` 不计入未实际落盘生效的离线失效登记。同时报告外部非托管 Worktree（`unmanaged_worktrees`）。
- `prune` 同时扫描托管目录下的孤儿 `_candidate-*` 目录：先排除所有注册表条目路径，再经 `lstat` 跳过顶层符号链接（`symlink`）与不可读条目（`unreadable`），根目录 `readdir` 失败记入 `candidate_scan_error`；`max(mtimeMs, ctimeMs)` 距今小于 `OWK_CANDIDATE_MIN_AGE_MS`（默认 10 分钟，`0` 不限）时记为 `recent`（启发式保护，清理期间勿并行运行 `verify-candidate`）。与已登记 Worktree 重叠/嵌套或含 `.git`（大小写不敏感）的候选目录按与 `--clean-only` 相同的规则校验，非空非 Git 目录一律保留（`not_a_git_worktree`），仅空目录用 `fs.rmdirSync` 清理。
- **04 部署后自动清理**：当 `owk.cjs release deploy`（含异步宿主 `post_deploy` 验证收敛）进入 `deployed` 状态时，默认自动回收已合入 `prod`、相对 `base_commit` 确有独立提交且工作区干净的托管 Worktree，防止误删刚从 `prod` 切出尚未提交的并发开发 Worktree 或当前执行目录。

## 已知限制

- **被 `.gitignore` 忽略的本地文件（如 `.env.local`）**：干净检查基于 `git status`，不会因被忽略的本地文件阻止清理；清理前请自行备份重要本地配置。
- **非 UTF-8 原始字节 POSIX 路径**：仓库与外部状态目录请使用标准 UTF-8 路径，避免路径解码失真影响在盘检查。
- **未传 `--clean-only` 时的强删兜底与并发 `verify-candidate`**：手工清理推荐始终带 `--merged-only --clean-only`；清理或部署期间勿并行运行暂停可能超 10 分钟的 `verify-candidate` 或其他会改写 worktree 的进程。
- **勿在 OWK 清理后补跑裸 `git worktree prune`**：正常完成时 OWK 已按保护条件自行执行或跳过；确需手动处理时先用 `git worktree list` 人工核对无在盘 `prunable` worktree。
