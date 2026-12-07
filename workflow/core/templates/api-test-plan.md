# 接口测试计划（api-test-plan 1.1）

> 由 `/wf-03test` 从 `.owk/project.json` 或当前验收标准派生，也可在 `/wf-02build` 内直接执行。
> 凭证与敏感测试数据只写本地未跟踪文件（先用 `storage` 查询外部 `runtime_root`，在其中保存 `test-credentials.env`），禁止写入计划、证据或仓库。

## 执行快照

| 项 | 值 |
| --- | --- |
| 关联工单 / 契约 | ticket_id / .owk/project.json 检查 ID |
| Source fingerprint | branch / commit / dirty |
| 目标环境 | test / staging；独立执行时 `--environment` 须与计划中的 `environment.name` 一致 |
| Base URL | 只写环境变量名，如 `TEST_BASE_URL`；解析后的 URL hostname 须命中 allowlist |
| 显式 host allowlist | 独立执行用 `--allow-host` 传入 hostname；`verify` 模式在 `.owk/project.json` 中配置 `binding.allow_hosts` |
| fixture / seed | 版本、构造 / 清理方式 |
| 凭证来源 | 外部 `runtime_root/test-credentials.env` 中的变量名 |
| 生产防护 | 生产 / 线上 / live 名称默认 BLOCK，runner 无绕过开关 |

## 计划格式

- `schema_version` 使用 `1.1`。
- 每个 case 必须有唯一 `id`、`path` 和至少一个明确 `expect`；只有收到响应不能算 PASS。
- `${UPPER_CASE_VAR}` 可用于 path、headers、body；值来自 env 或前序成功用例的 `capture`。
- `capture` 只从 JSON path 抽取标量，变量名必须是大写形式；capture 失败会使该用例 FAIL。
- `retry.attempts` 为 1..5，`delay_ms` 为 0..5000；只用于接口定义允许的 bounded retry，不得用重跑掩盖 flaky。
- POST/PUT/PATCH/DELETE 等非天然幂等方法只有在 `retry_safe: true` 且提供 `Idempotency-Key` 时才能重试。
- case `path` 只能是 `/` 开头的同 origin 相对路径；不得切换协议、host 或端口。runner 默认在 2 MiB 处物理截断响应体，可用 `--max-response-bytes` 在 1 byte..10 MiB 内收紧或调整。

## 支持的断言

| 字段                | 语义                                 | 示例                                                                                                     |
| ------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `status`            | 单个或允许的 HTTP 状态数组           | `200` 或 `[200, 201]`                                                                                    |
| `json`              | JSON path 精确值                     | `{ "code": 0 }`                                                                                          |
| `json_exists`       | path 必须存在                        | `["data.id"]`                                                                                            |
| `json_not_empty`    | 非 null / 空串 / 空数组 / 空对象     | `["data.items"]`                                                                                         |
| `json_ranges`       | 数值 `gt/gte/lt/lte`                 | `{ "data.count": { "gte": 1 } }`                                                                         |
| `json_schema`       | 有限 JSON Schema 子集                | `type/enum/required/properties/additionalProperties/items/minItems/maxItems/minLength/maxLength/pattern` |
| `headers`           | 响应 header 精确值，名称不区分大小写 | `{ "content-type": "application/json" }`                                                                 |
| `text_contains`     | 响应文本必须包含                     | `["ready"]`                                                                                              |
| `text_not_contains` | 响应文本不得包含                     | `["stack trace", "secret"]`                                                                              |
| `duration_ms_lte`   | 单请求耗时硬上限                     | `800`                                                                                                    |
| `body_bytes_lte`    | UTF-8 响应体大小上限                 | `65536`                                                                                                  |

## 用例矩阵

| 用例    | AC ID  | 场景     | 方法 / path          | 输入与前置         | 断言                            | retry / capture       | 清理           |
| ------- | ------ | -------- | -------------------- | ------------------ | ------------------------------- | --------------------- | -------------- |
| API-001 | AC-001 | 正常流   | POST `/api/...`      | fixture v1         | 201、schema、id 非空、800ms 内  | capture `RESOURCE_ID` | DELETE fixture |
| API-002 | AC-002 | 缺参数   | POST `/api/...`      | 缺字段             | 400/422、业务码、无 stack trace | 无 retry              | 无             |
| API-003 | AC-003 | 权限边界 | GET `/api/...`       | 低权限角色         | 403 且无敏感字段                | 无 retry              | 无             |
| API-004 | AC-004 | 幂等     | POST `/api/...` 两次 | 同 idempotency key | 不重复创建                      | 接口定义的 retry      | 清理一条记录   |

按影响选取 test-blind-spots，并分别验证同一规则的接口、导入、页面、异步等入口。性能阈值应使用足够样本的 benchmark；单请求 `duration_ms_lte` 只能证明该次调用，不得替代 p95/p99 测试。

## 执行与证据

### 1. 独立执行（仅输出 `--output` JSON，不生成验证回执）

```bash
node workflow/bin/run-api-tests.cjs \
  --plan <runtime_root>/api-test-plan.json \
  --env-file /absolute/external-runtime/test-credentials.env \
  --environment test \
  --allow-host test-api.example.test \
  --max-response-bytes 2097152 \
  --output <runtime_root>/api-test-result.json
```

直接运行 `run-api-tests.cjs` 只写入 `--output` 指定的 JSON 结果，**不会**写入 `<v3_root>/receipts/` 验证回执；`--environment` 须与计划中的 `environment.name` 一致，且 `base_url_env` 的 hostname 须命中 `--allow-host`。

### 2. 生成不可变验证回执（`<v3_root>/receipts/`）

需要沉淀可复用的 v3 证据回执时，在目标代码仓库的 `.owk/project.json` 中按 `verify.env_keys` 与 `verify.checks` 结构声明 `kind: "api"` 检查：

- `verify.checks` 中配置 `binding.plan`（**仓内相对路径**，不含凭证）与 `binding.allow_hosts`（允许的 hostname，须与 `base_url_env` 的 hostname 匹配）。
- 在 `verify.env_keys` 或该检查的 `dependencies.env_keys` 中显式声明计划会读取的全部环境变量名（至少包含 `base_url_env` 如 `TEST_BASE_URL`，以及用例引用的其他 `${UPPER_CASE_VAR}` 输入如 `TEST_API_TOKEN`、`REQUEST_ID`）；`owk.cjs verify` 仅对声明键（含默认 `NODE_ENV`）的值计算去噪环境指纹（回执不落盘明文）。已声明环境变量的值改变会改变环境指纹；**仅当存在指纹匹配、仍在有效期内、日志与产物摘要校验通过的 `PASS` 回执且未传 `--force` 时才复用，否则（含先前仅有 `FAIL`、`PASS` 已过期或引用日志/产物缺失/被篡改）会重新请求**。因此，若 `base_url_env` 等输入变量未在 `verify.env_keys` / 该检查 `dependencies.env_keys` 中声明而修改目标 URL/端口导致指纹未变，或切回先前测过的已声明变量值，只要存在指纹匹配、仍在有效期内、日志与产物摘要校验通过的 `PASS` 回执且未传 `--force`，系统就会复用该回执而不重新请求。

```json
{
  "schema_version": "3.0",
  "project": "sample-service",
  "verify": {
    "env_keys": ["NODE_ENV", "TEST_BASE_URL", "TEST_API_TOKEN", "REQUEST_ID"],
    "checks": [
      {
        "id": "api-smoke",
        "kind": "api",
        "suite": "development",
        "binding": {
          "plan": ".owk/verify/api-test-plan.json",
          "allow_hosts": ["test-api.example.test"]
        }
      }
    ]
  }
}
```

运行前在当前 Shell 显式 `export` 所需环境变量（非敏感字面值建议用单引号包裹，避免 Shell 展开 `$` 等字符；令牌类凭证请用 `read -rs` 交互输入，不进 Shell 历史，不要直接 `source` 原始 dotenv 文件，也禁止把凭证写入仓库或计划文件），再通过 `owk.cjs verify` 执行并写入外部证据回执（`<v3_root>/receipts/`，绑定输入快照、环境与运行器指纹）。当需要强制重新执行并产出新回执时（例如远端测试环境状态变化、切回先前测过的已声明变量值，或 `base_url_env` 未在 `env_keys` 中声明时切换了目标 URL/端口），务必传 `--force`；仅当存在与当前源码、计划及已声明环境变量指纹匹配、仍在有效期内、日志与产物摘要校验通过的 `PASS` 回执且未传 `--force` 时系统才会复用，否则（含先前仅有 `FAIL`、`PASS` 已过期或引用日志/产物校验未通过）会重新请求：

```bash
export TEST_BASE_URL='https://test-api.example.test'
# 交互输入，不进 Shell 历史
IFS= read -rs TEST_API_TOKEN
export TEST_API_TOKEN
export REQUEST_ID='req-api-smoke-001'
node workflow/bin/owk.cjs verify --root <项目> --check api-smoke --force
```

runner 结果不回显 response body、JSON 实际值、私有 URL、请求 header 或凭证；失败摘要仍需二次确认脱敏。

## 执行记录（执行器回填）

| 用例    | AC ID  | 状态                                    | attempts | 断言摘要 | 证据回执 run_id / ref | 备注 |
| ------- | ------ | --------------------------------------- | -------- | -------- | --------------------- | ---- |
| API-001 | AC-001 | PASS / FAIL / BLOCKED / NOT_RUN / STALE | 1        | 脱敏摘要 | 待填写                |      |
