# 线上定时烟测与监控告警闭环（M3）

`node workflow/bin/owk.cjs smoke` 将生产环境只读烟测与外部监控告警接入同一套**无状态探针 + 防抖确认 + 指纹冷却 + 自动修复熔断**状态机，并与外部控制面（如编排 Agent / GitHub Issues）及 M2 教训硬化池无缝联动。

## 防抖与熔断边界

1. **无状态幂等探针**：只允许执行只读/幂等检查；显式声明 `idempotent: false` 的检查会被直接拒绝（`SMOKE_NON_IDEMPOTENT_CHECK`）。每次运行强制 `force: true`，绝不复用缓存结果。
2. **连续确认防抖（`confirm_count`，默认 `2`）**：首次失败标记为 `suspected`（`should_open_ticket: false`，`action: "recheck_to_confirm"`），不惊动控制面或开单；连续失败达到 `confirm_count` 才确认告警。
3. **指纹冷却（`cooldown_minutes`，默认 `60`）**：同一 `pattern_fingerprint` 确认告警后写入 `incidents/incidents.jsonl`（触发 `scheduled_smoke_alert`）并输出结构化 `ticket_payload`；冷却期内重复失败自动抑制为 `cooling_down`，杜绝告警风暴。
4. **自动修复熔断（`max_auto_fix`，默认 `2`）**：控制面每次发起自动修复前调用 `node workflow/bin/owk.cjs smoke attempt` 计数；达到上限后直接熔断（`status: "escalated_human"`、`escalate_human: true`、退出码 `3`），停止自动重试并升级人工。
5. **自动恢复与人工重置**：探针恢复通过后自动归零连续失败与自动修复计数并标记 `recovered: true`；人工介入也可通过 `node workflow/bin/owk.cjs smoke reset --root <项目> --fingerprint <fp> --reason "..."` 重置熔断状态。

## 命令

```bash
# 运行 .owk/project.json 中的 suite="smoke" 检查或零配置只读探针
node workflow/bin/owk.cjs smoke run --root <项目> --env production --confirm-count 2 --cooldown-minutes 60 --max-auto-fix 2
node workflow/bin/owk.cjs smoke run --root <项目> --env production --cmd "curl -fsS https://example.com/healthz"

# 接入外部监控告警（Sentry / BetterStack / Cloudflare / Prometheus）
node workflow/bin/owk.cjs smoke ingest --root <项目> --input alert.json [--env production] [--confirm-count 2] [--cooldown-minutes 60] [--max-auto-fix 2]

# 控制面发起自动修复前申请配额（超限返回退出码 3 熔断升级人工）
node workflow/bin/owk.cjs smoke attempt --root <项目> --fingerprint <fp> --ticket <id>

# 查询当前健康/告警/熔断状态 & 人工重置熔断
node workflow/bin/owk.cjs smoke status --root <项目> --env production
node workflow/bin/owk.cjs smoke reset --root <项目> --fingerprint <fp> --reason "已手动修复上游证书"
```

## `smoke ingest` 负载契约（`alert.json`）

- 必须为 JSON 对象（拒绝数组或空对象）；
- 必填 `status`：恢复态为 `pass` / `resolved` / `ok` / `healthy`，故障态为 `fail` / `firing` / `error` / `alert`（忽略大小写，其余值报退出码 `2`）；
- 可选字段：`source`、`env`、`check_id`、`severity`（`important` | `minor`）、`category`、`summary`、`signature`、`pattern_fingerprint`（64 位小写十六进制 SHA-256）、`evidence_refs`（字符串数组，落盘前自动脱敏）。
