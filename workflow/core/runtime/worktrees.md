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
- `prune` 统一通过 `git worktree list --porcelain -z`（NUL 分隔，支持含换行路径；Git 不支持 `-z` 或查询失败时一律视为无法判断 `unverifiable` 不删）核对 Git 登记。处理注册表内的托管 Worktree 前先对路径执行 `lstat`：若路径本身已变成符号链接（有效或悬空）一律跳过（`kept`，原因 `symlink`），保留注册表条目且不调用解除符号链接、`git worktree remove` 或 `fs.rmSync`；若路径不存在（离线），仅当未被 Git 登记或未锁定时才清理注册表条目，若仍显示已锁定或列表查询失败则保留登记（原因 `locked_or_unverifiable_offline`）。传入 `--merged-only` 时，除核对登记分支外还会校验该目录实际 `HEAD`（`git -C <path> rev-parse HEAD`）是否为 `prod` 的祖先，未合入一律保留（`head_not_merged`），无法取得 `HEAD` 记为 `unverifiable` 保留。未指定 `--clean-only` 时，对符合条件的正常托管目录先解除内部符号链接（不跟随外部目标），再执行 `git worktree remove --force`（目录仍存在时兜底清理），可能丢弃未提交或未跟踪改动；加上 `--clean-only` 时，预览与实跑使用同一套判定：已锁定（`locked`）、扫描范围内（不跟随符号链接，默认深度≤12、条目上限 200000，可用环境变量 `OWK_NESTED_SCAN_MAX_DEPTH` / `OWK_NESTED_SCAN_MAX_ENTRIES` 覆盖）发现嵌套 `.git`（`has_nested_git`）或扫描不完整（`scan_incomplete`）、私有 gitdir 下存在 `modules/` 目录（含已 `deinit` 子模块，`has_submodule_modules`）、无法读取（`unreadable`）或无法验证（`unverifiable`）均跳过，目录大小统计位于干净检查之前，且真正执行不带 `--force` 的 `git worktree remove` 前一刻会再以 `git -c status.showUntrackedFiles=normal status --porcelain --untracked-files=normal` 复检，脏工作区（`dirty_worktree`）或 Git 拒绝/目录仍存在则保留条目（`remove_failed`），不回退到强删目录。末尾执行全仓 `git worktree prune` 前先读取 `git worktree list --porcelain -z`：只要存在任何标记 `prunable` 且其路径目录仍在磁盘的登记（覆盖提前返回 `unmerged_into_prod` / `no_unique_commits` 的托管条目），或本轮存在受保护/不可验证/扫描不完整/不可读跳过项及根目录扫描失败，一律跳过全仓 `git worktree prune`（返回 `git_prune_skipped: true` 并在 `notice` 说明）以保护私有 index 与 Git 登记；实际执行时检查退出码，非 0 则写入 `git_prune_error` 且不视为无异常完成；若写回注册表失败，报错信息会明确提示部分目录可能已被清理、需核对 `git worktree list` 与外部状态目录；同时报告外部非托管 Worktree（`unmanaged_worktrees`）。**不要在 `owk.cjs` 清理之后额外运行裸 `git worktree prune`**（正常完成时 OWK 已自行执行或跳过）；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree。
- `prune` 同时扫描托管目录下的孤儿 `_candidate-*` 目录：先排除所有注册表条目路径（含悬空/有效符号链接形态，避免误删或重复报告以 `_candidate-` 命名的托管 Worktree），再对候选条目执行 `lstat`：顶层符号链接记为 `symlink`（不抛错、不中断注册表写回），单条 `lstat`/扫描出错记为 `unreadable`，托管根目录 `readdir` 失败则记录于 `candidate_scan_error`（非 `null` 即表示扫描不完整）并跳过全仓 `git worktree prune`；若目录的 `max(mtimeMs, ctimeMs)` 距今小于 `OWK_CANDIDATE_MIN_AGE_MS`（默认 `600000` 即 10 分钟，环境变量可覆盖，`0` 表示不限制，非法值回退默认）则跳过并记为 `recent`——该窗口仅为**启发式保护，无法覆盖暂停超过窗口的 `verify-candidate`；部署清理期间请勿并行运行 `verify-candidate`**；若 `git worktree list --porcelain -z` 失败，所有未排除的顶层 `_candidate-*` 目录一律标记 `unverifiable` 保留。与任一已登记 Git Worktree 路径相等/嵌套或含 `.git` 条目的候选目录，无论是否传入 `--clean-only`，预览与实跑使用同一套判定：扫描范围内发现嵌套 `.git`（`has_nested_git`）或扫描不完整（`scan_incomplete`）、私有 gitdir 下存在 `modules/` 目录（`has_submodule_modules`）、已锁定（`locked`）、脏工作区（`dirty_worktree`，含执行 `git worktree remove` 前一刻的复检）、缺 `.git`/嵌套/无法验证（`unverifiable`）或不可读（`unreadable`）一律跳过并记入 `kept_candidates`（不写回注册表 `kept`，不计入 `removed`/`reclaimed_bytes`），仅对通过全部检查的精确登记 Worktree 执行不带 `--force` 的 `git worktree remove`。既非 Git Worktree 也无任何登记关系的非 Git 目录，**仅在空目录时**用 `fs.rmdirSync` 清理，非空一律保留待人工处理（`not_a_git_worktree`，内部扫描发现 `.git` 记为 `unverifiable`，扫描不完整记为 `scan_incomplete`，扫描失败记为 `unreadable`），不再递归删除。
- **04 部署后自动清理**：当 `owk.cjs release deploy`（含异步宿主 `post_deploy` 验证收敛）进入 `deployed` 状态时，默认自动回收已合入 `prod`、相对 `base_commit` 确有独立提交且工作区干净的托管 Worktree，防止误删刚从 `prod` 切出尚未提交的并发开发 Worktree 或当前执行目录。

## 已知限制

以下是当前版本 Worktree 管理与清理的已知边界情况。现有安全检查覆盖常见脏工作区、未跟踪文件与普通嵌套仓库，但以下场景仍需人工留意并按规避建议操作：

- **托管父 worktree 下嵌套了“已登记但丢失 `.git`”的子 worktree**：
  - 现象：在一个已合入 `prod` 的托管 worktree 目录内，若放置了一个被父仓 `.gitignore` 忽略、Git 仍有登记、但自身 `.git` 文件或目录已丢失的子 worktree，父目录扫描看不到嵌套 `.git`，托管清理也只核对父目录自己的 Git 登记。此时 `--dry-run` 预览由于尚未删除父目录，在盘检查仍能看到子路径而可能返回 `git_prune_skipped: true`；但实跑时可能先把父目录删掉，随后最终在盘检查因路径已消失而变成 `git_prune_skipped: false` 并执行全仓 `git worktree prune`。
  - 可能后果：子 worktree 中的工作区文件，以及它保存在主仓库私有目录里的暂存区（index）与 Git 登记可能一并丢失。
  - 规避建议：不要在托管 worktree 目录内部再嵌套创建其他 worktree；预览中的 `git_prune_skipped` 不能代表实跑结果，清理前先用 `git worktree list` 人工核对是否存在嵌套登记路径，再结合 `--dry-run` 检查并备份未提交工作。
- **大小写不敏感磁盘上的 `.GIT` 变体拼写，以及被 `.gitignore` 忽略的文件**：
  - 现象：嵌套 `.git` 扫描只精确匹配小写 `.git`。在 macOS 默认 APFS 或 Windows 等大小写不敏感磁盘上，`.GIT`、`.Git` 等拼写可被 Git 识别但会绕过嵌套扫描。另外，干净检查基于 `git status`，被 `.gitignore` 忽略的本地文件（如 `.env.local`）不会使工作区被判为脏，因此不会阻止清理。
  - 可能后果：被父仓忽略目录里采用非小写 `.GIT` 的嵌套独立仓库及其文件，以及目录中被 `.gitignore` 忽略的本地文件（如 `.env.local` 等未入库本地配置），可能在目录清理时被一并删除。
  - 规避建议：不要在托管或候选 worktree 中嵌套存放独立仓库（尤其避免非小写 `.GIT`）；清理前先备份目录里重要的被忽略本地文件（如 `.env.local`），并先用 `--dry-run` 预览待删目录。
- **CLI 报错时错误输出缺少 `git_prune_skipped` 字段，不要按“不为 `true` 就放行”去补跑裸 `git worktree prune`**：
  - 现象：当 `owk.cjs` 清理中途出错退出（例如已决定跳过全仓 prune，随后写回 `worktrees.json` 时遇到磁盘满 `ENOSPC`），CLI 返回非 `0` 退出码（如 `2`），错误 JSON 中不含 `git_prune_skipped` 字段。若脚本或人工按“只要 `git_prune_skipped` 不为 `true` 就再运行 `git worktree prune`”判断，就会误放行裸 `git worktree prune`。
  - 可能后果：原本为保护“目录仍在磁盘但 `.git` 已丢失”的 worktree 而跳过的全仓 `git worktree prune` 被错误执行，导致这些 worktree 的 Git 登记和私有暂存区（index）丢失。
  - 规避建议：不要在 `owk.cjs` 清理之后额外运行裸 `git worktree prune`（正常完成时 OWK 已自行执行或跳过）；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree。任何报错、字段缺失或 `git_prune_skipped: true` 均不要补跑，也不要凭退出码 `0` 且 `git_prune_skipped: false` 放行裸 `git worktree prune`（见下条）。
- **契约禁用自动清理或未带 `--clean-only` 的 `--dry-run` 下，退出码 `0` 且 `git_prune_skipped: false` 并不代表已做在盘保护检查**：
  - 现象：在两条正常退出（退出码 `0`）路径上，输出会同时返回 `git_prune_skipped: false`，但实际并未检查或保护在盘 `prunable` worktree：(1) `.owk/project.json` 设置 `release.auto_prune_worktrees: false` 时，部署后自动清理返回 `enabled: false`、`status: "skipped"`、`reason: "disabled_by_contract"` 与 `worktree_cleanup.git_prune_skipped: false`，期间从未检查 `git worktree list` 或在盘 `prunable` 目录；(2) 执行未带 `--clean-only` 的 `owk.cjs worktree prune --dry-run` 时，目录仍在磁盘但 `.git` 已丢失（`prunable`）的托管条目会被计入预览移除列表，在盘检查会将其过滤掉，从而返回 `exit_code: 0`、`dry_run: true` 与 `git_prune_skipped: false`，而该目录及其私有暂存区仍在磁盘上。
  - 可能后果：如果脚本或人工据此认为“退出码为 `0` 且 `git_prune_skipped: false` 即可补跑裸 `git worktree prune`”，会绕过在盘保护，导致目录仍在磁盘但 `.git` 丢失的 worktree 的 Git 登记和私有暂存区（index）被清除。
  - 规避建议：不要在 `owk.cjs` 清理或发布之后额外运行裸 `git worktree prune`（正常完成时 OWK 已自行执行或跳过），也不要把 `git_prune_skipped: false` 当作补跑裸 prune 的放行依据；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree。
- **包含非 UTF-8 原始字节的合法 POSIX 路径会让在盘检查失效**：
  - 现象：在 Linux 等允许非 UTF-8 字节作为路径名的 POSIX 系统上，虽然已用 `-z` 解决路径含换行问题，但 Git 输出仍先按 UTF-8 解码，非 UTF-8 字节会被替换成替代字符，导致 `lstat` 查不到真实存在的磁盘路径而误以为目录已不在盘上，从而可能放行全仓 `git worktree prune`。
  - 可能后果：该非 UTF-8 路径下原本受保护（如目录仍在盘但丢失 `.git`）的 worktree，其 Git 登记和私有暂存区（index）可能被清除。
  - 规避建议：仓库路径与外部状态目录（`OWK_STATE_HOME` / `workflow/runtime-store.json`）请使用标准 UTF-8 路径（建议纯 ASCII）；若环境存在非 UTF-8 路径，请关闭自动清理并改为人工检查处理。
- **第二次干净检查之后、实际 `git worktree remove` 之前并发新建的未跟踪文件**：
  - 现象：清理虽然在删除前做了两次显式检查（均强制显示未跟踪文件），但最终执行的 `git worktree remove` 未传入 `-c status.showUntrackedFiles=normal`。在第二次检查刚返回“干净”之后、实际删除完成之前的极短窗口内，若有其他进程并发新建了未跟踪文件，且仓库配置了 `status.showUntrackedFiles=no`，Git 自身删除检查也会忽略未跟踪文件并继续删除。
  - 可能后果：清理瞬间并发写入该目录的新增未跟踪文件可能被删除且无法通过 Git 恢复。
  - 规避建议：清理期间不要并行运行构建、测试、其他 Agent 或任何会写入 worktree 的进程；尽量不要在业务仓库中开启 `status.showUntrackedFiles=no`；清理前先 `--dry-run` 并确认无活跃进程占用目录。
- **`--merged-only` 对实际 `HEAD` 的检查在扫描期间可能过时**：
  - 现象：传入 `--merged-only` 时，程序在扫描子目录之前读取一次实际 `HEAD` 并校验是否已合入 `prod`，但真正删除前只复检工作区是否干净，不复检 `HEAD`。若在大目录扫描耗时期间有并发进程将该 worktree 切换到带未合入独有提交的干净 detached HEAD，清理仍可能放行删除。
  - 可能后果：该 worktree 目录和 Git 登记会被移除；若刚切过去的未合入提交没有分支指向它（仅停留在 detached HEAD），可能遗失（短期内可能仅能借助 Git reflog 尝试找回）。
  - 规避建议：清理期间不要并发切换同一仓库中任何 worktree 的分支或 HEAD；重要提交及时创建分支并推送或备份。
- **不支持 `git worktree list --porcelain -z` 的旧版 Git 上，`list` / `create` 可能拿到空清单**：
  - 现象：`worktree list` 与 `worktree create` 共用基于 `git worktree list --porcelain -z` 的列表解析。在不支持 `-z` 的旧版 Git 上，`prune` 会保守跳过不删，但 `worktree list` 会以退出码 `0` 返回空的 `git_worktrees` 清单，`worktree create` 也会因为看不到已检出分支而失去同名分支复用能力、转而尝试新建。
  - 可能后果：不会直接删除已有文件，但 `worktree list` 会漏报真实 worktree，`worktree create` 无法复用同分支目录，可能导致人工或脚本误判状态、新建报错或产生多余目录。
  - 规避建议：升级到支持 `git worktree list --porcelain -z` 的 Git 版本；暂无法升级时请使用原生 `git worktree list` 核对真实状态。
- **注册表写回失败时，仅涉及离线登记移除的部分成功回执可能多报移除数**：
  - 现象：若某条目指向的目录在磁盘和 Git 里都已不存在（离线失效登记），程序会先把它计入本轮移除清单；若随后写回外部注册表 `worktrees.json` 失败（如磁盘满 `ENOSPC`），报错附带的部分成功统计及发布回执中的 `removed_count` 仍会将其计为已移除，但旧 `worktrees.json` 实际尚未更新，磁盘和 Git 也未真正删过任何目录。
  - 可能后果：不会直接丢失文件，但报错统计或发布回执中的移除数会高于实际变化量，且旧注册表中仍残留离线条目，可能误导排查。
  - 规避建议：遇到注册表写回失败报错或回执 `status: "error"` 时，不要仅凭 `removed_count` 判断已删数量，先排查磁盘空间与权限，再用 `git worktree list` 与外部状态目录的 `worktrees.json` 人工核对。
- **未传 `--clean-only` 时，普通托管目录在 Git 拒绝移除后会回退 `fs.rmSync` 强删（基线既有行为）**：
  - 现象：手工调用 `owk.cjs worktree prune` 若未传 `--clean-only`，对正常托管目录会先解除内部符号链接再执行 `git worktree remove --force`，如果 Git 拒绝移除（如目录被锁定）且目录仍存在，还会回退 `fs.rmSync` 强制递归删除。（部署后自动清理默认会传 `--clean-only`，不走此路径。）
  - 可能后果：托管目录内的未提交修改、未跟踪文件乃至原本被 `git worktree lock` 锁定的本地文件都可能被永久删除。
  - 规避建议：重要仓库与日常手工清理建议始终加上 `--clean-only`（推荐组合 `--merged-only --clean-only`），并先用 `--dry-run` 预览；确需不加 `--clean-only` 强制清理前，先备份并确认外部状态目录中没有未提交工作。
- **`verify-candidate` 结束时的 `finally` 仍会运行裸全仓 `git worktree prune`（基线既有行为）**：
  - 现象：`owk.cjs worktree verify-candidate` 在验证结束清理临时候选目录时，会在 `finally` 中无条件执行一次裸全仓 `git worktree prune`，不经过 `worktree prune` 的在盘保护检查。
  - 可能后果：若同仓库里恰好存在目录仍在磁盘但 `.git` 已丢失（`prunable`）的其他 worktree，运行 `verify-candidate` 可能顺带清掉这些 worktree 的 Git 登记和私有暂存区（index）。
  - 规避建议：仓库存在缺 `.git` 等异常 worktree 或正在执行部署清理期间，不要运行或并行运行 `verify-candidate`；先用 `git worktree list` 排查并备份异常目录。
- **并发 `verify-candidate` 候选目录可能被删（基线既有风险；3.2.1 新增的 10 分钟保护窗口 `OWK_CANDIDATE_MIN_AGE_MS` 仅为启发式缓解）**：
  - 现象：并发运行 `verify-candidate` 时其临时候选目录可能被清理删除属于基线既有风险；3.2.1 为清理孤儿 `_candidate-*` 目录新增的 `OWK_CANDIDATE_MIN_AGE_MS`（默认跳过最近 10 分钟内有修改/状态变更的目录）仅是启发式缓解，无法覆盖暂停或挂起超过 10 分钟且目录保持干净未锁定的情况。
  - 可能后果：仍在活跃但暂停超过窗口的 `verify-candidate` 临时候选目录可能被并发的 `worktree prune` 或部署自动清理删除，导致该次候选验证意外失败。
  - 规避建议：执行清理或部署期间不要并行运行 `verify-candidate`；若验证耗时经常超过 10 分钟，可调大 `OWK_CANDIDATE_MIN_AGE_MS`，或在 `.owk/project.json` 中设置 `release.auto_prune_worktrees: false` 改为人工确认后清理。

### 通用安全建议

- 清理前先备份重要本地文件（含 `.env.local` 等被 `.gitignore` 忽略的文件），并确认外部状态目录中没有未提交工作。
- 重要仓库手工清理建议始终加 `--clean-only`（通常配合 `--merged-only`），并先运行 `--dry-run` 预览。
- 清理或部署期间不要并行运行 `verify-candidate` 或其他会修改、切换 worktree 的进程。
- 不要在 `owk.cjs` 清理之后额外运行裸 `git worktree prune`（正常完成时 OWK 已自行执行或跳过）；CLI 退出码非 `0`、字段缺失或 `git_prune_skipped: true`（该情况退出码仍为 `0`）时一律停止，也不要仅凭退出码 `0` 与 `git_prune_skipped: false` 补跑；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree。
