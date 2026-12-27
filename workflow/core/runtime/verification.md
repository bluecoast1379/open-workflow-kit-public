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
