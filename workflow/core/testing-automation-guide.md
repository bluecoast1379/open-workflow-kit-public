# 自动化验证

在 `.owk/project.json` 声明最小充分检查项，或在未配置时直接通过 `owk verify run --cmd "<命令>"` 执行 Zero-Config 验证；支持 `command`、`file`、`api`、`browser`、`metric` 与 `manual` 检查类型（详见 [运行指南](runtime-guide.md)）。

命令、文件和 API 由运行器直接执行并落盘不可篡改证据回执；浏览器、指标和人工证据通过 `verify begin` / `verify record` 与宿主工具操作关联：先登记开始，再执行真实工具，回传断言及真实产物引用（支持 `runtime:`、`docs:` 与仓库相对路径）。

证据通过 Git 快照（遵守 `.gitignore`）与去噪环境指纹绑定：源码或显式声明的环境变量（`verify.env_keys` / 检查级 `dependencies.env_keys`）变动会改变指纹；回执引用的日志与证据产物（如 `runtime:` 产物）变动不改变上述指纹，而是通过独立的摘要校验使回执失效。不同 Agent 运行相同代码时，仅当存在指纹匹配、仍在有效期内、日志与产物摘要校验通过的 `PASS` 回执且未传 `--force` 时才复用，否则（含先前仅有 `FAIL`、`PASS` 已过期或引用日志/产物校验未通过）会重新执行。保留有界流式日志与摘要，工具不可用或副作用结果未知时如实标记。
