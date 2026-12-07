# /wf-05maintain 教训硬化与治理

## 输入与范围

用户要求教训硬化（把反复出现的错误按结构优先梯子固化进目标仓库）、清理托管 Worktree、查看缺陷信号池或检查工作流安装。随口询问进展和普通业务代码修复不触发。

## 执行

仅读取命中条件的页面；不要顺序读取全表。已读且未变的文件不重复加载。

| 当前条件                               | 读取                                                                                  | 工具或动作                                                                                                    |
| -------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 扫描缺陷池或将反复踩坑硬化进目标仓库   | [runtime/hardening.md](../runtime/hardening.md)                                       | `owk.cjs harden scan` / `propose` / `prove-red` / `verify` / `close`；独立分支先红后绿，待人工审批合 `prod`。 |
| 查看或安全回收已合入/过期托管 Worktree | [runtime/worktrees.md](../runtime/worktrees.md)                                       | `owk.cjs worktree list` / `prune --merged-only`；不留下孤儿临时构建目录。                                     |
| 查看线上定时烟测告警状态或重置熔断     | [runtime/smoke.md](../runtime/smoke.md)                                               | `owk.cjs smoke status` / `reset --fingerprint <fp> --reason "..."`；核查熔断告警并人工复位。                  |
| 入口不出现、安装状态或契约合法性诊断   | [quality/discovery.md](../quality/discovery.md)                                       | `owk.cjs doctor --root <目录>`；只读巡检 7 平台入口、存储与 `.owk/project.json`。                             |
| 诊断运行故障需领域线索                 | [capabilities/runtime-evidence-triage.md](../capabilities/runtime-evidence-triage.md) | 按故障范围读取证据；需要业务修复且已有授权时切开发分支实施。                                                  |

## 完成

交付硬化后的开发分支验证证据（待人工审批合入 `prod`）、Worktree 回收统计或只读诊断结论。不把口头规则替代确定性结构检查。
