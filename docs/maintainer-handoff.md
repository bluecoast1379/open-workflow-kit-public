# 维护说明

核心接口由统一入口 `owk.cjs` 与 `owk-project`、`owk-worktree`、`owk-verify`、`owk-review`、`owk-release`、`owk-incidents`、`owk-harden`、`owk-smoke`、`release-secret-scan`、`workflow-storage`、`workflow-documents`、`workflow-doctor` 提供；`data-codec` 负责受限 YAML/JSON。确定性程序负责事实、证据与门禁，零模型调用；宿主 Agent 负责推理、实现和审查。

仅维护 `schema_version: "3.0"` 架构。六入口来自 `command-manifest.yaml`，能力来自 `capability-map.json`。新增领域知识采用按需参考，避免膨胀常驻上下文。改动生成器时运行适配与安装测试；运行器变动检查快照准确性、跨 Agent 证据复用、异构审查门禁与多组件发布安全。

发布流程见 [发布清单](release-checklist.md) 和 [安装包说明](shareable-install.md)。待真实使用补充的是客户端认证和实际 token 对照，不影响本地包的结构与运行器验证。

## 在本项目内使用工作流

可将工作流安装到 toolkit 自己的仓库，用真实维护任务迭代：

```bash
node bin/init-workspace.cjs --target . --tools codex --yes
```

修改源码运行器或入口后，同步本项目的本地安装：

```bash
node bin/init-workspace.cjs --target . --tools codex --upgrade --yes
```

源码运行器在 bin，workflow/bin 是本地安装副本。私有状态、安装元数据与生成配置不进入模板分发或 npm 包。后续项目仍使用同一个初始化器，将 target 改为项目根目录。
