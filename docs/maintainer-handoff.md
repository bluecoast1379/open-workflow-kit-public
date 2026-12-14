# 本仓库自举开发

可将工作流安装到本仓库根目录用于维护任务，修改 `bin/` 或入口后用 `--upgrade` 同步本地副本（发布步骤见 [发布检查与操作](release-checklist.md)）：

```bash
node bin/init-workspace.cjs --target . --tools codex --yes
node bin/init-workspace.cjs --target . --tools codex --upgrade --yes
```
