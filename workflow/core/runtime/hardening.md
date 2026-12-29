# 教训硬化（把错误编码进代码库结构）

遵循「逆信任金字塔」：同一类错误不要靠不断往常驻提示词或散文笔记追加警告，而应按四级梯子把错误编码进目标仓库的确定性防护中：

1. **`architecture_or_type`**：用数据结构、API 边界或类型系统让非法状态无法表示；
2. **`lint_with_fix_hint`**：新增静态检查/Lint 规则，且报错信息直接给出改法；
3. **`regression_test`**：补齐最小可复现回归测试或契约测试；
4. **`rule_or_doc`**：仅当前三层无法表达时，才允许补充极简规则，且 `harden propose` 强制要求 `--rationale`。

## 双触发机制

- **事件驱动**：`owk verify` 失败或 `owk review` 出现未解决 `important` 问题时自动写入 `incidents/incidents.jsonl`，并直接在返回 JSON 中附带 `hardening_alerts`（含 `proposal_id`、频次、推荐梯子层级及是否已回退 `regressed`）。
- **周期收口**：发版后或每周运行 `harden scan --since-days 14` 聚合高频或已合入后复发（`status: "regressed"`, `priority: "critical"`）的缺陷模式。

## 完整硬化闭环命令

```bash
# 1. 扫描聚合待硬化模式（含复发回归告警）
node workflow/bin/owk.cjs harden scan --root <项目> --since-days 14

# 2. 创建持久化硬化提案（四级梯子校验）
node workflow/bin/owk.cjs harden propose --root <项目> --fingerprint <fp> --level regression_test --guard-cmd "<防护命令>"

# 3. 切到独立开发/硬化分支，先证明新增防护能在反例上失败（红灯证明）
node workflow/bin/owk.cjs harden prove-red --root <项目> --proposal <hp-id> --cmd "<防护命令>"

# 4. 完成修复后跑绿防护 + 项目回归套件，生成人工审批包（禁止在 prod/main 执行）
node workflow/bin/owk.cjs harden verify --root <项目> --proposal <hp-id> --cmd "<防护命令>"

# 5. 人工审查并合入 prod 后关闭提案（后续若同指纹复发将自动标记 regressed）
node workflow/bin/owk.cjs harden close --root <项目> --proposal <hp-id> --status merged --commit <sha>
```

## 权限边界

- `harden verify` 硬拦截 `prod` / `main` / `master` 分支（退出码 `3`），硬化改动只能在独立开发/硬化分支验证；
- 前三层（`architecture_or_type` / `lint_with_fix_hint` / `regression_test`）强制先通过 `prove-red` 再执行绿灯验证，杜绝「永远通过的假测试」；
- 所有硬化提案强制 `auto_merge_prod: false`、`requires_human_approval: true`，由人工批准后晋级合入 `prod`。

## 重复手工操作

第二次执行相同的手工核对、转换或恢复时，先找已有脚本或契约。输入和预期可确定且值得复用时，在授权范围内提取最小命令或 fixture。固定输入、退出码、脱敏输出和失败样例，用原路径对照旧结果，连续运行两次验证幂等性。写操作提供预演并区分已完成与结果未知，禁止盲目重放。需要判断、密钥或外部授权的步骤仍保留人工边界。

同一手工步骤反复导致缺陷时，用稳定 signature 执行 `harden record`，再通过 scan、propose、prove-red 和 verify 验证工具能拦截原始反例。让调用方使用工具，清理重复的操作说明。
