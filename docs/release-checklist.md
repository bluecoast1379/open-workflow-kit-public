# 发布检查与操作

仅在收到明确发布请求后由维护者执行；`tag` 与 GitHub Release 不可覆盖或重写，命令与参数不将凭证拼入 URL。

1. 审查并提交变更；推送前在本地运行 `npm run check:history`。若本地维护私有词表，按 [安全策略](../SECURITY.md) 对工作树与 Git 历史同时运行 `--extra-banned`（`node bin/check-sanitized.cjs --extra-banned <file>` 与 `node bin/check-history.cjs --extra-banned <file>`）。
2. 从干净提交运行 `npm run build:release`（自动执行 `check`、`check:history`、密钥扫描、安装烟测、demo 与 `dist/` 产物校验）。
3. 确认远端 `prod`（默认分支）与目标提交一致且 CI 通过后，创建不可变 tag 并推送。
4. 使用已认证 `gh release create` 发布该 tag，上传 `dist/` 下的 tarball、`SHA256SUMS` 与 `RELEASE_MANIFEST.md`。
5. 发布后用 `gh release download` 重新下载附件并核对 `SHA256SUMS`。接收方步骤见 [Release 安装](shareable-install.md)。
