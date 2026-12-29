# Open Workflow Kit (OWK)

[English](README.md) · **简体中文**

[![Check](https://github.com/bluecoast1379/open-workflow-kit-public/actions/workflows/check.yml/badge.svg?branch=prod)](https://github.com/bluecoast1379/open-workflow-kit-public/actions/workflows/check.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

> 像 [pstack](https://github.com/cursor/plugins/tree/main/pstack) 这样的技能包教 Agent **怎么思考、设计和验收**；  
> **Open Workflow Kit** 是压在下面的零依赖、**零模型调用**纯协议底座——把 **Worktree 隔离、实测证据回执、写审分离门禁、密钥扫描与教训硬化** 变成跨 8 个编码工具的确定性约束。

Node.js ≥ 18，零运行时第三方依赖，**绝不调用模型 API**，提供 Codex、Claude Code、Cursor、GitHub Copilot、CodeBuddy、Kiro、Trae 与 OpenCode 八个官方项目级适配。

---

## 和 Prompt / 技能包（如 pstack）的分层关系

OWK 不替代技能包，两者处在不同层、可以直接叠加使用：

| 维度 | Prompt / 技能包（如 pstack） | Open Workflow Kit（`owk.cjs`） |
| --- | --- | --- |
| **所在层** | 模型认知层（剧本、原则、提示习惯） | 确定性执行协议层（退出码、JSON Schema、哈希校验） |
| **运行时与模型** | 绑定宿主，调用模型 | 零依赖、**零模型调用**、与编排器解耦 |
| **验证方式** | 教 Agent 像用户一样跑真实应用 | 不可变回执 + `.gitignore` 过滤快照 + 跨 Agent 去噪复用 |
| **代码审查** | 多模型对抗审查提示词 | 如实记录审查身份，绑定 `HEAD` 与 `blast_radius` 证据 |
| **反复踩坑** | 引导把教训写成 lint | 强制四级梯子与 `prove-red` 先红后绿，硬拦直改 `prod`/`main` |
| **并行隔离** | 建议分 worktree | 托管外部 worktree、候选树校验、Fail-Closed 安全回收 |

---

## 实际跑起来长什么样

### 1. 跨 Agent 实测验证回执（`owk.cjs verify`）

每次通过都会生成绑定精确 commit、`tree_sha` 与显式 `env_keys` 的防篡改回执，Codex / Claude / Gemini / CI 可直接复用有效证据，避免无关环境变量抖动导致反复重跑。

```json
{
  "operation": "verify",
  "commit": "85ceb5ce08cdd98a66a0f031e811e128f1ef8571",
  "tree_sha": "e7aa5d086caf85b763da3556e4ab052f55a203fe",
  "dirty": false,
  "passed": true,
  "checks": [
    {
      "check_id": "adhoc-cmd",
      "status": "pass",
      "run_id": "vr-c2ae8d88-fe6",
      "reused": false,
      "log_ref": "runtime:logs/f8ae549a-a058-483e-8780-92a99a0d7779.full.log"
    }
  ],
  "exit_code": 0
}
```

### 2. 审查身份与证据（`owk.cjs review record` / `gate`）

默认由当前会话自查，登记回执时显式传 `--allow-self-review`。不传时 CLI 拒绝相同身份（`SELF_REVIEW_FORBIDDEN`）。要求异构审查时在 record 和 gate 均传 `--require-heterogeneous`。放行需要当前快照实测通过、审查身份符合要求、结论通过且证据仍然有效。

用 [用户路径](workflow/core/runtime/verification.md) 将操作和可见结果绑定到必检项。[高风险审查](workflow/core/runtime/review.md) 核对安全假设、反例和证据摘要。[检查点与 PR 跟踪](workflow/core/runtime/worktrees.md) 支持中断后核对进度，防止重复写入。

```json
{
  "schema_version": "3.0",
  "execution_status": "error",
  "error_code": "SELF_REVIEW_FORBIDDEN",
  "summary": "SELF_REVIEW_FORBIDDEN: 异构对抗审查要求 author 与 reviewer 使用不同的 Agent 或不同的模型",
  "exit_code": 2
}
```

```json
{
  "operation": "review.gate",
  "commit": "85ceb5ce08cdd98a66a0f031e811e128f1ef8571",
  "verify_passed": true,
  "review_passed": true,
  "passed": true,
  "blockers": [],
  "exit_code": 0
}
```

### 3. 教训硬化强制先红后绿（`owk.cjs harden`）

同一类错误出现第二次时，不再往 `AGENTS.md` 追加散文提醒，而是按四级梯子（`architecture_or_type` > `lint_with_fix_hint` > `regression_test` > `rule_or_doc`）固化进代码仓库；硬拦在 `prod`/`main` 上直接硬化，并强制先 `prove-red` 证明防护能拦截反例，再跑绿灯验证。

```bash
node workflow/bin/owk.cjs harden scan --root /path/to/repo --since-days 14
node workflow/bin/owk.cjs harden propose --root /path/to/repo --fingerprint <fp> --level regression_test
node workflow/bin/owk.cjs harden prove-red --root /path/to/repo --proposal <id> --cmd "<防护命令>"
node workflow/bin/owk.cjs harden verify --root /path/to/repo --proposal <id> --cmd "<防护命令>"
```

---

## 不要再派「请实现 X」这种工单

OWK 与控制面解耦；外部编排器或人工可以用 [`workflow/core/schemas/task-brief.schema.json`](workflow/core/schemas/task-brief.schema.json)（示例见 [`task-brief.example.json`](workflow/core/templates/task-brief.example.json)）规范交接内容，强制包含：

- `goal`：明确单一目标
- `boundaries`：`in_scope`、`out_of_scope` 与可选 `max_changed_files`
- `failing_checks`：真正能失败的验收条件（`kind: "command"` 时强制填写 `command`）
- `expected_evidence`：要求交回的证据形态（`verify_receipt`、`review_receipt`、`command_output`、`diff_summary`、`screenshot` 等）
- 可选 `locked_decisions`、`reference_inputs`、`irreversible_actions`

---

## 核心原则

- **配置与证据分层**：业务仓库按需提交无密钥的 `.owk/project.json`（同时支持 `--cmd` 零配置回退）；不可变证据回执、审查记录、Worktree 注册表与缺陷池存放在外部状态目录（默认 `~/.local/state/open-workflow-kit/<repo>-<hash>/v3/`，可用 `OWK_STATE_HOME` 或 `workflow/runtime-store.json` 覆盖），不污染业务仓库。
- **Fail-Closed 安全护栏**：`worktree prune` 的 `git_prune_skipped` 严格保持 `boolean`（只要未实际执行 `git worktree prune`，含 `dry_run` 与 `disabled_by_contract`，一律返回 `true`）；删除前复检实际 `HEAD` 与未跟踪文件，规范化 macOS APFS 大小写路径，并给分支引用统一补齐 `refs/heads/`。
- **结构优先于散文**：本仓库自身的不变量由 `npm run check` 中的可执行检查脚本直接守住，而非靠人工备忘。

---

## 六个按意图调用的入口

| 入口 | 定位 | 核心确定性能力 |
| --- | --- | --- |
| `/wf-00plan` | 需求规划 | 边界收敛、决策锁定（Q1–Qn）、可失败验收条件、可选 `task-brief` |
| `/wf-01design` | 方案设计 | 架构/接口/页面方案、按需起草 `.owk/project.json` |
| `/wf-02build` | 开发实现 | 托管 Worktree 隔离开发（`owk worktree`）与分支提交同步 |
| `/wf-03test` | 验证审查 | 真实产物实测（`owk verify`） + 审查门禁（`owk review`） |
| `/wf-04deploy` | 发布交付 | 三层密钥门禁（`owk secret-scan`）、多组件顺序发布与烟测收敛 |
| `/wf-05maintain` | 教训硬化与治理 | 缺陷池聚合硬化（`owk harden`）、Worktree 回收与 8 平台 `doctor` |

Codex 使用 `$wf-00plan` … `$wf-05maintain`，Claude Code / Cursor / Copilot / CodeBuddy / Kiro / Trae / OpenCode 使用 `/wf-00plan` … `/wf-05maintain`。

---

## 快速开始与升级

需要 Node.js ≥ 18 与 Git：

```bash
git clone https://github.com/bluecoast1379/open-workflow-kit-public.git
cd open-workflow-kit-public
mkdir -p ../my-workspace
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --yes
```

同架构（v3.x）升级先预览再应用，三方合并保留本地修改：

```bash
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --upgrade --dry-run
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --upgrade --yes
```

> **从 v2 升级到 v3**：`v3.0`（`schema_version: "3.0"`）已移除旧版原型导出器与重型 `owk-task` 账本。升级时清理旧安装元数据后全新安装；外部状态目录中的历史 v2 任务自动保留为只读归档，不与 `v3/` 冲突。详细参数见 [INIT.md](INIT.md) 与 [适配配方](docs/tool-install-recipes.md)。

---

## 统一 CLI（`workflow/bin/owk.cjs`）

```bash
# 1. 诊断与项目契约脚手架
node workflow/bin/owk.cjs doctor --root .
node workflow/bin/owk.cjs init-project --root /path/to/repo

# 2. 托管 Worktree 隔离与候选树验证
node workflow/bin/owk.cjs worktree create --root /path/to/repo --branch dev-2026-12-22 --base prod
node workflow/bin/owk.cjs worktree verify-candidate --root /path/to/repo --branch dev-2026-12-22 --target prod
node workflow/bin/owk.cjs worktree prune --root /path/to/repo --merged-only --clean-only --dry-run

# 3. 实测验证（支持 Zero-Config --cmd 与宿主浏览器 begin/record）
node workflow/bin/owk.cjs verify --root /path/to/repo --suite development
node workflow/bin/owk.cjs verify --root /path/to/repo --cmd "npm test"

# 4. 当前会话自查（纯协议、零模型调用）
node workflow/bin/owk.cjs review record --root /path/to/repo --input verdict.json --allow-self-review
node workflow/bin/owk.cjs review gate --root /path/to/repo

# 5. 三层密钥门禁与多组件发布
node workflow/bin/owk.cjs secret-scan --root /path/to/repo --mode worktree
node workflow/bin/owk.cjs release check --root /path/to/repo
node workflow/bin/owk.cjs release deploy --root /path/to/repo

# 6. 缺陷池与教训硬化闭环
node workflow/bin/owk.cjs harden scan --root /path/to/repo
node workflow/bin/owk.cjs harden propose --root /path/to/repo --fingerprint <fp>
node workflow/bin/owk.cjs harden prove-red --root /path/to/repo --proposal <id> --cmd "<防护检查>"
node workflow/bin/owk.cjs harden verify --root /path/to/repo --proposal <id> --cmd "<防护检查>"

# 7. 线上定时烟测与监控告警防抖熔断
node workflow/bin/owk.cjs smoke run --root /path/to/repo --env production
node workflow/bin/owk.cjs smoke status --root /path/to/repo --env production
```

完整内部 CLI 路由见 [workflow/core/runtime-guide.md](workflow/core/runtime-guide.md)。  
8 个平台的自动生成一致性与真实客户端人工认证保持分离，详见 [支持矩阵](workflow/adapters/support-matrix.yaml) 与 [发布检查单](docs/release-checklist.md)。

---

## 开发验证与本地打包

```bash
npm run check
npm run check:secrets
npm run check:history
npm run demo:v3
npm run build:release
```

---

## 贡献与许可证

欢迎提交 issue 与 PR，流程与隐私规则见 [CONTRIBUTING.md](CONTRIBUTING.md)，并请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。安全漏洞请按 [SECURITY.md](SECURITY.md) 私密报告。

采用 [Apache License 2.0](LICENSE) 许可，版权声明见 [NOTICE](NOTICE)。
