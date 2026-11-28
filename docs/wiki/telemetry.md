# 遥测导出

OTLP 导出由 `GatewayState` 持有，复用现有 HTTP 尝试观测和审计终态。默认配置的 `telemetry.otlp.endpoint` 为空，不创建 exporter、后台处理器或 OTLP 连接。本页描述当前实现和验证入口，不代表真实 collector、已安装应用或原生退出流程已经验收。

## 协议与配置生命周期

[导出实现](../../src-tauri/src/telemetry.rs) 使用 `with_tonic()`，协议是 **OTLP/gRPC**；`http://` 表示明文 HTTP/2 gRPC，不代表 OTLP/HTTP JSON 或 protobuf POST。导出超时为 2 秒。没有新增依赖、协议选择或认证头配置。

```toml
[telemetry.otlp]
endpoint = ""
service_name = "llm-gateway"
```

[网关状态](../../src-tauri/src/proxy/server.rs) 构造时在当前 Tokio runtime 中按同一份 `AppConfig` 初始化一次处理器。没有 runtime 或 exporter 初始化失败时，记录告警并保持不导出，不阻断业务。`service_name` 去掉首尾空白后为空则使用 `llm-gateway`；resource 仅由显式 service name 构造，不读取默认 resource 环境属性。

每次派发开始和终态发布时，都要求当前配置的 endpoint、service name 与处理器的启动快照匹配。保存新地址或名称不会热切换 exporter：不匹配期间停止新采集和新发布；需要重新创建网关状态才能为新配置初始化处理器。恢复为原快照值可再次匹配旧处理器。初始关闭的网关不会因后来填写地址而自动创建处理器。

将 endpoint 清空会停止新的采集和发布，**不会撤回已经进入旧处理器队列的 span，也不保证立即停止已有导出或连接**。普通监听器启停保留处理器，不能当作重新加载遥测配置或排空队列。

## 采集与终态

普通、流式派发将已经装箱的 dispatch future 放入 `CAPTURE_OTLP` task-local 作用域；[逐跳观测](../../src-tauri/src/proxy/timing/observation.rs) 只在该作用域开启时分配可选元数据。任务作用域只决定创建时是否采集，返回的流持有自己的 `Arc`；后续 poll、完成或取消不读取其他请求的 task-local。

[上游调用](../../src-tauri/src/proxy/upstream.rs) 记录实际响应状态及 URL 的主机部分，非流式响应仅将完整的供应商用量证据交给遥测。流式只接受原始 `UsageObservation` 中可转换为 `u32` 的输入、输出计数。缺少实际字段时保留未知，不使用估算用量补齐。

发布点沿用现有终态所有权：非流式成功或失败发布已完成的尝试；[流审计](../../src-tauri/src/proxy/server_stream_audit.rs) 在内层 future/stream 先被结束或销毁后读取终态并发布。终态消费 `Option`，避免完成与 Drop 重复提交。首事件前所有候选失败时，将入口已经解析的 trace 同时写入审计行、`attempts_json_traced` 和 OTLP 尝试；错误响应是否带 `X-Trace-Id` 仍由既有错误入口决定。

只有具有真实 HTTP 观测、协议形态和已结束耗时的尝试可生成 span。缓存命中没有新的上游尝试，因此不重放旧 span；typed 非聊天调用不走聊天 OTLP 发布。账号原生调用、未观测调用及没有终态的尝试不补造 HTTP span。请求的取消、级联顺序、路由、计费和 Responses 成功状态检查仍使用原实现。

## 字段与 trace 关联

每个 span 表示一条 HTTP 尝试，名称为 `chat`，kind 为 client。不同 attempt 使用独立 span ID，并用从 0 开始的 `llmgw.attempt` 区分。有限字段包括：

| 字段 | 来源和缺失处理 |
| --- | --- |
| `gen_ai.system`、`gen_ai.operation.name`、`gen_ai.request.model` | 实际协议分类、固定 `chat`、尝试中的模型 |
| `gen_ai.response.model` | 仅成功且实际非流式响应的模型与请求模型相等时写入 |
| `gen_ai.usage.input_tokens`、`gen_ai.usage.output_tokens` | 仅成功且取得完整供应商计数时写入整数值，失败与未知不补零 |
| `server.address`、`http.response.status_code` | 真实 HTTP 响应的 host、status；不包含 URL 路径、查询参数或端口 |
| `llmgw.provider.id`、`llmgw.attempt` | 该尝试的 provider ID 与顺序 |
| `error.type` | 有限分类：`cancelled`、`incomplete`、`auth_failed`、`timeout`、`rate_limited`、`upstream_5xx`、`upstream_error`、`upstream_failure` |

开始时间来自该 HTTP 观测的系统时间，结束时间加上已完成的单调耗时；未知终态不生成 span。请求正文、回复正文、凭据、完整 URL、任意错误文本及脱敏前诊断不在此字段集合内；`audit.store_refined_prompt` 与 OTLP 正文无关联。provider ID、模型名与 service name 仍是可导出的配置元数据，应按实际 collector 的目标范围配置。

[trace 入口](../../src-tauri/src/trace.rs) 继续负责清洗并保存 HTTP/SQL 的原有 trace。OTLP 对合法、非全零的 32 位十六进制 trace 使用相同 16 字节值；其他合法历史形态使用 SHA-256 的前 16 字节生成稳定 wire trace（全零保护），不改写 HTTP 或 SQLite 中的原值。OTLP 不额外导出原始历史 trace 字符串，也不建立未观测的父 span。

## 关闭与验证边界

[应用退出](../../src-tauri/src/lib.rs) 先等待自有网关监听器及审计任务排空，再调用 `shutdown_telemetry`。该方法用 `take()` 消费守卫一次，并在 blocking task 中以 3 秒期限尽力排空处理器；重复调用不会重复 shutdown。监听器或审计 drain 的错误保留为错误，exporter 排空失败仅告警，不能据此宣称 collector 已收齐数据。该调用顺序是源码合同，独立 loopback 不证明 Windows 已安装应用实际 Exit 的 flush。

[trace 回归](../../src-tauri/tests/trace.rs) 包括关闭控制、属性边界和首事件前失败的 trace 关联；[wire 探针](../../scripts/otlp-wire-test.cjs) 独立运行被 ignored 的 `otlp_wire_owned_loopback`，使用进程自有 collector 和临时数据。disabled、enabled、rejected 三组要求真实执行各自的测试，并分别核对 0、4、2 个 span 的受控合同、终态、trace/attempt、有限字段及 canary；disabled 还要求没有 collector 连接。enabled 覆盖失败后回退成功、流成功和缺少完成标记的上游流结束（incomplete）；rejected 只证明 collector 拒收时业务响应及重试边界。

同树常规 Rust 门禁不运行 ignored wire case，必须单列 wire 结果；测试名称存在、退出码 0 或仅看到 witness 前缀都不足以证明实际执行及断言通过。首红、修复后证据及源码树必须分别绑定。真实用户 collector 的部署、认证、连接和可查询 trace，以及原生退出的最终排空仍需对应环境、授权和实际证据，不能由 loopback、源码检查或独立分支推送代替。参见[开发与验证](development.md)与[已知限制](limitations.md)。
