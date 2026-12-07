# Open Workflow Kit (v3.2)

[![Check](https://github.com/bluecoast1379/open-workflow-kit-public/actions/workflows/check.yml/badge.svg?branch=prod)](https://github.com/bluecoast1379/open-workflow-kit-public/actions/workflows/check.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

> **English summary**
>
> Open Workflow Kit is a deterministic, tool-agnostic foundation for multi-agent software delivery. It has zero runtime third-party dependencies (Node.js >= 18), makes **no model calls**, and generates official project-level adapters for Codex, Claude Code, Cursor, GitHub Copilot, CodeBuddy, Kiro and Trae.
>
> - Six intent-based entry commands: plan, design, build, test/review, deploy, maintain.
> - One CLI (`workflow/bin/owk.cjs`) for managed git worktrees, verification evidence receipts, heterogeneous review gates (author ≠ reviewer), secret scanning, multi-step releases, smoke checks and lesson hardening.
> - Quick start: `git clone https://github.com/bluecoast1379/open-workflow-kit-public.git && cd open-workflow-kit-public && mkdir -p ../my-workspace && node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --yes`
> - Documentation is currently in Chinese. Licensed under Apache-2.0; see [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md).

面向多 Agent 的确定性软件工程闭环底座。零运行时第三方依赖（Node.js >= 18），**纯协议、零模型调用**，支持 Codex、Claude Code、Cursor、GitHub Copilot、CodeBuddy、Kiro 和 Trae 七个官方项目级适配。

## 设计原则（v3.x）

- **控制面与执行面解耦（Orchestrator-Agnostic）**：外部编排器或人工负责工单拆解、优先级与跨 Agent 交接；`open-workflow-kit` 负责确定性执行契约、不可变证据回执、异构对抗审查门禁、三层安全发布与教训硬化。
- **配置与证据分层**：业务仓库按需提交版本化的 `.owk/project.json`（零密钥，同时支持 Zero-Config Fallback）；不可变证据回执、审查结论、Worktree 注册表与缺陷池保存在外部状态目录（默认 `~/.local/state/open-workflow-kit/<repo>-<hash>/v3/`，可用 `OWK_STATE_HOME` 或 `workflow/runtime-store.json` 覆盖），绝不污染业务仓库。
- **去噪跨 Agent 复用**：Git 仓库基于 `.gitignore` 过滤快照，环境指纹仅绑定显式声明的 `env_keys` 与运行时版本，实现 Codex / Gemini / Claude 之间无缝复用有效验证证据。
- **写审分离**：对抗性审查门禁硬校验 `author(agent, model) !== reviewer(agent, model)` 与可证实证据，禁止自审。

## 六个按意图调用的入口

| 入口             | 定位           | 核心确定性能力                                                       |
| ---------------- | -------------- | -------------------------------------------------------------------- |
| `/wf-00plan`     | 需求规划       | 边界收敛、决策锁定（Q1–Qn）与可失败验收条件                          |
| `/wf-01design`   | 方案设计       | 架构/接口/页面方案、按需生成 `.owk/project.json` 脚手架              |
| `/wf-02build`    | 开发实现       | 托管 Worktree 隔离开发（`owk worktree`）与分支提交同步               |
| `/wf-03test`     | 验证审查       | 项目级真实产物实测（`owk verify`）+ 异构对抗审查门禁（`owk review`） |
| `/wf-04deploy`   | 发布交付       | 三层密钥门禁（`owk secret-scan`）+ 多组件顺序发布与烟测收敛          |
| `/wf-05maintain` | 教训硬化与治理 | 缺陷信号聚合硬化（`owk harden`）、Worktree 回收与 7 平台 `doctor`    |

Codex 使用 `$wf-00plan` … `$wf-05maintain`（Skill 选择器或显式调用），Claude Code / Cursor / Copilot / CodeBuddy / Kiro / Trae 使用 `/wf-00plan` … `/wf-05maintain`。

## 安装与升级

从源码安装（需要 Node.js >= 18 与 Git）：

```bash
git clone https://github.com/bluecoast1379/open-workflow-kit-public.git
cd open-workflow-kit-public
```

然后初始化目标工作区（目标目录须已存在）：

```bash
mkdir -p ../my-workspace
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --yes
```

同架构（v3.x）升级先预览再应用，保留用户修改并刷新三方合并基线：

```bash
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --upgrade --dry-run
node bin/init-workspace.cjs --target ../my-workspace --tools codex,claude --upgrade --yes
```

> **从 v2 升级到 v3**：v3.0 为全新架构（`schema_version: "3.0"`），已移除旧版原型导出器与重型 `owk-task` 账本。升级时清理旧安装元数据后全新安装；外部状态目录中的历史 v2 任务自动保留为只读归档，不与 `v3/` 冲突。详细参数见 [安装指南](INIT.md) 与 [适配配方](docs/tool-install-recipes.md)。

## 统一 CLI（`workflow/bin/owk.cjs`）

```bash
# 1. 诊断与项目脚手架
node workflow/bin/owk.cjs doctor --root .
node workflow/bin/owk.cjs init-project --root /path/to/repo

# 2. 托管 Worktree 隔离与候选树验证
node workflow/bin/owk.cjs worktree create --root /path/to/repo --branch dev-2026-12-02 --base prod
node workflow/bin/owk.cjs worktree verify-candidate --root /path/to/repo --branch dev-2026-12-02 --target prod
node workflow/bin/owk.cjs worktree prune --root /path/to/repo --merged-only --clean-only

# 3. 实测验证（支持 Zero-Config --cmd 与宿主浏览器 begin/record）
node workflow/bin/owk.cjs verify --root /path/to/repo --suite development
node workflow/bin/owk.cjs verify --root /path/to/repo --cmd "npm test"

# 4. 异构对抗审查门禁（纯协议、零模型调用）
node workflow/bin/owk.cjs review record --root /path/to/repo --input verdict.json
node workflow/bin/owk.cjs review gate --root /path/to/repo

# 5. 三层密钥门禁与多组件发布
node workflow/bin/owk.cjs secret-scan --root /path/to/repo --mode worktree
node workflow/bin/owk.cjs release check --root /path/to/repo
node workflow/bin/owk.cjs release deploy --root /path/to/repo

# 6. 缺陷池与教训硬化闭环（M2：扫描 → 提案 → 红灯证明 → 修复验证 → 关闭）
node workflow/bin/owk.cjs harden scan --root /path/to/repo
node workflow/bin/owk.cjs harden propose --root /path/to/repo --fingerprint <fp>
node workflow/bin/owk.cjs harden prove-red --root /path/to/repo --proposal <id> --cmd "<防护检查>"
node workflow/bin/owk.cjs harden verify --root /path/to/repo --proposal <id> --cmd "<防护检查>"

# 7. 线上定时烟测与监控告警防抖熔断（M3）
node workflow/bin/owk.cjs smoke run --root /path/to/repo --env production
node workflow/bin/owk.cjs smoke status --root /path/to/repo --env production
```

完整接口路由见 [运行指南](workflow/core/runtime-guide.md)。

## 开发验证与本地打包

```bash
npm run check
npm run check:history
npm run demo:v3
npm run build:release
```

7 个平台的自动生成一致性与真实客户端人工认证保持分离，详见 [支持矩阵](workflow/adapters/support-matrix.yaml) 与 [发布检查单](docs/release-checklist.md)。

## 贡献

欢迎提交 issue 和 PR，流程与隐私规则见 [贡献说明](CONTRIBUTING.md)，并请遵守 [行为准则](CODE_OF_CONDUCT.md)。安全问题请按 [安全策略](SECURITY.md) 私密报告，不要发公开 issue。

## 许可证

[Apache License 2.0](LICENSE)。版权声明见 [NOTICE](NOTICE)。
