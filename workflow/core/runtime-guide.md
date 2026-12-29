# 统一内部 CLI 路由（v3.0）

`open-workflow-kit` v3.0 提供唯一确定性 CLI：`node workflow/bin/owk.cjs`（共享安装使用绝对路径与 `--root <目标代码项目>`）。CLI **绝不调用模型 API**，也不强制预先建立任务账本；外部控制面或人工可随时按需调用。

| 当前需要                                 | 只读取                                  | 操作                                                                 |
| ---------------------------------------- | --------------------------------------- | -------------------------------------------------------------------- |
| 查询外部状态目录或查看历史 v2 只读归档   | [外部存储](runtime/storage.md)          | `storage`                                                            |
| 定位外部 `workflow-docs` 文档目录        | [外部文档](runtime/documents.md)        | `documents`                                                          |
| 托管 Worktree 隔离开发、候选树校验与回收 | [托管隔离](runtime/worktrees.md)        | `worktree create / list / verify-candidate / prune / checkpoint / resume / pr-status`                  |
| 项目契约脚手架、实测验证与宿主浏览器回传 | [实测验证](runtime/verification.md)     | `init-project` / `verify [journeys\|run\|begin\|record\|status]`               |
| 自查或异构审查与双绿放行门禁           | [对抗审查](runtime/review.md)           | `review record / gate`                                               |
| 三层密钥门禁（暂存/源码/历史/产物）      | [发布密钥](runtime/release-security.md) | `secret-scan` / `release check`                                      |
| 多组件顺序发布、回滚与后置烟测收敛       | [发布执行](runtime/delivery.md)         | `release deploy / rollback`                                          |
| 缺陷信号记录、高频错误聚合与教训硬化     | [教训硬化](runtime/hardening.md)        | `harden record / scan / propose / list / prove-red / verify / close` |
| 线上定时烟测、防抖冷却与自动修复熔断     | [线上烟测](runtime/smoke.md)            | `smoke run / ingest / attempt / status / reset`                      |
| 只读安装与 8 平台入口诊断                | [发现诊断](quality/discovery.md)        | `doctor`                                                             |
| 按实际代码影响选择领域参考               | [能力选择](runtime/capabilities.md)     | `capabilities`                                                       |

退出码约定：`0` 通过/查询成功，`1` 断言或门禁未通过，`2` 参数或设施错误，`3` 外部条件阻塞/安全门禁拦截/熔断升级人工。
