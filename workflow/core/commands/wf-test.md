# /wf-03test 验证审查

## 输入与范围

用户要求独立实测验证、异构对抗代码审查、验收门禁核查或补测试。开发中的例行局部验证留在 build；出现 test 字样不自动追加审查阶段。

## 执行

仅读取命中条件的页面；不要顺序读取全表。已读且未变的文件不重复加载。

| 当前条件                                                | 读取                                                            | 工具或动作                                                                      |
| ------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 用户显式指定其他模型或异构 Agent 执行测试与审查         | [guides/model-assignment.md](../guides/model-assignment.md)     | 按用户指定的模型/Agent 派发独立验证与审查；未指定时默认由当前对话的模型和 Agent 直接执行，不暂停追问、不擅自外派。 |
| 验收用户可见功能或高风险变更 | [实测验证](../runtime/verification.md) 与 [审查](../runtime/review.md) | verify journeys 后实跑受影响路径，高风险核对安全假设、反例和证据摘要。 |
| 运行项目级真实产物验证或宿主浏览器回传证据              | [runtime/verification.md](../runtime/verification.md)           | `owk.cjs verify` / `begin` / `record` / `status`；未配置仓库支持 `--cmd` 回退。 |
| 记录审查结论或校验放行门禁                              | [runtime/review.md](../runtime/review.md)                       | `owk.cjs review record` / `gate`；异构派审校验不同 Agent 或模型，默认当前会话自查时显式传 `--allow-self-review`（禁伪造异构身份）。 |
| 配置、修改或审查测试/构建/CI/发布门禁，或发现旧文档依赖 | [runtime/acceptance.md](../runtime/acceptance.md)               | 以代码仓库内测试与配置为准，验证脱离过程文档仍可运行。                          |
| 需要将开发成果合入 test 集成验证或核验 prod 候选树      | [runtime/branches.md](../runtime/branches.md)                   | 结合 [runtime/worktrees.md](../runtime/worktrees.md) 运行 `verify-candidate`。  |
| 验证本次改变的 Agent 行为                               | [guides/agent-applications.md](../guides/agent-applications.md) | 按实际影响读 validation_release 的验证部分。                                    |
| 验收基于建站模板构建的站点                              | [guides/starter-templates.md](../guides/starter-templates.md)   | 核验公网页面、配置、内容与内置 Skills 已清除模板厂商软链、推广文案与返佣参数。  |
| 独立验收需核对需求遗漏或实现偏离                        | [guides/intent-review.md](../guides/intent-review.md)           | 只读审查直接报告；未授权不修改业务实现。                                        |
| 验证 Bug 是否修复                                       | [guides/bug-repair.md](../guides/bug-repair.md)                 | 重跑原始复现，不能只看新增单元测试。                                            |

涉及权限、数据迁移、协议等实际影响且需要专项检查时，才读取 [能力选择](../runtime/capabilities.md) 并选择对应参考；关键词出现本身不触发。

## 完成

报告真实执行结果、证据回执与可证实发现；未跑通或无证据的审查意见不得冒充阻塞缺陷或放行依据。
