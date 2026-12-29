# /wf-01design 方案设计

## 输入与范围

用户要求独立的产品、交互、接口、架构方案，或为业务仓库起草项目级验证与发布契约（`.owk/project.json`）。普通技术解释、局部实现选择及按既定设计写代码不触发。

## 执行

仅读取命中条件的页面；不要顺序读取全表。已读且未变的文件不重复加载。

| 当前条件                                                  | 读取                                                            | 工具或动作                                                                        |
| --------------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 新建网站/新产品且尚未锁定建站模板基线                     | [guides/starter-templates.md](../guides/starter-templates.md)   | 先暂停让用户从候选建站模板（或不使用模板）中确认选择，再按所选模板设计架构与契约。 |
| 新建 Agent 应用或调整执行层、模型接入、状态存储、部署架构 | [guides/agent-applications.md](../guides/agent-applications.md) | 按团队/项目配置读取 design 参考，明确采用项与待验证项。                           |
| 关键交互或架构方案存在重大不确定性 | [对照原型](../guides/experiments.md) | 以相同样本和指标比较 2–3 个最小方案。 |
| 复杂方案涉及多个需求或存在冲突                            | [guides/requirements.md](../guides/requirements.md)             | 对照已锁定决策核对覆盖与不变量；先把数据结构与边界定清楚再落细节。                |
| 需要为仓库初始化或更新 `.owk/project.json` 与实测脚手架   | [runtime/verification.md](../runtime/verification.md)           | `owk.cjs init-project --root <项目>` 起草验证、多组件发布与项目级 `verify` 入口。 |
| 需要将设计文档写入外部过程文档仓库                        | [runtime/documents.md](../runtime/documents.md)                 | `owk.cjs documents --root <项目>` 定位文档目录。                                  |

涉及权限、数据迁移、协议等实际影响且需要专项检查时，才读取 [能力选择](../runtime/capabilities.md) 并选择对应参考；关键词出现本身不触发。

## 完成

交付清晰的架构/接口/页面方案，以及可执行的验收映射（必要时附 `.owk/project.json` 草案）。设计完成不表示业务实现已完成。
