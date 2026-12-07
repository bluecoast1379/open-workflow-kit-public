# 发布密钥门禁（三层扫描）

发布前必须完成暂存区、工作区源码、Git 全历史与最终产物的密钥检查，失败、缺失、过期或产物变化一律阻断发布。

```bash
node workflow/bin/owk.cjs secret-scan --root <项目> --mode staged
node workflow/bin/owk.cjs secret-scan --root <项目> --mode worktree
node workflow/bin/owk.cjs secret-scan --root <项目> --mode history
node workflow/bin/owk.cjs secret-scan --root <项目> --artifact <最终产物路径>
```

也可直接调用独立 CLI：`node workflow/bin/check-release-secrets.cjs`（适合 pre-commit 与 GitHub Actions CI）。

- **检测范围**：私钥头、主流平台 Token、`Authorization: Bearer` 凭据、带引号/无引号 YAML 与环境变量凭据赋值、URL 凭据、敏感文件名与私有目录，同时扫描 UTF-8 与 UTF-16LE 明文、二进制 plist、ZIP/IPA、tar/gzip（兼容 macOS BSD `tar` 安全 PAX 扩展属性与 `git archive` 全局 PAX 头）。
- **失败关闭边界**：源码单文件上限 64 MiB，发布产物单文件/单次解压上限 256 MiB，总处理上限 512 MiB、嵌套 6 层。加密/损坏压缩包、产物符号链接、子模块、超限输入均以非零码阻断并返回脱敏后的结构化 `error_code`（绝不回显疑似秘密原文）。
- **精确白名单**：确认误报可在项目 `.secret-scan.json` 的 `allowlist` 中按精确 `path`、`rule`、`sha256` 与 `reason` 豁免；文件变动后豁免自动失效。
- 配合多组件发布门禁时，运行 `owk.cjs release check` 与 `owk.cjs release deploy`（24 小时内有效且部署前二次实扫核验）。CI 模板见 [release-security-ci.yml](../templates/release-security-ci.yml) 与 [release-security-pre-commit.yaml](../templates/release-security-pre-commit.yaml)。
