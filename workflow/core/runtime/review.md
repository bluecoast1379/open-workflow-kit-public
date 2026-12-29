# 审查门禁（纯协议，零模型调用）

CLI 自身绝不调用模型 API；开发完成后，在用户显式指定异构审查时调度**不同于实现者的 Agent 或模型**提交异构审查回执，或在默认当前会话直行模式下如实登记单会话自查回执：

```bash
# 显式指定异构 Agent / 模型独立审查时（CLI 强校验 author 与 reviewer 不同）：
node workflow/bin/owk.cjs review record --root <项目> --input verdict.json --ticket T-101
# 默认由当前对话的模型和 Agent 直接完成 test 自查且需过 review gate 时显式传入：
node workflow/bin/owk.cjs review record --root <项目> --input verdict.json --ticket T-101 --allow-self-review
node workflow/bin/owk.cjs review gate --root <项目> --ticket T-101
```

## 硬性门禁规则

1. **异构校验与诚实自查登记**：CLI 协议层未显式传入 `--allow-self-review` 时，`author: { agent, model }` 与 `reviewer: { agent, model }` 必须至少有一项不同，否则直接报 `SELF_REVIEW_FORBIDDEN`；当未指定其他模型、默认由当前会话模型直接完成 `test` 自查并传入 `--allow-self-review` 时，如实记录 `heterogeneous: false` 与 `self_review_authorized: true` 放行（仅在 JSON 输入中写该字段无法绕过 CLI 门禁，且严禁伪造不同 `reviewer` 冒充异构审查）。
2. **快照绑定**：`target_commit` 必须等于当前 `HEAD`，且工作区快照哈希与审核时一致；审查后再改代码，旧回执自动失效。
3. **证据化发现**：每条 `severity: "important"` 的 finding 必须附可复现证据（`repro` 或真实 `evidence_ref`）；存在未解决 `important` finding 时不得签发 `approved`。
4. **影响面核验（`blast_radius`）**：`approved` 回执必须提供已核实的调用方与运行事实（普通风险的独立叶节点可显式声明 `blast_radius_scope: "isolated_leaf"`）。
5. **双绿放行**：`review gate` 只有当当前快照同时具备「全部通过的实测验证」和「符合当前身份要求且证据有效的通过回执」时才返回退出码 `0`。打回的重要缺陷会自动写入外部 `incidents/` 供教训硬化消费。

零配置项目的门禁按指定工单查询。省略工单时沿用所选审查回执的工单。要在工单全量验证之外额外确认指定命令已通过，可使用 `review gate --ticket T-101 --cmd "npm test"`。项目已声明契约时始终以套件必检项为准。

## 高风险与身份要求

权限、资金、迁移、隐私、发布或自动化写入涉及高风险时，审查输入显式声明 `high_risk: true`。项目可在契约设置 `review.high_risk: true` 强制所有通过结论满足该要求。CLI 不推断业务风险。高风险禁止通过 isolated_leaf 免检。沿真实调用链至少验证一个决定安全性的前提，记录能推翻它的场景和实际执行结果。仅列搜索命中或只声明安全不足以放行。

```json
{
  "high_risk": true,
  "blast_radius": [{
    "caller": "共享记录下载接口",
    "safety_assumption": "只有记录所属租户可下载",
    "counterexample": "用另一个租户的有效会话请求相同记录",
    "verified_fact": "接口拒绝请求且未返回文件内容",
    "evidence_ref": "runtime:logs/tenant-test.log"
  }]
}
```

登记时绑定非空证据文件的 SHA-256，gate 重查所有引用的证据。缺失或内容变化须复验。用户要求异构时，record 与 gate 均加 `--require-heterogeneous`，或配置 `review.require_heterogeneous: true`。这种情况下 `--allow-self-review` 无法放行。默认自查也必须遵守同样的测试与证据要求。
