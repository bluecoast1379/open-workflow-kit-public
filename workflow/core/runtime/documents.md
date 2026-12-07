# 外部文档仓库

`node workflow/bin/owk.cjs documents --root <代码项目>` 只读返回文档位置，测试与 Git 检查仍以代码项目为根。

测试、构建和 CI 不依赖本库中的旧过程文档；验收以代码仓库内测试与 `.owk/project.json` 配置为准。调整依赖时读 [验收依赖边界](acceptance.md)。

多项目容器可在 `workflow/document-store.json` 配置：

```json
{ "schema_version": "1.0", "root": "../workflow-docs" }
```

这里 `root` 相对配置文件所在目录。文档目录须已初始化为独立 Git 仓库，且位于代码项目外。`storage` 返回的 `config_file`（外部 `project-config.json`）可通过 `document_store` 对象覆盖 `root` / `repository` / `version`；项目覆盖的 `root` 相对代码项目。显式 `false` 或未配置外部文档库时，平滑回退到代码仓库内 `docs/`（`mode: "repo_local"`），不阻塞日常使用。

外部文档目录命名为 `<repository>-v<version>/`。仓库名默认取代码目录名，版本优先用显式配置，否则自动识别 `package.json`、`pyproject.toml` 或 `Cargo.toml`。无法识别版本且强制使用外部文档库时报错，不猜测日期或版本号。

- `docs_root`：需求、设计、开发记录、验收、审查与发布过程文档。
- 代码仓库保留 `README`、许可证、用户安装/API 文档、`.owk/project.json`、测试夹具与构建依赖等交付所需内容。
- 原始日志、证据回执、审查结论、锁、凭据与临时运行状态不提交文档库，统一按 [外部运行状态](storage.md) 存入 `<runtimeRoot>/v3/`。
