# /wf-04deploy 发布交付

## 输入与范围

用户要求三层密钥门禁检查、多组件发布、回滚或发布交付材料。开发完成、提及上线、询问部署知识均不自动触发。

## 执行

仅读取命中条件的页面；不要顺序读取全表。已读且未变的文件不重复加载。

| 当前条件                                                | 读取                                                            | 工具或动作                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 准备将已验证的开发分支合入 `prod`                       | [runtime/branches.md](../runtime/branches.md)                   | 核对候选树（可用 `owk.cjs worktree verify-candidate`），只合入同一开发分支。                                                                                                                                                                |
| 发布前源码、全历史与多产物密钥门禁检查                  | [runtime/release-security.md](../runtime/release-security.md)   | `owk.cjs secret-scan` / `owk.cjs release check`；失败、缺证据或产物变化一律阻止。                                                                                                                                                           |
| 执行多组件顺序发布、回滚与上线后烟测                    | [runtime/delivery.md](../runtime/delivery.md)                   | `owk.cjs release deploy` / `rollback`；支持多步骤管道、后置验证自动收敛与部署后安全清理已合入 Worktree。                                                                                                                                    |
| 生产部署验收通过后回收本次与已合入的临时 Worktree       | [runtime/worktrees.md](../runtime/worktrees.md)                 | `release deploy` 收敛为 `deployed` 自动安全回收托管 Worktree；未配 `.owk/project.json` 或存在外部临时 Worktree 时建议先 `--dry-run` 预览再执行 `owk.cjs worktree prune --merged-only --clean-only`，**不要在其后额外运行裸 `git worktree prune`**（只有在 `owk.cjs` 退出码为 `0` 且输出明确 `git_prune_skipped: false` 时才可考虑；任何报错、字段缺失或 `git_prune_skipped: true` 均不要运行，改用 `git worktree list` 人工核对），仅删本次创建且干净无活跃进程占用的目录。 |
| 配置或执行线上定时烟测与监控告警防抖熔断                | [runtime/smoke.md](../runtime/smoke.md)                         | `owk.cjs smoke run / ingest / attempt / status / reset`；连续确认 + 冷却 + 熔断。                                                                                                                                                           |
| 配置、修改或审查测试/构建/CI/发布门禁，或发现旧文档依赖 | [runtime/acceptance.md](../runtime/acceptance.md)               | 以代码仓库内测试与配置为准，脱离过程文档仍可执行。                                                                                                                                                                                          |
| 发布采用团队 Agent 架构的项目                           | [guides/agent-applications.md](../guides/agent-applications.md) | 读 validation_release 的发布部分，核对环境隔离与既有授权。                                                                                                                                                                                  |

## 完成

准备检查与实际部署分开；依据真实回执、密钥扫描与上线后检查报告结果，不把合并分支冒充部署成功。上线验证通过后报告 Worktree 清理统计与任何仍残留的外部/脏 Worktree。
