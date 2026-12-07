# 私有 Release 安装

使用有仓库访问权限的 GitHub 账号登录 `gh auth login`，凭证由 GitHub CLI 管理。安装包不依赖公共 npm 发布。

在单独工具目录下载固定版本（`VERSION` 换成要安装的版本，最新版本见 [Releases](https://github.com/bluecoast1379/open-workflow-kit-public/releases/latest)）：

```bash
VERSION=3.0.0
mkdir -p owk-v3
cd owk-v3
gh release download "v$VERSION" --repo bluecoast1379/open-workflow-kit-public --pattern "open-workflow-kit-$VERSION.tgz" --pattern SHA256SUMS --pattern RELEASE_MANIFEST.md
shasum -a 256 -c SHA256SUMS
npm install --prefix . --no-audit --no-fund "./open-workflow-kit-$VERSION.tgz"
node node_modules/open-workflow-kit/bin/init-workspace.cjs --target /path/to/workspace --tools codex --yes
```

目标目录须已存在。Linux 可用 `sha256sum -c SHA256SUMS`；Windows 可用 PowerShell `Get-FileHash .\open-workflow-kit-<版本>.tgz -Algorithm SHA256`，与 SHA256SUMS 核对。

根据实际工具修改 `--tools`，例如 `claude`、`cursor` 或 `codex,claude`。重新打开目标工作区即可让客户端发现规则。调用方式见 [平台说明](tool-install-recipes.md)。

同架构更新时增加 `--upgrade`，预览再加 `--dry-run`。不提供历史架构转换，详见 [安装说明](../INIT.md)。

维护者运行 `npm run build:release` 生成 tarball、校验和及提交清单，再发布到私有 GitHub Release。`package.json` 保持 `private: true`，阻止 npm registry 发布。源码安装仍可使用已认证的 Git clone。
