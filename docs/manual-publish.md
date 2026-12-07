# 发布操作

从干净、已验证提交运行 npm run build:release，取得 dist 下 tarball、SHA256SUMS、RELEASE_MANIFEST.md。确认远端 prod（默认分支）与提交一致，等待 CI，通过后为新版本创建 tag 并推送。

使用已认证 GitHub CLI 的 gh release create，指定不可变 tag、三个附件和版本说明文件。发布后用 gh release download 下载并校验 SHA256。不把凭证拼入 URL，不覆盖已经发布的版本。

接收方步骤见 [Release 安装](shareable-install.md)。
