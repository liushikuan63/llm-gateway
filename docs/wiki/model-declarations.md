# 本地能力声明：三态与配置修订

本地配置声明包括原六项（工具、思考／推理、图像输入、音频输入、视频输入、流式）和三项扩展（并行工具、结构化输出、音频输出）。它们不是实测、权益、免费资格或质量评分；声明存储不新增旧布尔值、评分权重或 stream 策略。请求明确要求结构化输出时，另按下方严格准入合同检查当前声明与编码器承载能力。

## 保存与来源

[生产声明模块](../../src-tauri/src/capability_declarations.rs)与[编辑表单](../../src/pages/ModelDeclarationFields.tsx)使用 supported／unsupported／unknown。对原六项，只有 supported 投影为原布尔 true；另两者都是 false，但声明元数据分别保存，不能再从 false 推导否定来源。旧 true 是旧／默认配置未核验；旧 false 仍是未确认。

显式记录旧字段的三个状态都保留本地目录字段覆盖，包括同值 false；“未确认”不等于恢复自动目录管理。旧客户端不带补丁时，原值未变的声明保留，改变某个布尔只使该字段的旧声明失效。未来或损坏声明不能被伪装成新本地声明。

已有可空 `models.capability_declarations_json` 保存 local_configuration 文档、目标绑定、服务端代次和每字段状态／记录时间。尚无扩展记录的 v1 声明保存旧字段时仍用 v1；显式保存 parallel_tools、structured_output 或 audio_output 时升级为 v2，已有 v2 声明随后保存旧字段不会降级。旧 NULL 不回填；正常配置保存可建立空信封供删除重建 ABA 防护，它不制造字段来源。布尔、元数据与目录覆盖在原事务内提交或回滚，没有额外保存者。扩展项不写旧布尔或目录字段覆盖，配置保存本身的正常修订仍推进。

服务使用 supported_fields 明确广告可编辑字段。缺少广告、类型异常、未列出字段或尚无读回快照时，扩展项不可编辑，原六项仍按原合同使用。新增模型先保存基础配置再重新打开；可读的已存扩展记录即使没有编辑广告仍可展示。把扩展记录伪装进 v1、损坏记录、未知版本或错绑记录保持无效／只读。

## 修订和适用范围

`binding` 和 `revision` 是配置保存的并发校验，不是权威模型版本，也不证明账号身份或物理后端一致。绑定包括当前供应商／端点／运行时、别名、配置上游、路径和模型类型；编辑依赖同次读取的模型及声明，过期修订、重复别名／字段、目标变化和布尔投影不符会拒绝保存。读取不生成或保存新修订。

账号型运行时或非聊天模型的本地声明标为 not_applicable／只读，不能把不适用维度计为不支持。legacy、declared、invalid 和 not_applicable 保持区分。格式、版本或绑定不符时声明只读，不能借另一模型的当前记录补证。

## 当前读回和历史

[能力事实页](../../src/pages/Capabilities.tsx)把同一 ProviderView、同一别名的声明传给[只读消费者](../../src/components/ModelCapabilityDeclaration.tsx)。有效本地声明分别显示支持、不支持、未确认；尚无声明的字段仍按旧布尔参考。非法／只读异常或与当前布尔不一致的 declared 记录显示资料不可确认，不生成来源；非聊天保留旧适用范围说明。此接线不新增请求、写操作、排序或费用推断。

[S8 计划历史](request-feedback.md)另有版本 1／2 的审计快照；其 schema_version 与上述本地声明文档版本、配置 revision、权威模型版本是不同概念。历史只展示保存时事实，不读取当前声明重算分项。旧快照缺评分保持未记录，不从当前配置回填。

[自有 SQLite 交叉测试](../../src-tauri/src/audit/route_decision/compatibility_tests.rs)通过生产配置写入、实际排序观察及原审计 INSERT，改变 supported→unknown→unsupported，再关闭／重开新建数据库，核验当前修订确实变化而同 trace 的不同请求仍保留原 v1／v2 身份、顺序、时间和分项。unknown 与 unsupported 的相同旧 false 投影不成为新的质量政策。此测试不涉及正式用户库。

[现有声明契约](../../src-tauri/tests/capability_declarations.rs)与[读回 UI 合成测试](../../scripts/s6-declaration-readback-ui.cjs)分别验证后端、源码页面；本轮复用 S8 已验的未知、字节预算及顺序合同。历史 S6 批准／收据是本地保存证据，不冒充本轮原会话独立读回；旧输入哈希未全部匹配当前树，因此当前 S6 契约已重新有限运行。浏览器夹具不等于真实账号、原生 Tauri 或安装版通过；r3 已装、r4 冻结候选不包含这次后续源码。


本轮源码、统一清单与独立证据（本机未发布证据路径：`../../../artifacts/Project-Enhancement-20261013/execution-schedule-20261018/multi-account-local-v1/native-rotation6-v1/priority-six-regions-v1/s6-s8-history-readback-source-v1.json`）。


## 明确输出要求的严格准入

[输出要求模块](../../src-tauri/src/capability_declarations/requirements.rs)只把有效且绑定当前 provider／alias／物理目标／协议的 `structured_output=supported` 作为明确 JSON 输出要求的准入条件。unknown、unsupported、缺字段、旧版未声明、损坏或只读声明均不能满足；同一物理模型另一个别名的声明不能借用。`supported_fields` 是编辑广告，不是供应商能力证明。

Chat 的 `response_format`（`json_object`／`json_schema`）与 Responses 的 `text.format` 经公共入口归一化后使用同一要求；[Responses 编码](../../src-tauri/src/protocol/responses.rs)保留模式、schema、name／strict 与既有 reasoning。这里不检查任意 JSON Schema 的完整合法性，也不保证供应商按 schema 生成内容。无格式要求、`type=text`、零温度或零 token 上限不新增声明门槛；`parallel_tool_calls=true` 仍只是允许并行，不产生新的强制并行字段。

[实际入口](../../src-tauri/src/proxy/server.rs)在既有 NativeExact、模型白名单和账号入口检查之后、会话与预处理审计 owner 以及 Jev／搜索等辅助操作之前检查输出要求；无合格候选返回 HTTP 400／`model_capability_unavailable`。正式候选解析与远程压缩还会按当时的声明快照重新筛选，再执行费用策略与物理目标去重。排名、缓存和回退只使用这一合格集合；这是每次准入的快照，不把整个异步请求与并发配置保存锁在同一事务中。

[离线 preview](../../src-tauri/src/proxy/server_request_preview.rs)也在 FreeOnly 去重之前筛选，保留每个 provider／alias 的排除原因。未确认声明显示 `required_capability_unconfirmed`，过期绑定显示 `declaration_binding_stale`；传输不支持或覆盖冲突分别保留 `output_transport_unsupported`／`required_output_override_conflict`。已有窗口预算、账号运行时、本地 key 和预算检查保持各自范围。preview 接受显式 common-Chat 投影，不能把它称为原生 Responses parser。

声明和编码器承载分别判断。当前结构化输出仅通过 OpenAI／Responses 普通 HTTP 路径承载，冲突的模型格式覆盖在发送前拒绝。Anthropic／Gemini／Ollama 尚未翻译的原生格式在归一化丢失字段之前拒绝；Chat 音频输出及模型覆盖加入的音频模态因统一响应缺少对应载荷而拒绝，即使本地音频输出声明为 supported 也不放行。独立 Speech 端点不在此范围，NativeExact 保留独立严格字段判断。

[HTTP／preview 回归](../../src-tauri/tests/required_outputs_http.rs)包含四个入口、七个自有回环／WAL 夹具和二十组控制：buffered／stream 声明变化、FreeOnly 同物理目标的别名选择、真实 Jev 正控与无合格候选拒绝，以及两种上游协议的 Responses 格式和撤回后的普通请求。别名通过不同温度的实际出站请求区分。preview 写入 guards 仅覆盖 sessions、session_messages、requests、usage_daily 四表，同时比较受检健康状态与回环 POST 计数；每轮先排空前一 HTTP 的审计。模块内另有格式、传输拒绝和 reasoning／零值保留的纯单元回归。

这些是当前源码的本地准入与编码回归入口，不构成真实供应商履约、真实账号、原生 Tauri、安装包或主分支集成验收。S6／N2 的外部证据缺口继续开放；普通请求的 R161 journal、R160 OTLP／trace／审计排空、既有 Responses instructions／上下文、cascade、计费与 NativeExact 合同不由本切片重新定义。

<!-- local-evidence-publication-boundary -->
> “本机未发布证据路径”保留原验收资料的定位，但不是源码仓库内链或公开下载；完整收据仍在原工作区，不能因此推断对应验收通过。仓库源码路径、行号、内链及疑似凭据检查均不豁免。
