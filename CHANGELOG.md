# Changelog

## 3.2.1 — 2026-12-08

- **全量文档修正（PR #3，涉及 24 个文件）**：
  - 公开仓库安装与协作文档对齐：清理 `README.md`、`INIT.md`、`docs/shareable-install.md`、`CONTRIBUTING.md`、`CODE_OF_CONDUCT.md`、`SECURITY.md` 与 `CHANGELOG.md` 中残留的私有仓库措辞，补齐匿名 HTTPS `git clone` / `curl` 下载与校验示例，统一外部状态目录默认路径说明（`~/.local/state/open-workflow-kit/<repo>-<hash>/v3/`）。
  - CLI、分支、测试与适配文档同步：校准 `workflow/core/runtime/{branches,documents,smoke,storage}.md`、`workflow/core/commands/{wf-build,wf-maintain}.md`、`workflow/core/templates/{api-test-plan,ui-test-plan}.md`、`workflow/adapters/README.md`、`examples/workflow-v3/README.md` 及 `docs/` 维护文档中的实际命令参数、推送授权与本地时区规则、接口测试独立执行与 `owk.cjs verify` 不可变回执流程，以及无参数调用 `wf-05maintain` 的只读巡检边界。
  - `.pre-commit-config.yaml` 精简为本仓库实际使用的检查钩子（移除未使用的 Python/Ruff/ESLint/Prettier 钩子，保留基础文件检查、Markdown 规范与本地密钥门禁）。
- **修复 `worktree prune` 孤儿 `_candidate-*` 清理与 `--clean-only` 安全隐患（`bin/owk-worktree.cjs`、`bin/owk-release.cjs`、`workflow/core/schemas/release-receipt.schema.json`、`workflow/core/runtime/worktrees.md`、`workflow/core/runtime/delivery.md`、`workflow/core/commands/wf-deploy.md`）**：
  - 统一改用 `git worktree list --porcelain -z`（NUL 分隔，支持含换行路径；Git 不支持 `-z` 或查询失败时视为 `unverifiable` 不删）。抽出独立的 `sweepCandidateDirs` 清理托管目录下的孤儿 `_candidate-*`：先排除所有注册表条目路径（含有效/悬空符号链接形态，无论本轮保留或移除）；再经 `lstat` 跳过顶层符号链接（`symlink`）与不可读条目（`unreadable`），托管根目录 `readdir` 失败则记录于 `candidate_scan_error`（非 `null` 表示扫描不完整）并写入 `notice`；目录的 `max(mtimeMs, ctimeMs)` 距今小于 `OWK_CANDIDATE_MIN_AGE_MS`（默认 `600000` 即 10 分钟，`0` 表示不限制，非法值回退默认）时跳过（`recent`，该窗口仅为启发式保护，不保证覆盖暂停超过窗口的 `verify-candidate`，建议部署清理期间不要并行运行 `verify-candidate`）；凡与已登记 Git Worktree 相等/嵌套或含 `.git` 的目录，预览与实跑使用同一套判定：扫描范围内（不跟随符号链接、深度≤12、条目上限 200000）发现嵌套 `.git`（`has_nested_git`）或扫描不完整（`scan_incomplete`）即保留，并通过 `rev-parse --git-dir` 检查私有 gitdir 下存在 `modules/` 目录（含已 `deinit` 子模块，`has_submodule_modules`）也一律保留；目录大小统计移至干净检查之前，真正执行不带 `--force` 的 `git worktree remove` 前一刻再以 `git -c status.showUntrackedFiles=normal status --porcelain --untracked-files=normal` 复检，复检变脏（`dirty_worktree`）、锁定（`locked`）、缺 `.git`/嵌套/无法验证（`unverifiable`）或不可读（`unreadable`）情形均跳过且不计入 `removed`/`reclaimed_bytes`；既非 Git Worktree 也无任何登记关系的非 Git 目录**仅在空目录时**以 `fs.rmdirSync` 清理，非空一律保留待人工处理（`not_a_git_worktree`，内部扫描发现 `.git` 记为 `unverifiable`，扫描不完整记为 `scan_incomplete`，扫描失败记为 `unreadable`），不再递归删除。所有跳过项记录于 `kept_candidates`（不写回注册表 `kept`，附 `notice` 提示）；末尾全仓 `git worktree prune` 执行前读取 `git worktree list --porcelain -z`，凡存在标记 `prunable` 且路径目录仍在磁盘的登记（覆盖提前返回 `unmerged_into_prod`/`no_unique_commits` 的托管条目）或存在受保护/不可验证/扫描不完整跳过项及根目录扫描失败时一律跳过（返回 `git_prune_skipped: true` 与 `notice`，并同步修正 `delivery.md`/`wf-deploy.md` 收尾指引仅在 `git_prune_skipped` 不为 `true` 时再运行 `git worktree prune`）；实际执行 `git worktree prune` 校验退出码，非 0 返回 `git_prune_error`（且部署回执不报 `completed`），注册表写回失败时报错提示部分目录可能已被清理并保留实际部分成功计数；上述字段同步透传至部署后自动回收回执 `worktree_cleanup` 并在 `release-receipt.schema.json` 补充可选属性与类型定义。
  - 注册表条目处理前先执行 `lstat`：路径本身为符号链接时跳过并保留注册表条目（`kept`，原因 `symlink`），不遍历目标、不解除目标内符号链接、不执行 `git worktree remove` 或 `fs.rmSync`；路径离线不存在时，若 Git 仍登记且锁定或 `worktree list` 失败则保留条目（原因 `locked_or_unverifiable_offline`）；传入 `--merged-only` 时除登记分支外还会核对目录实际 `HEAD` 是否已合入 `prod`（未合入记 `head_not_merged`，无法取得 `HEAD` 记 `unverifiable`）；传入 `--clean-only` 时预览与实跑使用同一套判定（含 `locked`、扫描范围内发现嵌套 `.git` 记 `has_nested_git` 或扫描不完整记 `scan_incomplete`、私有 gitdir `modules/` 记 `has_submodule_modules` 与不可读 `unreadable`），统计大小位于干净检查之前并在执行不带 `--force` 的 `git worktree remove` 前一刻复检工作区干净，运行时失败保留条目（原因 `remove_failed`），不回退到 `fs.rmSync`。
- **已知限制**：`worktree prune` 未传 `--clean-only` 时对正常托管目录仍保持既有强删兜底语义（Git 拒绝移除后可能回退 `fs.rmSync`），且 `verify-candidate` 结束时的 `finally` 清理仍会执行全仓 `git worktree prune`（存在缺 `.git` 受保护目录或部署清理期间建议不要并行运行 `verify-candidate`）。
- **统一外部状态目录文案（`bin/owk.cjs`、`bin/install-merge.cjs`）**：将 `owk.cjs --help` 的 `storage` 说明与旧版安装记录报错中的 `.workflow-state` 旧措辞更新为当前外部状态目录口径，保留兼容/防泄漏逻辑中的 `.workflow-state` 规则不变。
- **初始化扫描排除公开仓库目录名（`bin/init-workspace.cjs`）**：`SKIP_DIRS` 新增 `open-workflow-kit-public`，与 `open-workflow-kit` 并列，避免将工作区内的 kit 克隆目录误识别为业务仓库或资料来源。
- **更新发布清单演示描述（`scripts/build-release.cjs`）**：将 `RELEASE_MANIFEST.md` 中的 `generated_runtime_demo` 行同步为 `examples/workflow-v3/demo.cjs` 当前实际执行的完整流程（从 `prod` 创建开发 worktree 到 verify 失败/修复/复用、异构审查、多组件发布与 `post_deploy` 收敛、教训硬化红绿闭环、`smoke run` 与 `worktree prune`）。
- **对齐接口测试与验证文档中的环境指纹复用说明（`workflow/core/templates/api-test-plan.md`、`workflow/core/runtime/verification.md`、`workflow/core/testing-automation-guide.md`）**：补写检查级 `dependencies.env_keys` 说明，并统一表述为“已声明环境变量改变会改变环境指纹；仅当存在指纹匹配、仍在有效期内、日志与产物摘要校验通过的 `PASS` 回执且未传 `--force` 时才复用，否则（含先前仅有 `FAIL`、`PASS` 已过期或引用日志/产物校验未通过）会重新请求”。
- **优化 `wf-maintain` Codex 截断描述（`workflow/core/command-manifest.yaml`）**：前 64 个字符改为平台中立表述且不含字面 `/wf-05maintain`（恰好适配 Codex `short_description` 截断上限），完整 `description` 保留 `/wf-05maintain` 与 `$wf-05maintain` 两种写法。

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
