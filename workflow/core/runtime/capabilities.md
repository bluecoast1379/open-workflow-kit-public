# 按实际影响选择领域能力

仅在当前代码变更确实涉及安全、数据迁移、接口兼容、并发状态机、性能或部署风险时按需查询：

```bash
node workflow/bin/owk.cjs capabilities --input effects.json
```

`effects.json` 形如 `{ "effects": ["api", "data"], "requested": [], "required": [] }`。自由文本中的关键词本身不触发额外检查。
