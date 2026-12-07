# Open Workflow Kit v3 端到端闭环演示

运行 `npm run demo:v3` 将在临时目录中无副作用演示 v3 完整工程闭环（M1 + M2 + M3）：

1. 初始化业务仓库与 `.owk/project.json` 脚手架；
2. 创建托管隔离 Worktree 并提交改动；
3. 验证失败（自动记入缺陷池）→ 修复 → 验证通过 → 跨 Agent 噪声环境变量复用同一证据；
4. 异构对抗审查门禁（记录异构审查结论 → `review gate` 双绿放行）；
5. 多组件发布密钥扫描、原子暂存顺序发布与后置烟测自动收敛为 `deployed`；
6. 教训硬化完整闭环（`harden scan` → `propose` → `prove-red` 红灯证明 → 修复后 `verify` 绿灯审批包 → `close`）；
7. 以 `--env production` 标签单次运行本地 `console.log` 探针（`node smoke.cjs`）验证 `smoke run`，随后通过 `worktree prune` 清理临时演示 Worktree。
