# Changelog

## Unreleased

## 3.4.1 — 2026-12-30

- 发布和回滚每次重新执行后置检查。仅当前待验证的发布可接收匹配的完整结果，其他提交、旧任务和独立复查不会改写已结束的发布记录。
- 零配置检查按工单与命令隔离，审查门禁沿用工单范围。选取多项检查时会在执行前拒绝未知名称。
- 相同宿主检查等待回传时拒绝重复开始。失效的等待项可查询和取消，不阻塞当前套件。

## 3.4.0 — 2026-12-30

- 新增可选的用户路径验收映射、按路径执行、失效检测和证据查询。复测失败后不再复用更早的成功结果，局部检查不能提前完成发布验证。
- 高风险审查要求安全假设、反例和可复核证据，放行时重查证据。统一单会话自查与显式异构审查规则。
- 增加外部进度检查点和离线 PR 状态判断，提供退避、状态去重、基线漂移和绑定作业检查。
- 增加两次失败后的反证实验、对照原型、重构行为基线、重复手工操作工具化指引。保持六个入口、零运行时依赖，兼容未配置新字段的 v3 项目。

## 3.3.0 — 2026-12-27

- 精简生成的 AGENTS.md，CLAUDE.md 直接引用同一份规则。保留项目约束，验收优先执行仓内测试和项目契约。
- 安装诊断与适配器测试校验入口文件中的本地路径、工作流命令、包脚本和重复规则，给出文件及行号。
- 生成共享文档索引时排除 Git 已忽略的本地产物，保留已跟踪文档，避免本机构建后反复产生升级差异。
- 明确授权的工作流升级可在干净且远端同步的开发或测试分支上独立运行，保留原有生产发布边界。

- **新增 OpenCode 官方项目级适配器与无变化升级幂等优化（`opencode` & idempotent `--upgrade`）**：新增第 8 个官方项目级适配器 `opencode`（生成 `.opencode/commands/{skill_slug}.md` 并复用根 `AGENTS.md`，更新 `support-matrix.yaml`、`workflow-doctor.cjs`、一致性与烟测套件）；同时优化 `init-workspace.cjs --upgrade` 与 `install-transaction-core.cjs`，在生成物无实质变化时保留现有 `INSTALL_REPORT.md` 时间戳并跳过重写 `.open-workflow-kit-install.json` 与 `.open-workflow-kit-transaction.json`，避免重复升级在业务仓库制造无意义的未提交脏文件。
- **模型中立与默认当前会话直行规范（`model-assignment.md` & `--allow-self-review`）**：新增 `workflow/core/guides/model-assignment.md` 并在 `wf-build.md`、`wf-test.md`、`execution-policy.md`、`runtime/review.md`、`guides/intent-review.md` 与 `bin/adapter-renderers.cjs` 中确立零写死模型名与默认当前会话直行原则（禁止在规则中预设写死具体模型名或绑定特定客户端；用户未显式指定其他模型/Agent 时，`plan`、`design`、`build`、`test` 默认直接由当前对话的模型和 Agent 连续完成，不暂停追问模型分工、不擅自跨模型/跨 Agent 外派，仅在用户显式指定其他模型时按指定分工或派审）；`owk.cjs review record` 协议层默认保持 `SELF_REVIEW_FORBIDDEN`（防止伪造异构审查），同时提供显式 `--allow-self-review` 参数（如实记录 `heterogeneous: false` 与 `self_review_authorized: true`，更新 `review-verdict.schema.json` 与正反例测试）供默认单会话自查通过 `review gate`。
- **开发前建站模板选型与去推广门禁（`starter_templates`）**：新增 `workflow/core/guides/starter-templates.md`，并在 `wf-plan.md`、`wf-design.md`、`wf-build.md`、`wf-test.md`、`team-profile.template.yaml`、`bin/init-workspace.cjs` 与 `bin/adapter-renderers.cjs` 中接入新建站点开发前交互选型硬拦截、归档基座规范 `docs/TEMPLATE_AGENTS.md` 共存约束，以及剥离模板厂商页脚软链、返佣链接、预置宣传文章、后台远程回传与内置 Skills 强制保留归属提示词的去推广门禁。
- **标准化派单契约（`task-brief.schema.json`）**：新增 `workflow/core/schemas/task-brief.schema.json`、`workflow/core/templates/task-brief.example.json` 及 `bin/check-schemas.cjs` 正反例校验，并在 `workflow/core/commands/wf-plan.md` 与 `workflow/core/templates/README.md` 补充按需引用。
- **双语 README 与清晰定位**：`README.md` 升级为英文主入口（含与 Prompt / 技能包如 pstack 的互补对照表、真实回执/门禁输出示例及 `task-brief` 说明），新增完整中文版 `README.zh-CN.md` 并同步纳入 `package.json` 与 `scripts/check-repo-policy.cjs` 白名单。
- **已合入分支回收规则松绑（轻方案）**：`workflow/core/runtime/branches.md` 明确永久保留 `main`/`master`/`prod`/`test`/`backup-*` 与未合入分支；已合入 `prod` 的临时开发分支推荐远端开启 GitHub `Automatically delete head branches` + `git fetch --prune`，本地仅在显式授权后经 `refs/heads/` 祖先校验且无 worktree 占用时使用 `git branch -d` 安全清理并记录 SHA。

## 3.2.2 — 2026-12-22

- **Worktree 清理自硬化与文档减法（消除 3.2.1 多数已知限制）**：
  - `verify-candidate` 的 `finally` 改为复用共享 `runProtectedGitPrune`，避免绕过在盘 `prunable` worktree 保护检查。
  - `removeCleanWorktreeSafely` 删除前一刻复检 `HEAD` 是否仍已合入 `prod`（`--merged-only` 时），并向最终 `git worktree remove` 显式传入 `-c status.showUntrackedFiles=normal`。
  - `statGitEntry` 与 `inspectNonGitDir` 改为大小写不敏感匹配 `.git`（防 macOS APFS / Windows 上 `.GIT` 绕过）。
  - `pruneUnlocked` 删除父目录前检查是否存在嵌套已登记子 worktree（命中记为 `has_nested_worktree` 并跳过全仓 prune）。
  - `git_prune_skipped` 保持 `boolean` 且统一 Fail-Closed 语义：`dry_run` 与 `disabled_by_contract` 均返回 `true` 并附可选 `git_prune_reason`；`dry_run` 另附 `would_skip_git_prune` 表达模拟预测；`owk.cjs` 报错路径若含 `partialCleanup` 则透传 `git_prune_skipped` 与 `git_prune_reason`。
  - 不支持 `git worktree list --porcelain -z` 的旧版 Git 上，`list` / `create` 显式报错（Fail-Closed），不再静默返回空清单。
  - 注册表写回失败（`ENOSPC`）时，`partialCleanup.removed_count` / `reclaimed_bytes` 剔除未实际落盘生效的离线失效登记。
  - `--merged-only` 判定本地 `prod` 未合入时，若本地存在 `origin/prod` 且分支已合入 `origin/prod`，附带只读提示 `merged_into_origin_prod: true`（不自动 fetch、不放宽安全判定）。
  - 精简 `workflow/core/runtime/worktrees.md`、`delivery.md`、`wf-deploy.md` 中的冗余规避散文，保留核心边界说明。

## 3.2.1 — 2026-12-08

- **全量文档修正（PR #3，涉及 24 个文件）**：
  - 公开仓库安装与协作文档对齐：清理 `README.md`、`INIT.md`、`docs/shareable-install.md`、`CONTRIBUTING.md`、`CODE_OF_CONDUCT.md`、`SECURITY.md` 与 `CHANGELOG.md` 中残留的私有仓库措辞，补齐匿名 HTTPS `git clone` / `curl` 下载与校验示例，统一外部状态目录默认路径说明（`~/.local/state/open-workflow-kit/<repo>-<hash>/v3/`）。
  - CLI、分支、测试与适配文档同步：校准 `workflow/core/runtime/{branches,documents,smoke,storage}.md`、`workflow/core/commands/{wf-build,wf-maintain}.md`、`workflow/core/templates/{api-test-plan,ui-test-plan}.md`、`workflow/adapters/README.md`、`examples/workflow-v3/README.md` 及 `docs/` 维护文档中的实际命令参数、推送授权与本地时区规则、接口测试独立执行与 `owk.cjs verify` 不可变回执流程，以及无参数调用 `wf-05maintain` 的只读巡检边界。
  - `.pre-commit-config.yaml` 精简为本仓库实际使用的检查钩子（移除未使用的 Python/Ruff/ESLint/Prettier 钩子，保留基础文件检查、Markdown 规范与本地密钥门禁）。
- **修复 `worktree prune` 孤儿 `_candidate-*` 清理与 `--clean-only` 安全隐患（`bin/owk-worktree.cjs`、`bin/owk-release.cjs`、`workflow/core/schemas/release-receipt.schema.json`、`workflow/core/runtime/worktrees.md`、`workflow/core/runtime/delivery.md`、`workflow/core/commands/wf-deploy.md`）**：
  - 统一改用 `git worktree list --porcelain -z`（NUL 分隔，支持含换行路径；Git 不支持 `-z` 或查询失败时视为 `unverifiable` 不删）。抽出独立的 `sweepCandidateDirs` 清理托管目录下的孤儿 `_candidate-*`：先排除所有注册表条目路径（含有效/悬空符号链接形态，无论本轮保留或移除）；再经 `lstat` 跳过顶层符号链接（`symlink`）与不可读条目（`unreadable`），托管根目录 `readdir` 失败则记录于 `candidate_scan_error`（非 `null` 表示扫描不完整）并写入 `notice`；目录的 `max(mtimeMs, ctimeMs)` 距今小于 `OWK_CANDIDATE_MIN_AGE_MS`（默认 `600000` 即 10 分钟，`0` 表示不限制，非法值回退默认）时跳过（`recent`，该窗口仅为启发式保护，无法覆盖暂停超过窗口的 `verify-candidate`，部署清理期间请勿并行运行 `verify-candidate`）；凡与已登记 Git Worktree 相等/嵌套或含 `.git` 的目录，预览与实跑使用同一套判定：扫描范围内（不跟随符号链接，默认深度≤12、条目上限 200000，可用环境变量 `OWK_NESTED_SCAN_MAX_DEPTH` / `OWK_NESTED_SCAN_MAX_ENTRIES` 覆盖）发现嵌套 `.git`（`has_nested_git`）或扫描不完整（`scan_incomplete`）即保留，并通过 `rev-parse --git-dir` 检查私有 gitdir 下存在 `modules/` 目录（含已 `deinit` 子模块，`has_submodule_modules`）也一律保留；目录大小统计移至干净检查之前，真正执行不带 `--force` 的 `git worktree remove` 前一刻再以 `git -c status.showUntrackedFiles=normal status --porcelain --untracked-files=normal` 复检，复检变脏（`dirty_worktree`）、锁定（`locked`）、缺 `.git`/嵌套/无法验证（`unverifiable`）或不可读（`unreadable`）情形均跳过且不计入 `removed`/`reclaimed_bytes`；既非 Git Worktree 也无任何登记关系的非 Git 目录**仅在空目录时**以 `fs.rmdirSync` 清理，非空一律保留待人工处理（`not_a_git_worktree`，内部扫描发现 `.git` 记为 `unverifiable`，扫描不完整记为 `scan_incomplete`，扫描失败记为 `unreadable`），不再递归删除。所有跳过项记录于 `kept_candidates`（不写回注册表 `kept`，附 `notice` 提示）；末尾全仓 `git worktree prune` 执行前读取 `git worktree list --porcelain -z`，凡存在标记 `prunable` 且路径目录仍在磁盘的登记（覆盖提前返回 `unmerged_into_prod`/`no_unique_commits` 的托管条目）或存在受保护/不可验证/扫描不完整跳过项及根目录扫描失败时一律跳过（返回 `git_prune_skipped: true` 与 `notice`，并同步把 `delivery.md`/`wf-deploy.md`/`worktrees.md` 收尾指引改为保守写法：不要在 `owk.cjs` 清理之后额外运行裸 `git worktree prune`（正常完成时 OWK 已自行执行或跳过）；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree）；实际执行 `git worktree prune` 校验退出码，非 0 返回 `git_prune_error`（且部署回执不报 `completed`），注册表写回失败时报错提示部分目录可能已被清理，并附带本轮统计（计数可能包含未实际更新的离线登记，见下文「已知限制」）；上述字段同步透传至部署后自动回收回执 `worktree_cleanup` 并在 `release-receipt.schema.json` 补充可选属性与类型定义。
  - 注册表条目处理前先执行 `lstat`：路径本身为符号链接时跳过并保留注册表条目（`kept`，原因 `symlink`），不遍历目标、不解除目标内符号链接、不执行 `git worktree remove` 或 `fs.rmSync`；路径离线不存在时，若 Git 仍登记且锁定或 `worktree list` 失败则保留条目（原因 `locked_or_unverifiable_offline`）；传入 `--merged-only` 时除登记分支外还会核对目录实际 `HEAD` 是否已合入 `prod`（未合入记 `head_not_merged`，无法取得 `HEAD` 记 `unverifiable`）；传入 `--clean-only` 时预览与实跑使用同一套判定（含 `locked`、扫描范围内发现嵌套 `.git` 记 `has_nested_git` 或扫描不完整记 `scan_incomplete`、私有 gitdir `modules/` 记 `has_submodule_modules` 与不可读 `unreadable`），统计大小位于干净检查之前并在执行不带 `--force` 的 `git worktree remove` 前一刻复检工作区干净，运行时失败保留条目（原因 `remove_failed`），不回退到 `fs.rmSync`。
- **统一外部状态目录文案（`bin/owk.cjs`、`bin/install-merge.cjs`）**：将 `owk.cjs --help` 的 `storage` 说明与旧版安装记录报错中的 `.workflow-state` 旧措辞更新为当前外部状态目录口径，保留兼容/防泄漏逻辑中的 `.workflow-state` 规则不变。
- **初始化扫描排除公开仓库目录名（`bin/init-workspace.cjs`）**：`SKIP_DIRS` 新增 `open-workflow-kit-public`，与 `open-workflow-kit` 并列，避免将工作区内的 kit 克隆目录误识别为业务仓库或资料来源。
- **更新发布清单演示描述（`scripts/build-release.cjs`）**：将 `RELEASE_MANIFEST.md` 中的 `generated_runtime_demo` 行同步为 `examples/workflow-v3/demo.cjs` 当前实际执行的完整流程（从 `prod` 创建开发 worktree 到 verify 失败/修复/复用、异构审查、多组件发布与 `post_deploy` 收敛、教训硬化红绿闭环、`smoke run` 与 `worktree prune`）。
- **对齐接口测试与验证文档中的环境指纹复用说明（`workflow/core/templates/api-test-plan.md`、`workflow/core/runtime/verification.md`、`workflow/core/testing-automation-guide.md`）**：补写检查级 `dependencies.env_keys` 说明，明确源码与已声明环境变量改变会改变指纹、引用的日志与证据产物变动是通过独立摘要校验使回执失效，并统一表述为“仅当存在指纹匹配、仍在有效期内、日志与产物摘要校验通过的 `PASS` 回执且未传 `--force` 时才复用，否则（含先前仅有 `FAIL`、`PASS` 已过期或引用日志/产物校验未通过）会重新请求”。
- **优化 `wf-maintain` Codex 截断描述（`workflow/core/command-manifest.yaml`）**：前 64 个字符改为平台中立表述且不含字面 `/wf-05maintain`（恰好适配 Codex `short_description` 截断上限），完整 `description` 保留 `/wf-05maintain` 与 `$wf-05maintain` 两种写法。

### 已知限制

以下记录当前版本 Worktree 清理及相关检查的已知边界情况（详情同步见 `workflow/core/runtime/worktrees.md`）：

- **托管父 worktree 下嵌套了“已登记但丢失 `.git`”的子 worktree**：
  - 现象：在一个已合入 `prod` 的托管 worktree 目录里，如果存在被父仓 `.gitignore` 忽略、Git 仍有登记、但自身 `.git` 文件/目录已丢失的子 worktree，父目录扫描看不到嵌套 `.git`，清理逻辑也只检查父目录自身的 Git 登记。此时 `--dry-run` 预览由于尚未删父目录，在盘检查仍能看到子路径而可能返回 `git_prune_skipped: true`；但实跑时可能先把父目录删掉，随后的在盘检查因路径已消失而变成 `git_prune_skipped: false` 并执行全仓 `git worktree prune`。
  - 可能后果：子 worktree 中的工作区文件，以及它在主仓库私有目录里保存的暂存区（index）和 Git 登记可能一并丢失。
  - 规避建议：不要在托管 worktree 目录内再嵌套创建其他 worktree；预览中的 `git_prune_skipped` 不能代表实跑结果，清理前先用 `git worktree list` 人工核对是否存在嵌套登记路径，再结合 `--dry-run` 检查并提前备份未提交工作。
- **大小写不敏感磁盘上的 `.GIT` 等变体拼写，以及被 `.gitignore` 忽略的文件**：
  - 现象：嵌套 `.git` 扫描目前只精确识别小写 `.git`，在 macOS 默认文件系统或 Windows 等大小写不敏感磁盘上，`.GIT`、`.Git` 等拼写可被 Git 识别但会绕过嵌套扫描；此外，干净检查基于 `git status`，被 `.gitignore` 忽略的本地文件（如 `.env.local`）不会阻止清理。
  - 可能后果：被忽略目录中采用非小写 `.GIT` 的独立嵌套仓库及其内容，以及目录内被 `.gitignore` 忽略的本地文件（如 `.env.local`、未入库本地配置），在对应目录被清理时可能随目录一起被删掉。
  - 规避建议：不要在托管或候选 worktree 中嵌套存放独立仓库（尤其避免非小写 `.GIT`）；清理前先检查并备份目录中重要的被忽略本地文件（如 `.env.local`），并用 `--dry-run` 预览待清理目录。
- **CLI 报错时错误输出缺少 `git_prune_skipped` 字段，不要按“不为 `true` 就放行”去补跑裸 `git worktree prune`**：
  - 现象：当 `owk.cjs` 清理过程中异常退出（例如已跳过全仓 prune 但写回注册表时磁盘满报 `ENOSPC`），CLI 以非 `0` 退出码（如 `2`）返回通用错误 JSON，其中不含 `git_prune_skipped` 字段。若外部脚本或人工按字面“只要 `git_prune_skipped` 不为 `true` 就再运行 `git worktree prune`”判断，就会误放行裸 `git worktree prune`（本版文档已改为保守指引）。
  - 可能后果：原本为保护目录仍在磁盘但丢失 `.git` 的 worktree 而跳过的全仓 `git worktree prune` 会被错误执行，导致这些 worktree 的 Git 登记和私有暂存区（index）丢失。
  - 规避建议：不要在 `owk.cjs` 清理之后额外运行裸 `git worktree prune`（正常完成时 OWK 已自行执行或跳过）；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree。任何报错、字段缺失或 `git_prune_skipped: true` 均不要补跑，也不要凭退出码 `0` 且 `git_prune_skipped: false` 放行裸 `git worktree prune`（见下条）。
- **契约禁用自动清理或未带 `--clean-only` 的 `--dry-run` 下，退出码 `0` 且 `git_prune_skipped: false` 并不代表已做在盘保护检查**：
  - 现象：在两条正常退出（退出码 `0`）路径上，输出会同时返回 `git_prune_skipped: false`，但实际并未检查或保护在盘 `prunable` worktree：(1) `.owk/project.json` 设置 `release.auto_prune_worktrees: false` 时，部署后自动清理返回 `enabled: false`、`status: "skipped"`、`reason: "disabled_by_contract"` 与 `worktree_cleanup.git_prune_skipped: false`，期间从未检查 `git worktree list` 或在盘 `prunable` 目录；(2) 执行未带 `--clean-only` 的 `owk.cjs worktree prune --dry-run` 时，目录仍在磁盘但 `.git` 已丢失（`prunable`）的托管条目会被计入预览移除列表，在盘检查会将其过滤掉，从而返回 `exit_code: 0`、`dry_run: true` 与 `git_prune_skipped: false`，而该目录及其私有暂存区仍在磁盘上。
  - 可能后果：如果脚本或人工据此认为“退出码为 `0` 且 `git_prune_skipped: false` 即可补跑裸 `git worktree prune`”，会绕过在盘保护，导致目录仍在磁盘但 `.git` 丢失的 worktree 的 Git 登记和私有暂存区（index）被清除。
  - 规避建议：不要在 `owk.cjs` 清理或发布之后额外运行裸 `git worktree prune`（正常完成时 OWK 已自行执行或跳过），也不要把 `git_prune_skipped: false` 当作补跑裸 prune 的放行依据；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree。
- **包含非 UTF-8 原始字节的合法 POSIX 路径会使在盘检查失效**：
  - 现象：在 Linux 等允许非 UTF-8 字节作为目录名的 POSIX 系统上，读取 Git `-z` 输出时仍按 UTF-8 解码，非 UTF-8 字节会被替换成替代字符，导致 `lstat` 查不到真实存在的磁盘目录，误以为目录已删除，从而可能执行全仓 `git worktree prune`。
  - 可能后果：位于该非 UTF-8 路径下且原本受保护（如目录仍在盘但丢失 `.git`）的 worktree，其 Git 登记和私有暂存区（index）可能被清除。
  - 规避建议：仓库目录与外部状态目录（`OWK_STATE_HOME` / `workflow/runtime-store.json`）请使用标准 UTF-8 路径（建议纯 ASCII）；若环境存在非 UTF-8 路径，请关闭自动清理并改为人工检查。
- **第二次干净检查之后、实际 `git worktree remove` 之前并发新建的未跟踪文件**：
  - 现象：清理虽然在删除前做了两次显式检查（均强制显示未跟踪文件），但最终执行的 `git worktree remove` 未继承 `-c status.showUntrackedFiles=normal`。若在第二次检查刚返回“干净”到实际删除之间的极短窗口内，有其他进程并发新建了未跟踪文件，尤其是仓库配置了 `status.showUntrackedFiles=no` 时，Git 删除校验也会忽略未跟踪文件并继续删除。
  - 可能后果：清理瞬间并发写入该目录的新增未跟踪文件可能被删除且无法通过 Git 恢复。
  - 规避建议：清理期间不要并行运行会读写 worktree 的构建、测试或其他 Agent 进程；尽量避免在业务仓库中配置 `status.showUntrackedFiles=no`；清理前先 `--dry-run` 并确认无活跃进程占用目录。
- **`--merged-only` 对实际 `HEAD` 的检查在扫描期间可能过时**：
  - 现象：加 `--merged-only` 时，程序在扫描子目录之前读取一次实际 `HEAD` 并判断是否已合入 `prod`，但真正删除前只复检工作区是否干净，不复检 `HEAD`。若在大目录扫描期间有并发进程把该 worktree 切换到带未合入独有提交的干净 detached HEAD，清理仍可能放行删除。
  - 可能后果：该 worktree 目录和 Git 登记会被删除；若新提交仅挂在 detached HEAD 上而没有分支引用，可能遗失（短期内可能仅能通过 Git reflog 尝试找回）。
  - 规避建议：清理期间不要并发切换同一仓库的 worktree 分支或 HEAD；重要提交及时创建分支并推送或备份。
- **不支持 `git worktree list --porcelain -z` 的旧版 Git 上，`list` / `create` 可能拿到空清单**：
  - 现象：`worktree list` 与 `worktree create` 共用基于 `git worktree list --porcelain -z` 的解析逻辑。在不支持 `-z` 的旧 Git 上，`prune` 会保守跳过不删，但 `worktree list` 会以退出码 `0` 返回空的 `git_worktrees` 列表，`worktree create` 也会因看不到已检出分支而失去同名分支复用、进入新建路径。
  - 可能后果：不会直接删除已有文件，但 `worktree list` 会漏报现有 worktree，`worktree create` 无法复用同分支目录，可能导致状态误判、新建报错或产生多余目录。
  - 规避建议：升级到支持 `git worktree list --porcelain -z` 的 Git 版本；暂无法升级时请使用原生 `git worktree list` 核对真实清单。
- **注册表写回失败时，仅涉及离线登记移除的部分成功回执可能多报移除数**：
  - 现象：当某条记录指向的目录在磁盘和 Git 里都已不存在（离线失效登记），程序会先将其计入本轮移除清单；若随后写回外部注册表 `worktrees.json` 失败（如磁盘满 `ENOSPC`），报错附带的部分成功统计及发布回执中的 `removed_count` 仍会把它算作已移除，但实际旧注册表并未更新，磁盘和 Git 也没有真正删过任何目录。
  - 可能后果：不会直接丢文件，但回执中的移除数会高于实际变化量，且旧注册表中仍残留离线条目，可能误导排查。
  - 规避建议：遇到注册表写回失败或回执 `status: "error"` 时，不要仅凭 `removed_count` 判断结果，先排查磁盘空间与权限，再结合 `git worktree list` 和外部状态目录的 `worktrees.json` 人工核对。
- **未传 `--clean-only` 时，普通托管目录在 Git 拒绝移除后会回退 `fs.rmSync` 强删（基线既有行为）**：
  - 现象：手工执行 `owk.cjs worktree prune` 若不带 `--clean-only`，对正常托管目录会先解除内部符号链接再跑 `git worktree remove --force`，若 Git 拒绝（例如目录已被锁定）导致目录仍在，还会回退 `fs.rmSync` 强制递归删除。（部署后自动清理默认会传 `--clean-only`，不走此兜底路径。）
  - 可能后果：托管目录内的未提交修改、未跟踪文件乃至已锁定 worktree 中的本地文件都可能被永久删除。
  - 规避建议：重要仓库与日常清理建议始终加 `--clean-only`（通常配 `--merged-only`），并先跑 `--dry-run` 预览；确需不加 `--clean-only` 强删前，先备份并确认外部状态目录中没有未提交工作。
- **`verify-candidate` 结束时的 `finally` 仍会执行裸全仓 `git worktree prune`（基线既有行为）**：
  - 现象：`owk.cjs worktree verify-candidate` 验证结束清理临时候选目录时，会在 `finally` 中无条件执行一次裸全仓 `git worktree prune`，不经过 `worktree prune` 的在盘保护检查。
  - 可能后果：如果同一仓库恰好存在目录仍在磁盘但 `.git` 已丢失（`prunable`）的其他 worktree，这些 worktree 的 Git 登记和私有暂存区（index）可能被一并清掉。
  - 规避建议：存在缺 `.git` 等异常 worktree 或正在执行部署清理期间，不要运行或并行运行 `verify-candidate`；先用 `git worktree list` 核对并备份异常目录。
- **并发 `verify-candidate` 候选目录可能被删（基线既有风险；3.2.1 新增的 10 分钟保护窗口 `OWK_CANDIDATE_MIN_AGE_MS` 仅为启发式缓解）**：
  - 现象：并发运行 `verify-candidate` 时其临时候选目录可能被清理删除属于基线既有风险；3.2.1 为清理孤儿 `_candidate-*` 目录新增的 `OWK_CANDIDATE_MIN_AGE_MS`（默认跳过最近 10 分钟内有修改/状态变更的目录）仅是启发式缓解，无法覆盖暂停或挂起超过 10 分钟且目录保持干净未锁定的情况。
  - 可能后果：仍在活跃但超时未写入的 `verify-candidate` 临时候选目录可能被并发清理删除，导致该次候选验证失败。
  - 规避建议：清理或部署期间不要并行运行 `verify-candidate`；若验证耗时常超 10 分钟，可调大 `OWK_CANDIDATE_MIN_AGE_MS`，或在 `.owk/project.json` 中设置 `release.auto_prune_worktrees: false` 改为人工确认后清理。
- **本地运行测试会继承 Shell 的 `OWK_NESTED_SCAN_MAX_DEPTH` / `OWK_NESTED_SCAN_MAX_ENTRIES`（仅影响开发者跑测试）**：
  - 现象：嵌套 `.git` 扫描的默认上限（深度 `12`、条目 `200000`）支持通过 `OWK_NESTED_SCAN_MAX_DEPTH` / `OWK_NESTED_SCAN_MAX_ENTRIES` 环境变量覆盖；运行测试套件（如 `npm run check`）时，测试进程会继承调用者 Shell 中预设的这两个变量。
  - 可能后果：仅影响开发者本地跑测试，不影响用户数据；若这两个变量在当前 Shell 被设得过小，嵌套扫描默认深度相关夹具用例可能误报失败（另见 `CONTRIBUTING.md`）。
  - 规避建议：跑测试前不要在当前 Shell 中把 `OWK_NESTED_SCAN_MAX_DEPTH` / `OWK_NESTED_SCAN_MAX_ENTRIES` 设得过小（或先清除这两个环境变量再运行测试）。
- **通用规避建议**：清理前先备份重要本地文件（含 `.env.local` 等被忽略文件）并确认外部状态目录中没有未提交工作；重要仓库建议始终加 `--clean-only` 并先用 `--dry-run` 预览；清理期间不要并行运行 `verify-candidate` 或其他会改 worktree 的进程；不要在 `owk.cjs` 清理之后额外运行裸 `git worktree prune`（正常完成时 OWK 已自行执行或跳过），CLI 退出码非 `0`、字段缺失或 `git_prune_skipped: true`（该情况退出码仍为 `0`）时一律停止，也不要仅凭退出码 `0` 与 `git_prune_skipped: false` 补跑；如确需手动处理，先用 `git worktree list` 人工核对，并确认没有目录仍在磁盘但 `.git` 丢失（`prunable`）的 worktree。

## 3.2.0 — 2026-12-07

Release: <https://github.com/bluecoast1379/open-workflow-kit-public/releases/tag/v3.2.0>

- **开源准备**：README 增加英文简介、源码安装、贡献与许可证章节；补充 CONTRIBUTING / CODE_OF_CONDUCT / SECURITY 英文摘要；去掉私有仓库时期措辞；LICENSE 与 NOTICE 版权人改为 bluecoast1379 及贡献者；新增 Dependabot（GitHub Actions）与 issue 模板配置；CI 的 checkout / setup-node 升级到 Node 24 运行时版本（v7），release-smoke 改用 Node 22，checkout 关闭凭证持久化。
- **M3 线上定时烟测与监控告警闭环（`bin/owk-smoke.cjs` & `owk.cjs smoke`）**：
  - 新增 `smoke run` / `ingest` / `attempt` / `status` / `reset` 子命令，直接复用 `.owk/project.json` 的 `smoke` 套件或零配置只读探针 `--cmd`，拒绝 `idempotent: false` 检查并强制禁用缓存。
  - **防抖 + 冷却 + 熔断状态机**：默认连续 2 次失败才确认告警并输出结构化 `ticket_payload` 与 `scheduled_smoke_alert` 缺陷信号；默认 60 分钟同指纹冷却抑制告警风暴；默认最多 2 轮自动修复（`smoke attempt` 计数），超限熔断升级人工（退出码 `3`，`escalate_human: true`）。
  - 探针恢复通过后自动归零状态并标记 `recovered: true`；支持外部监控告警（`smoke ingest`）接入与人工熔断重置（`smoke reset`）。
  - 新增 `smoke-report.schema.json`、`workflow/core/runtime/smoke.md` 与专项测试 `test/smoke-loop-v3.cjs`。

## 3.1.0

- **M2 教训硬化完整闭环（`bin/owk-harden.cjs` & `owk.cjs harden`）**：
  - 新增完整生命周期子命令：`harden propose`、`harden list`、`harden prove-red`、`harden verify`、`harden close`，并与既有 `harden record` / `harden scan` 打通。
  - **四级梯子硬约束**：`architecture_or_type` > `lint_with_fix_hint` > `regression_test` > `rule_or_doc`（选择最低层强制 `--rationale`）。
  - **先红后绿证明与权限边界**：前三层强制先 `prove-red` 证明新增防护能拦截反例（拒绝假绿），修复后经 `harden verify` 跑绿防护与项目回归套件并产出人工审批包；硬拦截 `prod` / `main` 直接硬化（退出码 `3`），强制 `auto_merge_prod: false`、`requires_human_approval: true`。
  - **事件驱动提醒与复发回归检测**：`verify` 失败与 `review` 打回即时返回 `hardening_alerts`；已 `merged` 提案若同指纹在关闭后复发，`harden scan` 自动升格为 `status: "regressed"`、`priority: "critical"`。
  - 新增 `hardening-proposal.schema.json`、专项测试 `test/hardening-v3.cjs` 及 `demo.cjs` 红→绿硬化演示。

## 3.0.0

- **架构升级与大减法（schema_version 3.0，干净切割）**：移除 Figma/Sketch/Axure/HTML 原型导出子系统与重型 `owk-task` 任务/评测/散文知识库；保留 6 个编号入口与 7 平台项目级适配，转向「控制面无关」的确定性工程闭环底座（纯协议、零模型调用）。
- **版本化项目契约与 Zero-Config Fallback**：新增 `.owk/project.json` 契约与 `owk init-project` 脚手架，未配置仓库支持 `--cmd` 零配置验证；v3 运行态隔离在外部 `.workflow-state/<repo>/v3/`，历史 v2 状态保留只读归档。
- **托管 Worktree 隔离**：新增 `owk worktree create / list / verify-candidate / prune`，终结手工临时构建目录堆积。
- **跨 Agent 实测验证与去噪指纹**：Git 仓库快照遵守 `.gitignore`；环境指纹仅绑定显式 `env_keys` 与运行时，彻底解决跨 Agent/终端证据失效；宿主 `begin` 立即可见且支持 `runtime:`/`docs:` 引用。
- **异构对抗审查门禁**：新增 `owk review record / gate`，硬校验 `author !== reviewer`、当前 `HEAD` 快照、可证实 `important` 发现与 `blast_radius`。
- **多组件发布与密钥门禁升级**：新增 `owk release check / deploy / rollback` 支持多步骤多产物管道、原子暂存与命令/宿主后置检查自动收敛；密钥扫描补齐无引号 YAML 与 Bearer Token 检出，兼容 macOS BSD `tar` 安全 PAX 头与 `git archive` 全局 PAX 头，并输出安全结构化错误码。
- **缺陷池与教训硬化入口**：失败验证、审查打回与发布烟测异常自动写入外部 `incidents/`，通过 `owk harden scan` 按结构优先四级梯子输出硬化提案。
- **基础 Bug 清零**：修复 glob `**`/尾斜杠、对象递归值脱敏、YAML 块标量、`team-profile` `tech_stack` 拼写、升级基线刷新、7 平台 `doctor`、API Runner 键序与无 `type` Schema 校验、有界流式日志哈希及 macOS `/tmp` 路径兼容。

## 2.6.2

- 发布产物单文件与解压成员上限提高到 256 MiB，支持内置 Node 等原生运行时；保持源码 64 MiB、总量 512 MiB 和嵌套 6 层限制。
- 大文件仍完整扫描 UTF-8 与 UTF-16LE，不截断或跳过；增加大文件尾部凭据、压缩成员及超限阻断回归。

## 2.6.1

- 验收以代码仓库内的测试、配置和可执行契约为准；测试、构建和 CI 不依赖外部过程文档。
- 开发、测试、发布入口按需读取验收依赖边界；保留安全、发布与证据有效性检查，增加安装和独立运行回归验证。

## 2.6.0

- 所有工具统一使用带编号的入口名 `wf-00plan` … `wf-05maintain`：Codex 以 `$wf-02build` 调用，Claude Code、Cursor、CodeBuddy、Trae 改为 `/wf-02build`（原 `/wf-build`）；Copilot、Kiro 原已使用编号名。
- 升级会清理旧版生成且未修改的 `/wf-plan` 等命令文件，用户改过的保留。文档、诊断提示与核心命令标题同步改为编号名。

## 2.5.2

- 同时启用 Codex 与其他工具时，根 AGENTS.md 并列各自真实入口名（如 `$wf-00plan`（Codex）/ `/wf-plan`），不再只按单一平台渲染。
- 升级保留 team-profile.yaml 用户内容时仍同步 enabled_tools，避免后续升级按旧工具集生成。

## 2.5.1

- 开发收尾要求提交并推送对应分支，重新核对本地与远端提交一致；明确冲突、推送受阻及文档仓库处理规则。
- 开发入口与生成的 AGENTS.md 引用同一收尾规则，保留按需读取结构。

## 2.5.0

- 增加无扩展名白名单的提交/源码/全历史秘密扫描，敏感文件和 Token 检查不回显内容。
- 支持最终目录、ZIP/IPA、tar/gzip、嵌套镜像层和二进制 plist；不支持、损坏、加密或超限输入失败关闭。
- release-check 绑定 Git 提交、产物 SHA-256、交付配置和规则；deploy/rollback 强制复验并使用固定产物副本。
- 工具自身提交钩子、CI、发布包已接入检查；业务 CI 按需接入同一 CLI。

## 2.4.0

- 运行状态默认保存到独立本地目录，按工作副本隔离；检查 cwd 和代码范围不变。
- 新增 storage 查询与 migrate-state 校验迁移，保留任务版本绑定、证据账本和旧日志引用。
- 项目文档配置可保存在外部 project-config.json；新安装不创建 workflow/local。
- 安装冲突候选保存到外部状态目录；旧运行数据由显式迁移处理，不作为退役模板删除。

## 2.3.0

- 六入口增加明确触发和排除边界；当前入口内的必要子步骤不重复激活其他 Skill。
- 主入口与运行/质量指南改为条件路由，按需读取操作文档；保留自动发现和小任务直接处理。

## 2.2.0

- 六入口增加需求质量、覆盖分析、意图偏差审查、按影响澄清、原始症状复验和安装诊断。
- 可选 quality/bug 字段保持小任务兼容；真实证据决定通过。Codex 专属生成入口显示 $ 调用语法。

## 2.1.0 — 2026-10-06

- 审查收尾与验证结果分离，保留意图历史与版本冲突检查。
- 结构化继续决策、确定性失败复用、有界恢复上下文。
- 完整脱敏命令日志与模型展示上限分离。
- 经验候选、效果证据、版本历史、替代与受保护回滚；有界知识检索。

## 2.0.0 — 2026-09-08

- 六个独立入口：plan、design、build、test、deploy、maintain；支持自然语言调用。
- 以任务目标、范围、不变量和有效验收证据驱动连续实现与验证。
- 按需上下文、依赖证据复用、有限诊断日志及宿主真实 usage 统计。
- 操作持久化和中断恢复，非幂等结果未知时先核对；API 保留逐次重试结果。
- 发布准备、真实部署、后续检查与回滚分别记录。
- 七平台适配，23 份按需领域参考，保留 API 与多格式原型交付。
- 安装事务、用户修改保护、三方合并和零写入预览。
- 清除历史架构、编号命令、合同运行器、许可签名、规则包和迁移兼容。历史项目需重新接入。
- 私有 GitHub Release 分发 tarball、提交清单和 SHA256SUMS；无公共 npm 发布。

公开仓库自 v3.2.0 起提供提交历史与 GitHub Release；更早版本的提交历史与 Release 未迁移到公开仓库。
