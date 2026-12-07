# 六个工作流入口

唯一事实源为 `../command-manifest.yaml`，共有六个逻辑入口：

| 入口                          | 范围                                |
| ----------------------------- | ----------------------------------- |
| [wf-plan](wf-plan.md)         | 理解目标、范围与验收标准            |
| [wf-design](wf-design.md)     | 产品、交互、技术架构与接口方案      |
| [wf-build](wf-build.md)       | Worktree 隔离实现、修复与实测验证   |
| [wf-test](wf-test.md)         | 独立验证、异构对抗审查与验收门禁    |
| [wf-deploy](wf-deploy.md)     | 多组件安全扫描、原子发布与回滚      |
| [wf-maintain](wf-maintain.md) | 教训硬化、Worktree 清理与多平台体检 |

用户的具体范围优先于命令名称。无需依次经过六个入口，也可直接用自然语言请求。
