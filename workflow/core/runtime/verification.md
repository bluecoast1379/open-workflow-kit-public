# 项目级真实产物验证（`.owk/project.json` 与 Zero-Config）

验证以代码仓库内的测试、配置与真实应用行为为准，支持两类入口：

1. **Zero-Config Fallback**：仅在缺少 `.owk/project.json` 时，先从仓库脚本、测试配置或 CI 选取适用的已有验证命令。需要回执时可用 `--cmd`。不能以缺少契约为由跳过验证，契约损坏或必检项失败时也不能用临时命令替代。以下示例适用于定义了 npm test 的项目。
   ```bash
   node workflow/bin/owk.cjs verify --root <项目> --cmd "npm test" --ticket T-101
   ```
2. **版本化项目契约（`.owk/project.json`）**：按需运行脚手架生成并随代码仓提交（严禁密钥）：
   ```bash
   node workflow/bin/owk.cjs init-project --root <项目>
   node workflow/bin/owk.cjs verify --root <项目> --suite development
   node workflow/bin/owk.cjs verify status --root <项目> --suite development
   ```

## 跨 Agent 证据复用与宿主回传

- **Git 过滤快照**：Git 仓库基于 `git ls-files --cached --others --exclude-standard` 计算输入指纹，不扫描 `.gitignore` 忽略的缓存和产物目录。
- **去噪环境指纹**：仅对运行时、执行器与 `.owk/project.json` 中显式声明的 `verify.env_keys`、检查级 `dependencies.env_keys`（含默认 `NODE_ENV` 及检查 `binding.env` 键）计算环境指纹；不同终端或不同 Agent（Codex / Gemini / Claude）之间，仅当存在指纹匹配、仍在有效期内、日志与产物摘要校验通过的 `PASS` 回执且未传 `--force` 时才复用，否则（含先前仅有 `FAIL`、`PASS` 已过期或引用日志/产物校验未通过）会重新执行。
- **宿主浏览器/人工实测**（如 Chrome DevTools MCP）：先 `begin` 锁定当前输入（`status` 立即可见 `waiting_host`），执行实测后再 `record` 提交真实断言与截图/日志引用（支持仓内相对路径、`runtime:` 与外部 `docs:`）：
  ```bash
  node workflow/bin/owk.cjs verify begin --root <项目> --check browser-e2e
  node workflow/bin/owk.cjs verify record --root <项目> --run <run_id> --input result.json
  ```
- 失败项自动写入外部 `incidents/`，并按退出码 `0/1/2/3` 返回。

## 选择检查和处理等待项

- 在零配置项目中，运行、查询和审查使用同一 `--ticket`。未指定工单的临时命令独立计入无工单记录。命名工单按当前输入下各条命令的最近结果汇总，失败后应重跑原命令。用 `verify status --ticket T-101 --cmd "npm test"` 可单独查询该命令。状态查询的退出码只表明查询成功，验收结论看 `passed`。
- `verify --check a,b` 在执行前检查整个列表。含空项或当前套件之外的名称时整次停止。
- 同一输入下的同一宿主检查只允许一次等待。先在 `verify status` 查看 `pending_host_checks` 和 `obsolete_host_checks`。已删除的定义或已改变的输入不会继续阻塞当前套件。确认无需回传后，运行 `verify cancel --run <run_id> --reason "已移除检查"` 保留取消记录。取消不算通过，也不能再次回传。

## 按用户路径验收

功能新增、入口移动、原始缺陷复验时，先用 `node workflow/bin/owk.cjs verify journeys` 看已覆盖的路径。没有映射时从最常用或损失最大的 3–5 条开始，简单工具可更少。挑本次受影响的路径实际走通，至少一条，说明没有覆盖的部分。没有路径配置时也要驱动真实入口，零配置和旧契约继续可用。

- 在 [项目契约示例](../templates/project-contract.example.json) 的 `verify.journeys` 写稳定 id、用户目标、入口与驱动文件 paths、启动方法 launch、确认服务或页面可操作的 ready、实际步骤 steps、可见结果 expected、证据要求 evidence、清理范围 cleanup 和关联检查 checks。确认当前版本、账户与数据隔离后再操作。复用已有服务时不接管其生命周期，失败也只回收本轮创建的数据、端口和进程。
- 上述说明供操作者执行。CLI 仅运行 checks 引用的已有 development 必检项。至少绑定一项 API、浏览器、人工、指标检查或带 `binding.expect.stdout_contains` 的行为命令。驱动应验证结果、失败时返回非零，并在 finally 中清理。编译、服务可达、单独的输出标记均不足以证明用户行为。宿主动作沿用 begin / record，返回真实断言和脱敏证据。
- `node workflow/bin/owk.cjs verify --journey save-draft --force` 实跑一条，随后用 `verify status` 看全套。单条通过不能替代其他必检、真机、业务 CI 或发布验证。查询成功与通过分开看，检查每条的 passed、run_id、log_ref 和 artifacts。
- 入口、权限、预期、驱动或环境变化时更新映射并重跑。发布前和定期巡检时用 doctor 对照当前功能清单找遗漏，失效的文件、重复 id、失联检查会报错。文字语义变化仍需逐项核对。最新失败、过期或证据损坏后不再取更早的成功回执放行。
