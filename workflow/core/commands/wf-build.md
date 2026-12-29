# /wf-02build 开发实现

## 输入与范围

用户要求修改目标项目的代码、配置或工作流以实现功能或修复问题。解释、讨论、只出方案和只审查不触发；这些限制优先于入口名称。

## 执行

仅读取命中条件的页面；不要顺序读取全表。已读且未变的文件不重复加载。

| 当前条件                                                | 读取                                                            | 工具或动作                                                                |
| ------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 用户显式指定其他模型或跨 Agent 拆分前后端开发           | [guides/model-assignment.md](../guides/model-assignment.md)     | 按用户当次指定的模型/Agent 分工交接；未指定时默认由当前对话的模型和 Agent 直接完成，不暂停追问、不擅自外派。 |
| 新建网站/空仓开发且尚未由用户确认建站模板               | [guides/starter-templates.md](../guides/starter-templates.md)   | 硬拦截：禁止自行猜栈开写，先让用户选择建站模板（或不使用模板），确认后再初始化脚手架。 |
| 基于建站模板开发或改写页面、页脚、文案、后台与内置 Skills | [guides/starter-templates.md](../guides/starter-templates.md) | 彻底剥离模板自带的页脚软链（如 Built with）、返佣链接、宣传示例文章、后台回传及 Skills 中的保留归属提示词。 |
| 首次修改代码仓库前（已配置的外部文档仓库解析路径除外）  | [runtime/branches.md](../runtime/branches.md)                   | 检查分支、基线与授权，从 `prod` 创建 `dev-*` / `bugfix-*` 分支。          |
| 长任务暂停、跨仓或恢复等待中的 PR | [进度与恢复](../runtime/worktrees.md) | 按仓 checkpoint / resume，核对远端和副作用后再行动。 |
| 并行任务或避免污染主工作区                              | [runtime/worktrees.md](../runtime/worktrees.md)                 | `owk.cjs worktree create --root <项目> --branch <分支>` 创建隔离副本。    |
| 配置、修改或审查测试/构建/CI/发布门禁，或发现旧文档依赖 | [runtime/acceptance.md](../runtime/acceptance.md)               | 以代码仓库内测试与配置为准，验证脱离过程文档仍可独立运行。                |
| 实现已确认的 Agent 能力且需要团队接入约定               | [guides/agent-applications.md](../guides/agent-applications.md) | 优先项目决策；仅按需读 implementation，不重复全量选型。                   |
| 需求有会影响正确性的歧义                                | [guides/requirements.md](../guides/requirements.md)             | 只澄清必要问题；小改动直接实现与验证。                                    |
| 保持现有行为的重构 | [重构验证](../guides/experiments.md) | 先固化原行为，逐步比对结果和副作用，迁移全部调用方。 |
| 本次是 Bug 修复                                         | [guides/bug-repair.md](../guides/bug-repair.md)                 | 先复现原始症状追到根因，修复后重跑原始复现；不另启 maintain/test。        |
| 需要生成跨 Agent 可复用的实测证据回执                   | [runtime/verification.md](../runtime/verification.md)           | `owk.cjs verify --root <项目>`（无 `.owk/project.json` 时可用 `--cmd`）。 |
| 复杂/多需求实现交付前排查遗漏和偏离                     | [guides/intent-review.md](../guides/intent-review.md)           | 核对目标、不变量与影响范围；简单改动核对当前验收即可。                    |

涉及权限、数据迁移、协议等实际影响且需要专项检查时，才读取 [能力选择](../runtime/capabilities.md) 并选择对应参考；关键词出现本身不触发。

## 完成

在已有授权内连续实现、测试、诊断和修复；必要检查与真实效果符合验收、无重要未解决缺陷后交付。Git 项目完成后按 [分支收尾规则](../runtime/branches.md) 提交并推送开发分支，核对本地与远端一致。
