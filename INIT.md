# 安装与升级

Node.js ≥18。公开仓库可直接通过 HTTPS 克隆（无需登录 GitHub）：

```bash
git clone https://github.com/bluecoast1379/open-workflow-kit-public.git
cd open-workflow-kit-public
mkdir -p ../my-workspace
node bin/init-workspace.cjs --target ../my-workspace --tools codex --yes
```

也可使用 `sh install.sh ../my-workspace --tools codex --yes`。初始化器不会修改目标业务源码，生成规则、六个入口、按需参考资料及本地运行器。

## 参数

| 参数                       | 作用                                                                 |
| -------------------------- | -------------------------------------------------------------------- |
| `--target <dir>`           | 工作区根目录                                                         |
| `--tools codex,claude,...` | 选择工具；支持 codex、claude、cursor、copilot、codebuddy、kiro、trae、opencode |
| `--yes, -y`                | 非交互安装                                                           |
| `--upgrade`                | 更新本架构的已有安装，并清理不再生成且未修改的受管理文件             |
| `--dry-run`                | 只读预览，包括未完成事务的待恢复提示                                 |
| `--force`                  | 新安装可覆盖已有文件；升级仍保护用户修改                             |
| `--collect-sources`        | 显式选择补充资料索引，默认不要求填满                                 |
| `--help, -h`               | 完整帮助                                                             |

建议为当前使用的工具安装，减少多个客户端发现共享 Skills 造成的重复显示。

## 生成内容

- 根 AGENTS：简短工作原则、六入口与必要索引。
- 平台原生入口：每个命令一个逻辑能力。
- `workflow/core/`：命令、执行策略、运行指南、按需能力、模板和 schema。
- `workflow/bin/`：目标工作区可直接运行的统一入口 `owk.cjs` 与安全检查工具。
- `workflow/team-profile.yaml`：可编辑的项目资料索引。
- `workflow/WORKSPACE.md`、`workflow/TOOLCHAIN_MCP_PLAN.md`、`workflow/INSTALL_REPORT.md`：工作区说明、工具痕迹索引与安装报告。
- 外部运行状态：默认写入 `~/.local/state/open-workflow-kit/<repo>-<hash>/v3/`（可通过 `workflow/runtime-store.json` 或绝对路径 `OWK_STATE_HOME` 覆盖，用 `owk.cjs storage` 查询），不再在业务仓库新建 `workflow/local/`。

探测到工具配置不代表连接已就绪。只在任务需要时校验实际执行器和权限，缺失无关资料不妨碍开发。

## 升级

```bash
node bin/init-workspace.cjs --target ../my-workspace --tools codex --upgrade --dry-run
node bin/init-workspace.cjs --target ../my-workspace --tools codex --upgrade --yes
```

可信、未修改的生成文件可以更新或清理；用户修改通过三方合并保留。冲突保持原文件并在外部状态目录 `v3/upgrade-proposals/` 输出候选与 `.diff`，不在业务仓库堆积 `.bak` / `.agent-workflow-new-N`。未知基线的可执行核心冲突保留整组原安装，防止混用不兼容版本。未知来源的自定义文件不自动删除。

更新时 `--tools` 表示期望启用的完整工具集合，未选工具的未修改受管理入口会清理，自定义文件保留。预览列出具体路径。

本版（`schema_version: "3.0"`）不提供 v2 历史架构迁移。安装器遇到旧架构安装记录会在写入前退出。需要从 v2 升级时，先备份并清理旧安装元数据，再按 v3 全新安装；外部状态目录（默认 `~/.local/state/open-workflow-kit/`，或自定义 `runtime-store` 目录）中的历史 v2 任务自动保留为只读归档，不与 `v3/` 冲突。

中断后重跑相同更新命令即可恢复。若恢复发现外部修改，会保留用户文件并报告具体冲突；不要为恢复强行覆盖用户内容。
