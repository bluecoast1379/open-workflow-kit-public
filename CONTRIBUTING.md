# 贡献说明

> **English:** Contributions are welcome. Fork the repository, create a branch from `prod`, run `npm run check` (plus `npm run check:history` and `npm run build:release`), and open a pull request against `prod`. Keep changes generic and tool-agnostic, use only synthetic examples, and never include private company names, internal URLs, logs, credentials or customer data. By contributing you agree that your contribution is licensed under the Apache License 2.0.

感谢改进 Open Workflow Kit。本项目坚持三个原则：workflow core 保持通用、本地优先、工具无关。

## 提交 PR 前

从 `prod` 拉出你的分支，PR 的目标分支也是 `prod`。

先运行：

```bash
npm run check
npm run check:history
npm run build:release
```

> 注：本地运行 `npm run check` 时，测试进程会继承当前 Shell 预设的 `OWK_NESTED_SCAN_MAX_DEPTH` 和 `OWK_NESTED_SCAN_MAX_ENTRIES` 环境变量。请勿在运行测试前把这两个变量设得过小，否则 Worktree 嵌套扫描默认深度相关用例可能误报失败。

再检查本地发布清单：

```bash
cat dist/RELEASE_MANIFEST.md
```

## 隐私规则

请不要贡献以下内容：

- 私有公司名称或内部项目名称；
- 私有工作区里的真实仓库名；
- 客户、员工、学员、患者、账号、支付或运营记录；
- 生产 URL、内部域名、日志、SQL 导出、截图、凭证、token 或私钥；
- 可以追溯到真实组织的事故细节。

示例必须是合成的、可替换的。如果规则来自私有事件，请抽象机制并移除可识别事实后再提交。

## 修改范围

- 工具无关行为放在 `workflow/core/`。
- 新增领域知识放在按需加载的 `workflow/core/capabilities/`（并登记到 `workflow/core/capability-map.json`），不写入常驻指令文件。
- 新增或修改阶段时，先更新 `workflow/core/command-manifest.yaml` 和对应 core command，并运行 `npm run check:commands`。
- 团队特化配置示例放在 `examples/`。
- 工具特定行为放在 adapter 或初始化器生成逻辑里。
- adapter 保持薄入口，遵守当前任务范围、已有授权与真实验证条件。
- 执行动作遵循用户授权和实际工具权限。

## 本仓库自举开发

可将工作流安装到本仓库根目录用于维护任务，修改 `bin/` 或入口后用 `--upgrade` 同步本地副本（发布步骤见 [发布检查与操作](docs/release-checklist.md)）：

```bash
node bin/init-workspace.cjs --target . --tools codex --yes
node bin/init-workspace.cjs --target . --tools codex --upgrade --yes
```

## PR 检查清单

- 修改是通用的，不绑定任何私有组织。
- `npm run check` 通过。
- `npm run check:commands` 通过，生成入口与 core command 没有漂移。
- `npm run check:history` 通过。
- `npm run build:release` 通过。
- 新增或修改的示例都是合成数据。
- 生成文件布局变化时，文档说明迁移或兼容影响。
- 除非维护者明确要求提交发布产物，否则不要提交生成的 `dist/` 文件。

## 提交历史

推送到公开远端或提交 PR 前，贡献者与维护者均应检查 commit message 和变更文件是否包含私有引用。如果私有数据进入尚未推送的本地历史，应在 push 前改写历史；如果已推送或泄露的是敏感凭证，应立即轮换对应密钥。

## 许可证

提交贡献即表示你同意该贡献按 [Apache License 2.0](LICENSE) 授权。
