# 发布验证

- 运行 npm run check，验证命令、schema、能力、七平台安装、文档卫生、v3 闭环（Worktree / 验证 / 异构审查 / 多组件安全发布 / 教训硬化 / 线上烟测）、API 与安全扫描。
- 运行 npm run demo:v3，确认端到端合成工程闭环通过。
- 运行 npm run check:history，确认凭证及私有词不会进入发布内容。
- 检查源码与文档没有旧运行器或历史迁移路径，npm bin 只暴露当前接口。
- 审查并提交变更，从干净提交运行 npm run build:release。
- 确认 tarball 安装成功，清单提交匹配，保存 SHA256SUMS。
- 按发布请求更新远端，等待 CI；创建不可变版本与 GitHub Release 并上传安装包。
- 下载发布附件，重新核对校验和。真实客户端未验证项目仍明确标注。
