// Isolated browser regression: the IPC fixture never reaches the user's gateway or providers.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require(process.env.LLMGW_PLAYWRIGHT_PATH || "playwright");
const output = process.env.LLMGW_UI_OUTPUT || path.join(os.tmpdir(), "llm-gateway-ui");
const baseUrl = process.env.LLMGW_UI_URL || "http://127.0.0.1:5173";
// 手册章节数从单一内容来源读取：增删章节时这里自动跟随，不需要同步修改断言。
const manualSections = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../src/content/user-manual.json"), "utf8")).sections;
assert(manualSections.length >= 10, `手册章节只有 ${manualSections.length} 个，内容来源可能已损坏`);

async function fixture({ empty = false, configFailure = false, providerFailure = false, settingsFailure = false, bootWarning = null } = {}) {
  window.isTauri = true;
  window.__fixtureSettingsFailure = settingsFailure;
  const model = (id, context = 32768, price = null, extra = {}) => ({ alias: id, upstream: id, enabled: true, model_type: "chat", upstream_path: null, context_window: context, supports_tools: true, supports_vision: false, supports_audio: false, supports_video: false, supports_thinking: false, supports_stream: true, price, overrides: null, local: null, ...extra });
  // 带峰谷价的模型：谷时（UTC 16:30–00:30）打五折，用于验证时段规则的往返保存。
  const peakValleyPrice = { prompt: 2, completion: 8, currency: "cny", tiers: [], source: "manual", rules: [
    { label: "谷时", start_minute: 990, end_minute: 30, prompt_multiplier: 0.5, completion_multiplier: 0.25 },
  ] };
  const provider = (id, name, dialect, url, models) => ({ id, name, dialect, base_url: url, api_key_masked: "已保存", models, enabled: true, priority: 10, rpm_limit: 0, intelligence: 70, note: null, is_active: false, health: { health: "healthy", success_rate: 1, avg_latency_ms: 100 } });
  window.__fixtureProviders = [
    { ...provider("openrouter", "OpenRouter", "openai", "https://openrouter.ai/api/v1", [model("openrouter/free", 131072), model("my-chat")]), is_active: true },
    // A5：走账号型上游的一家（runtime_id 指向下面那个运行时）。
    { ...provider("anthropic", "Anthropic", "anthropic", "https://api.anthropic.com/v1", [model("claude-sonnet", 200000)]), runtime_id: "codex-work" },
    provider("ollama", "本地 Ollama", "ollama", "http://localhost:11434", [model("qwen-local")]),
    provider("multimodal", "多模态服务", "openai", "https://example.test/v1", [model("vision-model", 65536, peakValleyPrice, { supports_vision: true, supports_audio: true, supports_video: true })]),
    // 指向一个**不存在**的运行时：界面必须当场说出来，而不是等请求时才报错。
    { ...provider("disabled", "备用服务", "openai", "https://example.test/v1", [model("backup-chat")]), enabled: false, runtime_id: "ghost" },
  ];
  // B2 远程 Key 夹具：两条 —— 一条设了预算+白名单、一条全不限，
  // 这样「不限」与「已设」两种渲染都能被断言到。
  // 必须带预算三件套：给空数组的话新列永远不渲染，
  // 漏字段导致的白屏也永远不会被发现（卡片点名过这个坑）。
  window.__fixtureRemoteKeys = [
    {
      id: "rk-fixture-limited", label: "受限设备", enabled: true, rpm_limit: 60,
      monthly_budget_micros: 5000000, budget_currency: "USD",
      allowed_models: ["gpt-4o", "claude-*"],
      created_at: "2026-09-01T00:00:00Z", updated_at: "2026-09-01T00:00:00Z",
    },
    {
      id: "rk-fixture-open", label: "不限额设备", enabled: false, rpm_limit: 120,
      monthly_budget_micros: 0, budget_currency: "", allowed_models: [],
      created_at: "2026-09-02T00:00:00Z", updated_at: "2026-09-02T00:00:00Z",
    },
  ];
  window.__fixtureConfig = { bind: "127.0.0.1", port: 15721, allow_lan: false, unified_key: "fixture-only", routing_strategy: "balanced", custom_rules: [], max_fallback_attempts: 3, upstream_timeout_secs: 90, sticky_ttl_secs: 1800, compact_threshold_tokens: 60000, compact_keep_recent: 12, analytics_retention_days: 30, http_proxy: null, failover_enabled: true, catalog_auto_update: false, catalog_feed_url: null, remote_mode: { enabled: false, public_url: null }, takeover: { claude_code: false, codex: false, gemini_cli: false, opencode: false, crush: false },
    // D4 级联：夹具必须带这一段，否则 `cfg.cascade` 在真环境里是 undefined，
    // 页面会白屏而测试全绿（CLAUDE.md 铁律 10 点名的正是这个坑）。
    cascade: { max_escalations: 0, min_confidence: 0.6 },
    cache: { enabled: false, capacity: 200, ttl_secs: 0 },
    benefits: { enabled: false, auto_claim: false, auto_claim_after_hour: 10, auto_claim_after_minute: 0, auto_claim_timezone: "local", accounts: [] },
    smart_routing: {
      enabled: true, classifier: "jev",
      jev: { base_url: "http://127.0.0.1:8009/v1/systemone", model: "rl-agent", timeout_ms: 1200, max_state_chars: 4000,
        auto_start: { enabled: false, exe_path: "", script_path: "", model_dir: "", port: 8009, threads: 8, boot_wait_ms: 20000 } },
      timeout_ms: 1200, min_confidence: 0.35, min_margin: 0.25,
      // 预优化默认关闭：先用关闭态验"开关关着时字段不生效"，
      // 再打开验 UI 能提交并回填。
      prompt_refine: { enabled: false, provider_id: null, model: null, timeout_ms: 2000, max_chars: 2000, clarity_noul: 0.72, min_chars: 24 },
    },
    search: { enabled: true, backend: "tavily", searxng_url: null, max_results: 5, timeout_ms: 8000, inject_as: "system", query_cache_ttl_secs:0,coalesce_queries:false,source_min_interval_ms:0,free_search_scope:"web",free_search_locale:"source_default",free_proxy_url:null,page_text_enabled:false },
    local_models: {
      enabled: true, probe_timeout_ms: 2000,
      endpoints: [
        { id: "ollama", label: "Ollama", base_url: "http://127.0.0.1:11434", kind: "ollama" },
        { id: "lmstudio", label: "LM Studio", base_url: "http://127.0.0.1:1234", kind: "open_ai_compatible" },
        { id: "dead", label: "已停止的服务", base_url: "http://127.0.0.1:1", kind: "open_ai_compatible" },
      ],
    },
  };
  window.__fixtureBridges = [
    { kind: "qoder", options: { port: 8790, cdp_port: 0, client_path: "" }, reachable: true, ready: true, managed: false, pid: null, models: ["auto"], runtime_ready: true, cli_path: "C:/fixture/qodercn.exe", error: null, model_call_verified: false },
    { kind: "workbuddy", options: { port: 8791, cdp_port: 9224, client_path: "" }, reachable: true, ready: true, managed: false, pid: null, models: ["deepseek-v3"], runtime_ready: true, cli_path: null, error: null, model_call_verified: false },
    { kind: "trae", options: { port: 8792, cdp_port: 9226, client_path: "" }, reachable: false, ready: false, managed: false, pid: null, models: [], runtime_ready: true, cli_path: null, error: "桥接未启动", model_call_verified: false },
  ];
  window.__fixtureXray = { settings: { http_port: 17891, socks_port: 17892 }, kernel_ready: true, profile_ready: false, running: false, pid: null, version: "v26.3.27", protocol: null, proxy_url: "http://127.0.0.1:17891" };
  window.__fixtureVpnStatus = {
    settings: { kernel_path: "", mixed_port: 17890, controller_port: 17909 },
    running: false, kernel_ready: false, profile_ready: false, pid: null, version: null,
    proxy_url: "http://127.0.0.1:17890", mode: "rule", error: null,
  };
  // 外部 VPN（mojie）只读快照的夹具。数值取自本机真机实测，便于肉眼核对卡片。
  window.__fixtureExternalVpnStatus = {
    available: true,
    config_path: "C:/fixture/mojie/config.yaml",
    controller: "127.0.0.1:18606",
    kernel: "v1.19.20",
    quota: "708.67 GB",
    subscription: { upload_bytes: 21606895115, download_bytes: 22775131682, total_bytes: 805306368000, expire_at: null },
    expire: "长期有效",
    current: "新加坡-优化-GPT",
    delay_ms: 4019,
    nodes: [
      { name: "香港HK-HY2", kind: "Hysteria2", delay_ms: 351 },
      { name: "台湾-优化", kind: "Vmess", delay_ms: 513 },
      { name: "新加坡-优化-GPT", kind: "Vmess", delay_ms: 4019 },
    ],
    up_kbps: 1.8,
    down_kbps: 48.2,
    error: null,
  };
  window.__fixtureBenefitTokens = {};
  window.__fixtureBenefitSessions = {};
  window.__fixtureBenefitRuns = [];
  window.__fixtureBenefitClaimed = {};
  window.__fixtureBenefitQueries = 0;
  const benefitAuthSource = account => {
    const key = `${account.platform}:${account.id}`, has = !!window.__fixtureBenefitTokens[key], session = window.__fixtureBenefitSessions[key];
    return { account_id: account.id, platform: account.platform, source: has ? session ? "saved_session" : "saved_token" : "none", source_revision: `fixture-${key}-${has}`, identity: session?.identity ?? null, access_expires_at_ms: null, expiry_unknown: false, candidate_identity: null, candidate_eligible: false, candidate_access_expires_at_ms: null, candidate_expiry_unknown: false, can_restore: false, previous_present: false, error_code: null, message: null };
  };
  const benefitOverview = () => {
    const config = window.__fixtureConfig.benefits;
    return { enabled: config.enabled, auto_claim: config.auto_claim, auto_claim_after_hour: config.auto_claim_after_hour, auto_claim_after_minute: config.auto_claim_after_minute, auto_claim_timezone: config.auto_claim_timezone,
      checked_at: "2026-10-10T03:00:00Z", accounts: config.accounts.map(account => {
        const hasToken = Boolean(window.__fixtureBenefitTokens[`${account.platform}:${account.id}`]);
        const query = config.enabled && account.enabled && hasToken;
        if (query) window.__fixtureBenefitQueries++;
        const error = query && window.__fixtureBenefitAccountError ? "平台凭据被拒，请更新 Token。" : null;
        const claimed = Boolean(window.__fixtureBenefitClaimed[`${account.platform}:${account.id}`]);
        return { account_id: account.id, platform: account.platform, label: account.label, enabled: account.enabled,
          auth_source: benefitAuthSource(account), has_token: hasToken, token_masked: hasToken ? "********" : null, error,
          session_account: query ? window.__fixtureBenefitSessions[`${account.platform}:${account.id}`]??null : null,
          capabilities: { query: true, manual_claim: true, auto_claim: true, scope: "活动赠送权益" },
          last_run: window.__fixtureBenefitRuns.find(run => run.account_id === account.id) ?? null,
          status: !query || error ? null : { platform: account.platform, claimable: !claimed, source: "Qoder 活动接口", warnings: ["活动状态以逐条结果为准。"], checked_at: "2026-10-10T03:00:00Z", campaigns: [
            { campaign_id: "permanent", campaign_key: "permanent-gift", claim_status: "CLAIMED", action_type: "CLAIM_BENEFIT", amount: null, kind: null, valid_days: null, start_at: null, end_at: null },
            { campaign_id: "daily", campaign_key: "daily-20261010", claim_status: claimed ? "CLAIMED" : "CLAIMABLE", action_type: "CLAIM_BENEFIT", amount: 100, kind: "CREDITS", valid_days: 30, start_at: 1791597600, end_at: 1791683940 },
          ] },
        };
      }) };
  };
  window.__fixtureManagedKernelPath = "C:/fixture/managed/mihomo.exe";
  window.__fixtureVpnKernelInstalled = false;
  window.__fixtureVpnKernelSupported = true;
  window.__fixtureVpnPreviousKernel = null;
  window.__fixtureVpnKernelPending = false;
  const vpnKernelInfo = () => ({
    supported: window.__fixtureVpnKernelSupported,
    version: "v1.19.32",
    installed: window.__fixtureVpnKernelInstalled,
    managed: window.__fixtureVpnStatus.settings.kernel_path === window.__fixtureManagedKernelPath,
    can_rollback: window.__fixtureVpnStatus.settings.kernel_path === window.__fixtureManagedKernelPath && Boolean(window.__fixtureVpnPreviousKernel),
    license_url: "https://github.com/MetaCubeX/mihomo/blob/v1.19.32/LICENSE",
    source_url: "https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.32",
  });
  const gatewayDiagnostics = () => {
    const config = window.__fixtureConfig;
    const providers = window.__fixtureProviders;
    const keys = window.__fixtureRemoteKeys;
    const budgets = keys.filter(key => key.enabled && key.monthly_budget_micros > 0);
    const budgetCounts = { USD: 0, CNY: 0, unknown: 0 };
    budgets.forEach(key => { const parsed = key.budget_currency.toUpperCase(); const currency = ["USD", "CNY"].includes(parsed) ? parsed : "unknown"; budgetCounts[currency]++; });
    const proxy = config.http_proxy;
    const managedProxy = new URL(window.__fixtureVpnStatus.proxy_url).toString();
    return {
      schema_version: 1, generated_at: "2026-10-09T12:00:00Z", overall: "error",
      checks: [
        { id: "providers", status: "ok", title: "供应商配置", detail: "本地配置可读，启用供应商具备模型映射。" },
        { id: "cache", status: "unknown", title: "精确响应缓存", detail: "缓存当前关闭，尚无命中样本。" },
        { id: "vpn", status: "warning", title: "VPN 内核", detail: "VPN 内核已停止；未绑定受管代理。" },
        { id: "access", status: "error", title: "访问配置检查示例", detail: "存在需要处理的本地配置项；本次检查未调用模型。" },
      ],
      summary: {
        providers_total: providers.length, providers_enabled: providers.filter(provider => provider.enabled).length,
        providers_disabled: providers.filter(provider => !provider.enabled).length,
        models_enabled: providers.filter(provider => provider.enabled).flatMap(provider => provider.models).filter(model => model.enabled).length,
        cache_enabled: config.cache.enabled, cache_capacity: config.cache.capacity, cache_ttl_secs: config.cache.ttl_secs,
        cache_entries: 0, cache_hits: 0, cache_misses: 0,
        remote_keys_enabled: keys.filter(key => key.enabled).length, budgeted_keys: budgets.length,
        budget_currency_counts: Object.entries(budgetCounts).map(([currency, count]) => ({ currency, count })),
        vpn_running: window.__fixtureVpnStatus.running,
        proxy_mode: !proxy ? "none" : new URL(proxy).toString() === managedProxy ? "managed_vpn" : "external",
      },
    };
  };
  window.__fixtureVpnProxies = [
    { name: "代理选择", kind: "Selector", now: "示例节点 A", members: ["示例节点 A", "示例节点 B"] },
    { name: "自动测速", kind: "URLTest", now: "示例节点 A", members: ["示例节点 A", "示例节点 B"] },
  ];
  // D2 能力账本：三种情形各一条 —— 真冲突、多来源但一致、只有单一来源。
  // 「一致」那条是必须的：把「两个来源说了同一个值」也标成冲突，
  // 会让用户去处理一个根本不存在的问题。
  window.__fixtureCapabilities = {
    "openrouter/openrouter/free": {
      values: {
        coding: { manual: { value: 0.9, source: "manual" }, community: { value: 0.4, source: "community" } },
        reasoning: { manual: { value: 0.7, source: "manual" } },
      },
    },
    "anthropic/claude-sonnet": {
      values: {
        reasoning: { manual: { value: 0.8, source: "manual" }, catalog: { value: 0.8, source: "catalog" } },
      },
    },
  };
  // A5 运行时清单。夹具里**故意不包含** "ghost" —— 好让
  // 「runtime_id 指向一个不存在的运行时」这条分支真的被渲染出来
  // （它是最容易被写成静默的那种情况：只显示 id 而不说找不到）。
  window.__fixtureAgentRuntimes = [
    { id: "codex-work", kind: "codex", label: "Codex（工作）", options: null, enabled: true,
      created_at: "2026-10-01T00:00:00Z", updated_at: "2026-10-01T00:00:00Z" },
  ];
  // D5 前沿视图：四条覆盖三种情形 —— 两个互不支配的前沿点、
  // 一个**三维全缺**的点（数据不足，不是被支配）、一个被完全支配的点。
  // 第三条尤其不能省：少了它，「把 null 当 0」的实现照样全绿。
  window.__fixturePareto = {
    points: [
      { id: "openrouter/openrouter/free", label: "OpenRouter · openrouter/free", quality: 0.8, speed: 120, unit_price: 1.5, currency: "usd" },
      { id: "anthropic/claude-sonnet", label: "Anthropic · claude-sonnet", quality: 0.95, speed: 40, unit_price: 12, currency: "usd" },
      { id: "ollama/qwen-local", label: "本地 Ollama · qwen-local", quality: null, speed: null, unit_price: null, currency: null },
      { id: "multimodal/vision-model", label: "多模态服务 · vision-model", quality: 0.5, speed: 30, unit_price: 20, currency: "usd" },
    ],
    front: ["openrouter/openrouter/free", "anthropic/claude-sonnet", "ollama/qwen-local"],
    dominated_by: { "multimodal/vision-model": ["anthropic/claude-sonnet"] },
    currency_note: null,
  };
  // D5 打分分解：三条覆盖三种情形 —— 正常参与、缺数据、不参与。
  // `reason` 由**后端**给（前端不按 raw/weight 自己推），夹具必须照抄这个分工。
  const 因子 = (name, raw, weight, contribution, reason) => ({ name, raw, weight, contribution, reason });
  window.__fixtureExplain = [
    {
      provider_id: "openrouter", provider_name: "OpenRouter", model: "openrouter/free",
      upstream: "vendor/chat:free", score: 0.42, eligible: true, ineligible_reason: null,
      breakdown: {
        exact_match_bonus: 1, total: 0.42,
        factors: [
          因子("health", 1, 0.35, 1, "已按权重计入"),
          因子("headroom", 1, 0.25, 1, "已按权重计入"),
          因子("capability", 0.6, 0.2, 0.903, "已按权重计入"),
          因子("latency", null, 0.2, 1, "没有数据，不参与打分（按 1.0 处理，不是 0 分）"),
          因子("intent_fit", null, 0, 1, "没有数据，不参与打分（按 1.0 处理，不是 0 分）"),
          因子("cost", null, 0, 1, "权重为 0，没有参与"),
          因子("efficiency", null, 0, 1, "权重为 0，没有参与"),
        ],
      },
    },
    {
      provider_id: "ollama", provider_name: "本地 Ollama", model: "qwen-local",
      upstream: "qwen-local", score: 0.9, eligible: false, ineligible_reason: "额度已耗尽",
      breakdown: {
        exact_match_bonus: 1, total: 0.9,
        factors: [
          因子("health", 1, 0.35, 1, "已按权重计入"),
          因子("headroom", 0, 0.25, 0, "已按权重计入"),
        ],
      },
    },
  ];
  window.__fixtureSearchKey = { masked: "tvly-****-abc", configured: true };  // 搜索设置快照。`get_search_settings` 与 `update_search_settings` 共用它，
  // 这样"保存后重新打开页面设置仍是新值"这条断言才不是自说自话。
  let searchConfiguration = "", searchGeneration = 0;
  const searchSettings = () => {
    const s = window.__fixtureConfig.search;
    const snapshot = JSON.stringify(s);
    if (snapshot !== searchConfiguration) { searchConfiguration = snapshot; searchGeneration++; }
    // 必须与 commands.rs 的 matches!(Tavily | Brave) 同一套口径：
    // 白名单判定，不是「除 DuckDuckGo 外都要 Key」。新加免 Key 后端时
    // 只有白名单写法不会漏 —— 实测踩过：夹具写成 `!== "duckduckgo"`，
    // 必应中国（免 Key）会被误报成需要 Key，断言跟着一起错。
    const needsKey = s.backend === "tavily" || s.backend === "brave";
    return { pause_scope: searchGeneration.toString(16).padStart(32, "0"), enabled: s.enabled, backend: s.backend, searxng_url: s.searxng_url, max_results: s.max_results, timeout_ms: s.timeout_ms, inject_as: s.inject_as, api_key_masked: window.__fixtureSearchKey.masked, has_key: window.__fixtureSearchKey.configured, backend_needs_key: needsKey,query_cache_ttl_secs:s.query_cache_ttl_secs??0,coalesce_queries:s.coalesce_queries??false,source_min_interval_ms:s.source_min_interval_ms??0,free_search_scope:s.free_search_scope??"web",free_search_scopes:["web","npm_packages","hacker_news"],free_search_locale:s.free_search_locale??"source_default",free_search_locales:["source_default","cn_zh","us_en","gb_en"],free_proxy_url:s.free_proxy_url??null,page_text_enabled:s.page_text_enabled??false,resources:{schema_version:1,entries:0,inflight:0,cache_hits:0,cache_misses:0,coalesced:0,queries_started:0,rejected:0} };
  };
  window.__fixtureSaved = [];
  if (empty) window.__fixtureProviders = [];
  window.__fixtureCalls = [];
  // 本地模型 / 智能模式 / 联网搜索的夹具。
  //
  // **这个块必须完整**：页面是 `cfg.smart_routing.enabled` 这种直接解构，
  // 缺一个字段就是运行时报错而不是"显示为空"。夹具少给字段，
  // 冒烟测试就测不到页面，而测试全绿看起来像页面是好的。
  //
  // 命令名与 `src/api.ts` 逐一对应；改后端命令名时这里必须同步，
  // 否则冒烟会抛 `Unexpected fixture IPC` 而不是安静地跳过。
  window.__fixtureLocalRuntimes = [
    { id: "ollama", label: "Ollama", base_url: "http://127.0.0.1:11434", kind: "ollama", reachable: true, version: "0.35.1", model_count: 2, error: null },
    { id: "lmstudio", label: "LM Studio", base_url: "http://127.0.0.1:1234", kind: "open_ai_compatible", reachable: true, version: null, model_count: 1, error: null },
    // 不可达端点：界面上必须显示原因，不能只显示一个「不可达」。
    { id: "dead", label: "已停止的服务", base_url: "http://127.0.0.1:1", kind: "open_ai_compatible", reachable: false, version: null, model_count: 0, error: "连接被拒绝（127.0.0.1:1）" },
  ];
  // 能力位刻意不一致：同族的 q4_K_M 有 vision，q3 没有。
  // 两者都列出来，才能验「能力保守」这条规则在界面上是真的按上游元数据走。
  const localModel = (upstream, extra = {}) => ({
    upstream, alias: upstream.split("/").pop(), context_window: 40960,
    supports_tools: true, supports_vision: false, supports_audio: false, supports_video: false,
    supports_thinking: true, supports_stream: true, model_type: "chat",
    meta: { runtime: "ollama", family: null, parameter_size: "27B", quantization: null, disk_bytes: 17_760_000_000, capabilities: ["completion", "tools", "thinking"] },
    ...extra,
  });
  window.__fixtureLocalModels = {
    ollama: [
      localModel("qwen3.8:27b-q4_K_M", { supports_vision: true, meta: { runtime: "ollama", family: null, parameter_size: "27B", quantization: "Q4_K_M", disk_bytes: 17_760_000_000, capabilities: ["completion", "vision", "tools", "thinking"] } }),
      localModel("batiai/qwen3.8-27b:q3", { meta: { runtime: "ollama", family: null, parameter_size: "27B", quantization: "Q3", disk_bytes: 13_300_000_000, capabilities: ["completion", "tools", "thinking"] } }),
    ],
    lmstudio: [
      localModel("local-model", { context_window: 8192, supports_tools: false, supports_thinking: false, meta: { runtime: "openai-compatible", family: null, parameter_size: null, quantization: null, disk_bytes: null, capabilities: [] } }),
    ],
  };
  window.__fixtureJevPreview = [
    { name: "complexity", kind: "choice", detail: "simple 0.20 / moderate 0.60 / complex 0.20 · 置信度 0.60" },
    { name: "clarity", kind: "noul", detail: "0.10" },
  ];
  // Jev 原始判定试跑：返回 heuristic + 弃权原因，这正是本机的真实形态。
  window.__fixtureJevProbe = {
    classifier: "heuristic",
    intent: { class: "simple", complexity: 8, needs_web: false, needs_refine: false, classifier: "heuristic", jev_note: "置信度不足，已弃权", jev_evidence: null },
    jev_note: "置信度不足，已弃权",
    jev_evidence: { complexity: { choice: "simple", confidence: 0.117, probabilities: { simple: 0.55, moderate: 0.30, complex: 0.15 } } },
  };
  // CLI 检测夹具：覆盖 npm 与官方脚本两类来源，以及已安装 / 未安装 / 可更新 / 缺前置条件等分支。
  const cliTool = (id, label, source, installTarget, installed, version, latest, canInstall = true) => ({
    id, label, installed,
    path: installed ? `C:/Users/fixture/AppData/Roaming/npm/${id}.cmd` : null,
    version, source, install_target: installTarget,
    docs_url: `https://fixture.test/${id}`,
    can_install: canInstall,
    install_command: source === "npm"
      ? `npm install -g ${installTarget}@latest`
      : `irm https://fixture.test/${id}/install.ps1 | iex`,
    latest_version: latest,
    update_available: installed && version !== null && latest !== null && version !== latest,
    check_error: null,
  });
  window.__fixtureCliTools = [
    cliTool("claude_code", "Claude Code", "npm", "@anthropic-ai/claude-code", true, "2.0.0", null),
    cliTool("codex", "Codex CLI", "npm", "@openai/codex", true, "0.44.0", null),
    cliTool("gemini_cli", "Gemini CLI", "npm", "@google/gemini-cli", false, null, null),
    // 缺前置条件（例如本机没有 npm）时必须禁用按钮并在卡片上说明原因。
    cliTool("continue_cli", "Continue CLI", "npm", "@continuedev/cli", false, null, null, false),
    cliTool("grok_build", "Grok Build", "script", "官方安装脚本", false, null, null),
    cliTool("cursor_cli", "Cursor CLI", "script", "官方安装脚本", true, "2026.9.1", null),
  ];
  // 未安装的 npm 工具也要能看到将安装的版本；脚本类没有可比的版本。
  const latestByTool = { claude_code: "2.1.97", codex: "0.44.0", gemini_cli: "0.59.0" };
  window.__fixtureCliToolsWithUpdates = window.__fixtureCliTools.map(item => {
    const latest = latestByTool[item.id] ?? null;
    return { ...item, latest_version: latest, update_available: item.installed && item.version !== null && latest !== null && item.version !== latest };
  });
  // 用量页夹具：一条含两次降级尝试的成功请求，一条 429 全败请求，一条未计价请求。
  // 金额刻意不同币种，验证界面分币种展示而不是相加。
  window.__fixtureStats = {
    window: "24h", total_requests: 3, today_requests: 3, success_rate: 2 / 3,
    avg_latency_ms: 320, latency_sample_count: 3, latency_p50_ms: 220, latency_p95_ms: 410,
    total_fallbacks: 2, fallback_request_count: 2, fallback_rate: 2 / 3,
    total_prompt_tokens: 1234, total_completion_tokens: 567,
    provider_distribution: [
      { provider_id: "openrouter", provider: "OpenRouter", requests: 2, successful_requests: 2, prompt_tokens: 1200, completion_tokens: 500, fallback_attempts: 1 },
    ],
    spend: {
      today: [{ currency: "usd", cost: 0.0123, requests: 1 }],
      days7: [{ currency: "usd", cost: 0.0123, requests: 1 }, { currency: "cny", cost: 1.5, requests: 1 }],
      days30: [{ currency: "usd", cost: 0.0123, requests: 1 }, { currency: "cny", cost: 1.5, requests: 1 }],
      unpriced_requests_30d: 1,
      daily: [{ day: "2026-09-12", currency: "usd", cost: 0.0123, requests: 1 }],
      by_provider: [{ provider_id: "openrouter", provider: "OpenRouter", model: null, currency: "usd", cost: 0.0123, requests: 1, prompt_tokens: 1000, completion_tokens: 200 }],
      by_model: [{ provider_id: "openrouter", provider: "OpenRouter", model: "vendor/chat:free", currency: "usd", cost: 0.0123, requests: 1, prompt_tokens: 1000, completion_tokens: 200 }],
      note: "按模型配置的价格 × 实际 token 本地估算，按 UTC 自然日聚合；不是上游账单，请以厂商账单为准。",
    },
  };
  window.__fixtureRequests = [
    { ts: 1789000000, client: "local-unified-key", requested_model: "auto", routed_provider: "openrouter", routed_model: "vendor/chat:free",
      status: 200, latency_ms: 410, prompt_tokens: 1000, completion_tokens: 200, fallback_attempts: 1, error: null,
      cost: 0.0123, currency: "usd", rate_label: "谷时 · 输入≥272K 档", estimated_prompt_tokens: 1450,
      attempts: [
        { provider_id: "bad", provider: "限流服务", model: "vendor/chat:free", status: 429, reason: "上游返回 HTTP 429: rate limit exceeded for this key", latency_ms: 130, ok: false, retryable: true },
        { provider_id: "openrouter", provider: "OpenRouter", model: "vendor/chat:free", status: null, reason: null, latency_ms: 280, ok: true, retryable: false },
      ] },
    { ts: 1788999000, client: "local-unified-key", requested_model: "auto", routed_provider: null, routed_model: null,
      status: 401, latency_ms: 90, prompt_tokens: 0, completion_tokens: 0, fallback_attempts: 0, error: "auth_failed",
      cost: null, currency: null, rate_label: null, estimated_prompt_tokens: null,
      attempts: [
        { provider_id: "expired", provider: "失效密钥服务", model: "vendor/chat:free", status: 401, reason: "上游返回 HTTP 401: invalid api key", latency_ms: 90, ok: false, retryable: false },
      ] },
    { ts: 1788998000, client: "local-unified-key", requested_model: "auto", routed_provider: "ollama", routed_model: "qwen-local",
      status: 200, latency_ms: 220, prompt_tokens: 234, completion_tokens: 67, fallback_attempts: 0, error: null,
      cost: null, currency: null, rate_label: null, estimated_prompt_tokens: 210, attempts: null },
  ];
  const makeAuditV2 = function auditV2Fixture(inputRows, filter = {}, options = {}) {
  const limits = { record_bytes: 256 * 1024, payload_bytes: 8 * 1024 * 1024 };
  const tokenFields = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'reasoning_tokens'];
  const reasons = ['record_limit', 'payload_budget', 'unsupported_type', 'decode_error', 'json_invalid', 'shape_invalid', 'native_limit'];
  const clone = value => structuredClone(value);
  const unavailable = (row, body) => ({ ...row, schema_version: 2, attempts: [], native_usage: undefined,
    prompt_tokens: null, completion_tokens: null, cost: null, currency: null, rate_label: null,
    attempts_body: body, usage_evidence: { kind: 'unavailable' } });
  const metadataRows = inputRows.map((raw, index) => {
    const row = { id: index + 1, session_id: 'sess-fixture', route_intent: 'simple', route_classifier: 'heuristic',
      route_search: null, route_search_hits: null, route_refined: false, route_refine_note: null,
      access_key_id: null, refined_prompt: null, trace_id: null, ...clone(raw) };
    // Tests may supply a fully explicit v2 DTO, including deliberately omitted
    // bodies. Preserve that evidence rather than infer a legacy scalar fallback.
    if (row.schema_version === 2) {
      if (!row.attempts_body || !row.usage_evidence) throw new Error('Synthetic v2 row lacks explicit body/evidence');
      return row;
    }
    const native = row.native_usage;
    const attempts = Array.isArray(row.attempts) ? row.attempts : [];
    const body = row.fixture_attempts_body || (native || Array.isArray(row.attempts)
      ? { state: 'available', reason: null, byte_length: new TextEncoder().encode(JSON.stringify(attempts)).length }
      : { state: 'absent', reason: null, byte_length: null });
    delete row.fixture_attempts_body;
    if (body.state !== 'available') return unavailable(row, body);
    return { ...row, schema_version: 2, attempts, attempts_body: body,
      prompt_tokens: native ? native.prompt_tokens : row.prompt_tokens,
      completion_tokens: native ? native.completion_tokens : row.completion_tokens,
      cost: native ? null : row.cost, currency: native ? null : row.currency, rate_label: native ? null : row.rate_label,
      usage_evidence: native ? { kind: 'native', native: clone(native) } : { kind: 'legacy_unverified' } };
  });
  const matches = row => {
    if (typeof filter.from_ts === 'number' && row.ts < filter.from_ts) return false;
    if (typeof filter.to_ts === 'number' && row.ts > filter.to_ts) return false;
    if (filter.provider && row.routed_provider !== filter.provider) return false;
    if (filter.model && row.routed_model !== filter.model) return false;
    if (filter.only_errors && row.error == null) return false;
    if (filter.only_fallbacks && !(row.fallback_attempts > 0)) return false;
    if (filter.currency && row.currency !== filter.currency) return false;
    if (typeof filter.min_cost === 'number' && !(row.cost !== null && row.cost >= filter.min_cost)) return false;
    if (typeof filter.max_cost === 'number' && !(row.cost !== null && row.cost <= filter.max_cost)) return false;
    if (filter.trace_id && row.trace_id !== filter.trace_id) return false;
    if (filter.status) {
      const status = String(filter.status).toLowerCase(), family = /^([1-5])xx$/.exec(status);
      if (family ? row.status == null || Math.floor(row.status / 100) !== Number(family[1]) : String(row.status) !== status) return false;
    }
    return true;
  };
  const filtered = metadataRows.filter((_row, index) => matches(inputRows[index]));
  const bound = rows => {
    let bytes = 0;
    return rows.map(row => {
      if (row.attempts_body.state !== 'available') return clone(row);
      const length = row.attempts_body.byte_length ?? 0;
      if (length > limits.record_bytes) return unavailable(row, { state: 'omitted', reason: 'record_limit', byte_length: length });
      bytes += length;
      if (bytes > limits.payload_bytes) return unavailable(row, { state: 'omitted', reason: 'payload_budget', byte_length: length });
      return clone(row);
    });
  };
  const fieldCoverage = (rows, field, nativeOnly = false) => {
    const relevant = nativeOnly ? rows.filter(row => row.usage_evidence.kind === 'native') : rows;
    const coverage = { known_subtotal: 0, known_requests: 0, unknown_requests: 0, overflowed: false };
    for (const row of relevant) {
      const native = row.usage_evidence.kind === 'native' ? row.usage_evidence.native : null;
      const value = native?.reason === 'personal_test_unverified' ? null : native?.[field];
      if (Number.isSafeInteger(value) && value >= 0) {
        coverage.known_requests++;
        if (!Number.isSafeInteger(coverage.known_subtotal + value)) coverage.overflowed = true;
        else coverage.known_subtotal += value;
      } else coverage.unknown_requests++;
    }
    return nativeOnly ? coverage : { ...coverage,
      reliable_total: coverage.unknown_requests === 0 && !coverage.overflowed ? coverage.known_subtotal : null };
  };
  const accumulate = rows => {
    const body = { available_requests: 0, absent_requests: 0, omitted_requests: 0,
      ...Object.fromEntries(reasons.map(reason => [`${reason}_requests`, 0])) };
    const native = { legacy_requests: 0, native_requests: 0, complete_requests: 0, partial_requests: 0,
      missing_requests: 0, invalid_requests: 0, normalized_requests: 0, unpriced_requests: 0, reference_fees: [] };
    const coverage = { legacy_unverified_requests: 0, unavailable_requests: 0, version_unsupported_requests: 0,
      body, native_usage: native, api_reference_fee_unknown_requests: 0 };
    const fees = new Map();
    for (const row of rows) {
      body[`${row.attempts_body.state}_requests`]++;
      if (row.attempts_body.reason) body[`${row.attempts_body.reason}_requests`]++;
      if (row.usage_evidence.kind === 'legacy_unverified') { coverage.legacy_unverified_requests++; native.legacy_requests++; }
      else if (row.usage_evidence.kind === 'unavailable') coverage.unavailable_requests++;
      else {
        const usage = row.usage_evidence.native;
        native.native_requests++;
        if (`${usage.state}_requests` in native) native[`${usage.state}_requests`]++;
        if (usage.validity === 'state_normalized') native.normalized_requests++;
        if (usage.reason === 'version_unsupported') coverage.version_unsupported_requests++;
        const fee = usage.reason === 'personal_test_unverified' ? null : usage.reference_fee;
        if (fee) {
          const total = fees.get(fee.currency) || { currency: fee.currency, min: 0, max: 0, priced_requests: 0, range_requests: 0, overflowed: false };
          total.min += fee.min; total.max += fee.max; total.priced_requests++;
          if (fee.min !== fee.max) total.range_requests++;
          if (!Number.isFinite(total.min) || !Number.isFinite(total.max)) total.overflowed = true;
          fees.set(fee.currency, total);
        } else native.unpriced_requests++;
      }
      if (row.usage_evidence.kind !== 'native' || !row.usage_evidence.native.reference_fee || row.usage_evidence.native.reason === 'personal_test_unverified') coverage.api_reference_fee_unknown_requests++;
    }
    native.reference_fees = [...fees.values()];
    for (const field of tokenFields) { coverage[field] = fieldCoverage(rows, field); native[field] = fieldCoverage(rows, field, true); }
    return coverage;
  };
  const bounded = bound(filtered);
  const groups = byModel => {
    const result = new Map();
    for (const row of bounded) {
      const key = JSON.stringify([row.routed_provider, ...(byModel ? [row.routed_model] : [])]);
      if (!result.has(key)) result.set(key, []);
      result.get(key).push(row);
    }
    return [...result.values()].map(rows => ({ provider_id: rows[0].routed_provider,
      ...(byModel ? { model: rows[0].routed_model } : {}), usage_coverage: accumulate(rows) }));
  };
  // Journal entries have their own created-at time scope and never inherit
  // provider/model/status/currency filters or inflate request_count.
  const journal = (options.journalEntries || []).filter(entry =>
    (typeof filter.from_ts !== 'number' || entry.created_at >= filter.from_ts) &&
    (typeof filter.to_ts !== 'number' || entry.created_at <= filter.to_ts));
  const journal_counts = { scope: 'intent_created_at', from_ts: filter.from_ts ?? null, to_ts: filter.to_ts ?? null,
    total_entries: journal.length, unassociated_entries: journal.filter(entry => entry.audit_request_id == null).length,
    unknown_unassociated_entries: journal.filter(entry => entry.audit_request_id == null && entry.delivery_state === 'unknown').length,
    known_not_sent_entries: journal.filter(entry => entry.delivery_state === 'known_not_sent').length,
    unreviewed_known_not_sent_entries: journal.filter(entry => entry.delivery_state === 'known_not_sent' && !entry.reviewed).length,
    linked_body_missing_entries: journal.filter(entry => entry.audit_request_id != null && entry.linked_request_missing).length };
  const stats = { schema_version: 2, request_count: filtered.length,
    successful_requests: filtered.filter(row => row.error == null && row.status >= 200 && row.status < 300).length,
    fallback_requests: filtered.filter(row => row.fallback_attempts > 0).length, usage_coverage: accumulate(bounded),
    limits, by_provider: groups(false), by_model: groups(true), journal_counts };
  const offset = filter.offset ?? 0, limit = filter.limit ?? 100;
  const pageRows = bound(filtered.slice(offset, offset + limit));
  const page = { schema_version: 2, rows: pageRows, total: filtered.length, truncated: offset + pageRows.length < filtered.length,
    limits, usage_coverage: accumulate(pageRows) };
  return { page, stats, rows: bounded };
};
  window.__fixtureAuditV2 = makeAuditV2;
  window.__fixtureJournalEntries = [
    {created_at:1789000000,audit_request_id:null,delivery_state:"unknown"},
    {created_at:1788999000,audit_request_id:null,delivery_state:"known_not_sent",reviewed:false},
    {created_at:1788998000,audit_request_id:99,delivery_state:"unknown",linked_request_missing:true},
  ];
  // 桌宠夹具：一个工作中状态、运行中的 CLI 与桌面应用进程各一个、一个已安装宠物包与一个进行中的任务。
  window.__fixturePetStatus = {
    status: "working",
    reason: "[Qoder CLI] 进行中：edit",
    gateway_status: "idle",
    requests_last_minute: 3,
    failed_last_minute: 1,
    installed_pets: [{
      slug: "snow-plum-lillia", display_name: "Snow Plum Lillia", description: "雪梅莉利娅示例宠物", version: "1.1.0",
      spritesheet_file: "spritesheet.webp", directory: "C:/Users/fixture/.petdex/pets/snow-plum-lillia",
    }],
    ai_processes: [
      { tool_id: "codex", tool_label: "Codex CLI", kind: "cli", process_name: "codex.exe", pid: 4321, memory_kb: 56380 },
      { tool_id: "codex_desktop", tool_label: "Codex Desktop", kind: "app", process_name: "ChatGPT.exe", pid: 2468, memory_kb: 474684 },
      { tool_id: "qoder", tool_label: "Qoder CLI", kind: "cli", process_name: "qoder.exe", pid: 6789, memory_kb: 120000 },
      { tool_id: "qoder_ide", tool_label: "Qoder IDE", kind: "app", process_name: "Qoder CN.exe", pid: 5678, memory_kb: 512000 },
    ],
    active_tasks: [
      { tool_id: "qoder", source: "qoder_cli", source_label: "Qoder CLI", project: "C:\\Users\\fixture", session_id: "sess-1", status: "running", detail: "进行中：edit", title: "清理界面乱码与提交历史", last_message: "已完成 configHash 调整；剩余释义卡分层与跨术借用门禁仍待收尾。", deep_link: null, updated_at: 1789000000 },
      { tool_id: "codex_desktop", source: "codex", source_label: "Codex Desktop", project: "D:\\Java\\GitHub\\llm-auto", session_id: "sess-codex", status: "running", detail: "任务进行中", title: "完善桌宠任务列表", last_message: "已提取任务标题和最近内容，正在联调任务跳转。", deep_link: "codex://threads/sess-codex", updated_at: 1789000100 },
      { tool_id: "codex_desktop", source: "codex", source_label: "Codex Desktop", project: "D:\\Java\\GitHub\\llm-auto", session_id: "sess-codex-2", status: "done", detail: "任务已完成", title: "检查窗口定位回归", last_message: "定位 Qoder 与 Codex 桌面窗口通过。", deep_link: "codex://threads/sess-codex-2", updated_at: 1789000200 },
    ],
    pet_window_open: false,
  };
  window.__fixturePetScale = 1;
  window.__fixturePetExpanded = false;
  window.__fixturePetBubbleHidden = false;
  window.__fixturePetBubbleLeft = false;
  // 气泡尺寸公式必须与 src-tauri/src/pet_window.rs 保持一致
  //（行高 66 / 间距 8 / 收起步进 18 / 顶部留白 12 / 底部留白 16）。
  window.__fixturePetLayout = (scale = window.__fixturePetScale) => {
    const visible = window.__fixturePetBubbleCount ?? window.__fixturePetStatus.active_tasks.length;
    const bubbleCount = Math.min(Math.max(visible, 1), 3);
    const expandedStack = !!window.__fixturePetBubblesExpanded;
    const rows = bubbleCount > 1 && !expandedStack
      ? 66 + 18 * (bubbleCount - 1)
      : 66 * bubbleCount + 8 * (bubbleCount - 1);
    const stackHeight = rows + 12 + 16;
    const petHeight = 130 * scale + 12;
    return {
      scale,
      expanded: !!window.__fixturePetExpanded,
      bubble_hidden: !!window.__fixturePetBubbleHidden,
      bubble_left: !!window.__fixturePetBubbleLeft,
      bubble_count: bubbleCount,
      bubble_limit: 3,
      bubbles_expanded: expandedStack,
      width: window.__fixturePetExpanded || !window.__fixturePetBubbleHidden ? 120 * scale + 8 + 340 : 120 * scale,
      height: window.__fixturePetExpanded
        ? Math.max(petHeight, 372)
        : window.__fixturePetBubbleHidden
          ? petHeight
          : Math.max(petHeight, stackHeight),
      window_open: !!window.__fixturePetWindowOpen,
    };
  };
  // 1×1 透明 PNG：桌宠窗口只需要能解码的图片，验证动画逻辑而不依赖真实素材。
  window.__fixturePetAsset = {
    slug: "snow-plum-lillia", display_name: "Snow Plum Lillia", columns: 8, rows: 9, cell_width: 192, cell_height: 208,
    animations: {
      idle: { row: 0, delays_ms: [120, 120] }, running: { row: 7, delays_ms: [120, 120] },
      failed: { row: 5, delays_ms: [120, 120] }, jumping: { row: 4, delays_ms: [120, 120] },
    },
    spritesheet_data_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  };
  const session = (id, title, compactCount = 0) => ({ id, title, snapshot_id: compactCount ? "snapshot-fixture" : null, sticky_provider_id: "openrouter", sticky_model: "vendor/chat:free", sticky_expires_at: null, total_tokens: 24680, compact_count: compactCount, summary: compactCount ? "任务目标：完善通用网关的会话界面。\n已完成：保留上下文、工具交换与降级处理。\n下一步：验证长文本排版和快速切换。" : null, created_at: "2026-09-10T08:00:00Z", updated_at: "2026-09-10T08:30:00Z", message_count: 4 });
  window.__fixtureSessions = [session("session-slow", "通用网关长上下文与工具调用验收", 2), session("session-fast", "快速切换验证会话"), session("session-empty", "空会话")];
  const message = (id, role, content, compacted = false) => ({ id, session_id: "session-slow", role, content, tool_calls: null, tool_call_id: null, name: null, routed_provider: role === "assistant" ? "OpenRouter" : null, routed_model: role === "assistant" ? "vendor/chat:free" : null, compacted, prompt_tokens: 2000, completion_tokens: 500, created_at: "2026-09-10T08:10:00Z" });
  window.__fixtureMessages = [
    message(1, "user", "请保留任务目标和已确认的配置，并优化这个较长的上下文页面。".repeat(20), true),
    { ...message(2, "assistant", "开始检查配置文件。", true), tool_calls: JSON.stringify([{ id: "call-fixture", type: "function", function: { name: "read_config", arguments: '{"path":"example/config.toml"}' } }]) },
    { ...message(3, "tool", "读取结果：配置有效。\n" + "路径/".repeat(140), true), tool_call_id: "call-fixture", name: "read_config" },
    message(4, "assistant", "这里是最新的完整答复。\n\n" + "长文本应保留换行，在有限宽度内自然换行；工具调用记录可单独展开。\n".repeat(24)),
  ];
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  // Both transports share the hold and input recorder. Only a real buffered
  // attempt has a keyed outcome; the legacy streaming/personal ABI stays V1.
  const fixtureChatReply = async (args, buffered = false) => {
    (window.__fixtureChatInputs ??= []).push(structuredClone(args.input));
    if (window.__fixtureChatHold) await new Promise(resolve => { window.__fixtureChatRelease = resolve; });
    if (window.__fixtureChatFailure) {
      const message = "HTTP 503：模拟上游不可用";
      if (buffered) return { kind: "unknown", operation_id: args.requestId, message };
      throw new Error(message);
    }
    return { content: "收到，模型已接入。", reasoning: window.__fixtureChatReasoning ?? null, model: "fixture-model", routed_via: "workbuddy/fixture-model",
      session_id: args.input.session_id, trace_id: "fixture-trace", fallback_attempts: 0, latency_ms: 27,
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 }, cached: false, ...(window.__fixtureChatReplyMetadata ?? {}) };
  };
  window.__TAURI_INTERNALS__ = {
    // @tauri-apps/api 的事件与窗口模块依赖这两个基础设施桩。
    transformCallback: (callback) => { const id = Math.floor(Math.random() * 1e9); window[`_${id}`] = callback; return id; },
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
    invoke: async (cmd, args) => {
    window.__fixtureCalls.push(cmd);
    switch (cmd) {
      case "get_personal_test": return {enabled:false,target:null,trusted_source_ready:false};
      case "qoder_job_status":
      case "qoder_job_prepare":
      case "qoder_job_refresh":
      case "qoder_job_reissue": {
        const key = `${args.region}:${args.accountId}`;
        if (cmd === "qoder_job_reissue") {
          if (!window.__fixtureQdJobExpired?.[key] || window.__fixtureQdReissueAttempted?.[key]) throw Error("synthetic unavailable reissue");
          (window.__fixtureQdReissueAttempted ??= {})[key] = true;
          if (window.__fixtureQdReissueHold) await new Promise(resolve => { window.__fixtureQdReissueRelease = resolve; });
          if (window.__fixtureQdReissueFailure) throw Error("synthetic reissue outcome unknown");
          window.__fixtureQdJobExpired[key] = false;
          (window.__fixtureQdJobs ??= {})[key] = true;
        } else if (cmd !== "qoder_job_status") {
          if (window.__fixtureQdJobFailure) throw Error("synthetic model authentication failure");
          (window.__fixtureQdJobs ??= {})[key] = true;
        }
        const expired = !!window.__fixtureQdJobExpired?.[key];
        return { status: expired ? "expired" : window.__fixtureQdJobs?.[key] ? "prepared" : window.__fixtureQdAccounts?.[key] ? "not_prepared" : "not_logged_in",
          region: args.region, account_id: args.accountId, access_expires_at_ms: expired ? Date.now()-1000 : null, refresh_expires_at_ms: expired ? Date.now()-500 : null,
          can_refresh: !expired && !!window.__fixtureQdJobs?.[key], can_reissue: expired && !window.__fixtureQdReissueAttempted?.[key],
          reissue_attempted: expired && !!window.__fixtureQdReissueAttempted?.[key], attempt_blocked: false, inference_verified: false };
      }
      case "register_qoder_provider": {
        (window.__fixtureQdRegistrations ??= []).push({ region: args.region, account: args.accountId });
        if (window.__fixtureQdRegisterHold) await new Promise(resolve => { window.__fixtureQdRegisterRelease = resolve; });
        if (window.__fixtureQdRegisterFailure) throw Error("synthetic catalog failure");
        return { provider_id: `fixture-${args.region}-${args.accountId}`, runtime_id: `fixture-runtime-${args.region}-${args.accountId}`,
          model_count: args.region === "cn" ? 14 : 17, warnings: ["synthetic unknown cash price"] };
      }
      case "qoder_login_status":
      case "qoder_login_refresh": {
        const key = `${args.region}:${args.accountId}`;
        if (cmd === "qoder_login_refresh" && window.__fixtureQdRefreshFailure) throw Error("synthetic refresh failure");
        const ready = !!window.__fixtureQdAccounts?.[key];
        return { status: ready ? "logged_in" : "not_logged_in", region: args.region, account_id: args.accountId,
          identity: ready ? { display_name: `离线 ${args.region} ${args.accountId}`, masked_email: "f***@example.invalid", captured_at: null } : null,
          can_refresh: ready, access_expires_at_ms: null, refresh_expires_at_ms: null, refresh_attempted: false };
      }
      case "qoder_login_start": {
        const id = `offline-qoder-${(window.__fixtureQdStarts ??= []).length}`;
        window.__fixtureQdStarts.push({ id, region: args.region, account: args.accountId });
        (window.__fixtureQdPending ??= {})[id] = { region: args.region, account: args.accountId };
        if (window.__fixtureQdStartHold) await new Promise(resolve => { window.__fixtureQdStartRelease = resolve; });
        const url = new URL(`https://${args.region === "cn" ? "qoder.cn" : "qoder.com"}/device/selectAccounts`);
        url.searchParams.set("challenge", "a".repeat(43)); url.searchParams.set("challenge_method", "S256");
        url.searchParams.set("nonce", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        url.searchParams.set("machine_id", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
        url.searchParams.set("client_id", "732aef47-9cf2-46a2-95fe-4cebb5d0d1fa");
        if (window.__fixtureQdBadUrl) url.hostname = "example.invalid";
        return { login_id: id, region: args.region, authorization_url: url.href,
          deadline_ms: Date.now() + (window.__fixtureQdDeadlineMs ?? 300000), server_ttl_seconds: null };
      }
      case "qoder_login_poll": {
        const record = window.__fixtureQdPending?.[args.loginId];
        if (!record || record.region !== args.region) throw Error("cancelled or wrong-region synthetic session");
        if (window.__fixtureQdPollHold) await new Promise(resolve => { window.__fixtureQdPollRelease = resolve; });
        if (window.__fixtureQdPollFailure) throw Error("synthetic polling failure");
        const ready = !!window.__fixtureQdAuthorize;
        if (ready) (window.__fixtureQdAccounts ??= {})[`${record.region}:${record.account}`] = true;
        return { status: ready ? "logged_in" : "awaiting_authorization", region: record.region, account_id: record.account,
          identity: ready ? { display_name: `离线 ${record.region} ${record.account}`, masked_email: "f***@example.invalid", captured_at: null } : null,
          can_refresh: ready, access_expires_at_ms: null, refresh_expires_at_ms: null, refresh_attempted: false };
      }
      case "qoder_login_cancel": {
        (window.__fixtureQdCancels ??= []).push({ id: args.loginId, region: args.region });
        if (window.__fixtureQdCancelFailure) throw Error("synthetic cancel failure");
        delete window.__fixtureQdPending?.[args.loginId]; return null;
      }
      case "trae_model_catalog":
        return { account_id: args.accountId, region: "cn", origin: "https://trae-api-cn.mchost.guru", fetched_at_ms: 1792022400000, groups: [], warnings: [] };
      case "trae_native_model_catalog":
        return { account_id: args.accountId, region: "cn", profile_id: "cn-ordinary-3.4.3-aicc20260212-v1", source_function: "solo_work_remote", fetched_at_ms: Date.now(), catalog_revision: "synthetic-native-empty", entries: [], excluded_count: 0, warnings: [] };
      case "register_trae_provider":
        throw Error("Native registration requires the focused synthetic fixture");
      case "trae_login_status":
        return { status: "not_logged_in", account_id: args.accountId, identity: null, can_refresh: false,
          access_expires_at_ms: null, refresh_expires_at_ms: null, refresh_attempted: false };
      case "trae_login_recovery":
        return { account_id: args.accountId, login_preparing: false, refresh_in_flight: false, refresh_interrupted: false, login: null };
      case "trae_login_cancel_recovery":
        return null;
      case "workbuddy_login_status":
      case "workbuddy_login_refresh": {
        const id = args.accountId;
        const accounts = args.region === "cn" ? (window.__fixtureWbCnAccounts ??= {}) : (window.__fixtureWbAccounts ??= {});
        const ready = cmd === "workbuddy_login_refresh" || !!accounts[id];
        return { status: ready ? "authenticated" : "not_logged_in", account_id: id,
          identity: ready ? { display_name: `离线账号 ${id}`, masked_email: null, captured_at: null } : null,
          can_refresh: ready, access_expires_at_ms: null, refresh_expires_at_ms: null, refresh_attempted: false };
      }
      case "workbuddy_login_start": {
        const account = args.accountId;
        const id = `offline-login-${account}-${(window.__fixtureWbStarts ??= []).length}`;
        window.__fixtureWbStarts.push({ id, account, region: args.region ?? "global" });
        (window.__fixtureWbPending ??= {})[id] = account;
        (window.__fixtureWbPendingRegions ??= {})[id] = args.region ?? "global";
        if (window.__fixtureWbStartHold) await new Promise(resolve => { window.__fixtureWbStartRelease = resolve; });
        return { login_id: id, authorization_url: window.__fixtureWbBadUrl ? "https://example.invalid/authorize" : args.region === "cn" ? "https://copilot.tencent.com/login?state=offline-fixture" : "https://www.workbuddy.ai/authorize?state=offline-fixture",
          deadline_ms: Date.now() + (window.__fixtureWbDeadlineMs ?? 300000), server_ttl_seconds: null };
      }
      case "workbuddy_login_poll": {
        const account = window.__fixtureWbPending?.[args.loginId];
        if (!account) throw Error("cancelled synthetic session");
        if (window.__fixtureWbPendingRegions?.[args.loginId] !== (args.region ?? "global")) throw Error("synthetic region mismatch");
        if (window.__fixtureWbPollHold) await new Promise(resolve => { window.__fixtureWbPollRelease = resolve; });
        if (window.__fixtureWbPollFailure) throw Error("synthetic polling failure");
        const ready = !!window.__fixtureWbAuthorize;
        if (ready) (args.region === "cn" ? (window.__fixtureWbCnAccounts ??= {}) : (window.__fixtureWbAccounts ??= {}))[account] = true;
        return { status: ready ? "authenticated" : "awaiting_authorization", account_id: account,
          identity: ready ? { display_name: `离线账号 ${account}`, masked_email: null, captured_at: null } : null,
          can_refresh: ready, access_expires_at_ms: null, refresh_expires_at_ms: null, refresh_attempted: false };
      }
      case "workbuddy_login_cancel": {
        if (window.__fixtureWbPendingRegions?.[args.loginId] && window.__fixtureWbPendingRegions[args.loginId] !== (args.region ?? "global")) throw Error("synthetic region mismatch");
        (window.__fixtureWbCancels ??= []).push(args.loginId);
        if (window.__fixtureWbCancelFailure) throw Error("synthetic cancel failure");
        delete window.__fixtureWbPending?.[args.loginId]; return null;
      }
      case "register_workbuddy_provider": {
        if (!(args.region === "cn" ? window.__fixtureWbCnAccounts : window.__fixtureWbAccounts)?.[args.accountId]) throw Error("synthetic account is not logged in");
        if (window.__fixtureWbRegisterHold) await new Promise(resolve => { window.__fixtureWbRegisterRelease = resolve; });
        return { provider_id: args.region === "cn" ? "offline-wb-cn-provider" : "offline-wb-provider", runtime_id: args.region === "cn" ? "offline-wb-cn-runtime" : "offline-wb-runtime", model_count: 27, warnings: [] };
      }
      // Chat keeps a receipt-backed send gate: for the non-streaming path the
      // send button stays disabled until this read has answered once
      // (Chat.tsx `receiptReady`). A fixture that never answers it leaves the
      // button permanently disabled, so every chat scenario fails on a harness
      // bug rather than on product behaviour. Return a valid empty page.
      case "list_desktop_chat_receipts": {
        (window.__fixtureReceiptReads ??= 0);
        window.__fixtureReceiptReads++;
        if (window.__fixtureReceiptFailure) throw new Error("模拟本机操作记录不可读");
        return (window.__fixtureReceiptPage ?? []);
      }
      case "desktop_chat_v2": {
        (window.__fixtureBufferedChatCalls ??= []).push({
          operationId: args?.requestId, keys: Object.keys(args ?? {}).sort(),
        });
        const reply = await fixtureChatReply(args, true);
        if (reply.kind === "unknown") return reply;
        return { kind: "reply", operation_id: args.requestId, receipt: window.__fixtureChatReceipt ?? "recorded", result: reply };
      }
      case "desktop_chat": {
        return fixtureChatReply(args);
      }
      case "export_desktop_chat": {
        if (window.__fixtureChatExportFailure) throw new Error("模拟本地对话文件不可写");
        (window.__fixtureChatExports ??= []).push(structuredClone(args));
        return null;
      }
      case "register_client_bridge": {
        const bridge = window.__fixtureBridges.find(b => b.kind === args.kind);
        if (!bridge?.ready) throw new Error("客户端尚未就绪");
        const note = `由客户端接入登记（${args.kind}）`;
        const url = `http://127.0.0.1:${bridge.options.port}/v1`;
        let p = window.__fixtureProviders.find(p =>
          (new RegExp(`^p-client-${args.kind}-[0-9a-f]{32}$`, "i").test(p.id) || p.note === note) && p.base_url === url);
        if (!p) {
          p = { ...provider(`p-client-${args.kind}-${crypto.randomUUID().replaceAll("-", "")}`, `${args.kind} 桌面桥接`, "openai", url, []), note };
          window.__fixtureProviders.push(p); window.__fixtureSaved.push(structuredClone(p));
        }
        for (const upstream of bridge.models) if (!p.models.some(m => m.upstream === upstream))
          p.models.push(model(`${args.kind}/${upstream}`, 32768, null, { upstream, supports_tools: false }));
        return p.id;
      }
      case "list_providers":
        if (providerFailure) throw new Error("模拟供应商读取失败");
        if (window.__fixtureProviderHold) await new Promise(resolve => (window.__fixtureProviderPending ??= []).push(resolve));
        return structuredClone(window.__fixtureProviders);
      case "get_config": if (configFailure) throw new Error("模拟配置读取失败"); return structuredClone(window.__fixtureConfig);
      case "get_proxy_control_status":
      case "set_gateway_proxy_enabled":
      case "set_system_proxy_enabled":
      case "save_proxy_startup_options": {
        window.__fixtureProxyControl ??= {
          gateway: { running: false, bound_addr: null, last_error: null },
          system: { supported: true, enabled: false, mode: "direct", manual_server: null, source: "external", error: null },
          startup: { start_gateway_on_launch: false, start_system_proxy_on_launch: false, system_proxy_server: null },
        };
        const control = window.__fixtureProxyControl;
        if (cmd === "set_gateway_proxy_enabled") {
          control.gateway.running = args.enabled;
          control.gateway.bound_addr = args.enabled ? "127.0.0.1:15721" : null;
        } else if (cmd === "set_system_proxy_enabled") {
          control.system.enabled = args.enabled;
          control.system.mode = args.enabled ? "manual" : "direct";
        } else if (cmd === "save_proxy_startup_options") control.startup = structuredClone(args.options);
        return structuredClone(control);
      }
      case "benefit_auth_source": {
        const account = window.__fixtureConfig.benefits.accounts.find(account => account.id === args.accountId);
        if (!account) throw Error("Unknown fixture benefit account");
        return benefitAuthSource(account);
      }
      case "benefits_overview": {
        const plan = window.__fixtureBenefitPlans?.shift() ?? {};
        const result = plan.overview ?? benefitOverview();
        if (window.__fixtureBenefitHold) await new Promise(resolve => (window.__fixtureBenefitPending ??= []).push(resolve));
        if (plan.delayMs) await new Promise(resolve => setTimeout(resolve, plan.delayMs));
        if (window.__fixtureBenefitFailure || plan.error) throw new Error("模拟权益读取失败");
        return structuredClone(result);
      }
      case "benefit_runs":
        if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200) throw new Error("非法历史条数");
        return structuredClone(window.__fixtureBenefitRuns.filter(run => !args.accountId || run.account_id === args.accountId).slice(0, args.limit));
      case "set_benefit_token": {
        const account = window.__fixtureConfig.benefits.accounts.find(account => account.id === args.accountId);
        if (!account || !args.token.trim()) throw new Error("账号或 Token 无效");
        window.__fixtureBenefitTokens[`${account.platform}:${account.id}`] = true;
        // Only metadata is retained by the mock. Plaintext tokens never enter a response, config or browser storage.
        window.__fixtureBenefitTokenWrite = { accountId: args.accountId, length: args.token.length };
        return null;
      }
      case "import_benefit_client_session": {
        const account=window.__fixtureConfig.benefits.accounts.find(a=>a.id===args.accountId);
        if(!account||!window.__fixtureConfig.benefits.enabled||!account.enabled)throw Error("账号未启用");
        const identity={display_name:"离线会话账号",masked_email:"t***@fixture.invalid",identity_hash:"synthetic-id",captured_at:"2026-10-13T01:00:00Z"};
        window.__fixtureBenefitTokens[`${account.platform}:${account.id}`]=true;
        window.__fixtureBenefitSessions[`${account.platform}:${account.id}`]={identity,plan_name:"Test",quota:{total:100,used:20,remaining:80,unit:"Credits"},addon_quota:null,checked_at:"2026-10-13T01:00:00Z"};
        return identity;
      }
      case "clear_benefit_token": {
        const account = window.__fixtureConfig.benefits.accounts.find(account => account.id === args.accountId);
        if (!account) throw new Error("账号不存在");
        delete window.__fixtureBenefitTokens[`${account.platform}:${account.id}`];
        return null;
      }
      case "claim_benefit_now": {
        const config = window.__fixtureConfig.benefits;
        const account = config.accounts.find(account => account.id === args.accountId);
        if (!config.enabled || !account?.enabled || !window.__fixtureBenefitTokens[`${account.platform}:${account.id}`]) throw new Error("权益账号不可领取");
        const mode = window.__fixtureBenefitClaimMode ?? (window.__fixtureBenefitClaimed[`${account.platform}:${account.id}`] ? "replayed" : "granted");
        const id = window.__fixtureBenefitRuns.length + 1;
        const messages = { granted: "平台本次实际发放了 100 CREDITS。", replayed: "平台判定重复领取，没有再次发放。", no_claimable: "平台没有可领取的活动。", error: "平台暂不可用，本窗口未了结，可重试。", skipped: "已跳过该账号。" };
        const run = { id, account_id: account.id, platform: account.platform, window_key: `${account.platform}:2026-10-10:daily-20261010`, campaign_key: "daily-20261010", verdict: mode, amount: ["granted", "replayed"].includes(mode) ? 100 : null, message: messages[mode], manual: true, created_at: "2026-10-10T03:01:00Z" };
        window.__fixtureBenefitRuns.unshift(run);
        if (["granted", "replayed"].includes(mode)) window.__fixtureBenefitClaimed[`${account.platform}:${account.id}`] = true;
        return { run, outcome: !["granted", "replayed"].includes(mode) ? null : { platform: account.platform, campaign_id: "daily", campaign_key: "daily-20261010", status: "CLAIMED", replayed: mode === "replayed", granted: mode === "granted", amount: 100, kind: "CREDITS", claimed_at: "2026-10-10T03:01:00Z", expires_at: "2026-11-09T03:01:00Z", message: messages[mode] } };
      }
      case "client_bridges_status":
        if (window.__fixtureBridgeReadFailure) throw new Error("模拟客户端状态读取失败");
        return structuredClone(window.__fixtureBridges);
      case "register_qoder_cli": {
        const existing = window.__fixtureProviders.find(p => p.id === "p-desktop-qoder");
        if (!existing) {
          window.__fixtureProviders.push({ ...provider("p-desktop-qoder", "Qoder 本机 CLI", "openai", "http://127.0.0.1:8790/v1", [model("qoder-cli-auto", 32768, null, { upstream: "auto", supports_tools: false, supports_stream: false })]), runtime_id: "desktop-qoder", note: "由客户端接入登记（qoder-cli）" });
          (window.__fixtureAgentRuntimes ??= []).push({ id: "desktop-qoder", kind: "qoder-cn", label: "Qoder 本机 CLI", options: { executable: "C:/fixture/qodercn.exe" }, enabled: true, created_at: "2026-10-13T00:00:00Z", updated_at: "2026-10-13T00:00:00Z" });
        }
        if (window.__fixtureQoderReloadFailure) throw new Error("Qoder 登记已保存，但路由刷新失败");
        return "p-desktop-qoder";
      }
      case "save_client_bridge_options": {
        const target = window.__fixtureBridges.find(v => v.kind === args.kind);
        if (!target || target.managed || !Number.isInteger(args.options.port) || args.options.port < 1 || args.options.port > 65535) throw new Error("接入设置无效");
        target.options = structuredClone(args.options);
        target.ready = false; target.reachable = false; target.error = "桥接未启动"; target.models = [];
        return null;
      }
      case "start_client_bridge": {
        const target = window.__fixtureBridges.find(v => v.kind === args.kind);
        if (target.reachable && !target.managed) throw new Error("端口被外部进程占用");
        target.managed = true; target.reachable = true; target.ready = true; target.pid = 54321;
        target.models = ["trae-desktop"]; target.error = null;
        return null;
      }
      case "stop_client_bridge": {
        const target = window.__fixtureBridges.find(v => v.kind === args.kind);
        if (target.managed) { target.managed = false; target.ready = false; target.reachable = false; target.pid = null; }
        return null;
      }
      case "launch_bridge_client": return null;
      case "xray_status": return structuredClone(window.__fixtureXray);
      case "save_xray_settings": {
        if (window.__fixtureXray.running || !args.settings.http_port || args.settings.http_port === args.settings.socks_port) throw new Error("Xray 设置无效");
        const old = window.__fixtureXray.proxy_url;
        window.__fixtureXray.settings = structuredClone(args.settings);
        window.__fixtureXray.proxy_url = `http://127.0.0.1:${args.settings.http_port}`;
        if (window.__fixtureConfig.http_proxy === old) window.__fixtureConfig.http_proxy = window.__fixtureXray.proxy_url;
        return null;
      }
      case "import_xray_profile":
        if (window.__fixtureXray.running || window.__fixtureXrayImportFailure) throw new Error("Xray 配置验证未通过");
        window.__fixtureXray.profile_ready = true; window.__fixtureXray.protocol = "vless"; return null;
      case "start_xray":
        if (!window.__fixtureXray.profile_ready) throw new Error("请先导入配置");
        window.__fixtureXray.running = true; window.__fixtureXray.pid = 12345; return null;
      case "stop_xray": window.__fixtureXray.running = false; window.__fixtureXray.pid = null; return null;
      case "use_xray_for_gateway":
        if (args.enabled && !window.__fixtureXray.running) throw new Error("请先启动 Xray");
        if (!args.enabled && window.__fixtureConfig.http_proxy !== window.__fixtureXray.proxy_url) throw new Error("其他代理已保留");
        window.__fixtureConfig.http_proxy = args.enabled ? window.__fixtureXray.proxy_url : null;
        return { config: structuredClone(window.__fixtureConfig), restart_required: false, restart_reasons: [] };
      case "vpn_status": return structuredClone(window.__fixtureVpnStatus);
      case "external_vpn_status": {
        const snapshot = structuredClone(window.__fixtureExternalVpnStatus);
        const plan = window.__fixtureExternalPlan?.shift();
        if (plan?.hold) await new Promise(resolve => (window.__fixtureExternalPending ??= []).push(resolve));
        if (plan?.error) throw new Error("模拟外部 VPN 探测失败");
        return snapshot;
      }
      case "vpn_kernel_info":
        if (window.__fixtureVpnKernelInfoFailure) throw new Error("模拟官方内核信息读取失败");
        return vpnKernelInfo();
      case "install_vpn_kernel": {
        if (window.__fixtureVpnStatus.running) throw new Error("请先停止内核");
        if (!window.__fixtureVpnKernelSupported) throw new Error("当前平台不支持安装");
        if (window.__fixtureVpnInstallHold) await new Promise(resolve => (window.__fixtureVpnInstallPending ??= []).push(resolve));
        if (window.__fixtureVpnInstallFailure) throw new Error("模拟官方内核下载失败");
        const previous = window.__fixtureVpnStatus.settings.kernel_path;
        if (previous !== window.__fixtureManagedKernelPath) {
          window.__fixtureVpnPreviousKernel = previous || null;
          window.__fixtureVpnStatus.settings.kernel_path = window.__fixtureManagedKernelPath;
          window.__fixtureVpnKernelPending = true;
        }
        window.__fixtureVpnKernelInstalled = true;
        window.__fixtureVpnStatus.kernel_ready = true;
        window.__fixtureVpnStatus.version = null;
        return structuredClone(window.__fixtureVpnStatus);
      }
      case "rollback_vpn_kernel":
        if (window.__fixtureVpnStatus.running) throw new Error("请先停止内核");
        if (!window.__fixtureVpnPreviousKernel) throw new Error("没有可回滚的内核");
        if (window.__fixtureVpnStatus.settings.kernel_path !== window.__fixtureManagedKernelPath) throw new Error("当前选择的内核没有可回滚的安装记录");
        if (window.__fixtureVpnRollbackFailure) throw new Error("模拟内核回滚失败");
        window.__fixtureVpnStatus.settings.kernel_path = window.__fixtureVpnPreviousKernel;
        window.__fixtureVpnKernelPending = false;
        window.__fixtureVpnStatus.kernel_ready = true;
        window.__fixtureVpnStatus.version = null;
        return structuredClone(window.__fixtureVpnStatus);
      case "get_gateway_diagnostics": {
        const plan = window.__fixtureDiagnosticsPlans?.shift() ?? {};
        const report = structuredClone(plan.report ?? gatewayDiagnostics());
        const request = { completed: false, report: structuredClone(report) };
        (window.__fixtureDiagnosticsRequests ??= []).push(request);
        if (plan.delayMs) await new Promise(resolve => setTimeout(resolve, plan.delayMs));
        if (window.__fixtureDiagnosticsHold) await new Promise(resolve => (window.__fixtureDiagnosticsPending ??= []).push(resolve));
        request.completed = true;
        if (plan.error || window.__fixtureDiagnosticsFailure) throw new Error(plan.error || "模拟诊断读取失败");
        return report;
      }
      case "export_gateway_diagnostics":
        if (window.__fixtureDiagnosticsExportHold) await new Promise(resolve => (window.__fixtureDiagnosticsExportPending ??= []).push(resolve));
        if (window.__fixtureDiagnosticsExportFailure) throw new Error("模拟导出失败 C:/private-user/path.json https://private.example/secret");
        window.__fixtureDiagnosticsExport = { dest: args.dest, report: gatewayDiagnostics() };
        return null;
      case "save_vpn_settings": {
        const settings = structuredClone(args.settings);
        if ([settings.mixed_port, settings.controller_port].some(port => !Number.isInteger(port) || port < 1 || port > 65535)
          || settings.mixed_port === settings.controller_port) throw new Error("端口必须是不同的有效整数");
        if (window.__fixtureVpnStatus.running) throw new Error("请先停止内核");
        const previousProxy = new URL(window.__fixtureVpnStatus.proxy_url).toString();
        const currentProxy = window.__fixtureConfig.http_proxy ? new URL(window.__fixtureConfig.http_proxy).toString() : null;
        if (currentProxy === previousProxy) window.__fixtureConfig.http_proxy = new URL(`http://127.0.0.1:${settings.mixed_port}`).toString();
        if (settings.kernel_path !== window.__fixtureVpnStatus.settings.kernel_path) window.__fixtureVpnKernelPending = false;
        window.__fixtureVpnStatus.settings = settings;
        window.__fixtureVpnStatus.kernel_ready = Boolean(settings.kernel_path);
        window.__fixtureVpnStatus.version = null;
        window.__fixtureVpnStatus.proxy_url = `http://127.0.0.1:${settings.mixed_port}`;
        return structuredClone(window.__fixtureVpnStatus);
      }
      case "import_vpn_profile":
        if (window.__fixtureVpnImportFailure) throw new Error("HTTP 401 for https://fixture.test/sub?token=fake-subscription-token");
        if (args.input.url && !args.input.url.startsWith("https://")) throw new Error("只接受 HTTPS 订阅");
        (window.__fixtureVpnImports ??= []).push({ local: Boolean(args.input.path), subscription: Boolean(args.input.url) });
        window.__fixtureVpnStatus.profile_ready = true;
        return structuredClone(window.__fixtureVpnStatus);
      case "start_vpn":
        if (!window.__fixtureVpnStatus.kernel_ready || !window.__fixtureVpnStatus.profile_ready) throw new Error("请先配置内核和节点");
        if (window.__fixtureVpnStartFailure) {
          if (window.__fixtureVpnKernelPending && window.__fixtureVpnPreviousKernel) window.__fixtureVpnStatus.settings.kernel_path = window.__fixtureVpnPreviousKernel;
          window.__fixtureVpnKernelPending = false;
          throw new Error("模拟新内核启动失败；已恢复之前使用的内核并保持停止");
        }
        window.__fixtureVpnStatus.running = true;
        window.__fixtureVpnKernelPending = false;
        window.__fixtureVpnStatus.pid = 4242;
        window.__fixtureVpnStatus.version = "Mihomo fixture";
        return structuredClone(window.__fixtureVpnStatus);
      case "stop_vpn":
        window.__fixtureVpnStatus.running = false;
        window.__fixtureVpnStatus.pid = null;
        window.__fixtureVpnStatus.version = null;
        return structuredClone(window.__fixtureVpnStatus);
      case "list_vpn_proxies":
        if (window.__fixtureVpnProxyFailure) throw new Error("模拟控制器暂不可用");
        return structuredClone(window.__fixtureVpnProxies);
      case "select_vpn_proxy": {
        const group = window.__fixtureVpnProxies.find(proxy => proxy.name === args.group);
        if (!group || group.kind !== "Selector" || !group.members.includes(args.name)) throw new Error("仅能切换 Selector 组的已知节点");
        group.now = args.name;
        return null;
      }
      case "set_vpn_mode":
        if (!["rule", "global", "direct"].includes(args.mode)) throw new Error("不支持的模式");
        window.__fixtureVpnStatus.mode = args.mode;
        return null;
      case "use_vpn_for_gateway": {
        const managed = new URL(window.__fixtureVpnStatus.proxy_url).toString();
        const current = window.__fixtureConfig.http_proxy ? new URL(window.__fixtureConfig.http_proxy).toString() : null;
        if (args.enabled) {
          if (!window.__fixtureVpnStatus.running) throw new Error("请先启动内核");
          window.__fixtureConfig.http_proxy = managed;
        } else if (current === managed) window.__fixtureConfig.http_proxy = null;
        else throw new Error("网关当前使用其他代理，已保留其配置");
        return { config: structuredClone(window.__fixtureConfig), restart_required: false, restart_reasons: [] };
      }
      // D2：能力账本导出。**夹具必须给出与后端 `CapabilitySet` 相同的形状**
      // （`values[维度][来源] = { value, source }`）—— 形状不对时页面会静默
      // 显示「数据不足」，那与「真的没有数据」看起来一模一样。
      case "export_capabilities": return JSON.stringify(window.__fixtureCapabilities ?? {});
      case "export_capabilities_with_coverage": {
        const ledgers = structuredClone(window.__fixtureCapabilities ?? {});
        return { ledgers, observed: Object.keys(ledgers).length, discarded: [] };
      }
      // D5：三维前沿。三个维度都在后端算，夹具给的是**已经算好的视图** ——
      // 形状必须与 `ParetoView` 一致，否则页面会静默渲染成空表。
      case "capability_pareto":
        return structuredClone(window.__fixturePareto ?? { points: [], front: [], dominated_by: {}, currency_note: null });
      // D5：打分分解。形状必须与 `CandidateExplanation` 一致。
      case "explain_routing": return structuredClone(window.__fixtureExplain ?? []);
      // A5：运行时清单与适配器表。徽标要靠前者把 runtime_id 翻成人话；
      // 漏了这个 case 会让整页 `Promise.all` 失败 —— 那是白屏，不是「没有徽标」。
      case "list_agent_runtimes": return structuredClone(window.__fixtureAgentRuntimes ?? []);
      case "list_agent_adapters": return [["fake", "假适配器（不需要登录）"], ["codex", "Codex CLI"], ["qoder", "Qoder CLI"], ["qoder-cn", "Qoder 中国版 CLI"], ["claude-code", "Claude Code"], ["opencode", "OpenCode"]];
      // A5：运行时的两个写操作。删除被引用时**模拟后端的拒绝** ——
      // 那条可读错误（「还有 N 个供应商在用它」）正是这一格最该被看见的行为：
      // 它把「删了会留下指向空气的 runtime_id」这个后果挡在了操作当时。
      case "save_agent_runtime": {
        if (Object.keys(args.runtime.options ?? {}).some(key => !["executable", "exe", "model_aliases"].includes(key))) throw new Error("不支持的运行时 options 字段");
        const rest = (window.__fixtureAgentRuntimes ?? []).filter(r => r.id !== args.runtime.id);
        window.__fixtureAgentRuntimes = [...rest, args.runtime];
        return null;
      }
      case "set_provider_runtime": {
        const provider = window.__fixtureProviders.find(provider => provider.id === args.providerId);
        if (!provider) throw new Error("供应商不存在");
        if (args.runtimeId !== null && !window.__fixtureAgentRuntimes.some(runtime => runtime.id === args.runtimeId && runtime.enabled)) throw new Error("运行时不存在或已停用");
        provider.runtime_id = args.runtimeId;
        window.__fixtureRuntimeBinding = { providerId: args.providerId, runtimeId: args.runtimeId };
        return null;
      }
      case "delete_agent_runtime":
        if (args.id === "codex-work") throw new Error("还有 1 个供应商在用它：Anthropic。请先把它们改成别的上游，或换掉它们的运行时。");
        window.__fixtureAgentRuntimes = (window.__fixtureAgentRuntimes ?? []).filter(r => r.id !== args.id);
        return null;
      case "discover_provider_models":
        if (args.input.base_url.includes("broken")) throw new Error("上游返回 HTTP 401，请检查密钥权限");
        return { base_url: "https://example.test/v1", warnings: [], models: [
          { id: "sample/chat", name: "Sample Chat", model_type: "chat", context_window: 131072, context_source: "provider", supports_tools: true, supports_vision: true, supports_audio: false, supports_video: true, supports_stream: true, is_free: true,
            price: { prompt: 1.5, completion: 6, cache_read: 0.15, cache_creation: 1.8, currency: "usd", source: "catalog", rules: [], tiers: [{ min_prompt_tokens: 272000, prompt: 3, completion: 12, cache_read: 0.3, cache_creation: 3.6 }] } },
          { id: "unknown/chat", name: "Unknown Chat", model_type: null, context_window: 32768, context_source: "default", supports_tools: null, supports_vision: null, supports_audio: null, supports_video: null, supports_stream: null, is_free: false, price: null },
          { id: "sample/reasoner", name: "Sample Reasoner", model_type: "chat", context_window: 65536, context_source: "provider", supports_tools: true, supports_vision: false, supports_audio: true, supports_video: false, supports_stream: true, is_free: true,
            price: { prompt: 0.5, completion: 1.5, currency: "usd", source: "catalog", rules: [], tiers: [] } },
        ] };
      case "upsert_provider": {
        const input = structuredClone(args.input);
        window.__fixtureSaved.push(input);
        const previous = window.__fixtureProviders.find(p => p.id === input.id);
        const next = { ...input, id: input.id || "fixture-new", api_key: undefined, api_key_masked: "已保存",
          is_active: previous?.is_active ?? false, runtime_id: previous?.runtime_id ?? null };
        window.__fixtureProviders = [...window.__fixtureProviders.filter(p => p.id !== next.id), next]; return next.id;
      }
      case "update_config":
        (window.__fixtureConfigUpdates ??= []).push(structuredClone(args.cfg));
        window.__fixtureConfig = { ...structuredClone(args.cfg), unified_key: window.__fixtureConfig.unified_key };
        if (window.__fixtureConfig.http_proxy) window.__fixtureConfig.http_proxy = new URL(window.__fixtureConfig.http_proxy).toString();
        if (window.__fixtureConfigHold) await new Promise(resolve => (window.__fixtureConfigPending ??= []).push(resolve));
        return { config: structuredClone(window.__fixtureConfig), restart_required: false, restart_reasons: [] };
      case "test_provider": return { ok: true, latency_ms: 42, model: "sample/chat" };
      case "list_snapshots":
        if (window.__fixtureSettingsFailure) throw new Error("模拟设置读取失败");
        {
          const plan = window.__fixtureSettingsLoadPlans?.shift();
          if (plan?.nextPort) window.__fixtureConfig.port = plan.nextPort;
          if (plan?.delayMs) await new Promise(resolve => setTimeout(resolve, plan.delayMs));
          if (plan?.error) throw new Error(plan.error);
        }
        return [];
      // B2：远程 Key 夹具**必须带预算三件套**。给空数组的话新列永远不渲染，
      // 漏字段导致的白屏也永远不会被发现 —— 卡片点名过这个坑。
      case "list_remote_access_keys": return structuredClone(window.__fixtureRemoteKeys);
      case "create_remote_access_key": {
        const created = {
          id: "rk-created", label: args.input.label, enabled: true,
          rpm_limit: args.input.rpm_limit,
          monthly_budget_micros: 0, budget_currency: "", allowed_models: [],
          created_at: "2026-09-12T00:00:00Z", updated_at: "2026-09-12T00:00:00Z",
        };
        window.__fixtureRemoteKeys = [...window.__fixtureRemoteKeys, created];
        return { key: created, secret: "rk-fixture-secret" };
      }
      case "update_remote_access_key": {
        // 与后端同口径：未传（undefined）表示不改，传了就更新。
        // 夹具若把 undefined 当成「清空」，界面上「只改个名字」就会丢预算，
        // 而测试还会全绿。
        const idx = window.__fixtureRemoteKeys.findIndex(k => k.id === args.input.id);
        if (idx < 0) throw new Error("远程访问 Key 不存在");
        const prev = window.__fixtureRemoteKeys[idx];
        const budget = args.input.monthly_budget_micros ?? prev.monthly_budget_micros;
        const currency = (args.input.budget_currency ?? prev.budget_currency).trim().toLowerCase();
        if (!Number.isSafeInteger(budget) || budget < 0) throw new Error("月度预算不能为负数或超出可精确表示范围");
        if (budget > 0 && !["usd", "cny"].includes(currency)) throw new Error("设置月度预算时，币种必须为 USD 或 CNY");
        (window.__fixtureRemoteKeyUpdates ??= []).push(structuredClone(args.input));
        window.__fixtureRemoteKeys[idx] = {
          ...prev,
          label: args.input.label, enabled: args.input.enabled, rpm_limit: args.input.rpm_limit,
          monthly_budget_micros: budget,
          budget_currency: budget > 0 ? currency : "",
          allowed_models: args.input.allowed_models ?? prev.allowed_models,
          updated_at: "2026-09-12T01:00:00Z",
        };
        return structuredClone(window.__fixtureRemoteKeys[idx]);
      }
      case "delete_remote_access_key": {
        window.__fixtureRemoteKeys = window.__fixtureRemoteKeys.filter(k => k.id !== args.id);
        return null;
      }
      case "recent_requests": return structuredClone(window.__fixtureRequests);
      // B3 审计检索与导出。
      //
      // `query_requests` 必须**真的按条件过滤**，不能一律返回全部 ——
      // 那样「筛选生效」的断言会因为「什么都没筛也一样」而恒真，
      // 两边都算过。这里实现与后端同口径的几个条件。
      case "query_requests": {
        const f = args.filter || {};
        const auditRequest = { filter: structuredClone(f), completed: false };
        (window.__fixtureAuditRequests ??= []).push(auditRequest);
        let rows = structuredClone(window.__fixtureRequests);
        if (typeof f.from_ts === "number") rows = rows.filter(r => r.ts >= f.from_ts);
        if (typeof f.to_ts === "number") rows = rows.filter(r => r.ts <= f.to_ts);
        if (f.provider) rows = rows.filter(r => r.routed_provider === f.provider);
        if (f.model) rows = rows.filter(r => r.routed_model === f.model);
        if (f.only_errors) rows = rows.filter(r => r.error !== null);
        if (f.only_fallbacks) rows = rows.filter(r => r.fallback_attempts > 0);
        if (f.currency) rows = rows.filter(r => r.currency === f.currency);
        if (typeof f.min_cost === "number") rows = rows.filter(r => r.cost !== null && r.cost >= f.min_cost);
        if (typeof f.max_cost === "number") rows = rows.filter(r => r.cost !== null && r.cost <= f.max_cost);
        if (f.status) {
          const s = String(f.status).toLowerCase();
          const m = /^([1-5])xx$/.exec(s);
          rows = m
            ? rows.filter(r => r.status !== null && Math.floor(r.status / 100) === Number(m[1]))
            : rows.filter(r => String(r.status) === s);
        }
        const total = rows.length;
        const limit = f.limit ?? 100;
        const offset = f.offset ?? 0;
        const page = rows.slice(offset, offset + limit);
        // 给每行补上 AuditRow 比 RequestLog 多出来的列。
        // 漏了会让前端读 undefined 而不报错（默认值恰好是 falsy），
        // 正是卡片警告的那类静默失败。
        const withAuditCols = page.map((r, i) => ({
          id: offset + i + 1,
          session_id: "sess-fixture",
          route_intent: "simple",
          route_classifier: "heuristic",
          route_search: null,
          route_search_hits: null,
          route_refined: false,
          route_refine_note: null,
          access_key_id: null,
          refined_prompt: null,
          ...r,
        }));
        const delayMs = window.__fixtureAuditDelays?.shift() ?? 0;
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        if (window.__fixtureAuditHold) {
          await new Promise(resolve => (window.__fixtureAuditPending ??= []).push(resolve));
        }
        auditRequest.completed = true;
        return { rows: withAuditCols, total, truncated: offset + page.length < total };
      }
      case "query_requests_v2": {
        const f = args.filter || {};
        const request = {command: "query_requests_v2", filter: structuredClone(f), completed: false};
        (window.__fixtureAuditRequests ??= []).push(request);
        const response = makeAuditV2(window.__fixtureRequests, f, {journalEntries:window.__fixtureJournalEntries});
        const delayMs = window.__fixtureAuditDelays?.shift() ?? 0;
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        if (window.__fixtureAuditHold) await new Promise(resolve => (window.__fixtureAuditPending ??= []).push(resolve));
        request.completed = true;
        return response.page;
      }
      case "get_request_feedback": {
        const requestId = args.requestId;
        if (!Number.isSafeInteger(requestId) || requestId <= 0) throw new Error("feedback_invalid_input");
        const row = makeAuditV2(window.__fixtureRequests).rows.find(r => r.id === requestId);
        if (!row) throw new Error("feedback_request_not_found");
        const { ts, requested_model, routed_provider, routed_model, status, route_intent, route_classifier } = row;
        return { request_id: requestId, ts, requested_model, routed_provider, routed_model, status,
          route_intent, route_classifier, confirmed_class: null, outcome: null, revision: 0, source: null, created_at: null, updated_at: null };
      }
      case "usage_stats_v2": {
        const f = args.filter || {};
        const request = {command: "usage_stats_v2", filter: structuredClone(f), completed: false};
        (window.__fixtureUsageRequests ??= []).push(request);
        const response = makeAuditV2(window.__fixtureRequests, f, {journalEntries:window.__fixtureJournalEntries});
        const delayMs = window.__fixtureUsageDelays?.shift() ?? 0;
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        if (window.__fixtureUsageHold) await new Promise(resolve => (window.__fixtureUsagePending ??= []).push(resolve));
        if (window.__fixtureUsageFailure) throw new Error("模拟用量核验覆盖读取失败");
        request.completed = true;
        return response.stats;
      }
      case "export_requests_v2": {
        if (window.__fixtureExportFailure) throw new Error("模拟审计导出失败");
        const f = args.filter || {};
        const response = makeAuditV2(window.__fixtureRequests, {...f,limit:null,offset:0}, {journalEntries:window.__fixtureJournalEntries});
        if (window.__fixtureExportOversized || response.rows.some(row => row.attempts_body.reason === "record_limit" || row.attempts_body.reason === "payload_budget" || row.attempts_body.reason === "unsupported_type")) {
          throw new Error("审计原始导出包含超限或不可读取正文，请缩小筛选范围后重试");
        }
        const n = response.stats.request_count;
        window.__lastExport = {command: "export_requests_v2", format:args.format,dest:args.destPath,filter:structuredClone(f),written:n};
        return {written:n,path:args.destPath,columns_doc:args.format === "csv" ? args.destPath.replace(/\.csv$/, "") + "_columns.md" : null};
      }
      case "export_requests": {
        if (window.__fixtureExportFailure) throw new Error("模拟审计导出失败");
        const f = args.filter || {};
        let n = window.__fixtureRequests.length;
        if (f.only_errors) n = window.__fixtureRequests.filter(r => r.error !== null).length;
        if (f.only_fallbacks) n = window.__fixtureRequests.filter(r => r.fallback_attempts > 0).length;
        window.__lastExport = { format: args.format, dest: args.destPath, filter: f, written: n };
        return {
          written: n,
          path: args.destPath,
          // 只有 CSV 有伴随列说明，与后端同口径（后端用 file_stem 拼，
          // 所以无论用户选的路径带不带 .csv 都会得到 `<stem>_columns.md`）。
          columns_doc: args.format === "csv"
            ? args.destPath.replace(/\.csv$/, "") + "_columns.md"
            : null,
        };
      }
      case "get_current_client_usage_job": return null;
      case "scan_client_usage": {
        window.__fixtureClientScanCalls=(window.__fixtureClientScanCalls??0)+1;
        if(window.__fixtureClientScanFailure)throw new Error("模拟客户端日志读取失败");
        if(window.__fixtureClientScanHold)await new Promise(resolve=>{window.__fixtureClientScanRelease=resolve;});
        window.__fixtureClientScanArgs=args;
        const row={source:"codex",profile:"default",model:"fixture-model",provider:null,granularity:"request",day:"2026-10-13",requests:2,input_tokens:200,output_tokens:40,cache_read_tokens:60,cache_write_tokens:0,partial_fields:[],known_usage_records:2,unknown_usage_records:0,cache_hit_requests:1,cache_miss_requests:1,cache_unknown_requests:0,estimated_cost:0.000226,estimated_currency:"USD",estimate_note:null,price_reference:"fixture reference"};
        const unknown={...row,source:"qoder",model:"auto",input_tokens:null,output_tokens:null,cache_read_tokens:null,cache_write_tokens:null,known_usage_records:0,unknown_usage_records:2,cache_hit_requests:0,cache_miss_requests:0,cache_unknown_requests:2,estimated_cost:null,estimated_currency:null,estimate_note:"price_missing",price_reference:null};
        const dsh={...row,source:"dsh",profile:"stable",provider:"fixture-provider",model:"range-model",granularity:"daily_aggregate",day:"2026-10-12",requests:2,input_tokens:30,output_tokens:4,cache_read_tokens:20,estimated_cost:0.000020};
        const daily=window.__fixtureClientScanEmpty?[]:(window.__fixtureClientUsageRows??[row,unknown,dsh,{...dsh,day:"2026-10-13",requests:3,input_tokens:70,output_tokens:6,cache_read_tokens:40,estimated_cost:0.000046}]).filter(r=>r.day>=args.fromDay&&r.day<=args.toDay);
        const summary=[];for(const r of daily){const old=summary.find(x=>x.source===r.source&&x.model===r.model&&x.profile===r.profile&&x.provider===r.provider&&x.estimated_currency===r.estimated_currency);if(old){for(const k of ['requests','input_tokens','output_tokens','cache_read_tokens','cache_write_tokens','estimated_cost','estimated_cost_min','estimated_cost_max'])old[k]=old[k]==null||r[k]==null?null:old[k]+r[k];}else summary.push({...r,day:null,granularity:'range_total'});}
        return {generated_at:new Date().toISOString(),from_day:args.fromDay,to_day:args.toDay,sources:[{source:"codex",profile:"default",status:"ok",files_scanned:1,records_scanned:5,skipped_records:0,bytes_read:200,notes:[]},{source:"qoder",profile:"default",status:"partial",files_scanned:1,records_scanned:2,skipped_records:0,bytes_read:100,notes:["qoder_input_contract_unknown"]}],rows:daily,summary_rows:summary,daily_rows:daily};
      }
      case "plugin:dialog|save":
        if (window.__fixtureSaveHold) await new Promise(resolve => { window.__fixtureSaveRelease = resolve; });
        return window.__fixtureSavePath !== undefined ? window.__fixtureSavePath : "C:/fixture/audit-export";
      case "plugin:opener|open_url": window.__fixtureOpenedOfficialUrl = args.url; return null;
      case "stats_overview_v2": {
        if (window.__fixtureStatsFailure) throw new Error("模拟统计概要读取失败");
        const overviewRows = window.__fixtureOverviewRequests ?? window.__fixtureRequests;
        return {...structuredClone(window.__fixtureStats),usage_stats:makeAuditV2(overviewRows, {}, {journalEntries:window.__fixtureJournalEntries}).stats};
      }
      case "stats_overview":
        if (window.__fixtureStatsFailure) throw new Error("模拟统计概要读取失败");
        return structuredClone(window.__fixtureStats);
      case "import_bundle": {
        if (args.src.includes("broken")) throw new Error("该目录里没有 config.toml 或 gateway.db，不是导出包");
        return { result: { providers_imported: 2, models_imported: 5, providers_missing_key: ["异地服务"], config_imported: true, preserved_security_fields: ["统一访问 Key", "远程 HTTPS 模式"] }, backup_dir: "C:/fixture/backup-20260912-010203" };
      }
      case "export_bundle": return null;
      case "plugin:dialog|open": return window.__fixtureDialogPath ?? "C:/fixture/bundle";
      case "price_observations": return [];
      case "pricing_status": return window.__fixturePricingStatus;
      case "catalog_maintenance_status": return { settings: structuredClone(window.__fixtureConfig.catalog_maintenance ?? {enabled:false,provider_ids:[]}), statuses: [] };
      case "save_catalog_maintenance": window.__fixtureConfig.catalog_maintenance=structuredClone(args.settings); return {settings:structuredClone(args.settings),statuses:[]};
      case "save_free_routing": window.__fixtureConfig.free_routing=structuredClone(args.settings); return structuredClone(args.settings);
      case "catalog_inventory": return {entries:[],total:0,offset:args.offset??0,limit:100};
      case "scan_catalog_maintenance": return {status:"incomplete",summary:null,failure_kind:null};
      case "cancel_catalog_maintenance": return false;
      case "refresh_pricing":
        window.__fixturePricingStatus = { at: "2026-09-12T02:00:00Z", manual: true, feed_url: "https://openrouter.ai/api/v1/models", feed_models: 443, updated: 2, skipped_manual: 1, unmatched: 1 };
        window.__fixtureProviders = window.__fixtureProviders.map(p => p.id === "anthropic"
          ? { ...p, models: p.models.map(m => ({ ...m, price: { prompt: 3, completion: 15, currency: "usd", tiers: [], rules: [], source: "catalog" } })) }
          : p);
        return { feed_models: 443, updated: [{ provider_id: "anthropic", provider: "Anthropic", alias: "claude-sonnet", prompt: 3, completion: 15, currency: "usd", tiers: 0 }], skipped_manual: 1, unmatched: [{ provider_id: "ollama", provider: "本地 Ollama", alias: "qwen-local" }], feed_url: "https://openrouter.ai/api/v1/models" };
      case "list_token_calibrations": return window.__fixtureCalibrationsCleared ? [] : [
        { provider_id: "provider-with-a-long-calibration-identifier", model: "vendor/chat:free", samples: 12, ratio: 1.35, updated_at: "2026-09-12T01:30:00Z" },
        { provider_id: "ollama", model: "qwen-local-with-a-long-model-identifier", samples: 3, ratio: 0.92, updated_at: "2026-09-11T22:10:00Z" },
      ];
      case "clear_token_calibrations": window.__fixtureCalibrationsCleared = true; return 2;
      case "detect_cli_tools": {
        // 安装动作之后重新检测必须反映新状态，否则界面会显示"已安装但仍提示可更新"。
        const afterInstall = window.__fixtureCliAfterInstall ?? {};
        return structuredClone(window.__fixtureCliTools)
          .map(item => afterInstall[item.id] ? { ...item, ...afterInstall[item.id] } : item)
          .map(item => ({ ...item, update_available: item.installed && item.version !== null && item.latest_version !== null && item.version !== item.latest_version }));
      }
      case "detect_cli_tools_with_updates": return structuredClone(window.__fixtureCliToolsWithUpdates);
      case "install_cli_tool": {
        window.__fixtureInstalledCli = args.id;
        const current = window.__fixtureCliTools.find(item => item.id === args.id);
        // npm 类装出可查询到的最新版；脚本类没有版本可比，给一个具体版本表示装成功了。
        const version = current?.latest_version ?? (args.id === "claude_code" ? "2.1.97" : "1.2.3");
        window.__fixtureCliAfterInstall = { ...(window.__fixtureCliAfterInstall ?? {}), [args.id]: { installed: true, version, latest_version: null, path: current?.path ?? `C:/Users/fixture/.local/bin/${args.id}` } };
        return "added 1 package in 2s";
      }
      case "get_boot_state": return { status: "ready", error: null, warning: bootWarning };
      case "get_pet_status": return { ...structuredClone(window.__fixturePetStatus), pet_window_open: !!window.__fixturePetWindowOpen };
      case "get_pet_asset": window.__fixturePetAssetSlug = args.slug; return structuredClone(window.__fixturePetAsset);
      case "open_pet_window": window.__fixturePetWindowOpen = true; return null;
      case "close_pet_window": window.__fixturePetWindowOpen = false; window.__fixturePetClosed = true; return null;
      case "set_pet_window_size":
        window.__fixturePetScale = args.scale;
        return window.__fixturePetLayout(args.scale);
      case "set_pet_window_expanded":
        window.__fixturePetExpanded = args.expanded;
        if (args.expanded) window.__fixturePetBubbleHidden = false;
        return window.__fixturePetLayout();
      case "set_pet_window_bubble_hidden":
        window.__fixturePetBubbleHidden = args.hidden;
        return window.__fixturePetLayout();
      case "get_pet_window_layout": return window.__fixturePetLayout();
      // 任务数量变化时前端会请求重算窗口高度；夹具按同一公式返回。
      case "refresh_pet_window_layout": return window.__fixturePetLayout();
      // 前端上报可见气泡数量与堆叠状态（关闭单个气泡 / 悬浮展开）。
      case "set_pet_bubbles":
        window.__fixturePetBubbleCount = args.bubbleCount;
        window.__fixturePetBubblesExpanded = args.bubblesExpanded;
        return window.__fixturePetLayout();
      case "show_pet_menu": window.__fixturePetMenu = { slug: args.currentSlug, paused: args.paused, expanded: args.expanded }; return null;
      case "focus_main_window": window.__fixtureFocusedSection = args.section ?? "none"; return null;
      case "focus_ai_tool": window.__fixtureFocusedTool = args.toolId; return "已跳转到 " + args.toolId;
      case "open_ai_task": window.__fixtureOpenedTask = { toolId: args.toolId, sessionId: args.sessionId }; return "已打开任务 " + args.sessionId;
      case "open_task_project": window.__fixtureOpenedProject = args.path; return "已打开项目目录：" + args.path;
      case "stop_ai_tool": window.__fixtureStoppedTool = args.toolId; return "已结束 " + args.toolId + " 的 1 个进程";
      case "petdex_catalog": return "snow-plum-lillia   Snow Plum Lillia   by fixture-author\nmoon-rabbit        Moon Rabbit         by fixture-author";
      case "petdex_install_pet": window.__fixturePetInstalled = args.slug; return "installed";
      case "run_gateway_self_check": if (window.__fixtureSelfCheckFails) return { healthy: false, base_url: "http://127.0.0.1:15721", routed_via: null, latency_ms: 12, error: "网关返回 HTTP 503：所有候选 Provider 均不可用（尝试 2 次）" };
        return { healthy: true, base_url: "http://127.0.0.1:15721", routed_via: "openrouter/vendor/chat:free", latency_ms: 321, error: null };
      case "list_sessions_page": {
        const input=args.input??{}, q=(input.query??"").trim(), size=Math.max(1,Math.min(200,input.limit??50));
        const all=window.__fixtureSessions.filter(s=>[s.title,s.id,s.sticky_provider_id,s.sticky_model].some(v=>(v??"").toLowerCase().includes(q.toLowerCase()))).sort((a,b)=>b.updated_at.localeCompare(a.updated_at)||b.id.localeCompare(a.id));
        const start=input.cursor?Number(input.cursor.split(":").at(-1)):0, rows=structuredClone(all.slice(start,start+size)), more=start+rows.length<all.length;
        return {rows,total_count:all.length,has_more:more,next_cursor:more?`owned-fixture-list:${start+rows.length}`:null,selected:structuredClone(window.__fixtureSessions.find(s=>s.id===input.selected_id)??null),query:q};
      }
      case "list_sessions": return structuredClone(window.__fixtureSessions);
      case "get_session_messages":
        if (window.__fixtureSessionMessageHold) await new Promise(resolve => { window.__fixtureSessionMessageRelease = resolve; });
        await new Promise(resolve => setTimeout(resolve, args.id === "session-slow" ? 180 : 5));
        return args.id === "session-empty" ? [] : args.id === "session-fast" ? [message(10, "assistant", "这是快速切换后的正确会话内容。")] : structuredClone(window.__fixtureMessages);
      case "get_session_messages_page": {
        const id = args.id, after = args.afterId ?? 0;
        (window.__fixtureSessionPageRequests ??= []).push({ id, after });
        const rows = structuredClone(window.__fixtureSessionPages?.[id] ?? (id === "session-empty" ? [] : id === "session-fast" ? [{ ...message(10, "assistant", "这是快速切换后的正确会话内容。"), session_id: id }] : window.__fixtureMessages));
        if (window.__fixtureSessionPageHold?.id === id && window.__fixtureSessionPageHold.after === after) {
          await new Promise(resolve => { window.__fixtureSessionPageRelease = resolve; });
        }
        if (window.__fixtureSessionMessageHold) await new Promise(resolve => { window.__fixtureSessionMessageRelease = resolve; });
        if (window.__fixtureSessionPageFailure === after) throw new Error("模拟消息读取失败");
        const available = rows.filter(row => row.id > after).sort((a, b) => a.id - b.id);
        const pageRows = available.slice(0, args.limit ?? 500);
        const hasMore = available.length > pageRows.length;
        return { rows: pageRows, has_more: hasMore, next_cursor: hasMore ? pageRows.at(-1).id : null };
      }
      case "compact_session": {
        const current = window.__fixtureSessions.find(item => item.id === args.id);
        current.compact_count++; current.summary = "手动压缩已完成，重要任务信息已保留。"; return "压缩完成";
      }
      case "delete_session":
        if (window.__fixtureSessionDeleteFailure) throw new Error("模拟删除会话失败");
        window.__fixtureSessions = window.__fixtureSessions.filter(item => item.id !== args.id); return null;
      case "apply_takeover": return [{ client: "Codex", path: "C:/fixture/.codex/config.toml", backup_path: "C:/fixture/.codex/config.toml.backup-test", status: "updated" }];
      case "get_unified_key": return { key: window.__fixtureConfig.unified_key, base_url: "http://127.0.0.1:15721", openai_endpoint: "http://127.0.0.1:15721/v1", anthropic_endpoint: "http://127.0.0.1:15721", ollama_endpoint: "http://127.0.0.1:15721" };
      case "rotate_unified_key": window.__fixtureConfig.unified_key = "fixture-rotated-only"; return window.__fixtureConfig.unified_key;
      // 本地模型 / 智能模式 / 联网搜索
      case "list_local_runtimes": return structuredClone(window.__fixtureLocalRuntimes);
      case "list_local_models": {
        const found = window.__fixtureLocalModels[args.endpointId];
        if (!found) throw new Error(`未知的本地端点：${args.endpointId}`);
        return structuredClone(found);
      }
      case "register_local_model": return {
        provider_id: args.input.endpoint_id, alias: args.input.alias ?? args.input.upstream,
        added_models: 1, all_models: structuredClone(window.__fixtureLocalModels[args.input.endpointId] ?? []),
      };
      case "pull_local_model": return null;
      case "calibrate_classifier": case "calibrate_default_samples": {
        // 净收益为负是本机实测的真实形态：edgeJev 有一条高置信度错判，
        // 而启发式判对。报告必须如实显示出来，而不是挑个好看的样本集。
        return {
          total: 3,
          matrix: {
            "简单任务": { "简单任务": 1 },
            "复杂思考": { "简单任务": 1, "复杂思考": 1 },
          },
          adopted_count: 2, adopted_correct: 1, adopted_wrong: 1,
          abstained_count: 1, abstained_but_heuristic_right: 1,
          heuristic_correct: 3, net_gain: -1,
          wrong_confidences: [0.747],
          worst_wrong: { text: "线上服务 500 白屏，帮我定位根因", expected: "reasoning",
            heuristic: "reasoning", adopted: "simple", adopted_from_jev: true,
            abstain_reason: null, confidence: 0.747, margin: 0.4, raw_choice: "simple" },
          per_sample: [
            { text: "把变量名 x 改成 userName", expected: "simple", heuristic: "simple", adopted: "simple",
              adopted_from_jev: true, abstain_reason: null, confidence: 0.641, margin: 0.4, raw_choice: "simple" },
            { text: "线上服务 500 白屏，帮我定位根因", expected: "reasoning", heuristic: "reasoning", adopted: "simple",
              adopted_from_jev: true, abstain_reason: null, confidence: 0.747, margin: 0.4, raw_choice: "simple" },
            { text: "你好", expected: "simple", heuristic: "simple", adopted: "simple",
              adopted_from_jev: false, abstain_reason: "置信度不足，已弃权", confidence: 0.117, margin: 0.05, raw_choice: "simple" },
          ],
          verdict: "Jev 在 3 条样本里被采纳 2 条，只判对 1 条（50%），净收益 -1 条：采纳它反而更差。错判最高置信度高达 0.747，阈值挡不住——它可以又自信又错。建议关掉，或加一条「启发式越过阈值就不许降级」的否决规则。",
        };
      }
      case "jev_probe": return structuredClone(window.__fixtureJevProbe);
      case "classify_preview": return structuredClone(window.__fixtureJevProbe.intent);
      // 失效模型扫描：夹具必须给出**三种判定**都要覆盖，
      // 否则前端里「可删」与「不可删」的渲染差异测不出来。
      case "scan_stale_models":
        return {
          probed: false,
          catalog_unavailable: ["目录不可用的供应商"],
          entries: [
            { provider_id: "openrouter", provider_name: "openrouter", alias: "vendor/dead-model", upstream: "vendor/dead-model", verdict: "missing_from_catalog", detail: "上游目录中已无此 id" },
            { provider_id: "openrouter", provider_name: "openrouter", alias: "vendor/live-model", upstream: "vendor/live-model", verdict: "healthy", detail: "上游目录中仍存在" },
            { provider_id: "undetectable", provider_name: "undetectable", alias: "vendor/undetected", upstream: "vendor/undetected", verdict: "catalog_unavailable", detail: "上游目录不可用，无法判定是否失效" },
          ],
        };
      case "delete_models": return 1;
      case "get_search_settings": return searchSettings();
      case "update_search_settings": {
        // 必须同时改夹具配置，否则「保存后回到页面设置被还原」这条断言能通过。
        const next = args.input;
        // **必须复现后端 `search::validate()` 的拒绝规则**，否则界面测试永远发现不了这类 bug。
        // 真实 commands.rs 在保存前会调 validate()：选 SearXNG 时 searxng_url 为空就整条拒绝。
        // 夹具此前不做任何校验 → 「选了 SearXNG 却填不了地址」这条路径在测试里是绿的，真机却卡死。
        if (next.backend === "sear_xng") {
          const url = ("searxng_url" in next ? next.searxng_url : window.__fixtureConfig.search.searxng_url) ?? "";
          if (!String(url).trim()) throw "选择 SearXNG 后端时必须填写实例地址";
        }
        // 记录每次保存的后端值：用来断言「切换真的发出了 IPC」，
      // 而不是只断言控件长得对。少了它，「保存成功但界面没回填」这类
      // 回归会一路滑到「保存没发生」才被看见。
      (window.__fixtureDiag = window.__fixtureDiag || []).push(next.backend);
        const patch={...next};if(patch.query_cache_ttl_secs===undefined)delete patch.query_cache_ttl_secs;if(patch.coalesce_queries===undefined)delete patch.coalesce_queries;if(patch.source_min_interval_ms===undefined)delete patch.source_min_interval_ms;if(patch.free_search_scope===undefined)delete patch.free_search_scope;if(patch.free_proxy_url===undefined)delete patch.free_proxy_url;if(patch.free_search_locale===undefined)delete patch.free_search_locale;if(patch.page_text_enabled===undefined)delete patch.page_text_enabled;
        if(patch.free_search_locale!==undefined&&!["source_default","cn_zh","us_en","gb_en"].includes(patch.free_search_locale))throw "invalid search locale";
        if(patch.free_search_scope!==undefined&&!["web","npm_packages","hacker_news","stack_overflow"].includes(patch.free_search_scope))throw "invalid search scope";
        if(patch.source_min_interval_ms!==undefined&&(!Number.isSafeInteger(patch.source_min_interval_ms)||patch.source_min_interval_ms<0||patch.source_min_interval_ms>3600000))throw '源发送预留间隔无效';
        if(patch.query_cache_ttl_secs!==undefined&&(!Number.isSafeInteger(patch.query_cache_ttl_secs)||patch.query_cache_ttl_secs<0||patch.query_cache_ttl_secs>3600))throw '本机检索缓存有效期必须在0到3600秒之间';
        window.__fixtureConfig.search = { ...window.__fixtureConfig.search, ...patch };
        if ("api_key" in next && next.api_key) window.__fixtureSearchKey = { masked: "tvly-****-zzzz", configured: true };
        // 返回**裸的** SearchSettingsView，不包一层 —— commands.rs 的
        // update_search_settings 结尾是直接 `get_search_settings(state)`。
        // 包成 `{ settings: … }` 时前端 `setSettings(saved)` 拿到的是
        // `undefined` 的 backend，控件静默回落到第一个选项（实测症状：
        // 保存成功了但下拉还是 tavily）。
        return searchSettings();
      }
      case "test_search_backend": return {
        backend: window.__fixtureConfig.search.backend, hits: 2, error: null, latency_ms: 214,
        results: [
          { title: "edgeJev 部署说明", url: "https://example.test/jev", snippet: "本机 edgeJev 默认监听 8009 端口。" },
          { title: "Ollama 能力位说明", url: "https://example.test/ollama", snippet: "/api/tags 的 capabilities 是能力位的唯一可靠来源。" },
        ],
      };
      case "get_provider_quota": {
        await new Promise(resolve => setTimeout(resolve, args.adapter === "auto" ? 180 : 5));
        if (args.adapter === "deepseek") throw new Error("额度接口返回 HTTP 401");
        return { provider_id: args.providerId, source: args.adapter === "auto" ? "旧请求来源" : "测试额度来源", checked_at: "2026-09-10T08:00:00Z", status: args.adapter === "newapi" ? "unsupported" : "ok", metrics: args.adapter === "newapi" ? [] : [
          { label: "Key 消费限额", scope: "key", unit: "USD", used: 12, total: 100, remaining: 88, unlimited: false, model: null, resets_at: null },
          { label: "订阅每日额度", scope: "subscription", unit: "USD", used: 2, total: null, remaining: null, unlimited: false, model: null, resets_at: null },
        ], expirations: args.adapter === "newapi" ? [] : [
          { label: "Key 有效期", scope: "key", expires_at: null, unlimited: true },
          { label: "订阅到期时间", scope: "subscription", expires_at: "2027-01-01T00:00:00Z", unlimited: false },
        ], warnings: ["当前 Key 限额不是账户余额，未提供逐模型剩余调用次数。"] };
      }
      // Tauri 的窗口/事件插件调用属于基础设施；在夹具中视为成功，但不掩盖业务命令的意外调用。
      default:
        if (cmd === "plugin:event|listen") {
          // 记录事件处理器，测试可以模拟后端 emit（如原生菜单动作）。
          window.__fixtureEventHandlers = window.__fixtureEventHandlers ?? {};
          window.__fixtureEventHandlers[args.event] = window[`_${args.handler}`] ?? null;
          return 0;
        }
        if (cmd.startsWith("plugin:event|")) return 0;
        if (cmd === "plugin:window|start_dragging") {
          window.__fixtureDragStarted = true;
          window.__fixtureDragStarts = (window.__fixtureDragStarts ?? 0) + 1;
          return 0;
        }
        if (cmd.startsWith("plugin:window|")) return 0;
        throw new Error(`Unexpected fixture IPC: ${cmd}`);
    }
  } };
}

async function verifyAsyncPages(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(`async-pages: ${error.message}`));
  const consoleErrors = [];
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("dialog", dialog => dialog.accept());
  await page.goto(baseUrl);
  await page.getByRole("heading", { name: "OpenRouter", exact: true }).waitFor();
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: "用量与审计", exact: true }).click();
  await page.locator(".requests-table tbody tr.request-row").first().waitFor();
  await page.evaluate(() => { window.__fixtureAuditDelays = [350, 0]; });
  await page.locator("#audit-status").fill("4xx");
  await page.waitForFunction(() => window.__fixtureAuditRequests.some(r => r.command === "query_requests_v2" && r.filter.status === "4xx" && !r.completed));
  await page.locator("#audit-status").fill("5xx");
  await page.waitForFunction(() => window.__fixtureAuditRequests.some(r => r.command === "query_requests_v2" && r.filter.status === "5xx" && r.completed));
  await page.waitForFunction(() => window.__fixtureAuditRequests.some(r => r.command === "query_requests_v2" && r.filter.status === "4xx" && r.completed));
  await page.waitForTimeout(50);
  assert.equal(await page.locator(".requests-table tbody tr.request-row").count(), 0,
    "旧4xx查询晚返回后不能覆盖当前5xx筛选的空结果");
  assert.equal(await page.locator("#audit-status").inputValue(), "5xx");
  await page.locator(".card").filter({ has: page.locator(".audit-filters") }).screenshot({ path: path.join(output, "stats-filter-out-of-order.png") });
  await page.evaluate(() => { window.__fixtureAuditHold = true; window.__fixtureAuditPending = []; });
  await page.locator(".page-heading").getByRole("button", { name: "刷新", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureAuditPending.length === 1);
  const calibrationCard = page.locator(".card").filter({ hasText: "Token 计数校准" });
  assert.equal(await calibrationCard.locator("tbody tr").count(), 2, "前置：校准旧样本确实存在");
  await calibrationCard.getByRole("button", { name: "重置校准", exact: true }).click();
  await page.locator(".msg.ok").filter({ hasText: "已清空" }).waitFor();
  await page.evaluate(() => {
    window.__fixtureAuditHold = false;
    window.__fixtureAuditPending.splice(0).forEach(resolve => resolve());
  });
  await page.waitForFunction(() => !document.querySelector(".page-heading button").disabled);
  assert.equal(await calibrationCard.locator("tbody tr").count(), 0, "清空后晚到的旧poll不能复活校准样本");
  await calibrationCard.screenshot({ path: path.join(output, "stats-calibration-clear-race.png") });

  // StrictMode runs the mount effect twice: the first configuration snapshot must expire.
  await page.evaluate(() => { window.__fixtureSettingsLoadPlans = [{ delayMs: 350, nextPort: 15888 }, {}]; });
  await nav.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByText("统一接入地址", { exact: true }).waitFor();
  await page.waitForTimeout(450);
  if(process.env.LLMGW_UI_ASSETS==='dist'){
    assert.equal(await page.locator("#gateway-port").inputValue(),"15721","production mounts once and returns its captured configuration");
    await nav.getByRole("button",{name:"供应商",exact:true}).click();await nav.getByRole("button",{name:"设置",exact:true}).click();await page.getByText("统一接入地址",{exact:true}).waitFor();
    assert.equal(await page.locator("#gateway-port").inputValue(),"15888","a fresh production mount reads the updated configuration");
  }else{
    assert.equal(await page.locator("#gateway-port").inputValue(), "15888",
      "StrictMode第一次加载的旧配置不能覆盖第二次加载结果");
  }
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.locator("#gateway-port").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, process.env.LLMGW_UI_ASSETS==='dist'?"settings-production-remount.png":"settings-load-out-of-order.png"), fullPage: true });
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => { window.__fixtureSettingsLoadPlans = [{ delayMs: 350, error: "过期设置请求失败" }, {}]; });
  await nav.getByRole("button", { name: "设置", exact: true }).click();
  if(process.env.LLMGW_UI_ASSETS==='dist'){
    await page.getByRole("alert").filter({hasText:"过期设置请求失败"}).waitFor();
    await page.getByRole("button",{name:"重试加载设置",exact:true}).click();
  }
  await page.getByText("统一接入地址", { exact: true }).waitFor();
  await page.waitForTimeout(450);
  assert.equal(await page.getByRole("alert").count(), 0,
    "过期设置请求失败不能把已加载成功的页面改成错误状态");
  await page.screenshot({ path: path.join(output, process.env.LLMGW_UI_ASSETS==='dist'?"settings-production-retry-recovery.png":"settings-stale-error-ignored.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureProviderHold = true; window.__fixtureProviderPending = []; });
  await page.getByRole("button", { name: "轮换 Key", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureProviderPending.length === 1);
  assert.equal(await page.locator("#gateway-port").isEnabled(), false, "轮换Key及刷新期间不能提交旧配置快照");
  assert.equal(await page.locator("#cache-ttl").isEnabled(), false, "其他异步操作期间缓存编辑也应锁定");
  await page.locator("#gateway-port").scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, "settings-operation-locked.png"), fullPage: true });
  await page.evaluate(() => {
    window.__fixtureProviderHold = false;
    window.__fixtureProviderPending.splice(0).forEach(resolve => resolve());
  });
  await page.waitForFunction(() => !document.querySelector("#gateway-port").disabled);
  assert.equal(await page.evaluate(() => window.__fixtureConfig.unified_key), "fixture-rotated-only");
  const cacheCard = page.getByTestId("exact-cache-settings");
  assert.equal(await cacheCard.getByLabel("启用精确响应缓存").isChecked(), false, "缓存默认关闭");
  assert.equal(await page.locator("#cache-ttl").inputValue(), "0", "默认有效期0保持不过期");
  await page.locator("#cache-ttl").fill("120");
  await page.locator("#cache-ttl").press("Tab");
  await page.waitForFunction(() => window.__fixtureConfig.cache.ttl_secs === 120);
  await cacheCard.getByLabel("启用精确响应缓存").check();
  await page.waitForFunction(() => window.__fixtureConfig.cache.enabled === true);
  assert.equal(await page.evaluate(() => window.__fixtureConfig.cache.capacity), 200, "开关和有效期保存不能覆盖容量");
  const cacheSaves = await page.evaluate(() => window.__fixtureConfigUpdates.length);
  await page.locator("#cache-capacity").fill("0");
  await page.locator("#cache-capacity").press("Tab");
  await page.getByRole("alert").filter({ hasText: "缓存容量必须" }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureConfigUpdates.length), cacheSaves, "容量0不能提交到后端");
  await page.locator("#cache-capacity").fill("400");
  await page.locator("#cache-capacity").press("Tab");
  await page.waitForFunction(() => window.__fixtureConfig.cache.capacity === 400);
  await page.locator("#cache-ttl").fill("9007199254740992");
  await page.locator("#cache-ttl").press("Tab");
  await page.getByRole("alert").filter({ hasText: "缓存容量必须" }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureConfig.cache.ttl_secs), 120, "超出安全整数的有效期不能保存");
  const beforeInvalidPatch = await page.evaluate(() => window.__fixtureConfigUpdates.length);
  await page.getByLabel("启用自动故障转移").click();
  assert.equal(await page.evaluate(() => window.__fixtureConfigUpdates.length), beforeInvalidPatch,
    "其他配置入口也不能提交残留的非法缓存草稿");
  await page.locator("#cache-ttl").fill("0");
  await page.locator("#cache-ttl").press("Tab");
  await page.waitForFunction(() => window.__fixtureConfig.cache.ttl_secs === 0);
  assert.equal(await cacheCard.getByLabel("启用精确响应缓存").isChecked(), true);
  await cacheCard.screenshot({ path: path.join(output, "settings-exact-cache.png") });
  await page.evaluate(() => {
    window.__fixtureConfigHold = true;
    window.__fixtureConfigPending = [];
    window.__fixtureConfigEvents = 0;
    window.addEventListener("llm-gateway-config-changed", () => window.__fixtureConfigEvents++);
  });
  await page.locator("#gateway-port").fill("15999");
  await page.locator("#gateway-port").press("Tab");
  await page.waitForFunction(() => window.__fixtureConfigPending.length === 1);
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => {
    window.__fixtureConfigHold = false;
    window.__fixtureConfigPending.splice(0).forEach(resolve => resolve());
  });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.__fixtureConfigEvents), 0, "设置卸载后旧保存结果不能发布过期UI事件");
  assert(await page.evaluate(() => window.__fixtureConfigUpdates.every(cfg => cfg.unified_key === "fixture-rotated-only")),
    "轮换后的配置保存不应提交旧统一Key");
  await page.evaluate(() => { window.__fixtureConfig.routing_strategy = "custom"; });
  await nav.getByRole("button", { name: "设置", exact: true }).click();
  await page.getByRole("button", { name: "添加规则", exact: true }).click();
  await page.getByPlaceholder("例如 claude-").fill("safe-");
  await page.locator("#cache-ttl").fill("9007199254740992");
  await page.locator("#cache-ttl").press("Tab");
  await page.getByRole("alert").filter({ hasText: "缓存容量必须" }).waitFor();
  const beforeInvalidRuleSave = await page.evaluate(() => window.__fixtureConfigUpdates.length);
  await page.getByRole("button", { name: "保存规则", exact: true }).click();
  assert.equal(await page.evaluate(() => window.__fixtureConfigUpdates.length), beforeInvalidRuleSave,
    "自定义规则入口也不能提交残留的非法缓存草稿");
  await page.locator("#cache-ttl").fill("0");
  await page.locator("#cache-ttl").press("Tab");
  await page.waitForFunction(() => !document.querySelector("#cache-ttl").disabled);
  await page.evaluate(() => { window.__fixtureConfigHold = true; window.__fixtureConfigPending = []; });
  const beforeLateRuleEvents = await page.evaluate(() => window.__fixtureConfigEvents);
  await page.getByRole("button", { name: "保存规则", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureConfigPending.length === 1);
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => {
    window.__fixtureConfigHold = false;
    window.__fixtureConfigPending.splice(0).forEach(resolve => resolve());
  });
  await page.waitForTimeout(50);
  assert.equal(await page.evaluate(() => window.__fixtureConfigEvents), beforeLateRuleEvents,
    "自定义规则卸载后旧保存结果不能发布过期UI事件");
  assert.deepEqual(consoleErrors, [], "异步页面检查不应出现控制台错误");
  await context.close();

  const pollContext = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await pollContext.addInitScript(fixture);
  // Speed up only the application's five-second polling timer, keeping request delays real.
  await pollContext.addInitScript(() => {
    const timeout = window.setTimeout.bind(window), interval = window.setInterval.bind(window);
    window.setTimeout = (callback, delay, ...args) => timeout(callback, delay === 5000 ? 80 : delay, ...args);
    window.setInterval = (callback, delay, ...args) => interval(callback, delay === 5000 ? 80 : delay, ...args);
  });
  const pollPage = await pollContext.newPage();
  pollPage.on("pageerror", error => errors.push(`stats-poll: ${error.message}`));
  pollPage.on("dialog", dialog => dialog.accept());
  await pollPage.goto(baseUrl);
  await pollPage.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "用量与审计", exact: true }).click();
  await pollPage.locator(".requests-table tbody tr.request-row").first().waitFor();
  await pollPage.evaluate(() => {
    window.__fixtureAuditHold = true;
    window.__fixtureAuditPending = [];
    window.__fixtureStatsFailure = true;
  });
  // Let the accelerated polling timer start the held request. Clicking refresh here
  // races the 80 ms timer, which can disable the button before Playwright dispatches.
  await pollPage.waitForFunction(() => window.__fixtureAuditPending.length >= 1);
  assert(await pollPage.locator(".page-heading").getByRole("button").isDisabled());
  await pollPage.waitForTimeout(250);
  assert.equal(await pollPage.evaluate(() => window.__fixtureAuditPending.length), 1,
    "查询未结束时五秒轮询不能再启动同一筛选查询");
  await pollPage.evaluate(() => {
    window.__fixtureAuditHold = false;
    window.__fixtureStatsFailure = false;
    window.__fixtureAuditPending.splice(0).forEach(resolve => resolve());
  });
  await pollPage.locator(".page-heading").getByRole("button", { name: "刷新", exact: true }).waitFor();
  await pollPage.waitForFunction(() => !document.body.innerText.includes("加载统计失败"));
  await pollPage.locator("#audit-export-jsonl").click();
  await pollPage.locator(".msg.ok").filter({ hasText: "已导出" }).waitFor();
  await pollPage.waitForTimeout(250);
  assert((await pollPage.locator(".msg.ok").innerText()).includes("已导出"),
    "后台刷新成功不能清除审计导出反馈");
  await pollPage.locator(".msg.ok").scrollIntoViewIfNeeded();
  await pollPage.screenshot({ path: path.join(output, "stats-export-feedback-retained.png"), fullPage: true });
  await pollPage.evaluate(() => { window.__fixtureExportFailure = true; });
  await pollPage.locator("#audit-export-jsonl").click();
  await pollPage.locator(".msg.err").filter({ hasText: "导出失败" }).waitFor();
  await pollPage.waitForTimeout(250);
  assert((await pollPage.locator(".msg.err").innerText()).includes("模拟审计导出失败"),
    "后台刷新成功不能清除导出失败信息");
  await pollPage.locator(".msg.err").scrollIntoViewIfNeeded();
  await pollPage.screenshot({ path: path.join(output, "stats-export-error-retained.png"), fullPage: true });
  await pollContext.close();
}

async function assertBufferedChatDispatches(page, count) {
  const { calls, buffered } = await page.evaluate(() => ({
    calls: window.__fixtureCalls,
    buffered: window.__fixtureBufferedChatCalls ?? [],
  }));
  const sends = calls.filter(c => /^desktop_chat(?:_v2)?$/.test(c));
  assert.deepEqual(sends, Array(count).fill("desktop_chat_v2"), "ordinary buffered chat sends exactly once per action, only through V2");
  if (count === 0) return;
  const firstRead = calls.indexOf("list_desktop_chat_receipts");
  assert(firstRead >= 0 && firstRead < calls.indexOf("desktop_chat_v2"), "receipt readiness must precede ordinary send");
  assert.equal(buffered.length, count);
  const ids = new Set();
  const operationUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  for (const { operationId, keys } of buffered) {
    assert.deepEqual(keys, ["input", "requestId"], "buffered V2 has no legacy readiness/event channel");
    assert.match(operationId, operationUUID);
    assert(!ids.has(operationId), "separate actions must not reuse an operation id");
    ids.add(operationId);
  }
}

async function verifyChatPage(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 } });
  await context.addInitScript(fixture);
  const fixtureOrigin = new URL(baseUrl).origin;
  let foreignRequests = 0;
  const guardFixtureOrigin = async route => {
    if (new URL(route.request().url()).origin === fixtureOrigin) return route.fallback();
    foreignRequests++;
    await route.abort();
  };
  await context.route("**/*", guardFixtureOrigin);
  const page = await context.newPage();
  page.on("pageerror", e => errors.push(`chat: ${e.message}`));
  page.on("console", m => { if (m.type() === "error") errors.push(`chat: ${m.text()}`); });
  await page.goto(baseUrl);
  const nav = page.getByRole("navigation", { name: "主导航" });
  await page.evaluate(() => {
    const ps = window.__fixtureProviders;
    ps[0].models.push({ ...ps[0].models[0], alias: "disabled-fixture", enabled: false });
    window.__fixtureExplain = [{ provider_id: ps[0].id, provider_name: ps[0].name, model: ps[0].models[0].alias,
      upstream: "fixture-model", score: 0.75, eligible: true, ineligible_reason: null, breakdown: { factors: [], exact_match_bonus: 1, total: 0.75 } }];
  });
  await nav.getByRole("button", { name: "聊天测试", exact: true }).click();
  const chat = page.getByTestId("chat-page");
  await chat.locator("#chat-model:not(:disabled)").waitFor();
  await assertBufferedChatDispatches(page, 0); // Opening chat must not spend model quota.
  assert.equal(await chat.locator('option[value$="disabled-fixture"]').count(), 0);
  await chat.locator(".chat-scores summary").click();
  assert((await chat.innerText()).includes("0.7500"), "display backend score without recomputing it");
  await chat.locator("#chat-prompt").fill("只回复收到 <img onerror=alert(1)>");
  await page.evaluate(() => { window.__fixtureChatHold = true; });
  await chat.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.waitForFunction(() => Boolean(window.__fixtureChatRelease));
  assert(await chat.locator("#chat-model").isDisabled());
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => { window.__fixtureChatHold = false; window.__fixtureChatRelease(); });
  await nav.getByRole("button", { name: "聊天测试", exact: true }).click();
  await chat.getByText("收到，模型已接入。", { exact: true }).waitFor();
  assert.equal(await chat.locator("img").count(), 0, "model and user text is rendered safely as text");
  assert((await chat.innerText()).includes("降级 0 次"));
  assert((await chat.innerText()).includes("输入 5 / 输出 2 / 合计 7 tokens"));
  await chat.locator("#chat-model:not(:disabled)").waitFor();
  const explicit = await chat.locator("#chat-model option").nth(1).getAttribute("value");
  await chat.locator("#chat-model").selectOption(explicit);
  await chat.locator("#chat-prompt").fill("第二条");
  await chat.locator("#chat-prompt").press("Control+Enter");
  await page.waitForFunction(() => window.__fixtureChatInputs?.length === 2);
  await chat.locator("#chat-prompt").filter({ hasText: "" }).waitFor();
  await page.waitForFunction(() => document.querySelector("#chat-prompt").value === "");
  const inputs = await page.evaluate(() => window.__fixtureChatInputs);
  assert.equal(inputs[0].model, "auto"); assert.equal(inputs[1].model, explicit);
  assert.equal(inputs[1].messages.length, 3); assert.equal(inputs[1].session_id, inputs[0].session_id);
  await chat.getByRole("button", { name: "新建对话", exact: true }).click();
  await page.evaluate(() => {
    window.__fixtureChatFailure = true; window.__fixtureChatHold = true; window.__fixtureChatRelease = null;
  });
  await chat.locator("#chat-prompt").fill("失败时保留输入");
  await chat.getByRole("button", { name: "发送消息", exact: true }).click();
  await page.waitForFunction(() => Boolean(window.__fixtureChatRelease));
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => { window.__fixtureProviderHold = true; window.__fixtureProviderPending = []; });
  await nav.getByRole("button", { name: "聊天测试", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureProviderPending.length > 0);
  await page.evaluate(() => { window.__fixtureChatHold = false; window.__fixtureChatRelease(); });
  await chat.getByRole("alert").filter({ hasText: "HTTP 503" }).waitFor();
  await page.evaluate(() => {
    window.__fixtureProviderHold = false;
    window.__fixtureProviderPending.splice(0).forEach(resolve => resolve());
  });
  await chat.locator("#chat-model:not(:disabled)").waitFor();
  assert((await chat.getByRole("alert").allTextContents()).some(text => text.includes("HTTP 503")),
    "a delayed successful score refresh must not erase the failed chat request");
  assert.equal(await chat.locator("#chat-prompt").inputValue(), "失败时保留输入");
  assert.equal(await chat.locator(".chat-turn").count(), 0);
  const recorded = () => page.evaluate(() => window.__fixtureChatInputs);
  const ipcCount = () => page.evaluate(() => window.__fixtureCalls.length);
  const prompt = chat.locator("#chat-prompt");
  const send = chat.getByRole("button", { name: "发送消息", exact: true });
  const isolate = chat.getByRole("button", { name: "保留草稿并建立隔离会话", exact: true });
  const traceHint = chat.getByTestId("chat-error-context");
  const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const third = (await recorded())[2];
  assert.notEqual(third.session_id, inputs[0].session_id);
  assert.equal((await recorded()).length, 3);
  await isolate.waitFor({ state: "visible" });
  assert.match(await traceHint.innerText(), /未取得本次请求的就绪追踪标识.*无法确认是否存在审计记录/);
  assert(await send.isDisabled(), "the send button stays locked after a no-ready failure");
  assert(await chat.getByRole("button", { name: "新建对话", exact: true }).isDisabled(), "generic reset cannot bypass isolation");
  assert(await chat.getByRole("button", { name: "打开对话 JSON 副本", exact: true }).isDisabled(), "opening a copy cannot bypass isolation");
  assert(await chat.locator('input[type="file"]').isDisabled(), "the import input is also disabled");
  assert(!(await prompt.isDisabled()), "the user can still edit the preserved draft");
  await page.screenshot({ path: path.join(output, "chat-error.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureChatFailure = false; });
  const blockedIpcCount = await ipcCount();
  await prompt.press("Control+Enter");
  assert.equal(await ipcCount(), blockedIpcCount, "the keyboard shortcut must not dispatch on the blocked session");
  await chat.locator("form.chat-compose").evaluate(form => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  assert.equal(await ipcCount(), blockedIpcCount, "form submit must not dispatch on the blocked session");
  assert.equal((await recorded()).length, 3, "the failed request has not been replayed");
  assert(await send.isDisabled());
  assert.equal(await prompt.inputValue(), "失败时保留输入");
  assert.equal(await chat.locator(".chat-turn").count(), 0);

  const isolateWithoutDispatch = async (draft, count) => {
    const calls = await ipcCount();
    const diagnostic = await traceHint.innerText();
    await isolate.click();
    assert.equal(await ipcCount(), calls, "isolation is local and must not call any IPC");
    assert.equal((await recorded()).length, count, "isolation must not send or retry");
    assert.equal(await prompt.inputValue(), draft, "isolation must preserve the retry draft");
    assert(await prompt.evaluate(el => el === document.activeElement), "isolation returns focus to the draft");
    assert.equal(await traceHint.innerText(), diagnostic, "isolation must retain the old request's audit hint");
    await page.waitForFunction(() => !document.querySelector('[data-testid="chat-page"] button[type=submit]').disabled);
  };
  await isolateWithoutDispatch("失败时保留输入", 3);
  await send.click();
  await chat.getByText("收到，模型已接入。", { exact: true }).waitFor();
  const afterRetry = await recorded();
  assert.equal(afterRetry.length, 4, "the explicit retry sends exactly once");
  const retry = afterRetry[3];
  assert.match(retry.session_id, uuidV4);
  assert.notEqual(retry.session_id, third.session_id, "retry after unknown must use an isolated session");
  assert.equal(retry.messages.at(-1).content, "失败时保留输入", "isolated retry must retain the draft");
  await page.screenshot({ path: path.join(output, "chat-desktop.png"), fullPage: true });

  const turns = chat.locator(".chat-history .chat-text");
  const confirmed = ["失败时保留输入", "收到，模型已接入。"];
  assert.deepEqual(await turns.allTextContents(), confirmed);
  const followup = "已有确认历史时保留后续草稿";
  await page.evaluate(() => { window.__fixtureChatFailure = true; });
  await prompt.fill(followup);
  await send.click();
  await chat.getByRole("alert").filter({ hasText: "HTTP 503" }).waitFor();
  await chat.locator("#chat-model:not(:disabled)").waitFor();
  const afterFollowupFailure = await recorded();
  assert.equal(afterFollowupFailure.length, 5);
  const failedFollowup = afterFollowupFailure[4];
  assert.equal(failedFollowup.session_id, retry.session_id, "the follow-up starts from the confirmed session");
  assert.deepEqual(await turns.allTextContents(), confirmed, "uncertain turns never become confirmed history");
  await page.evaluate(() => { window.__fixtureChatFailure = false; });
  await isolateWithoutDispatch(followup, 5);
  assert.deepEqual(await turns.allTextContents(), confirmed, "local isolation keeps the confirmed history visible");
  await prompt.press("Control+Enter");
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="chat-page"] .chat-history .chat-turn').length === 4);
  const finalInputs = await recorded();
  assert.equal(finalInputs.length, 6, "one manual follow-up sends once, including the known history");
  const recovered = finalInputs[5];
  assert.match(recovered.session_id, uuidV4);
  assert.notEqual(recovered.session_id, failedFollowup.session_id);
  assert.deepEqual(recovered.messages, [
    {role: "user", content: confirmed[0]},
    {role: "assistant", content: confirmed[1]},
    {role: "user", content: followup},
  ]);
  assert.deepEqual(await turns.allTextContents(), [...confirmed, followup, confirmed[1]]);
  await assertBufferedChatDispatches(page, 6);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(output, "chat-narrow.png"), fullPage: true });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2), "chat must fit narrow layouts");
  await context.close();
  const empty = await browser.newContext(); await empty.addInitScript(fixture, { empty: true });
  await empty.route("**/*", guardFixtureOrigin);
  const emptyPage = await empty.newPage();
  emptyPage.on("pageerror", e => errors.push(`chat empty: ${e.message}`));
  emptyPage.on("console", m => { if (m.type() === "error") errors.push(`chat empty: ${m.text()}`); });
  await emptyPage.goto(baseUrl);
  await emptyPage.getByRole("button", { name: "跳过引导", exact: true }).click();
  await emptyPage.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "聊天测试", exact: true }).click();
  await emptyPage.getByText("没有已启用的聊天模型", { exact: false }).waitFor();
  assert(await emptyPage.getByRole("button", { name: "发送消息", exact: true }).isDisabled());
  await assertBufferedChatDispatches(emptyPage, 0);
  await emptyPage.screenshot({ path: path.join(output, "chat-empty.png"), fullPage: true });
  await empty.close();
  assert.equal(foreignRequests, 0, "chat fixture must not contact a real origin");
}

async function verifyUsageEnhancements(browser, errors) {
  await require("./client-fee-ui.cjs").verifyClientFees(browser, fixture, baseUrl, output, errors);
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addInitScript(fixture);
  await context.addInitScript(()=>{
    const seed=window.__fixtureRequests[0];
    window.__fixtureRequests=Array.from({length:250},(_,i)=>({...seed,ts:Math.floor(new Date(i<125?'2026-10-13T08:00:00':'2026-10-12T08:00:00').getTime()/1000),requested_model:`row-${i}`}));
  });
  const page=await context.newPage();page.on('pageerror',e=>errors.push(String(e)));
  await page.goto(baseUrl);const nav=page.getByRole('navigation',{name:'主导航'});
  await nav.getByRole('button',{name:'用量与审计',exact:true}).click();
  await page.getByText(/有效样本 3/).waitFor();
  await page.getByText(/P50 220ms · P95 410ms/).waitFor();
  await page.getByText('当前 1–120 / 共 250 条',{exact:true}).waitFor();
  const initialV2Calls=await page.evaluate(()=>window.__fixtureCalls);
  for(const command of ['stats_overview_v2','query_requests_v2','usage_stats_v2']) assert(initialV2Calls.includes(command), `Stats must invoke ${command}`);
  for(const command of ['stats_overview','query_requests','export_requests']) assert(!initialV2Calls.includes(command), `Stats must not invoke legacy ${command}`);

  assert.equal(await page.evaluate(()=>window.__fixtureClientScanCalls??0),0,'page entry does not scan local client logs');
  await page.locator('#audit-next').click();await page.getByText('当前 121–240 / 共 250 条',{exact:true}).waitFor();
  await page.locator('#audit-export-jsonl').click();
  await page.waitForFunction(()=>window.__lastExport?.filter.offset===0);
  assert.equal(await page.evaluate(()=>window.__lastExport.filter.limit),null,'export covers all filtered rows');
  assert.equal(await page.evaluate(()=>window.__lastExport.command),'export_requests_v2','Stats export uses the bounded v2 command');
  await page.locator('#audit-next').click();await page.getByText('当前 241–250 / 共 250 条',{exact:true}).waitFor();
  assert(await page.locator('#audit-next').isDisabled());
  await page.locator('#audit-from-time').fill('2026-10-13T00:00');await page.locator('#audit-to-time').fill('2026-10-13T23:59');
  await page.getByText('当前 1–120 / 共 125 条',{exact:true}).waitFor();
  const latest=await page.evaluate(()=>window.__fixtureAuditRequests.at(-1).filter);
  assert.equal(latest.offset,0);assert.equal(latest.from_ts,Math.floor(new Date('2026-10-13T00:00').getTime()/1000));
  await page.locator('#audit-from-time').fill('2026-10-14T00:00');await page.getByText(/时间范围无效或开始时间晚于结束时间/).waitFor();assert(await page.locator('#audit-export-jsonl').isDisabled());
  await page.locator('#audit-reset').click();await page.getByText('当前 1–120 / 共 250 条',{exact:true}).waitFor();
  const panel=page.getByTestId('client-usage-panel');
  await panel.locator('#client-usage-from').fill('2026-10-13');await panel.locator('#client-usage-to').fill('2026-10-13');
  await page.evaluate(()=>{window.__fixtureClientScanHold=true;});await panel.locator('#client-usage-scan').click();
  await page.waitForFunction(()=>Boolean(window.__fixtureClientScanRelease));assert(await panel.locator('#client-usage-scan').isDisabled());
  await page.evaluate(()=>{window.__fixtureClientScanHold=false;window.__fixtureClientScanRelease();});
  await panel.getByTestId('client-usage-table').locator('tbody tr').nth(1).waitFor();
  assert.equal(await page.evaluate(()=>window.__fixtureClientScanCalls),1);
  const qoder=panel.getByTestId('client-usage-table').locator('tbody tr').filter({hasText:'Qoder CLI'});assert((await qoder.innerText()).includes('未知'));assert((await qoder.innerText()).includes('2 条用量未报告'));
  await page.evaluate(()=>{window.__fixtureClientScanFailure=true;});await panel.locator('#client-usage-scan').click();await panel.getByText(/读取客户端用量失败/).waitFor();assert.equal(await panel.locator('tbody tr').count(),3,'failed refresh preserves previous snapshot');
  await page.evaluate(()=>{window.__fixtureClientScanFailure=false;window.__fixtureClientScanEmpty=true;});await panel.locator('#client-usage-scan').click();await panel.getByText(/所选范围没有可显示的用量记录/).waitFor();
  await page.evaluate(()=>{window.__fixtureClientScanEmpty=false;});await panel.locator('#client-usage-scan').click();await panel.locator('tbody tr').nth(1).waitFor();
  await panel.screenshot({path:path.join(output,'client-usage-known-unknown.png')});
  await page.screenshot({path:path.join(output,'audit-pagination-time.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});await panel.scrollIntoViewIfNeeded();
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),'usage panel must not overflow mobile viewport');
  await panel.screenshot({path:path.join(output,'client-usage-narrow.png')});
  await page.setViewportSize({width:1440,height:1000});
  await panel.locator('#client-usage-from').fill('2026-10-12');await panel.locator('#client-usage-to').fill('2026-10-13');await panel.locator('#client-usage-scan').click();
  const total=panel.getByTestId('client-usage-table').locator('tbody tr').filter({hasText:'range-model'});
  await page.waitForFunction(()=>window.__fixtureClientScanArgs?.fromDay==='2026-10-12');
  await total.getByText('5 次',{exact:false}).waitFor();assert.equal(await total.count(),1,'one range total per source/provider/model');
  assert((await total.innerText()).includes('USD 0.000066'));
  assert((await panel.getByTestId('client-usage-table').locator('thead').innerText()).includes('预计费用'));
  assert(!(await panel.getByTestId('client-usage-table').locator('thead').innerText()).includes('命中 /'));
  const chart=panel.getByTestId('client-usage-chart');await chart.getByLabel('曲线指标').selectOption('cost');
  const ys=await chart.locator('circle').evaluateAll(es=>es.map(e=>Number(e.getAttribute('cy'))));
  assert(Math.max(...ys)-Math.min(...ys)>10,'sub-dollar expense curves must scale to visible variation');
  assert.equal(await panel.locator('details').getAttribute('open'),null,'technical details initially collapsed');
  await chart.scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'client-usage-range-cost-curve.png')});
  await total.scrollIntoViewIfNeeded();await page.screenshot({path:path.join(output,'client-usage-range-totals.png')});
  await chart.locator('circle[data-day="2026-10-12"]').first().focus();await page.keyboard.press('Enter');
  await page.waitForFunction(()=>window.__fixtureClientScanArgs?.toDay==='2026-10-12');
  await panel.getByTestId('client-usage-period').getByText(/2026-10-12 至 2026-10-12/).waitFor();
  assert.equal(await panel.getByTestId('client-usage-table').locator('tbody tr').count(),1,'point selection filters a single day');
  assert((await total.innerText()).includes('USD 0.00002'));
  await panel.getByLabel('用量排序').selectOption('source');
  await panel.getByRole('button',{name:'近 30 天',exact:true}).click();
  await page.waitForFunction(()=>window.__fixtureClientScanArgs?.fromDay!==window.__fixtureClientScanArgs?.toDay);
  const shortcut=await page.evaluate(()=>window.__fixtureClientScanArgs);assert.equal((Date.parse(shortcut.toDay)-Date.parse(shortcut.fromDay))/86400000,29);
  await panel.getByRole('button',{name:'今天',exact:true}).click();
  await page.waitForFunction(()=>window.__fixtureClientScanArgs?.fromDay===window.__fixtureClientScanArgs?.toDay);
  await panel.locator('summary').click();assert.notEqual(await panel.locator('details').getAttribute('open'),null);
  await context.close();
}

async function verifyChatEnhancements(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  page.on("pageerror", e => errors.push(`chat-enhancements: ${e.message}`));
  await page.goto(baseUrl);
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: "聊天测试", exact: true }).click();
  const chat = page.getByTestId("chat-page"), prompt = chat.locator("#chat-prompt");
  await chat.locator("#chat-model:not(:disabled)").waitFor();
  await page.evaluate(() => { window.__fixtureChatReasoning = "第一轮独立推理证据"; window.__fixtureChatReplyMetadata={finish_reason:"length",response_metadata:{finish_reason:"reported",usage:"reported"}}; });
  await prompt.fill("第一轮");
  await chat.getByRole("button", { name: "发送消息", exact: true }).click();
  await chat.locator(".chat-turn.assistant").waitFor();
  await chat.locator("#chat-model:not(:disabled)").waitFor();
  await page.evaluate(() => { window.__fixtureChatReasoning = null; window.__fixtureChatReplyMetadata={finish_reason:null,response_metadata:{finish_reason:"unavailable",usage:"reported"},usage:{prompt_tokens:0,completion_tokens:null,total_tokens:7,credit_units:"0.125"}}; });
  await prompt.fill("第二轮");
  await prompt.press("Control+Enter");
  await chat.locator(".chat-turn.assistant").nth(1).waitFor();
  assert.equal(await chat.locator(".chat-meta").count(), 2, "second response must preserve the first response metadata");
  assert((await chat.locator(".chat-meta").nth(0).innerText()).includes("结束原因：length"));
  assert((await chat.locator(".chat-meta").nth(1).innerText()).includes("结束原因：未知"));
  assert((await chat.locator(".chat-meta").nth(1).innerText()).includes("输入 0 / 输出 未知"));
  await chat.locator(".chat-turn.assistant").first().getByText("推理内容", { exact: true }).click();
  await chat.getByText("第一轮独立推理证据", { exact: true }).waitFor();
  const inputs = await page.evaluate(() => window.__fixtureChatInputs);
  assert.deepEqual(inputs[1].messages, [
    {role:"user",content:"第一轮"},
    {role:"assistant",content:"收到，模型已接入。",reasoning_content:"第一轮独立推理证据"},
    {role:"user",content:"第二轮"},
  ], "IPC replays only bounded conversational history, never result/trace/usage/refusal presentation metadata");
  await page.screenshot({ path: path.join(output, "chat-metadata-preserved.png"), fullPage: true });

  await page.evaluate(() => { window.__fixtureSavePath = "C:/fixture/chat.json"; });
  await chat.getByRole("button", { name: "导出对话 JSON", exact: true }).click();
  await chat.getByRole("status").filter({ hasText: "已导出" }).waitFor();
  const exported = await page.evaluate(() => window.__fixtureChatExports[0]);
  assert.equal(exported.dest, "C:/fixture/chat.json");
  assert.equal(exported.transcript.turns.length, 4);
  assert.equal(exported.transcript.turns[1].result.reasoning, "第一轮独立推理证据");
  assert.equal(exported.transcript.turns[1].result.trace_id, "fixture-trace");
  assert.equal(exported.transcript.turns[3].result.usage.total_tokens, 7);
  assert.equal(exported.transcript.session_id, inputs[0].session_id);
  assert.equal(await page.evaluate(() => window.__fixtureChatInputs.length), 2, "export must not send another model request");
  await page.evaluate(() => { window.__fixtureSavePath = null; });
  await chat.getByRole("button", { name: "导出对话 JSON", exact: true }).click();
  await chat.getByRole("button", { name: "导出对话 JSON", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureChatExports.length), 1, "cancel must not write a file");
  assert.equal(await chat.getByRole("status").filter({ hasText: "已导出" }).count(), 0, "cancel must not retain a success message");
  await page.evaluate(() => { window.__fixtureSavePath = "C:/fixture/chat.json"; window.__fixtureChatExportFailure = true; });
  await chat.getByRole("button", { name: "导出对话 JSON", exact: true }).click();
  await chat.getByRole("alert").filter({ hasText: "模拟本地对话文件不可写" }).waitFor();
  assert.equal(await chat.locator(".chat-turn").count(), 4, "failed export preserves history");

  // The selected conversation is snapshotted before the asynchronous save dialog.
  await page.evaluate(() => { window.__fixtureChatExportFailure = false; window.__fixtureSaveHold = true; });
  await chat.getByRole("button", { name: "导出对话 JSON", exact: true }).click();
  await page.waitForFunction(() => Boolean(window.__fixtureSaveRelease));
  await chat.getByRole("button", { name: "新建对话", exact: true }).click();
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => { window.__fixtureSaveHold = false; window.__fixtureSaveRelease(); });
  await page.waitForFunction(() => window.__fixtureChatExports.length === 2);
  const afterSwitch = await page.evaluate(() => window.__fixtureChatExports[1].transcript);
  assert.deepEqual(afterSwitch.turns, exported.transcript.turns);
  assert.equal(afterSwitch.session_id, exported.transcript.session_id);
  await nav.getByRole("button", { name: "聊天测试", exact: true }).click();
  await chat.locator("#chat-model:not(:disabled)").waitFor();
  assert.equal(await chat.locator(".chat-turn").count(), 0, "export completion does not restore an old conversation");
  await prompt.fill("中文输入尚在组合");
  await prompt.dispatchEvent("compositionstart", { data: "中文" });
  await prompt.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true });
  await prompt.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: false });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await page.evaluate(() => window.__fixtureChatInputs.length), 2, "composition must block both composing and legacy shortcut events");
  await prompt.dispatchEvent("compositionend", { data: "中文" });
  await prompt.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, keyCode: 229 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await page.evaluate(() => window.__fixtureChatInputs.length), 2, "IME keyCode 229 must not submit");
  assert.equal(await prompt.inputValue(), "中文输入尚在组合");
  await prompt.press("Control+Enter");
  await chat.locator(".chat-turn.assistant").waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureChatInputs.length), 3, "normal shortcut still submits once after composition");
  await assertBufferedChatDispatches(page, 3);
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2));
  await page.screenshot({ path: path.join(output, "chat-export-ime-narrow.png"), fullPage: true });
  await context.close();
}

async function verifySessionPagination(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  page.on("pageerror", e => errors.push(`session-pagination: ${e.message}`));
  page.on("dialog", dialog => dialog.accept());
  await page.goto(baseUrl);
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "会话上下文", exact: true }).click();
  await page.locator(".session-item").first().waitFor();
  await page.evaluate(() => { window.__fixtureSessionMessageHold = true; window.__fixtureSessionDeleteFailure = true; });
  await page.locator(".session-item").filter({ hasText: "通用网关长上下文" }).click();
  await page.waitForFunction(() => Boolean(window.__fixtureSessionMessageRelease));
  await page.getByRole("button", { name: "删除会话", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "模拟删除会话失败" }).waitFor();
  await page.evaluate(() => { window.__fixtureSessionMessageHold = false; window.__fixtureSessionMessageRelease(); });
  await page.locator(".session-message").nth(3).waitFor({ timeout: 5000 });
  assert.equal(await page.getByText("正在加载消息时间线", { exact: true }).count(), 0, "delete failure must release the obsolete message load");
  await page.evaluate(() => {
    window.__fixtureSessionDeleteFailure = false;
    const base = window.__fixtureMessages[0];
    window.__fixtureSessionPages = { "session-slow": Array.from({ length: 501 }, (_, i) => ({ ...base, id: i + 1, session_id: "session-slow", content: `分页消息 ${i + 1}` })) };
    window.__fixtureSessions[0].message_count = 501;
  });
  await page.locator(".session-item").filter({ hasText: "通用网关长上下文" }).click();
  await page.locator(".session-message").nth(499).waitFor();
  assert.equal(await page.locator(".session-message").count(), 500);
  await page.evaluate(() => { window.__fixtureSessionPageFailure = 500; });
  await page.getByRole("button", { name: "加载更多消息", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "模拟消息读取失败" }).waitFor();
  assert.equal(await page.locator(".session-message").count(), 500, "failed later page preserves previous messages");
  await page.evaluate(() => {
    delete window.__fixtureSessionPageFailure;
    window.__fixtureSessionPages["session-slow"].push({ ...window.__fixtureSessionPages["session-slow"][0], id: 502, content: "分页期间新消息 502" });
  });
  await page.getByRole("button", { name: "重试读取消息", exact: true }).click();
  await page.getByText("分页期间新消息 502", { exact: true }).waitFor();
  assert.equal(await page.locator(".session-message").count(), 502);
  assert.equal(await page.getByRole("button", { name: "加载更多消息", exact: true }).count(), 0);
  await page.getByText("已加载 502 条消息", { exact: true }).waitFor();
  await page.screenshot({ path: path.join(output, "sessions-page-retry.png"), fullPage: true });

  await page.locator(".session-item").filter({ hasText: "通用网关长上下文" }).click();
  await page.locator(".session-message").nth(499).waitFor();
  await page.evaluate(() => { window.__fixtureSessionPageHold = { id: "session-slow", after: 500 }; });
  await page.getByRole("button", { name: "加载更多消息", exact: true }).click();
  await page.waitForFunction(() => Boolean(window.__fixtureSessionPageRelease));
  await page.locator(".session-item").filter({ hasText: "快速切换验证" }).click();
  await page.getByText("这是快速切换后的正确会话内容。", { exact: true }).waitFor();
  await page.evaluate(() => { window.__fixtureSessionPageHold = null; window.__fixtureSessionPageRelease(); });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
  assert.equal(await page.locator(".session-message").count(), 1, "late page must not append to a different conversation");
  await page.evaluate(() => { window.__fixtureSessionPageFailure = 0; });
  await page.locator(".session-item").filter({ hasText: "空会话" }).click();
  await page.getByRole("alert").filter({ hasText: "模拟消息读取失败" }).waitFor();
  await page.evaluate(() => { delete window.__fixtureSessionPageFailure; });
  await page.getByRole("button", { name: "重试读取消息", exact: true }).click();
  await page.getByText("该会话暂无可显示的消息", { exact: true }).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2));
  await page.screenshot({ path: path.join(output, "sessions-empty-recovered-narrow.png"), fullPage: true });
  await context.close();
}

async function verifyQoderLogin(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(`qoder-login: ${error.message}`));
  try {
    await page.goto(baseUrl);
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "客户端接入", exact: true }).click();
    await page.locator(".boot-splash").waitFor({ state: "hidden" });
    const global = page.getByTestId("qoder-login-global"), cn = page.getByTestId("qoder-login-cn");
    const button = (section, name) => section.getByRole("button", { name, exact: true });
    await page.waitForFunction(() => window.__fixtureCalls.filter(c => c === "qoder_login_status").length === 2);
    assert.deepEqual((await page.evaluate(() => window.__fixtureCalls)).filter(c => /^(qoder_login_(start|poll|refresh)|qoder_job_(prepare|refresh|reissue)|register_qoder_provider)$/.test(c)), [], "entry only reads local status");
    await global.getByLabel("本机账号名称").fill("非法账号");
    assert(await button(global, "网页登录").isDisabled());
    assert.equal(await global.getByLabel("本机账号名称").getAttribute("aria-invalid"), "true");
    await global.getByLabel("本机账号名称").fill("qoder");
    await global.getByLabel("本机账号名称").focus();
    await page.keyboard.press("Tab");
    assert(await button(global, "网页登录").evaluate(el => el === document.activeElement), "keyboard can reach login submit");
    await page.keyboard.press("Enter");
    await button(global, "打开官方授权网页").waitFor();
    assert.equal(await page.evaluate(() => window.__fixtureOpenedOfficialUrl ?? null), null);
    await button(global, "打开官方授权网页").click();
    await page.waitForFunction(() => window.__fixtureOpenedOfficialUrl?.startsWith("https://qoder.com/device/selectAccounts?"));
    await page.evaluate(() => { window.__fixtureQdAuthorize = true; });
    await global.getByText("离线 global qoder", { exact: false }).waitFor();
    assert.equal(await button(cn, "重新网页登录").count(), 0, "global login does not log in CN");
    assert((await global.innerText()).includes("未知（官方未提供）"));
    await global.screenshot({ path: path.join(output, "qoder-global-login-authenticated.png") });
    await button(cn, "网页登录").click();
    await button(cn, "打开官方授权网页").click();
    await page.waitForFunction(() => window.__fixtureOpenedOfficialUrl?.startsWith("https://qoder.cn/device/selectAccounts?"));
    await cn.getByText("离线 cn qoder", { exact: false }).waitFor();
    assert(await button(cn, "接入账号模型").isDisabled());
    await button(global, "准备模型认证").click();
    await global.getByText("模型认证已准备并核验身份，可接入模型目录。未发送模型请求。", { exact: true }).waitFor();
    assert(await button(cn, "接入账号模型").isDisabled(), "global job cannot authorize CN");
    await button(global, "接入账号模型").focus();
    await page.keyboard.press("Enter");
    await global.getByText(/已接入 17 个模型/).waitFor();
    await page.evaluate(() => { window.__fixtureQdJobFailure = true; });
    await button(cn, "准备模型认证").click();
    await cn.getByRole("alert").filter({ hasText: "不会自动重放" }).waitFor();
    assert(await button(cn, "准备模型认证").isDisabled());
    await page.evaluate(() => { window.__fixtureQdJobFailure = false; });
    await button(cn, "检查登录状态").click();
    await cn.getByText("本机保存的登录状态已更新；未发送账号或模型请求。", { exact: true }).waitFor();
    await button(cn, "准备模型认证").click();
    await cn.getByText("模型认证已准备并核验身份，可接入模型目录。未发送模型请求。", { exact: true }).waitFor();
    await page.evaluate(() => { window.__fixtureQdRegisterFailure = true; });
    await button(cn, "接入账号模型").click();
    await cn.getByRole("alert").filter({ hasText: "已有配置保留" }).waitFor();
    await page.evaluate(() => { window.__fixtureQdRegisterFailure = false; });
    await button(cn, "接入账号模型").click();
    await cn.getByText(/已接入 14 个模型/).waitFor();
    await cn.screenshot({ path: path.join(output, "qoder-cn-model-registered.png") });
    await button(cn, "刷新登录").click();
    await cn.getByText("登录凭据已刷新并重新核验身份。", { exact: true }).waitFor();
    await page.evaluate(() => { window.__fixtureQdRefreshFailure = true; });
    await button(global, "刷新登录").click();
    await global.getByRole("alert").filter({ hasText: "本次刷新不会重放" }).waitFor();
    assert.equal(await button(global, "刷新登录").count(), 0, "failed refresh is disabled until saved status is checked");
    await button(global, "检查登录状态").click();
    await global.getByText("本机保存的登录状态已更新；未发送账号或模型请求。", { exact: true }).waitFor();
    await page.evaluate(() => { window.__fixtureQdRegisterHold = true; });
    await button(global, "接入账号模型").click();
    await page.waitForFunction(() => typeof window.__fixtureQdRegisterRelease === "function");
    await global.getByLabel("本机账号名称").fill("secondary");
    await page.evaluate(() => { window.__fixtureQdRegisterHold = false; window.__fixtureQdRegisterRelease(); });
    await global.getByText("未登录", { exact: true }).waitFor();
    assert.equal(await global.getByText(/已接入 17 个模型/).count(), 0, "late registration cannot overwrite switched account");
    await global.getByLabel("本机账号名称").fill("secondary");
    await page.evaluate(() => { window.__fixtureQdStartHold = true; window.__fixtureQdAuthorize = false; });
    await button(global, "网页登录").click();
    await page.waitForFunction(() => typeof window.__fixtureQdStartRelease === "function");
    await global.getByLabel("本机账号名称").fill("third");
    await page.evaluate(() => { window.__fixtureQdStartHold = false; window.__fixtureQdStartRelease(); });
    await page.waitForFunction(() => window.__fixtureQdCancels?.length > 0);
    assert.equal(await button(global, "打开官方授权网页").count(), 0, "late start cannot reopen cancelled account");
    await page.evaluate(() => { window.__fixtureQdPollFailure = true; });
    await button(global, "网页登录").click();
    await global.getByRole("alert").filter({ hasText: "已停止检查" }).waitFor();
    const polls = await page.evaluate(() => window.__fixtureCalls.filter(c => c === "qoder_login_poll").length);
    await page.waitForTimeout(2200);
    assert.equal(await page.evaluate(() => window.__fixtureCalls.filter(c => c === "qoder_login_poll").length), polls);
    await page.evaluate(() => { window.__fixtureQdCancelFailure = true; });
    await button(global, "取消登录").click();
    await button(global, "重试取消").waitFor();
    assert(await button(global, "网页登录").isDisabled());
    await page.evaluate(() => { window.__fixtureQdCancelFailure = false; });
    await button(global, "重试取消").click();
    await global.getByText("已取消本次网页登录。需要时可重新登录。", { exact: true }).waitFor();
    await page.evaluate(() => { window.__fixtureQdPollFailure = false; window.__fixtureQdPollHold = true; window.__fixtureQdDeadlineMs = 2400; });
    await button(global, "网页登录").click();
    await page.waitForFunction(() => typeof window.__fixtureQdPollRelease === "function");
    await global.getByText("等待已结束", { exact: true }).waitFor();
    await page.evaluate(() => { window.__fixtureQdPollHold = false; window.__fixtureQdAuthorize = true; window.__fixtureQdPollRelease(); });
    await page.waitForTimeout(100);
    assert.equal(await button(global, "重新网页登录").count(), 0);
    await page.evaluate(() => { window.__fixtureQdDeadlineMs = 300000; window.__fixtureQdBadUrl = true; });
    await button(global, "网页登录").click();
    await global.getByRole("alert").filter({ hasText: "所选区域的 Qoder 官方 HTTPS" }).waitFor();
    assert.equal(await button(global, "打开官方授权网页").count(), 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "切换到深色主题", exact: true }).click();
    await cn.screenshot({ path: path.join(output, "qoder-cn-login-narrow-dark.png") });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.deepEqual((await page.evaluate(() => window.__fixtureCalls)).filter(c => /^(desktop_chat(?:_v2)?|test_provider|claim_benefit_now)$/.test(c)), []);
    console.log("QODER_LOGIN_UI_OK: login and model registration; isolated fixtures, two regions, invalid account, authentication failure, catalog recovery, late registration, explicit open, keyboard, cancellation, deadline, responsive theme, zero model/claim");
  } catch (error) {
    await page.screenshot({ path: path.join(output, "qoder-login-failure.png"), fullPage: true });
    throw error;
  } finally { await context.close(); }
}

async function verifyWorkBuddyLogin(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 } });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  page.on("pageerror", e => errors.push(`workbuddy-login: ${e.message}`));
  try {
    await page.goto(baseUrl);
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "客户端接入", exact: true }).click();
    const login = page.getByTestId("workbuddy-login");
    const account = login.getByLabel("本机账号名称");
    const button = name => login.getByRole("button", { name, exact: true });
    await page.waitForFunction(() => window.__fixtureCalls.includes("workbuddy_login_status"));
    const forbidden = /^(workbuddy_login_start|workbuddy_login_poll|workbuddy_login_refresh|register_workbuddy_provider|qoder_job_prepare|qoder_job_refresh|qoder_job_reissue|register_qoder_provider|desktop_chat(?:_v2)?|test_provider|claim_benefit_now)$/;
    assert.deepEqual((await page.evaluate(() => window.__fixtureCalls)).filter(c => forbidden.test(c)), [], "page entry must read only local status");
    assert(await button("接入模型").isDisabled());
    await button("网页登录").click();
    await button("打开官方授权网页").waitFor();
    assert.equal(await page.evaluate(() => window.__fixtureOpenedOfficialUrl ?? null), null, "browser authorization opens only on explicit click");
    await button("打开官方授权网页").click();
    await page.waitForFunction(() => window.__fixtureOpenedOfficialUrl?.startsWith("https://www.workbuddy.ai/"));
    await page.evaluate(() => { window.__fixtureWbAuthorize = true; });
    await button("重新网页登录").waitFor();
    await login.getByText("离线账号 workbuddy", { exact: true }).waitFor();
    assert((await login.innerText()).includes("未知（官方未提供）"));
    await page.evaluate(() => { window.__fixtureWbRegisterHold = true; });
    await button("接入模型").click();
    await page.waitForFunction(() => typeof window.__fixtureWbRegisterRelease === "function");
    assert(await button("正在接入…").isDisabled());
    await page.evaluate(() => { window.__fixtureWbRegisterHold = false; window.__fixtureBridgeReadFailure = true; window.__fixtureWbRegisterRelease(); });
    await login.getByText("已接入 27 个模型，请到供应商页查看。", { exact: true }).waitFor();
    assert.equal((await page.evaluate(() => window.__fixtureCalls)).filter(c => c === "register_workbuddy_provider").length, 1);
    await page.getByTestId("clients-page").locator(".msg.err").filter({hasText:"客户端状态读取失败"}).waitFor();
    await page.evaluate(() => { window.__fixtureBridgeReadFailure = false; });
    await button("刷新登录").click();
    await login.getByText("登录已刷新。", { exact: true }).waitFor();
    await login.screenshot({ path: path.join(output, "workbuddy-login-authenticated.png") });

    // A start response arriving after account switching must be cancelled.
    await page.evaluate(() => { window.__fixtureWbStartHold = true; window.__fixtureWbAuthorize = false; });
    await button("重新网页登录").click();
    await page.waitForFunction(() => typeof window.__fixtureWbStartRelease === "function");
    await account.fill("secondary");
    await page.evaluate(() => { window.__fixtureWbStartHold = false; window.__fixtureWbStartRelease(); });
    await page.waitForFunction(() => (window.__fixtureWbCancels ?? []).length > 0);
    await button("网页登录").waitFor();
    assert(!(await login.innerText()).includes("离线账号 workbuddy"));

    await page.evaluate(() => { window.__fixtureWbPollFailure = true; });
    await button("网页登录").click();
    await button("重试检查授权").waitFor();
    const calls = await page.evaluate(() => window.__fixtureCalls.filter(c => c === "workbuddy_login_poll").length);
    await page.waitForTimeout(1200);
    assert.equal(await page.evaluate(() => window.__fixtureCalls.filter(c => c === "workbuddy_login_poll").length), calls, "failed polling is not automatically retried");
    await page.evaluate(() => { window.__fixtureWbCancelFailure = true; });
    await button("取消登录").click();
    await button("重试取消").waitFor();
    assert(await button("网页登录").isDisabled());
    await page.evaluate(() => { window.__fixtureWbCancelFailure = false; });
    await button("重试取消").click();
    await login.getByText("已取消本次网页登录。需要时可重新登录。", { exact: true }).waitFor();

    await page.evaluate(() => { window.__fixtureWbPollFailure = false; window.__fixtureWbPollHold = true; window.__fixtureWbDeadlineMs = 1500; });
    await button("网页登录").click();
    await page.waitForFunction(() => typeof window.__fixtureWbPollRelease === "function");
    await login.getByText("等待已结束", { exact: true }).waitFor();
    await page.evaluate(() => { window.__fixtureWbPollHold = false; window.__fixtureWbAuthorize = true; window.__fixtureWbPollRelease(); });
    await page.waitForTimeout(100);
    assert.equal(await button("重新网页登录").count(), 0, "late successful poll cannot restore expired login");

    await page.evaluate(() => { window.__fixtureWbBadUrl = true; window.__fixtureWbDeadlineMs = 300000; });
    await button("网页登录").click();
    await login.getByRole("alert").filter({ hasText: "仅允许打开 WorkBuddy 官方 HTTPS" }).waitFor();
    assert.equal(await button("打开官方授权网页").count(), 0, "untrusted authorization target is not exposed");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    await login.screenshot({ path: path.join(output, "workbuddy-login-narrow-dark.png") });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "login must fit narrow viewport");
    assert.deepEqual((await page.evaluate(() => window.__fixtureCalls)).filter(c => /^(desktop_chat(?:_v2)?|test_provider|claim_benefit_now)$/.test(c)), []);
  } finally { await context.close(); }
}

async function verifyIntegratedRuntimes(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  const consoleErrors = [];
  const failedRequests = [];
  page.on("pageerror", e => errors.push(`integrated-runtimes: ${e.message}`));
  page.on("console", m => { if (m.type() === "error") consoleErrors.push(m.text()); });
  page.on("requestfailed", request => {
    const url = new URL(request.url());
    failedRequests.push({ origin: url.origin, path: url.pathname, error: request.failure()?.errorText ?? null });
  });
  page.on("dialog", d => d.accept());
  await page.goto(baseUrl);
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: "客户端接入", exact: true }).click();
  const clients = page.getByTestId("clients-page");
  const wb = clients.getByRole("region", { name: "WorkBuddy 接入", exact: true });
  const trae = clients.getByRole("region", { name: "Trae CN 接入", exact: true });
  await wb.getByRole("button", { name: "接入网关", exact: true }).waitFor();
  assert(await wb.getByRole("button", { name: "停止内置桥接", exact: true }).isDisabled(), "external process cannot be stopped");
  assert(await wb.getByRole("button", { name: "启动内置桥接", exact: true }).isDisabled(), "occupied external port cannot be adopted");
  await wb.getByRole("button", { name: "接入网关", exact: true }).click();
  await clients.locator(".msg.ok").waitFor();
  const count = await page.evaluate(() => window.__fixtureSaved.length);
  await wb.getByRole("button", { name: "接入网关", exact: true }).click();
  await page.waitForFunction(n => window.__fixtureCalls.filter(c => c === "list_providers").length >= n, 2);
  await page.waitForFunction(() => !document.querySelector('[data-testid="clients-page"] button').disabled);
  assert.equal(await page.evaluate(() => window.__fixtureSaved.length), count, "repeated registration preserves existing settings");
  await page.evaluate(() => {
    const p = window.__fixtureProviders.find(p => /^p-client-workbuddy-[0-9a-f]{32}$/i.test(p.id));
    p.note = "用户自定义备注";
    p.models[0].enabled = false;
  });
  await clients.getByRole("button", { name: "刷新客户端状态", exact: true }).click();
  await wb.getByText(/供应商登记 1 家/).waitFor();
  await wb.getByRole("button", { name: "接入网关", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="clients-page"] button').disabled);
  assert.equal(await page.evaluate(() => window.__fixtureSaved.length), count, "edited notes must not duplicate bridge registration");
  assert.equal(await page.evaluate(() => window.__fixtureProviders.find(p => /^p-client-workbuddy-[0-9a-f]{32}$/i.test(p.id)).models[0].enabled), false);
  const qoder = clients.getByRole("region", { name: "Qoder 接入", exact: true });
  await page.evaluate(() => { window.__fixtureQoderReloadFailure = true; });
  await qoder.getByRole("button", { name: "接入 Qoder CLI", exact: true }).click();
  await clients.getByRole("alert").waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureProviders.find(p => p.id === "p-desktop-qoder").enabled), true, "native atomic registration has no disabled half-state even if reload fails");
  await page.evaluate(() => { window.__fixtureQoderReloadFailure = false; });
  await qoder.getByRole("button", { name: "接入 Qoder CLI", exact: true }).click();
  await clients.locator(".msg.ok").waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureProviders.filter(p => p.id === "p-desktop-qoder").length), 1);
  assert.equal(await page.evaluate(() => window.__fixtureAgentRuntimes.filter(r => r.id === "desktop-qoder").length), 1);
  assert.equal(await page.evaluate(() => window.__fixtureConfigUpdates?.length ?? 0), 0, "CLI registration must not enable unrelated Agent capabilities");
  await trae.getByLabel("桥接端口", { exact: true }).fill("18892");
  assert(await trae.getByRole("button", { name: "启动内置桥接", exact: true }).isDisabled(), "dirty port changes cannot silently launch");
  await trae.getByRole("button", { name: "保存接入设置", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureBridges[2].options.port === 18892);
  await trae.getByRole("button", { name: "启动内置桥接", exact: true }).click();
  await trae.getByRole("button", { name: "停止内置桥接", exact: true }).waitFor({ state: "visible" });
  await page.waitForFunction(() => window.__fixtureBridges[2].managed);
  await trae.getByRole("button", { name: "停止内置桥接", exact: true }).click();
  await page.waitForFunction(() => !window.__fixtureBridges[2].managed);
  assert((await trae.innerText()).includes("trae-desktop"));
  await page.screenshot({ path: path.join(output, "clients-integrated.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureBridgeReadFailure = true; });
  await clients.getByRole("button", { name: "刷新客户端状态", exact: true }).click();
  await clients.getByRole("alert").waitFor();
  assert.equal(await clients.getByRole("region", { name: /^(Qoder|WorkBuddy|Trae CN) 接入$/ }).count(), 0, "failed bridge reads clear stale bridge controls");
  assert.equal(await clients.getByTestId("workbuddy-login").count(), 1, "independent login is not removed by a bridge status failure");
  await page.evaluate(() => { window.__fixtureBridgeReadFailure = false; });
  await clients.getByRole("button", { name: "刷新客户端状态", exact: true }).click();
  await wb.waitFor();
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const content = page.locator(".workspace-content");
    assert(await content.evaluate(e => e.scrollWidth <= e.clientWidth + 1), `client page overflow at ${width}px`);
    await page.screenshot({ path: path.join(output, `clients-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1180, height: 900 });
  await nav.getByRole("button", { name: "VPN 与代理", exact: true }).click();
  const panel = page.getByTestId("xray-panel");
  await panel.waitFor();
  assert(await panel.getByRole("button", { name: "启动 Xray", exact: true }).isDisabled(), "no config means no launch");
  await page.evaluate(() => { window.__fixtureDialogPath = "C:/fixture/xray.json"; });
  await panel.getByRole("button", { name: "导入 Xray JSON", exact: true }).click();
  await panel.getByRole("status").waitFor();
  await panel.getByRole("button", { name: "启动 Xray", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureXray.running);
  await panel.getByRole("button", { name: "网关使用 Xray", exact: true }).click();
  await panel.getByRole("button", { name: "取消网关使用 Xray", exact: true }).waitFor();
  await panel.getByRole("button", { name: "停止 Xray", exact: true }).click();
  await panel.getByRole("status").filter({ hasText: "网关仍保留此代理" }).waitFor();
  await panel.getByRole("button", { name: "取消网关使用 Xray", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureConfig.http_proxy === null);
  await page.screenshot({ path: path.join(output, "xray-integrated.png"), fullPage: true });
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert(await panel.evaluate(e => e.scrollWidth <= e.clientWidth + 1), `Xray panel overflow at ${width}px`);
    await panel.screenshot({ path: path.join(output, `xray-${width}.png`) });
  }
  assert.deepEqual(consoleErrors, [], `integrated runtime console errors; failed requests=${JSON.stringify(failedRequests)}`);
  await context.close();
}

async function verifyVpnPage(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", error => errors.push(`vpn: ${error.message}`));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("dialog", dialog => dialog.accept());
  await page.goto(baseUrl);
  await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "VPN 与代理", exact: true }).click();
  await page.getByTestId("vpn-page").waitFor();
  const gateway = page.getByLabel("网关使用此 VPN 代理");
  assert.equal(await page.getByRole("button", { name: "启动内核", exact: true }).isEnabled(), false,
    "没有内核和节点时必须明确提示并禁止启动");
  assert.equal(await gateway.isEnabled(), false, "默认停止状态不能把网关切向未启动的代理");
  assert.equal(await page.evaluate(() => window.__fixtureVpnStatus.running), false);
  await page.screenshot({ path: path.join(output, "vpn-default-off.png"), fullPage: true, animations: "disabled" });

  // ── 外部 VPN（mojie）卡片 ────────────────────────────────────────────────
  // 断言数值必须与夹具一致：夹具值取自真机实测，若界面取错字段/漏格式化就会红。
  const externalCard = page.getByTestId("external-vpn");
  await externalCard.waitFor();
  const externalText = await externalCard.innerText();
  assert(externalText.includes("已接入"), `外部 VPN 可用时应标已接入：实际=${externalText}`);
  assert(externalText.includes("708.67 GB"), `剩余额度应为订阅头算出的 708.67 GB：实际=${externalText}`);
  assert(externalText.includes("长期有效"), `到期应显示：实际=${externalText}`);
  assert(externalText.includes("v1.19.20"), `内核版本应显示：实际=${externalText}`);
  assert(externalText.includes("新加坡-优化-GPT"), `当前节点应显示：实际=${externalText}`);
  assert(externalText.includes("4019 ms"), `延迟应显示：实际=${externalText}`);
  assert(externalText.includes("1.8 KB/s") && externalText.includes("48.2 KB/s"),
    `上下行网速都应显示：实际=${externalText}`);
  assert(externalText.includes("只读"), "卡片必须写明对 mojie 只读，避免误会成会去改动客户端");
  assert.equal(
    await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "external_vpn_status").length),
    1, "首次进入页面只能探测一次，避免重复订阅请求");
  await page.screenshot({ path: path.join(output, "vpn-external.png"), fullPage: true, animations: "disabled" });

  await page.evaluate(() => { window.__fixtureExternalPlan = [{ hold: true }]; window.__fixtureExternalPending = []; });
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureExternalPending.length === 1);
  await page.getByRole("button", { name: "刷新状态", exact: true }).waitFor({ state: "visible" });
  await page.evaluate(() => { window.__fixtureExternalVpnStatus.quota = "700.00 GB"; });
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="external-vpn"]')?.innerText.includes("700.00 GB"));
  await page.evaluate(() => window.__fixtureExternalPending.splice(0).forEach(resolve => resolve()));
  await page.waitForTimeout(100);
  assert((await externalCard.innerText()).includes("700.00 GB"), "迟到的旧探测不得覆盖新的外部 VPN 状态");
  await page.evaluate(() => { window.__fixtureExternalPlan = [{ error: true }]; });
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="external-vpn"]')?.innerText.includes("探测失败"));
  assert(!(await externalCard.innerText()).includes("700.00 GB"), "探测失败不得留下旧额度或一直显示探测中");
  await page.screenshot({ path: path.join(output, "vpn-external-error.png"), fullPage: true, animations: "disabled" });

  // 对照组：mojie 不可用时只在该卡片里给说明，不产生页面级报错。
  await page.evaluate(() => {
    window.__fixtureExternalVpnStatus = {
      available: false, config_path: "C:/fixture/mojie/config.yaml", controller: null, kernel: null,
      quota: null, subscription: null, expire: null, current: null, delay_ms: null, nodes: [],
      up_kbps: null, down_kbps: null, error: "mojie 配置里没有可用的 external-controller",
    };
  });
  await page.getByRole("button", { name: /刷新状态|读取中/ }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="external-vpn"]')?.innerText.includes("未探测到"));
  const unavailableText = await page.getByTestId("external-vpn").innerText();
  assert(unavailableText.includes("external-controller"), `不可用时应给出具体原因：实际=${unavailableText}`);
  assert(!unavailableText.includes("708.67 GB"), "对照组：不可用时不得残留上一次的额度数字");
  // 不断言"页面级 alert 数为 0"（别的用例可能已留下 alert），只断言外部 VPN 的问题没有升级成页面级报错。
  const alertTexts = await page.getByRole("alert").allInnerTexts();
  assert(!alertTexts.some(text => /mojie|外部 VPN|external/i.test(text)),
    `外部 VPN 不可用只应写在该卡片里，不能升级为页面级报错：实际=${JSON.stringify(alertTexts)}`);
  // 复原夹具，避免影响后续用例。
  await page.evaluate(() => {
    window.__fixtureExternalVpnStatus = {
      available: true, config_path: "C:/fixture/mojie/config.yaml", controller: "127.0.0.1:18606",
      kernel: "v1.19.20", quota: "708.67 GB",
      subscription: { upload_bytes: 21606895115, download_bytes: 22775131682, total_bytes: 805306368000, expire_at: null },
      expire: "长期有效", current: "新加坡-优化-GPT", delay_ms: 4019,
      nodes: [{ name: "香港HK-HY2", kind: "Hysteria2", delay_ms: 351 }],
      up_kbps: 1.8, down_kbps: 48.2, error: null,
    };
  });

  await page.evaluate(() => { window.__fixtureDialogPath = "C:/fixture/mihomo.exe"; });
  await page.getByRole("button", { name: "选择内核", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#vpn-kernel-path")?.value === "C:/fixture/mihomo.exe");
  await page.locator("#vpn-mixed-port").fill("17909");
  await page.getByRole("button", { name: "保存内核设置", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "不同整数" }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "save_vpn_settings").length), 0,
    "重复端口不得提交到后端");
  await page.locator("#vpn-mixed-port").fill("17890");
  await page.getByRole("button", { name: "保存内核设置", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureVpnStatus.kernel_ready === true);
  await page.getByRole("button", { name: "导入本地 YAML", exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "启动内核", exact: true }).isEnabled(), false,
    "仅有内核时仍需导入节点");
  await page.evaluate(() => { window.__fixtureDialogPath = "C:/fixture/nodes.yaml"; });
  await page.getByRole("button", { name: "导入本地 YAML", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureVpnStatus.profile_ready === true);
  assert.deepEqual(await page.evaluate(() => window.__fixtureVpnImports), [{ local: true, subscription: false }]);
  assert.equal(await page.evaluate(() => window.__fixtureCalls.includes("start_vpn")), false,
    "保存配置和导入节点不得自动启动内核");
  await page.evaluate(() => { window.__fixtureVpnImportFailure = true; });
  await page.locator("#vpn-subscription").fill("https://fixture.test/sub?token=fake-subscription-token");
  await page.getByRole("button", { name: "导入订阅", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "HTTP 401" }).waitFor();
  assert(!(await page.locator("body").innerText()).includes("fake-subscription-token"),
    "后端导入错误中的订阅地址不能显示在页面");
  assert.equal(await page.locator("#vpn-subscription").inputValue(), "", "提交后清除订阅输入");
  await page.evaluate(() => { window.__fixtureVpnImportFailure = false; });
  await page.locator("#vpn-subscription").fill("https://fixture.test/nodes");
  await page.getByRole("button", { name: "导入订阅", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureVpnImports.length === 2);
  assert.deepEqual(await page.evaluate(() => window.__fixtureVpnImports[1]), { local: false, subscription: true });
  assert.equal(await page.locator("#vpn-subscription").inputValue(), "");
  await page.getByRole("button", { name: "启动内核", exact: true }).click();
  await page.getByRole("button", { name: "停止内核", exact: true }).waitFor();
  assert.equal(await page.locator("#vpn-kernel-path").isEnabled(), false, "运行时先停止才能更换内核");
  assert.equal(await page.getByRole("button", { name: "导入本地 YAML", exact: true }).isEnabled(), false);
  assert.deepEqual(await page.locator("#vpn-mode option").evaluateAll(nodes => nodes.map(node => node.value)), ["rule", "global", "direct"]);
  for (const mode of ["global", "direct", "rule"]) {
    await page.locator("#vpn-mode").selectOption(mode);
    await page.waitForFunction(expected => window.__fixtureVpnStatus.mode === expected, mode);
    await page.waitForFunction(expected => document.querySelector("#vpn-mode")?.value === expected, mode);
  }
  await page.getByLabel("选择组 代理选择", { exact: true }).selectOption("示例节点 B");
  await page.waitForFunction(() => window.__fixtureVpnProxies[0].now === "示例节点 B");
  assert.equal(await page.getByLabel("选择组 自动测速", { exact: true }).count(), 0,
    "URLTest等非Selector组不能提供手动切换控件");
  await page.evaluate(() => { window.__fixtureVpnProxyFailure = true; });
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "节点列表加载失败" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "停止内核", exact: true }).isEnabled(), true,
    "控制器故障时仍然能停止受管内核");
  await page.getByRole("alert").filter({ hasText: "节点列表加载失败" }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, "vpn-controller-unavailable.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureVpnProxyFailure = false; });
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.getByLabel("选择组 代理选择", { exact: true }).waitFor();
  await gateway.check();
  await page.waitForFunction(() => window.__fixtureConfig.http_proxy === "http://127.0.0.1:17890/");
  await page.waitForTimeout(50);
  assert.equal(await gateway.isChecked(), true, "真实规范化尾斜杠代理仍必须显示已启用");
  await page.getByTestId("vpn-page").getByRole("heading", { name: "VPN 与代理", exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, "vpn-running.png"), fullPage: true });
  await page.locator(".card").filter({ hasText: "节点与选择组" }).screenshot({ path: path.join(output, "vpn-selector-node.png") });
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `VPN页面不能横向溢出: ${width}`);
    await page.screenshot({ path: path.join(output, `vpn-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1180, height: 900 });
  await page.getByRole("button", { name: "停止内核", exact: true }).click();
  await page.getByRole("button", { name: "启动内核", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureVpnStatus.running), false);
  assert.equal(await gateway.isEnabled(), true, "停止后仍能取消已保存的受管代理");
  const retainedProxyNotice = page.getByRole("status").filter({ hasText: "VPN 内核已停止，网关仍保留此代理" });
  await retainedProxyNotice.waitFor();
  assert.equal(await retainedProxyNotice.innerText(), "VPN 内核已停止，网关仍保留此代理。请重新启动内核，或取消『网关使用此 VPN 代理』以恢复出口。",
    "停止后应明确提示重新启动或取消受管代理恢复出口");
  await page.locator("#vpn-mixed-port").fill("17891");
  await page.getByRole("button", { name: "保存内核设置", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureVpnStatus.settings.mixed_port === 17891);
  assert.equal(await page.evaluate(() => window.__fixtureConfig.http_proxy), "http://127.0.0.1:17891/",
    "已归属受管VPN的绑定必须跟随端口改变");
  await page.waitForFunction(() => document.querySelector('[data-testid="vpn-page"] input[type="checkbox"]')?.checked === true);
  await page.locator(".card").filter({ hasText: "模式与网关接入" }).screenshot({ path: path.join(output, "vpn-port-binding-follows.png") });
  await gateway.uncheck();
  await page.waitForFunction(() => window.__fixtureConfig.http_proxy === null);
  await page.waitForFunction(() => !document.body.innerText.includes("VPN 内核已停止，网关仍保留此代理"));
  assert.equal(await retainedProxyNotice.count(), 0, "取消受管代理后停止提示必须消失");
  await page.locator("#vpn-mixed-port").fill("17892");
  await page.getByRole("button", { name: "保存内核设置", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureVpnStatus.settings.mixed_port === 17892);
  assert.equal(await page.evaluate(() => window.__fixtureConfig.http_proxy), null, "未启用时改端口不能自动绑定网关");
  await page.evaluate(() => { window.__fixtureConfig.http_proxy = "http://127.0.0.1:28888/"; });
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector("#vpn-mixed-port").disabled);
  await page.locator("#vpn-mixed-port").fill("17893");
  await page.getByRole("button", { name: "保存内核设置", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureVpnStatus.settings.mixed_port === 17893);
  assert.equal(await page.evaluate(() => window.__fixtureConfig.http_proxy), "http://127.0.0.1:28888/",
    "其他代理不归属受管VPN，改端口不能覆盖它");
  const cancelOther = await page.evaluate(async () => {
    try { await window.__TAURI_INTERNALS__.invoke("use_vpn_for_gateway", { enabled: false }); return null; }
    catch (error) { return String(error); }
  });
  assert(cancelOther.includes("保留其配置"));
  assert.equal(await page.evaluate(() => window.__fixtureConfig.http_proxy), "http://127.0.0.1:28888/", "取消VPN不能清除其他代理");
  assert.equal(await page.evaluate(() => window.__fixtureCalls.some(cmd => /system_proxy|tun/.test(cmd))), false,
    "MVP不得调用系统代理或TUN修改接口");
  assert.deepEqual(consoleErrors, [], "VPN页面不应出现控制台错误");
  await context.close();
}

async function verifyVpnKernel(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", error => errors.push(`vpn-kernel: ${error.message}`));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  let acceptConfirmation = true;
  const confirmations = [];
  page.on("dialog", dialog => { confirmations.push(dialog.message()); return acceptConfirmation ? dialog.accept() : dialog.dismiss(); });
  await page.goto(baseUrl);
  const nav = page.getByRole("navigation", { name: "主导航" });
  await nav.getByRole("button", { name: "VPN 与代理", exact: true }).click();
  const install = page.getByRole("button", { name: "安装/修复官方内核", exact: true });
  const rollback = page.getByRole("button", { name: "回滚内核", exact: true });
  await install.waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureCalls.includes("install_vpn_kernel")), false, "进入VPN页不会默认安装内核");
  assert.equal(await rollback.isEnabled(), false, "没有前版内核时不能回滚");
  assert.equal(await page.getByRole("link", { name: "官方许可", exact: true }).getAttribute("href"), "https://github.com/MetaCubeX/mihomo/blob/v1.19.32/LICENSE");
  assert.equal(await page.getByRole("link", { name: "官方源码", exact: true }).getAttribute("href"), "https://github.com/MetaCubeX/mihomo/releases/tag/v1.19.32");
  await page.getByRole("link", { name: "官方许可", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureOpenedOfficialUrl === "https://github.com/MetaCubeX/mihomo/blob/v1.19.32/LICENSE");
  await page.getByTestId("vpn-kernel-install").screenshot({ path: path.join(output, "vpn-kernel-default.png") });
  await page.locator("#vpn-kernel-path").fill("C:/fixture/custom-mihomo.exe");
  await page.locator("#vpn-mixed-port").fill("17896");
  await install.click();
  await page.getByRole("alert").filter({ hasText: "有未保存的改动" }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "install_vpn_kernel").length), 0, "安装不能静默抹去未保存的内核路径和端口草稿");
  assert.equal(await page.locator("#vpn-kernel-path").inputValue(), "C:/fixture/custom-mihomo.exe");
  assert.equal(await page.locator("#vpn-mixed-port").inputValue(), "17896");
  await page.getByRole("button", { name: "保存内核设置", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector("#vpn-kernel-path").disabled);
  acceptConfirmation = false;
  await install.click();
  assert(confirmations.at(-1).includes("不会覆盖你原来的 EXE 文件"), "更换自选内核前必须明确路径切换和文件保护");
  assert.equal(await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "install_vpn_kernel").length), 0, "拒绝确认不得触发安装");
  assert.equal(await page.evaluate(() => window.__fixtureVpnStatus.settings.kernel_path), "C:/fixture/custom-mihomo.exe");
  acceptConfirmation = true;
  await page.evaluate(() => { window.__fixtureVpnInstallFailure = true; });
  await install.click();
  await page.getByRole("alert").filter({ hasText: "模拟官方内核下载失败" }).waitFor();
  assert.equal(await page.locator("#vpn-kernel-path").inputValue(), "C:/fixture/custom-mihomo.exe", "下载失败不改变自选内核路径");
  assert.equal(await page.evaluate(() => window.__fixtureVpnKernelInstalled), false);
  await page.getByRole("alert").filter({ hasText: "模拟官方内核下载失败" }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, "vpn-kernel-install-error.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureVpnInstallFailure = false; window.__fixtureVpnInstallHold = true; window.__fixtureVpnInstallPending = []; });
  await install.click();
  await page.waitForFunction(() => window.__fixtureVpnInstallPending.length === 1);
  await page.getByRole("status").filter({ hasText: "正在准备并校验随附的官方内核" }).waitFor();
  assert.equal(await install.isEnabled(), false);
  assert.equal(await rollback.isEnabled(), false);
  assert.equal(await page.locator("#vpn-mixed-port").isEnabled(), false, "安装进行中应锁定配置修改");
  await page.getByTestId("vpn-kernel-install").screenshot({ path: path.join(output, "vpn-kernel-installing.png") });
  await page.evaluate(() => { window.__fixtureVpnInstallHold = false; window.__fixtureVpnInstallPending.splice(0).forEach(resolve => resolve()); });
  await page.getByRole("status").filter({ hasText: "官方内核已安装" }).waitFor();
  assert.equal(await page.locator("#vpn-kernel-path").inputValue(), "C:/fixture/managed/mihomo.exe");
  assert.equal(await page.locator("#vpn-mixed-port").inputValue(), "17896", "安装仅切换路径，已保存端口不丢失");
  assert.equal(await page.evaluate(() => window.__fixtureVpnStatus.running), false, "安装成功不自动启动内核");
  assert.equal(await page.evaluate(() => window.__fixtureCalls.includes("start_vpn")), false);
  assert.equal(await rollback.isEnabled(), true, "原有效手动内核可以回滚恢复其路径");
  await page.getByTestId("vpn-kernel-install").screenshot({ path: path.join(output, "vpn-kernel-installed.png") });
  await install.click();
  await page.getByRole("status").filter({ hasText: "官方内核已安装" }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureVpnPreviousKernel), "C:/fixture/custom-mihomo.exe", "幂等修复不能覆盖前版记录");
  await page.evaluate(() => { window.__fixtureDialogPath = "C:/fixture/nodes.yaml"; });
  await page.getByRole("button", { name: "导入本地 YAML", exact: true }).click();
  await page.evaluate(() => { window.__fixtureVpnStartFailure = true; });
  await page.getByRole("button", { name: "启动内核", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "模拟新内核启动失败" }).waitFor();
  assert.equal(await page.locator("#vpn-kernel-path").inputValue(), "C:/fixture/custom-mihomo.exe", "首次启动失败后的自动回退必须刷新真实内核路径");
  assert.equal(await page.evaluate(() => window.__fixtureVpnStatus.running), false);
  await page.locator(".card").filter({ hasText: "内核与端口" }).screenshot({ path: path.join(output, "vpn-kernel-start-recovery.png") });
  await page.evaluate(() => { window.__fixtureVpnStartFailure = false; });
  await install.click();
  await page.getByRole("status").filter({ hasText: "官方内核已安装" }).waitFor();
  await page.getByRole("button", { name: "启动内核", exact: true }).click();
  await page.getByRole("button", { name: "停止内核", exact: true }).waitFor();
  assert.equal(await install.isEnabled(), false, "运行中禁止更换内核");
  assert.equal(await rollback.isEnabled(), false, "运行中禁止回滚内核");
  await page.getByRole("button", { name: "停止内核", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector("#vpn-kernel-path").disabled);
  await page.evaluate(() => { window.__fixtureVpnRollbackFailure = true; });
  await rollback.click();
  await page.getByRole("alert").filter({ hasText: "模拟内核回滚失败" }).waitFor();
  assert.equal(await page.locator("#vpn-kernel-path").inputValue(), "C:/fixture/managed/mihomo.exe");
  await page.evaluate(() => { window.__fixtureVpnRollbackFailure = false; });
  await rollback.click();
  await page.getByRole("status").filter({ hasText: "已恢复之前使用的内核" }).waitFor();
  assert.equal(await page.locator("#vpn-kernel-path").inputValue(), "C:/fixture/custom-mihomo.exe");
  assert.equal(await page.evaluate(() => window.__fixtureVpnStatus.running), false);
  await page.locator(".card").filter({ hasText: "内核与端口" }).screenshot({ path: path.join(output, "vpn-kernel-rollback.png") });
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `内核安装/回滚页面不能横向溢出: ${width}`);
    await page.locator(".card").filter({ hasText: "内核与端口" }).screenshot({ path: path.join(output, `vpn-kernel-${width}.png`) });
  }
  await page.setViewportSize({ width: 1180, height: 900 });
  await page.evaluate(() => { window.__fixtureVpnKernelSupported = false; });
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.getByText("当前平台暂不支持自动安装，请选择本机 Mihomo 内核。", { exact: true }).waitFor();
  assert.equal(await install.isEnabled(), false);
  await page.evaluate(() => { window.__fixtureVpnKernelSupported = true; window.__fixtureVpnKernelInfoFailure = true; });
  await page.getByRole("button", { name: "刷新状态", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "官方内核信息暂不可读" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "启动内核", exact: true }).isEnabled(), true, "官核信息失败不阻断手动内核使用");
  assert.deepEqual(consoleErrors, [], "官核安装界面不能出现控制台错误");
  await context.close();
}

async function verifyBenefits(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", error => errors.push(`benefits: ${error.message}`));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  page.on("dialog", dialog => dialog.accept());
  await page.goto(baseUrl);
  await page.getByRole("heading", { name: "OpenRouter", exact: true }).waitFor();
  const nav = page.getByRole("navigation", { name: "主导航" });
  const settled = () => page.waitForFunction(() => {
    const button = document.querySelector('[data-testid="benefits-page"] .page-heading button');
    return Boolean(document.querySelector('[data-testid="benefits-settings"]')) && button && !button.disabled;
  });
  await page.evaluate(() => { window.__fixtureBenefitFailure = true; });
  await nav.getByRole("button", { name: "账号权益", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "读取账号权益失败" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "添加账号", exact: true }).isEnabled(), false);
  await page.screenshot({ path: path.join(output, "benefits-load-error.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureBenefitFailure = false; });
  await page.getByRole("button", { name: "刷新权益", exact: true }).click();
  await settled();
  assert.equal(await page.getByRole("checkbox", { name: "启用账号权益", exact: true }).isChecked(), false);
  assert.equal(await page.getByRole("checkbox", { name: "每日自动领取", exact: true }).isChecked(), false);
  assert.equal(await page.evaluate(() => window.__fixtureBenefitQueries), 0, "默认关闭时不向平台查询");
  assert.equal(await page.evaluate(() => window.__fixtureCalls.includes("claim_benefit_now")), false, "进入页面不自动领取");
  assert((await page.getByTestId("benefit-capabilities").innerText()).includes("默认使用独立凭据"));
  await page.getByRole("button", { name: "Qoder 官方活动说明", exact: true }).click();
  await page.waitForFunction(() => Boolean(window.__fixtureOpenedOfficialUrl));
  assert.equal(await page.evaluate(() => window.__fixtureOpenedOfficialUrl), "https://docs.qoder.com/events/100credits");
  await page.screenshot({ path: path.join(output, "benefits-default-off.png"), fullPage: true });
  const addAccount = async (id, label, platform) => {
    await page.getByRole("button", { name: "添加账号", exact: true }).click();
    await page.getByLabel("账号 ID", { exact: true }).fill(id);
    await page.getByLabel("显示名", { exact: true }).fill(label);
    await page.getByLabel("平台", { exact: true }).selectOption(platform);
    await page.getByRole("button", { name: "保存账号", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    await settled();
  };
  await addAccount("qoder-test", "国际活动账号", "qoder");
  await addAccount("qoder-cn-test", "中国活动账号", "qoder_cn");
  const international = page.getByTestId("benefit-account-qoder-test");
  const chinese = page.getByTestId("benefit-account-qoder-cn-test");
  assert.equal(await international.getByRole("button", { name: "手动领取", exact: true }).isEnabled(), false);
  assert.equal(await page.evaluate(() => window.__fixtureBenefitQueries), 0);
  await page.screenshot({ path: path.join(output, "benefits-missing-token.png"), fullPage: true });
  await international.getByRole("button", { name: "设置 Token", exact: true }).click();
  await page.getByLabel("权益 Token", { exact: true }).fill("fixture-benefit-private-value");
  assert.equal(await page.getByLabel("权益 Token", { exact: true }).getAttribute("type"), "password");
  await page.getByRole("button", { name: "保存 Token", exact: true }).click();
  await settled();
  assert((await international.innerText()).includes("原签到 Token"));
  assert.equal(await page.evaluate(() => window.__fixtureBenefitQueries), 0, "保存Token不会绕过关闭态发平台请求");
  assert(!(await page.getByTestId("benefits-page").innerText()).includes("fixture-benefit-private-value"));
  assert(await page.evaluate(() => !JSON.stringify(window.__fixtureConfig).includes("fixture-benefit-private-value") && !JSON.stringify(localStorage).includes("fixture-benefit-private-value")), "Token不进config或storage");
  await page.getByRole("checkbox", { name: "启用账号权益", exact: true }).check();
  await settled();
  assert.equal(await page.getByRole("checkbox", { name: "每日自动领取", exact: true }).isChecked(), false);
  assert.equal(await international.getByRole("button", { name: "手动领取", exact: true }).isEnabled(), true);
  assert.equal(await chinese.getByRole("button", { name: "手动领取", exact: true }).isEnabled(), false, "各平台Token不共用");
  await international.locator("details > summary").nth(0).click();
  assert((await international.innerText()).includes("数量未知"), "未知数量不显示0");
  await international.locator("details > summary").nth(1).click();
  assert((await international.innerText()).includes("30 天"));
  await page.screenshot({ path: path.join(output, "benefits-campaign-details.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureBenefitAccountError = true; });
  await page.getByRole("button", { name: "刷新权益", exact: true }).click();
  await settled();
  assert((await international.innerText()).includes("平台凭据被拒"));
  assert.equal(await international.getByRole("button", { name: "手动领取", exact: true }).isEnabled(), false);
  await page.screenshot({ path: path.join(output, "benefits-account-error.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureBenefitAccountError = false; window.__fixtureBenefitClaimMode = "error"; });
  await page.getByRole("button", { name: "刷新权益", exact: true }).click();
  await settled();
  await international.getByRole("button", { name: "手动领取", exact: true }).click();
  await settled();
  assert((await page.getByTestId("benefit-claim-result").innerText()).includes("领取失败"));
  assert.equal(await international.getByRole("button", { name: "手动领取", exact: true }).isEnabled(), true, "失败不封窗，可重试");
  await page.screenshot({ path: path.join(output, "benefits-claim-error.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureBenefitClaimMode = "granted"; });
  await international.getByRole("button", { name: "手动领取", exact: true }).click();
  await settled();
  assert((await page.getByTestId("benefit-claim-result").innerText()).includes("实际发放"));
  assert((await page.getByTestId("benefit-claim-result").innerText()).includes("100 CREDITS"));
  assert.equal(await international.getByRole("button", { name: "手动领取", exact: true }).isEnabled(), false);
  await page.screenshot({ path: path.join(output, "benefits-granted.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureBenefitClaimed["qoder:qoder-test"] = false; window.__fixtureBenefitClaimMode = "replayed"; });
  await page.getByRole("button", { name: "刷新权益", exact: true }).click();
  await settled();
  assert((await page.getByRole("status").filter({ hasText: "国际活动账号：实际发放" }).innerText()).includes("实际发放"), "刷新保留领取反馈");
  await international.getByRole("button", { name: "手动领取", exact: true }).click();
  await settled();
  assert((await page.getByTestId("benefit-claim-result").innerText()).includes("重复领取，未再次发放"));
  assert(!(await page.getByTestId("benefit-claim-result").innerText()).includes("实际发放"));
  assert((await page.getByTestId("benefit-history").innerText()).includes("领取失败"));
  await page.screenshot({ path: path.join(output, "benefits-replayed-history.png"), fullPage: true });
  await page.getByRole("checkbox", { name: "每日自动领取", exact: true }).check();
  await settled();
  assert.equal(await page.evaluate(() => window.__fixtureConfig.benefits.auto_claim), true);
  const beforeInvalidHour = await page.evaluate(() => window.__fixtureConfigUpdates.length);
  await page.getByLabel("每日领取时间", { exact: true }).fill("");
  await page.getByRole("button", { name: "保存领取时间", exact: true }).click();
  assert.equal(await page.evaluate(() => window.__fixtureConfigUpdates.length), beforeInvalidHour);
  await page.getByLabel("每日领取时间", { exact: true }).fill("12:05")
  await page.getByLabel("领取时区", { exact: true }).selectOption("Asia/Shanghai");
  await page.getByRole("button", { name: "保存领取时间", exact: true }).click();
  await settled();
  assert.equal(await page.evaluate(() => window.__fixtureConfig.benefits.auto_claim_after_hour), 12);
  assert.equal(await page.evaluate(() => window.__fixtureConfig.benefits.auto_claim_after_minute), 5);
  assert.equal(await page.evaluate(() => window.__fixtureConfig.benefits.auto_claim_timezone), "Asia/Shanghai");
  await page.getByLabel('领取执行方式',{exact:true}).selectOption('windows_task');await settled();
  assert.equal(await page.evaluate(()=>window.__fixtureConfig.benefits.scheduler_mode),'windows_task');
  await addAccount("trae-cn-test", "Trae 签到账号", "trae_cn");
  await page.getByLabel("Trae 签到账号每日领取时间", {exact:true}).fill("00:05");
  await settled();
  assert.equal(await page.evaluate(()=>window.__fixtureConfig.benefits.account_claim_times['trae-cn-test']), '00:05');
  assert.equal(await page.evaluate(()=>window.__fixtureConfig.benefits.auto_claim_after_hour),12);
  assert.equal(await page.getByLabel("国际活动账号每日领取时间",{exact:true}).inputValue(),"12:05");
  await page.getByTestId("benefit-account-trae-cn-test").getByRole('button',{name:'使用默认时间',exact:true}).click();
  await settled();
  assert.equal(await page.getByLabel("Trae 签到账号每日领取时间",{exact:true}).inputValue(),"12:05");
  await page.getByLabel("Trae 签到账号每日领取时间",{exact:true}).fill("00:05");
  await settled();
  await page.screenshot({path:path.join(output,"benefits-trae-independent-0005.png"),fullPage:true});
  await international.getByRole('button',{name:'复用客户端登录',exact:true}).click();await settled();
  assert((await international.innerText()).includes('离线会话账号'));assert((await international.innerText()).includes('20 / 100 Credits'));
  await page.screenshot({ path: path.join(output, "benefits-auto-settings.png"), fullPage: true });
  await page.getByRole("checkbox", { name: "每日自动领取", exact: true }).uncheck();
  await settled();
  await international.getByRole("button", { name: "编辑账号", exact: true }).click();
  await page.getByLabel("平台", { exact: true }).selectOption("qoder_cn");
  await page.getByRole("button", { name: "保存账号", exact: true }).click();
  await settled();
  assert((await international.innerText()).includes("未设置签到凭据"), "切换平台不能误复用国际版Token");
  await international.getByRole("button", { name: "编辑账号", exact: true }).click();
  await page.getByLabel("平台", { exact: true }).selectOption("qoder");
  await page.getByRole("button", { name: "保存账号", exact: true }).click();
  await settled();
  await international.getByRole("button", { name: "清除 Token", exact: true }).click();
  await settled();
  assert((await international.innerText()).includes("未设置签到凭据"));
  assert((await page.getByTestId("benefit-history").innerText()).includes("实际发放"), "清除Token保留历史");
  await page.screenshot({ path: path.join(output, "benefits-token-cleared.png"), fullPage: true });
  await page.getByRole("checkbox", { name: "启用账号权益", exact: true }).uncheck();
  await settled();
  const queriesWhenOff = await page.evaluate(() => window.__fixtureBenefitQueries);
  await page.getByRole("button", { name: "刷新权益", exact: true }).click();
  await settled();
  assert.equal(await page.evaluate(() => window.__fixtureBenefitQueries), queriesWhenOff);
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => { window.__fixtureBenefitPlans = [{ delayMs: 350, overview: { enabled: false, auto_claim: false, auto_claim_after_hour: 10, auto_claim_after_minute: 0, auto_claim_timezone: "local", checked_at: "2026-10-10T01:00:00Z", accounts: [] } }, {}]; });
  await nav.getByRole("button", { name: "账号权益", exact: true }).click();
  if(process.env.LLMGW_UI_ASSETS==='dist'){
    await page.waitForTimeout(450);assert.equal(await international.count(),0,"production uses the single initial overview");
    await page.getByRole("button",{name:"刷新权益",exact:true}).click();
  }
  await international.waitFor();
  await page.waitForTimeout(450);
  assert.equal(await international.count(), 1, "StrictMode晚到旧权益结果不覆盖新账号列表");
  await page.evaluate(() => { window.__fixtureBenefitHold = true; window.__fixtureBenefitPending = []; window.__fixtureBenefitPlans = [{ error: true }]; });
  await page.getByRole("button", { name: "刷新权益", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureBenefitPending.length === 1);
  assert.equal(await page.getByTestId("benefits-page").locator(".page-heading button").first().isEnabled(), false, "同一权益读取保持单飞");
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => { window.__fixtureBenefitHold = false; });
  await nav.getByRole("button", { name: "账号权益", exact: true }).click();
  await settled();
  await page.evaluate(() => { window.__fixtureBenefitPending.splice(0).forEach(resolve => resolve()); });
  await page.waitForTimeout(50);
  assert.equal(await page.getByRole("alert").count(), 0, "卸载后的权益失败不污染新页面");
  await page.screenshot({ path: path.join(output, "benefits-async-guard.png"), fullPage: true });
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `账号权益页面不能横向溢出: ${width}`);
    await page.screenshot({ path: path.join(output, `benefits-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1180, height: 900 });
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.locator(".agent-runtimes > summary").click();
  const runtimeKinds = await page.getByLabel("运行时类型", { exact: true }).locator("option").evaluateAll(nodes => nodes.map(node => node.value));
  for (const kind of ["qoder-cn", "claude-code", "opencode"]) assert(runtimeKinds.includes(kind));
  assert(!runtimeKinds.includes("trae"), "Trae无内置账号型上游支持");
  await page.getByLabel("运行时 id", { exact: true }).fill("claude-personal");
  await page.getByLabel("运行时显示名", { exact: true }).fill("Claude 个人订阅");
  await page.getByLabel("运行时类型", { exact: true }).selectOption("claude-code");
  await page.getByLabel("运行时可执行文件", { exact: true }).fill("C:/fixture/claude.exe");
  await page.getByLabel("运行时模型别名", { exact: true }).fill('{"my-claude":"sonnet"}');
  await page.getByRole("button", { name: "新建运行时", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureAgentRuntimes.some(runtime => runtime.id === "claude-personal"));
  const runtimeRow = page.locator(".agent-runtime-list li").filter({ hasText: "claude-personal" });
  await runtimeRow.getByRole("button", { name: "编辑", exact: true }).click();
  assert.equal(await page.getByLabel("运行时可执行文件", { exact: true }).inputValue(), "C:/fixture/claude.exe");
  assert.equal(await page.getByLabel("运行时 id", { exact: true }).isEnabled(), false);
  await page.screenshot({ path: path.join(output, "account-runtime-options.png"), fullPage: true });
  await page.getByLabel("运行时模型别名", { exact: true }).fill('{"my-claude":0}');
  await page.getByRole("button", { name: "保存运行时", exact: true }).click();
  assert((await page.getByRole("alert").innerText()).includes("非空字符串"));
  await page.getByLabel("运行时模型别名", { exact: true }).fill('{"my-claude":"opus"}');
  await page.getByRole("button", { name: "保存运行时", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureAgentRuntimes.find(runtime => runtime.id === "claude-personal").options.model_aliases["my-claude"] === "opus");
  const providerCard = page.locator(".provider-card").filter({ has: page.getByRole("heading", { name: "OpenRouter", exact: true }) });
  const originalProvider = await page.evaluate(() => structuredClone(window.__fixtureProviders.find(provider => provider.id === "openrouter")));
  await providerCard.locator(".provider-more > summary").click();
  await providerCard.getByRole("button", { name: "选择 HTTP / 账号型上游", exact: true }).click();
  await page.getByLabel("上游来源", { exact: true }).selectOption("claude-personal");
  await page.getByRole("button", { name: "保存上游绑定", exact: true }).click();
  await page.getByRole("dialog", { name: "选择供应商上游", exact: true }).waitFor({ state: "hidden" });
  assert((await providerCard.innerText()).includes("Claude 个人订阅 · claude-code"));
  const boundProvider = await page.evaluate(() => structuredClone(window.__fixtureProviders.find(provider => provider.id === "openrouter")));
  assert.deepEqual({ ...boundProvider, runtime_id: undefined }, { ...originalProvider, runtime_id: undefined }, "绑定上游不能改Key/模型/定价");
  await providerCard.screenshot({ path: path.join(output, "account-runtime-bound.png") });
  await providerCard.locator(".provider-more > summary").click();
  await providerCard.getByRole("button", { name: "选择 HTTP / 账号型上游", exact: true }).click();
  await page.getByLabel("上游来源", { exact: true }).selectOption("");
  await page.getByRole("button", { name: "保存上游绑定", exact: true }).click();
  await page.getByRole("dialog", { name: "选择供应商上游", exact: true }).waitFor({ state: "hidden" });
  assert.equal(await providerCard.locator(".provider-runtime").count(), 0);
  assert.equal(await page.evaluate(() => window.__fixtureRuntimeBinding.runtimeId), null);
  await providerCard.screenshot({ path: path.join(output, "account-runtime-unbound.png") });
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `账号型运行时不能横向溢出: ${width}`);
    await page.locator(".agent-runtimes").screenshot({ path: path.join(output, `account-runtime-${width}.png`) });
  }
  assert.deepEqual(consoleErrors, [], "账号权益和运行时页面不能出现控制台错误");
  await context.close();
}

async function verifyDiagnostics(browser, errors) {
  const context = await browser.newContext({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
  await context.addInitScript(fixture);
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", error => errors.push(`diagnostics: ${error.message}`));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  await page.goto(baseUrl);
  const nav = page.getByRole("navigation", { name: "主导航" });
  await page.evaluate(() => { window.__fixtureDiagnosticsFailure = true; });
  await nav.getByRole("button", { name: "本地诊断", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "读取本地诊断失败" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "导出脱敏 JSON", exact: true }).isEnabled(), false);
  await page.screenshot({ path: path.join(output, "diagnostics-load-error.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureDiagnosticsFailure = false; });
  await page.getByRole("button", { name: "刷新诊断", exact: true }).click();
  await page.getByTestId("diagnostics-summary").waitFor();
  assert((await page.getByTestId("diagnostics-summary").innerText()).includes("5 个供应商 · 4 个启用 · 1 个停用"));
  for (const status of ["正常", "需留意", "异常", "未知"]) assert((await page.getByTestId("diagnostics-checks").innerText()).includes(status), `诊断正确渲染${status}检查项`);
  assert((await page.getByTestId("diagnostics-page").innerText()).includes("不发起模型调用"));
  assert(!(await page.getByTestId("diagnostics-page").innerText()).includes("fixture-only"), "诊断页面不能显示统一Key");
  assert(!(await page.getByTestId("diagnostics-page").innerText()).includes("openrouter.ai"), "诊断页面不能显示用户服务地址");
  await page.screenshot({ path: path.join(output, "diagnostics-desktop.png"), fullPage: true });
  await page.evaluate(() => {
    const report = structuredClone(window.__fixtureDiagnosticsRequests.at(-1).report);
    report.overall = "unknown"; report.checks = []; report.summary.budget_currency_counts = []; report.summary.vpn_running = null; report.summary.proxy_mode = "external";
    window.__fixtureDiagnosticsPlans = [{ report }];
  });
  await page.getByRole("button", { name: "刷新诊断", exact: true }).click();
  await page.getByText("尚无检查结果，不能据此确认网关正常。", { exact: true }).waitFor();
  assert((await page.getByTestId("diagnostics-overall").innerText()).includes("未知"));
  assert((await page.getByTestId("diagnostics-summary").innerText()).includes("受管代理内核状态未知"), "忙或无法读取的受管状态不能假装停止");
  assert((await page.getByTestId("diagnostics-summary").innerText()).includes("代理归属未知"), "VPN状态未知时不能把显式代理断定为其他代理");
  assert(!(await page.getByTestId("diagnostics-summary").innerText()).includes("其他代理"));
  await page.waitForFunction(() => {
    const tag = document.querySelector('[data-testid="diagnostics-overall"] .tag');
    const muted = document.querySelector('[data-testid="diagnostics-page"] .page-heading .sub');
    return tag && muted && getComputedStyle(tag).color === getComputedStyle(muted).color;
  });
  await page.screenshot({ path: path.join(output, "diagnostics-empty-unknown.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureSavePath = "C:/fixture/gateway-diagnostics.json"; });
  await page.getByRole("button", { name: "导出脱敏 JSON", exact: true }).click();
  await page.getByRole("status").filter({ hasText: "脱敏诊断报告已导出。" }).waitFor();
  assert.equal(await page.evaluate(() => window.__fixtureDiagnosticsExport.dest), "C:/fixture/gateway-diagnostics.json", "导出dest参数精确对齐IPC合同");
  const exported = await page.evaluate(() => JSON.stringify(window.__fixtureDiagnosticsExport.report));
  assert(!exported.includes("fixture-only") && !exported.includes("openrouter.ai") && !exported.includes("api_key"), "导出夹具不能包含凭据和用户地址");
  await page.getByRole("button", { name: "刷新诊断", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="diagnostics-page"] .page-heading button').disabled);
  await page.getByRole("status").filter({ hasText: "脱敏诊断报告已导出。" }).waitFor();
  await page.screenshot({ path: path.join(output, "diagnostics-export-success.png"), fullPage: true });
  await page.evaluate(() => { window.__fixtureDiagnosticsExportFailure = true; });
  await page.getByRole("button", { name: "导出脱敏 JSON", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "脱敏诊断报告导出失败" }).waitFor();
  await page.getByRole("button", { name: "刷新诊断", exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="diagnostics-page"] .page-heading button').disabled);
  await page.getByRole("alert").filter({ hasText: "脱敏诊断报告导出失败" }).waitFor();
  assert(!(await page.locator("body").innerText()).includes("private-user") && !(await page.locator("body").innerText()).includes("private.example"), "导出错误不泄露文件路径或服务地址");
  await page.screenshot({ path: path.join(output, "diagnostics-export-error.png"), fullPage: true });
  const exportsBeforeCancel = await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "export_gateway_diagnostics").length);
  await page.evaluate(() => { window.__fixtureSavePath = null; });
  await page.getByRole("button", { name: "导出脱敏 JSON", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="diagnostics-page"] .page-heading button:last-child').textContent === "导出脱敏 JSON");
  assert.equal(await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "export_gateway_diagnostics").length), exportsBeforeCancel, "取消文件对话框不得导出");
  await page.evaluate(() => { window.__fixtureDiagnosticsHold = true; window.__fixtureDiagnosticsPending = []; });
  const readsBefore = await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "get_gateway_diagnostics").length);
  await page.getByRole("button", { name: "刷新诊断", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureDiagnosticsPending.length === 1);
  await page.evaluate(() => { const button = document.querySelector('[data-testid="diagnostics-page"] .page-heading button'); button.click(); button.click(); });
  assert.equal(await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "get_gateway_diagnostics").length), readsBefore + 1, "刷新单飞，未完成时不能重复读取");
  await page.evaluate(() => { window.__fixtureDiagnosticsHold = false; window.__fixtureDiagnosticsPending.splice(0).forEach(resolve => resolve()); });
  await page.waitForFunction(() => !document.querySelector('[data-testid="diagnostics-page"] .page-heading button').disabled);
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => {
    const old = structuredClone(window.__fixtureDiagnosticsRequests.at(-1).report);
    old.overall = "error"; old.checks[0].title = "过期诊断结果";
    window.__fixtureDiagnosticsPlans = [{ delayMs: 350, report: old }, {}];
  });
  await nav.getByRole("button", { name: "本地诊断", exact: true }).click();
  await page.getByTestId("diagnostics-summary").waitFor();
  await page.waitForTimeout(450);
  if(process.env.LLMGW_UI_ASSETS==='dist'){
    assert((await page.getByTestId("diagnostics-checks").innerText()).includes("过期诊断结果"),"production has one initial diagnostic snapshot");
    await page.getByRole("button",{name:"刷新诊断",exact:true}).click();
    await page.waitForFunction(()=>!document.querySelector('[data-testid="diagnostics-page"] .page-heading button').disabled);
  }
  assert(!(await page.getByTestId("diagnostics-checks").innerText()).includes("过期诊断结果"), "StrictMode旧诊断结果不能覆盖新结果");
  await page.screenshot({ path: path.join(output, process.env.LLMGW_UI_ASSETS==='dist'?"diagnostics-production-refresh.png":"diagnostics-out-of-order.png"), fullPage: true });
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => { window.__fixtureDiagnosticsPlans = [{ delayMs: 350, error: "过期诊断失败" }, {}]; });
  await nav.getByRole("button", { name: "本地诊断", exact: true }).click();
  if(process.env.LLMGW_UI_ASSETS==='dist'){
    await page.getByRole("alert").waitFor();await page.getByRole("button",{name:"刷新诊断",exact:true}).click();
  }
  await page.getByTestId("diagnostics-summary").waitFor();
  await page.waitForTimeout(450);
  assert.equal(await page.getByRole("alert").count(), 0, "过期诊断失败不能污染成功的状态");
  await page.evaluate(() => { window.__fixtureSavePath = "C:/fixture/gateway-diagnostics.json"; window.__fixtureDiagnosticsExportHold = true; window.__fixtureDiagnosticsExportPending = []; });
  await page.getByRole("button", { name: "导出脱敏 JSON", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureDiagnosticsExportPending.length === 1);
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await nav.getByRole("button", { name: "本地诊断", exact: true }).click();
  await page.getByTestId("diagnostics-summary").waitFor();
  await page.evaluate(() => { window.__fixtureDiagnosticsExportHold = false; window.__fixtureDiagnosticsExportPending.splice(0).forEach(resolve => resolve()); });
  await page.waitForTimeout(50);
  assert.equal(await page.getByRole("alert").count(), 0, "导航退出后迟到的导出失败不发布到新页面");
  await page.evaluate(() => { window.__fixtureDiagnosticsHold = true; window.__fixtureDiagnosticsPending = []; window.__fixtureDiagnosticsPlans = [{ error: "卸载后的旧诊断失败" }]; });
  await page.getByRole("button", { name: "刷新诊断", exact: true }).click();
  await page.waitForFunction(() => window.__fixtureDiagnosticsPending.length === 1);
  await nav.getByRole("button", { name: "供应商", exact: true }).click();
  await page.evaluate(() => { window.__fixtureDiagnosticsHold = false; });
  await nav.getByRole("button", { name: "本地诊断", exact: true }).click();
  await page.getByTestId("diagnostics-summary").waitFor();
  await page.evaluate(() => { window.__fixtureDiagnosticsPending.splice(0).forEach(resolve => resolve()); });
  await page.waitForTimeout(50);
  assert.equal(await page.getByRole("alert").count(), 0, "导航退出后迟到的读取失败不发布到新页面");
  for (const width of [900, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `本地诊断页面不能横向溢出: ${width}`);
    await page.screenshot({ path: path.join(output, `diagnostics-${width}.png`), fullPage: true });
  }
  assert.deepEqual(consoleErrors, [], "本地诊断不能出现控制台错误");
  await context.close();
}

module.exports = { fixture, verifySessionPagination };
if (require.main === module) (async () => {
  if(process.env.LLMGW_UI_NATIVE){
    if(process.env.LLMGW_UI_NATIVE==='proxy-controls') {
      const proof=await require('./proxy-controls-native-ui.cjs').verifyNativeProxyControls(output);
      console.log(`UI_NATIVE_FOCUS_OK: proxy-controls; actual gateway switches and persisted startup; no IPC fixtures; checks=${proof.checks.length}; screenshots=${output}`);return;
    }
    assert.equal(process.env.LLMGW_UI_NATIVE,'client-counters','unsupported native UI focus');
    const proof=await require('./client-counter-native-ui.cjs').verifyNativeCounters(output);
    console.log(`UI_NATIVE_FOCUS_OK: client-counters; actual backend scan, compiled UI and keyboard date filter; no IPC fixtures; checks=${proof.checks.length}; screenshots=${output}`);return;
  }
  fs.mkdirSync(output, { recursive: true });
  if(process.env.LLMGW_UI_ASSETS){
    assert.equal(process.env.LLMGW_UI_ASSETS,'dist','unsupported asset mode');
    assert.equal(new URL(baseUrl).origin,'https://llmgw-fixture.invalid','asset mode must use an isolated secure virtual origin');
  }
  const browser = await chromium.launch({ headless: true, args: [`--log-file=${path.resolve(output, 'chromium-debug.log')}`], ...(process.env.LLMGW_BROWSER_CHANNEL ? { channel: process.env.LLMGW_BROWSER_CHANNEL } : {}) });
  if(process.env.LLMGW_UI_ASSETS){
    assert.equal(process.env.LLMGW_UI_ASSETS,'dist','unsupported asset mode');
    assert.equal(new URL(baseUrl).origin,'https://llmgw-fixture.invalid','asset mode must use an isolated secure virtual origin');
    const dist=fs.realpathSync(process.env.LLMGW_UI_DIST_ROOT || path.resolve(__dirname,'../dist')),create=browser.newContext.bind(browser);
    assert(fs.statSync(path.join(dist,'index.html')).isFile()&&fs.statSync(path.join(dist,'assets')).isDirectory(),'asset root must be a built frontend output');
    browser.newContext=async options=>{
      const context=await create(options);
      await context.route(`${baseUrl}/**`,async route=>{
        const url=new URL(route.request().url());const relative=decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
        const file=path.resolve(dist,relative);
        assert(file.startsWith(dist+path.sep)&&fs.statSync(file).isFile(),'virtual browser can only read a built dist file');
        const ext=path.extname(file),type={'.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.woff2':'font/woff2'}[ext]??'application/octet-stream';
        await route.fulfill({status:200,contentType:type,body:fs.readFileSync(file)});
      });return context;
    };
  }
  try {
    if (process.env.LLMGW_UI_FOCUS) {
      const focus = process.env.LLMGW_UI_FOCUS, errors = [];
      if(focus==='client-usage-review') {await require('./client-usage-review-ui.cjs').verifyClientUsageReview(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: client-usage-review');return;}
      if(focus==='model-declarations') {await require('./model-declarations-ui.cjs').verifyModelDeclarations(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: model-declarations');return;}
      if(focus==='shell-endpoint-read') {await require('./shell-endpoint-read-ui.cjs').verifyShellEndpointRead(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: shell-endpoint-read');return;}
      if(focus==='help-menu-keyboard') {const proof=await require('./help-menu-ui.cjs').verifyHelpMenu(browser,baseUrl,output);assert.equal(proof.passed,true);console.log('UI_FOCUS_OK: help-menu-keyboard');return;}
      if(focus==='stack-overflow') {await require('./stack-overflow-ui.cjs').verifyStackOverflow(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: stack-overflow');return;}
      if(focus==='search-pause-keyboard') {await require('./search-pause-keyboard-ui.cjs').verifySearchPauseKeyboard(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: search-pause-keyboard');return;}
      if(focus==='search-pause-scope') {await require('./search-pause-scope-ui.cjs').verifySearchPauseScope(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: search-pause-scope');return;}
      if(focus==='search-settings-read-state') {await require('./search-settings-read-state-ui.cjs').verifySearchSettingsReadState(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: search-settings-read-state');return;}
      if(focus==='local-config-read-state') {assert.equal(process.env.LLMGW_UI_ASSETS,'dist','local-config-read-state requires production dist');await require('./local-config-read-state-ui.cjs').verifyLocalConfigReadState(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: local-config-read-state');return;}
      if (focus === "s6-v2-owned") {
        await require("./s6-v2-owned-ui.cjs").verifyS6V2Owned(browser, baseUrl, output, errors, fixture);
        assert.deepEqual(errors, []);
        console.log("UI_FOCUS_OK: s6-v2-owned; screenshots=" + output);
        return;
      }
      if (focus === "ux5-chat-receipts") {
        await require("./ux5-chat-receipts-ui.cjs").verifyUx5ChatReceipts(browser, baseUrl, output, errors, fixture);
        assert.deepEqual(errors, []);
        console.log("UI_FOCUS_OK: ux5-chat-receipts; screenshots=" + output);
        return;
      }
      if (focus === "search-settings-save") {
        await require("./search-settings-save-ui.cjs").verifySearchSettingsSave(browser, baseUrl, output, errors, fixture);
        assert.deepEqual(errors, []);
        console.log("UI_FOCUS_OK: search-settings-save; screenshots=" + output);
        return;
      }
      if(focus==='manual-search-cancel') {await require('./manual-search-cancel-ui.cjs').verifyManualSearchCancel(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: manual-search-cancel');return;}
      if(focus==='cli-readback') {await require('./cli-readback-ui.cjs').verifyCliReadback(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: cli-readback');return;}
      if(focus==='settings-mutation-recovery') {await require('./settings-mutation-recovery-ui.cjs').verifySettingsMutationRecovery(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: settings-mutation-recovery');return;}
      if(focus==='settings-save-readback') {await require('./settings-save-readback-ui.cjs').verifySettingsSaveReadback(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: settings-save-readback');return;}
      if(focus==='workbuddy-account-name') {await require('./workbuddy-account-name-ui.cjs').verifyWorkbuddyAccountNames(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: workbuddy-account-name; screenshots=${output}`);return;}
      if(focus==='feedback-coverage-partial') {await require('./feedback-coverage-partial-ui.cjs').verifyFeedbackCoveragePartial(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: feedback-coverage-partial');return;}
      if(focus==='session-message-contract') {await require('./session-message-contract-ui.cjs').verifySessionMessageContract(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: session-message-contract');return;}
      if(focus==='session-compact-recovery') {await require('./session-compact-recovery-ui.cjs').verifySessionCompactRecovery(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: session-compact-recovery');return;}
      if(focus==='session-delete-recovery') {await require('./session-delete-recovery-ui.cjs').verifySessionDeleteRecovery(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: session-delete-recovery');return;}
      if(focus==='session-list-pages') {await require('./session-list-pages-ui.cjs').verifySessionListPages(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: session-list-pages');return;}
      if(focus==='price-observation') {await require('./price-observation-ui.cjs').verifyPriceObservation(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: price-observation');return;}
      if(focus==='capability-evidence') {await require('./capability-evidence-ui.cjs').verifyCapabilityEvidence(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: capability-evidence');return;}
      if(focus==='provider-health-result') {await require('./provider-health-result-ui.cjs').verifyProviderHealthResult(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: provider-health-result');return;}
      if(focus==='providers-read-state') {await require('./providers-read-state-ui.cjs').verifyProvidersReadState(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: providers-read-state');return;}
      if(focus==='chat-session-isolation') {await verifyChatPage(browser,errors);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: chat-session-isolation; screenshots=${output}`);return;}
      if(focus==='chat-error-trace') {await require('./chat-error-trace-ui.cjs').verifyChatErrorTrace(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: chat-error-trace; screenshots=${output}`);return;}
      if(focus==='observation-context') {await require('./observation-context-ui.cjs').verifyObservationContext(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: observation-context');return;}
      if(focus==='generation-readback') {await require('./request-generation-readback-ui.cjs').verifyGenerationReadback(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: generation-readback');return;}
      if(focus==='generation-summary') {await require('./request-generation-summary-ui.cjs').verifyGenerationSummary(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: generation-summary');return;}
      if(focus==='request-generation') {await require('./request-generation-ui.cjs').verifyRequestGeneration(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: request-generation; screenshots=${output}`);return;}
      if(focus==='capability-applicability') {await require('./capability-applicability-ui.cjs').verifyCapabilityApplicability(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: capability-applicability; screenshots=${output}`);return;}
      if(focus==='remote-key-budget') {await require('./remote-key-budget-ui.cjs').verifyRemoteKeyBudget(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: remote-key-budget; screenshots=${output}`);return;}
      if(focus==='hacker-news') {await require('./hacker-news-ui.cjs').verifyHackerNews(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: hacker-news; screenshots=${output}`);return;}
      if(focus==='search-aggregate') {await require('./search-aggregate-ui.cjs').verifySearchAggregate(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: search-aggregate; screenshots=${output}`);return;}
      if(focus==='trae-web-stale-read') {await require('./trae-web-stale-read-ui.cjs').verifyTraeWebStaleRead(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: trae-web-stale-read');return;}
      if(focus==='trae-web-errors') {await require('./trae-web-error-ui.cjs').verifyTraeWebErrorRecovery(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: trae-web-errors');return;}
      if(focus==='trae-web-login') {await require('./trae-web-login-ui.cjs').verifyTraeWebLogin(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: trae-web-login; screenshots=${output}`);return;}
      if(focus==='search-locale') {await require('./search-locale-ui.cjs').verifySearchLocale(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: search-locale; screenshots=${output}`);return;}
      if(focus==='mdn-backend') {await require('./mdn-backend-ui.cjs').verifyMdnBackend(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: mdn-backend');return;}
      if(focus==='mdn-reference') {await require('./mdn-reference-ui.cjs').verifyMdnReference(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: mdn-reference');return;}
      if(focus==='search-result-facts') {await require('./search-result-facts-ui.cjs').verifySearchResultFacts(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: search-result-facts; screenshots=${output}`);return;}
      if(focus==='page-text') {await require('./search-page-text-ui.cjs').verifyPageText(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: page-text; screenshots=${output}`);return;}
      if(focus==='search-egress') {await require('./search-egress-ui.cjs').verifySearchEgress(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: search-egress; screenshots=${output}`);return;}
      if(focus==='npm-search') {await require('./npm-search-ui.cjs').verifyNpmSearch(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: npm-search; screenshots=${output}`);return;}
      if(focus==='search-resources') {await require('./search-resources-ui.cjs').verifySearchResources(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: search-resources; screenshots=${output}`);return;}
      if(focus==='session-preview') {await require('./session-preview-ui.cjs').verifySessionPreview(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: session-preview; screenshots=${output}`);return;}
      if(focus==='request-preview') {await require('./request-preview-ui.cjs').verifyRequestPreview(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: request-preview; screenshots=${output}`);return;}
      if(focus==='feedback-coverage') {await require('./feedback-coverage-ui.cjs').verifyFeedbackCoverage(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: feedback-coverage; screenshots=${output}`);return;}
      if(focus==='capability-transfer') {await require('./capability-transfer-ui.cjs').verifyCapabilityTransfer(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: capability-transfer; screenshots=${output}`);return;}
      if(focus==='onboarding-navigation') {await require('./onboarding-readiness-ui.cjs').verifyOnboardingNavigation(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: onboarding-navigation');return;}
      if(focus==='onboarding-unknown') {await require('./onboarding-readiness-ui.cjs').verifyOnboardingUnknown(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: onboarding-unknown');return;}
      if(focus==='onboarding-compat') {await require('./onboarding-readiness-ui.cjs').verifyOnboardingCompatibility(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: onboarding-compat');return;}
      if(focus==='onboarding-independent') {await require('./onboarding-readiness-ui.cjs').verifyOnboardingIndependent(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: onboarding-independent');return;}
      if(focus==='chat-favorites') {await require('./chat-favorites-ui.cjs').verifyChatFavorites(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: chat-favorites; screenshots=${output}`);return;}
      if(focus==='chat-price-source') {await require('./chat-price-source-ui.cjs').verifyChatPriceSource(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: chat-price-source; screenshots=${output}`);return;}
      if(focus==='chat-price') {await require('./chat-price-view-ui.cjs').verifyChatPriceView(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: chat-price; screenshots=${output}`);return;}
      if(focus==='chat-model-filter') {await require('./chat-model-filter-ui.cjs').verifyChatModelFilter(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: chat-model-filter');return;}
      if(focus==='onboarding-readiness') {const guide=require('./onboarding-readiness-ui.cjs');await guide.verifyOnboardingReadiness(browser,baseUrl,output,errors,fixture);await guide.verifyOnboardingIndependent(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: onboarding-readiness');return;}
      if(focus==='tps-idle-age') {await require('./tps-idle-age-ui.cjs').verifyTpsIdleAge(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: tps-idle-age; screenshots=${output}`);return;}
      if(focus==='capability-explain-state') {await require('./capability-explain-state-ui.cjs').verifyCapabilityExplainState(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: capability-explain-state; screenshots=${output}`);return;}
      if(focus==='conversation-feedback') {await require('./conversation-feedback-ui.cjs').verifyConversationFeedback(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: conversation-feedback');return;}
      if(focus==='conversation-feedback-snapshot') {await require('./conversation-feedback-ui.cjs').verifyConversationFeedbackSnapshot(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: conversation-feedback-snapshot; screenshots='+output);return;}
      if(focus==='conversation-verdict') {await require('./conversation-verdict-ui.cjs').verifyConversationVerdict(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: conversation-verdict; screenshots='+output);return;}
      if(focus==='s6-declaration-readback') {await require('./s6-declaration-readback-ui.cjs').verifyS6DeclarationReadback(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: s6-declaration-readback');return;}
      if(focus==='request-decision-scoring') {await require('./request-decision-scoring-ui.cjs').verifyRequestDecisionScoring(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: request-decision-scoring');return;}
      if(focus==='request-decision'||focus==='request-decision-typed'||focus==='request-decision-native'||focus==='request-decision-auxiliary') {await require('./request-decision-ui.cjs').verifyRequestDecision(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: ${focus}; screenshots=${output}`);return;}
      if(focus==='task-feedback') {await require('./request-feedback-ui.cjs').verifyTaskFeedback(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: task-feedback; screenshots=${output}`);return;}
      if(focus==='personal-test') {await require('./personal-test-ui.cjs').verifyPersonal(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: personal-test; screenshots=${output}`);return;}
      if(focus==='six-region-chat-history') {await require('./six-region-chat-history-ui.cjs').verifySixRegionChatHistory(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: six-region-chat-history; screenshots=${output}`);return;}
      if(focus==='chat-reply-observation') {await require('./chat-reply-observation-ui.cjs').verifyReplyObservation(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: chat-reply-observation; screenshots=${output}`);return;}
      if(focus==='chat-stream') {await require('./chat-stream-ui.cjs').verifyChatStream(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: chat-stream; screenshots=${output}`);return;}
      if(focus==='chat-cancel') {await require('./chat-cancel-ui.cjs').verifyChatCancellation(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: chat-cancel; screenshots=${output}`);return;}
      if (focus === "client-usage-table") {
        await require("./client-usage-table-ui.cjs").verifyClientUsageTable(browser, baseUrl, output, errors, fixture);
        assert.deepEqual(errors, []);
        console.log("UI_FOCUS_OK: client-usage-table; screenshots=" + output);
        return;
      }
      if (focus === "stats-provider-spend") {
        await require("./stats-provider-spend-ui.cjs").verifyStatsProviderSpend(browser, baseUrl, output, errors, fixture);
        assert.deepEqual(errors, []);
        console.log("UI_FOCUS_OK: stats-provider-spend; screenshots=" + output);
        return;
      }
      if (focus === "stats-model-spend") {
        await require("./stats-model-spend-ui.cjs").verifyStatsModelSpend(browser, baseUrl, output, errors, fixture);
        assert.deepEqual(errors, []);
        console.log("UI_FOCUS_OK: stats-model-spend; screenshots=" + output);
        return;
      }
      if (focus === "pareto-table") {
        await require("./pareto-table-ui.cjs").verifyParetoTable(browser, baseUrl, output, errors, fixture);
        assert.deepEqual(errors, []);
        console.log("UI_FOCUS_OK: pareto-table; screenshots=" + output);
        return;
      }
      if (focus === "stats-calibration") {
        await require("./stats-calibration-ui.cjs").verifyStatsCalibration(browser, baseUrl, output, errors, fixture);
        assert.deepEqual(errors, []);
        console.log("UI_FOCUS_OK: stats-calibration; screenshots=" + output);
        return;
      }
      if(focus==='request-timing-stats') {await require('./request-timing-stats-ui.cjs').verifyRequestTimingStats(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: request-timing-stats; screenshots=${output}`);return;}
      if(focus==='request-timing') {await require('./request-timing-ui.cjs').verifyRequestTiming(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: request-timing; screenshots=${output}`);return;}
      if(focus==='benefit-auto-claim') {await require('./benefit-auto-claim-ui.cjs').verifyBenefitAutoClaim(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: benefit-auto-claim; screenshots=${output}`);return;}
      if(focus==='free-routing') {await require('./free-routing-ui.cjs').verifyFreeRouting(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: free-routing; screenshots=${output}`);return;}
      if(focus==='qoder-opener-error-race') {await require('./qoder-poll-error-ui.cjs').verifyQoderOpenerErrorRace(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: qoder-opener-error-race');return;}
      if(focus==='qoder-poll-errors') {await require('./qoder-poll-error-ui.cjs').verifyQoderPollErrors(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log('UI_FOCUS_OK: qoder-poll-errors');return;}
      if(focus==='qoder-cancel-lifecycle') {await require('./qoder-cancel-lifecycle-ui.cjs').verifyQoderCancelLifecycle(browser,baseUrl,output,errors,fixture);assert.deepEqual(errors,[]);console.log(`UI_FOCUS_OK: qoder-cancel-lifecycle; screenshots=${output}`);return;}
      assert(["chat", "sessions", "usage", "qoder", "trae", "trae-recovery", "trae-model-catalog", "trae-native-models", "trae-native-providers", "trae-native-usage", "account-runtime-options", "trae-benefits-binding", "benefits", "proxy", "workbuddy-regions", "client-history", "qoder-history", "qoder-reissue", "qoder-names", "workbuddy-benefits", "codex-archive", "dsh-prices", "catalog-maintenance"].includes(focus), "unsupported UI focus");
      if (focus === "catalog-maintenance") await require("./catalog-maintenance-ui.cjs").verifyCatalogMaintenance(browser,baseUrl,output,errors,fixture);
      if (focus === "dsh-prices") await require("./dsh-price-ui.cjs").verifyDshPrices(browser, baseUrl, output, errors, fixture);
      if (focus === "workbuddy-benefits") await require("./workbuddy-benefits-ui.cjs").verifyWorkbuddyBenefits(browser, baseUrl, output, errors, fixture);
      if (focus === "benefits") await verifyBenefits(browser, errors);
      if (focus === "trae-benefits-binding") await require("./trae-benefits-binding-ui.cjs").verifyTraeBenefitsBinding(browser, baseUrl, output, errors, fixture);
      if (focus === "trae-model-catalog") await require("./trae-model-catalog-ui.cjs").verifyTraeModelCatalog(browser, baseUrl, output, errors, fixture);
      if (focus === "trae-native-providers") await require("./trae-native-provider-ui.cjs").verifyTraeNativeProviders(browser, baseUrl, output, errors, fixture);
      if (focus === "trae-native-models") await require("./trae-native-models-ui.cjs").verifyTraeNativeModels(browser, baseUrl, output, errors, fixture);
      if (focus === "trae-native-usage") await require("./trae-native-usage-ui.cjs").verifyTraeNativeUsage(browser, baseUrl, output, errors, fixture);
      if (focus === "account-runtime-options") await require("./account-runtime-options-ui.cjs").verifyAccountRuntimeOptions(browser, baseUrl, output, errors, fixture);
      if (focus === "trae-recovery") await require("./trae-recovery-ui.cjs").verifyTraeRecovery(browser, baseUrl, output, errors, fixture);
      if (focus === "codex-archive") await require("./codex-archive-ui.cjs").verifyCodexArchive(browser, baseUrl, output, errors, fixture);
      if (focus === "qoder-names") await require("./qoder-model-names-ui.cjs").verifyQoderModelNames(browser, baseUrl, output, errors, fixture);
      if (focus === "qoder-reissue") await require("./qoder-reissue-ui.cjs").verifyQoderReissue(browser, baseUrl, output, errors, fixture);
      if (focus === "qoder-history") await require("./qoder-history-ui.cjs").verifyQoderHistoryCredits(browser, baseUrl, output, errors, fixture);
      if (focus === "client-history") await require("./client-history-ui.cjs").verifyClientHistory(browser, baseUrl, output, errors, fixture);
      if (focus === "workbuddy-regions") await require("./workbuddy-regions-ui.cjs").verifyWorkbuddyRegions(browser, baseUrl, output, errors, fixture);
      if (focus === "proxy") await require("./proxy-controls-ui.cjs").verifyProxyControls(browser, baseUrl, output, errors, fixture);
      if (focus === "chat") {
        await verifyChatEnhancements(browser, errors);
        await require('./chat-refusal-ui.cjs').verifyChatRefusal(browser,baseUrl,output,errors,fixture);
      }
      if (focus === "sessions") await verifySessionPagination(browser, errors);
      if (focus === "usage") await verifyUsageEnhancements(browser, errors);
      if (focus === "qoder") await verifyQoderLogin(browser, errors);
      if (focus === "trae") await require("./trae-login-ui.cjs").verifyTraeLogin(browser, baseUrl, output, errors);
      assert.deepEqual(errors, []);
      console.log(`UI_FOCUS_OK: ${focus}; screenshots=${output}`);
      return;
    }
    await require("./trae-login-ui.cjs").verifyTraeLogin(browser, baseUrl, output, []);
    await require("./trae-recovery-ui.cjs").verifyTraeRecovery(browser, baseUrl, output, [], fixture);
    await require("./trae-model-catalog-ui.cjs").verifyTraeModelCatalog(browser, baseUrl, output, [], fixture);
    await require("./trae-native-models-ui.cjs").verifyTraeNativeModels(browser, baseUrl, output, [], fixture);
    await require("./trae-native-provider-ui.cjs").verifyTraeNativeProviders(browser, baseUrl, output, [], fixture);
    await require("./request-timing-ui.cjs").verifyRequestTiming(browser,baseUrl,output,[],fixture);
    await require("./request-timing-stats-ui.cjs").verifyRequestTimingStats(browser,baseUrl,output,[],fixture);
    await require("./trae-native-usage-ui.cjs").verifyTraeNativeUsage(browser, baseUrl, output, [], fixture);
    await require("./client-usage-review-ui.cjs").verifyClientUsageReview(browser, baseUrl, path.join(output, 'client-usage-review'), [], fixture);
    await require("./account-runtime-options-ui.cjs").verifyAccountRuntimeOptions(browser, baseUrl, output, [], fixture);
    await require("./trae-benefits-binding-ui.cjs").verifyTraeBenefitsBinding(browser, baseUrl, output, [], fixture);
    await require("./proxy-controls-ui.cjs").verifyProxyControls(browser, baseUrl, output, [], fixture);
    await require("./workbuddy-regions-ui.cjs").verifyWorkbuddyRegions(browser, baseUrl, output, [], fixture);
    await require("./client-history-ui.cjs").verifyClientHistory(browser, baseUrl, output, [], fixture);
    await require("./qoder-history-ui.cjs").verifyQoderHistoryCredits(browser, baseUrl, output, [], fixture);
    await require("./codex-archive-ui.cjs").verifyCodexArchive(browser, baseUrl, output, [], fixture);
    await require("./dsh-price-ui.cjs").verifyDshPrices(browser, baseUrl, output, [], fixture);
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
    await context.addInitScript(fixture);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("dialog", dialog => dialog.accept());
    await page.goto(baseUrl);
    await page.getByRole("heading", { name: "OpenRouter", exact: true }).waitFor();

    // Initial settings errors must be visible, and retry must recover the page.
    const failedSettingsContext = await browser.newContext({ viewport: { width: 1180, height: 760 }, reducedMotion: "reduce" });
    await failedSettingsContext.addInitScript(fixture, { settingsFailure: true });
    const failedSettingsPage = await failedSettingsContext.newPage();
    failedSettingsPage.on("pageerror", error => errors.push(`settings: ${error.message}`));
    await failedSettingsPage.goto(baseUrl);
    await failedSettingsPage.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();
    await failedSettingsPage.getByRole("alert").filter({ hasText: "加载设置失败" }).waitFor({ timeout: 5000 });
    assert.equal(await failedSettingsPage.getByText("加载设置中", { exact: true }).count(), 0,
      "初次加载失败后不能一直显示加载中");
    await failedSettingsPage.screenshot({ path: path.join(output, "settings-load-error.png"), fullPage: true });
    await failedSettingsPage.evaluate(() => { window.__fixtureSettingsFailure = false; });
    await failedSettingsPage.getByRole("button", { name: "重试加载设置", exact: true }).click();
    await failedSettingsPage.getByText("统一接入地址", { exact: true }).waitFor({ timeout: 5000 });
    assert(!(await failedSettingsPage.locator(".code").first().innerText()).includes("undefined"),
      "接入示例中的 Key 与协议地址必须和真实 IPC 返回字段对齐");
    assert.equal(await failedSettingsPage.getByRole("alert").count(), 0,
      "重试成功后应清除加载错误");
    await failedSettingsPage.screenshot({ path: path.join(output, "settings-load-recovered.png"), fullPage: true });
    await failedSettingsContext.close();
    if (process.env.LLMGW_UI_ASSETS === "dist") {
      await require("./stats-model-spend-ui.cjs").verifyStatsModelSpend(browser, baseUrl, path.join(output, "stats-model-spend"), errors, fixture);
      await require("./stats-provider-spend-ui.cjs").verifyStatsProviderSpend(browser, baseUrl, path.join(output, "stats-provider-spend"), errors, fixture);
      await require("./pareto-table-ui.cjs").verifyParetoTable(browser, baseUrl, path.join(output, "pareto-table"), errors, fixture);
      await require("./client-usage-table-ui.cjs").verifyClientUsageTable(browser, baseUrl, path.join(output, "client-usage-table"), errors, fixture);
    }
    await verifyAsyncPages(browser, errors);
    await require('./settings-save-readback-ui.cjs').verifySettingsSaveReadback(browser,baseUrl,output,errors,fixture);
    await require('./settings-mutation-recovery-ui.cjs').verifySettingsMutationRecovery(browser,baseUrl,output,errors,fixture);
    await require('./cli-readback-ui.cjs').verifyCliReadback(browser,baseUrl,output,errors,fixture);
    await require('./manual-search-cancel-ui.cjs').verifyManualSearchCancel(browser,baseUrl,output,errors,fixture);
    await require('./search-settings-read-state-ui.cjs').verifySearchSettingsReadState(browser,baseUrl,output,errors,fixture);
    await require('./search-pause-keyboard-ui.cjs').verifySearchPauseKeyboard(browser,baseUrl,output,errors,fixture);
    await require('./search-pause-scope-ui.cjs').verifySearchPauseScope(browser,baseUrl,output,errors,fixture);
    if (process.env.LLMGW_UI_ASSETS === "dist") {
      await require('./local-config-read-state-ui.cjs').verifyLocalConfigReadState(browser,baseUrl,output,errors,fixture);
      await require("./search-settings-save-ui.cjs").verifySearchSettingsSave(browser, baseUrl, path.join(output, "search-settings-save"), errors, fixture);
      await require("./s6-v2-owned-ui.cjs").verifyS6V2Owned(browser, baseUrl, path.join(output, "s6-v2-owned"), errors, fixture);
      await require("./ux5-chat-receipts-ui.cjs").verifyUx5ChatReceipts(browser, baseUrl, path.join(output, "ux5-chat-receipts"), errors, fixture);
      const conversationSnapshotOutput = path.join(output, "conversation-feedback-snapshot");
      fs.mkdirSync(conversationSnapshotOutput);
      await require("./conversation-feedback-ui.cjs").verifyConversationFeedbackSnapshot(browser, baseUrl, conversationSnapshotOutput, errors, fixture);
      const conversationVerdictOutput = path.join(output, "conversation-verdict");
      fs.mkdirSync(conversationVerdictOutput);
      await require("./conversation-verdict-ui.cjs").verifyConversationVerdict(browser, baseUrl, conversationVerdictOutput, errors, fixture);
    }
    await verifyVpnPage(browser, errors);
    await verifyVpnKernel(browser, errors);
    await verifyWorkBuddyLogin(browser, errors);
    await verifyQoderLogin(browser, errors);
    await require("./qoder-reissue-ui.cjs").verifyQoderReissue(browser, baseUrl, output, errors, fixture);
    await require("./qoder-model-names-ui.cjs").verifyQoderModelNames(browser, baseUrl, output, errors, fixture);
    await require("./workbuddy-benefits-ui.cjs").verifyWorkbuddyBenefits(browser, baseUrl, output, errors, fixture);
    await require("./benefit-auto-claim-ui.cjs").verifyBenefitAutoClaim(browser, baseUrl, output, errors, fixture);
    await verifyIntegratedRuntimes(browser, errors);
    await verifyChatPage(browser, errors);
    await verifyChatEnhancements(browser, errors);
    await require('./chat-refusal-ui.cjs').verifyChatRefusal(browser,baseUrl,output,errors,fixture);
    await require('./chat-stream-ui.cjs').verifyChatStream(browser,baseUrl,output,errors,fixture);
    await require('./search-aggregate-ui.cjs').verifySearchAggregate(browser,baseUrl,output,errors,fixture);
    await require('./catalog-maintenance-ui.cjs').verifyCatalogMaintenance(browser,baseUrl,output,errors,fixture);
    await require('./free-routing-ui.cjs').verifyFreeRouting(browser,baseUrl,output,errors,fixture);
    await verifySessionPagination(browser, errors);
    await verifyUsageEnhancements(browser, errors);
    await verifyDiagnostics(browser, errors);
    await verifyBenefits(browser, errors);

    // 「接口协议」下拉必须列出全部五种方言。少一种的症状是**静默的**：
    // 新建的供应商压根没法选那个协议，而测试全绿、界面也不报错。
    // 2026-10-05 新增 Responses 后在这里钉住。
    await page.getByRole("button", { name: "＋ 添加供应商" }).click();
    const dialectSelect = page.locator("#provider-dialect");
    await dialectSelect.waitFor({ state: "visible", timeout: 5000 });
    const dialectValues = await dialectSelect.locator("option").evaluateAll(nodes => nodes.map(n => n.value));
    for (const expected of ["openai", "anthropic", "gemini", "ollama", "responses"]) {
      if (!dialectValues.includes(expected)) {
        throw new Error(`接口协议下拉缺少 ${expected}，实际只有：${dialectValues.join(", ")}`);
      }
    }
    // 新建供应商一个模型都没有，先加一个 —— 否则下面的模型级开关无从断言。
    await page.locator(".selected-heading button").click();
    await page.locator("#upstream-path-0").waitFor({ state: "visible", timeout: 5000 });
    await page.screenshot({ path: path.join(output, "provider-dialect-options.png"), fullPage: true });
    // 模型级禁用开关：默认勾上（参与路由），取消勾选后文案要跟着变。
    // 反向判据是「文案变了」而不是「复选框变了」—— 前者证明状态真的落进了
    // 组件状态，而不只是 DOM 属性被改了。
    const enableToggles = page.locator(".enable-toggle");
    assert((await enableToggles.count()) >= 1, "配置页的模型行应有启用开关");
    const firstToggle = page.locator(".enable-toggle input").first();
    assert.equal(await firstToggle.isChecked(), true, "新模型默认参与路由");
    // uncheck() 会等 actionability，这里元素可能被 sticky 头部遮住，直接派发 click。
    await firstToggle.click({ force: true });
    await page.waitForTimeout(200);
    assert((await page.locator(".enable-toggle.off").count()) >= 1, "取消勾选后应显示为已停用");
    await page.screenshot({ path: path.join(output, "model-disabled.png"), fullPage: true });
    await firstToggle.check();
    await page.waitForTimeout(150);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "刷新列表" }).click().catch(() => {});
    // 「更多」菜单互斥：原生 <details> 各自独立，实测可同时展开多个互相压盖。
    // 判据是「同时最多一个菜单可见」，而不是「点开的那张有菜单」——
    // 后者在没有互斥时同样成立，两边都算过。
    const menuSummaries = page.locator(".provider-more > summary");
    const menuCount = await menuSummaries.count();
    assert(menuCount >= 2, `至少要有两张卡片才能验互斥，实际 ${menuCount}`);
    await menuSummaries.nth(0).click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator(".provider-more[open]").count(), 1, "点开一张后只应有一个菜单展开");
    await menuSummaries.nth(1).click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator(".provider-more[open]").count(), 1, "再点开第二张时，第一个必须自动收起（互斥）");
    await menuSummaries.nth(1).click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator(".provider-more[open]").count(), 0, "再点一次当前这张应全部收起");
    // 置顶 / 置底必须在菜单里
    await menuSummaries.nth(0).click();
    await page.waitForTimeout(150);
    const menuText = await page.locator(".provider-more[open] .provider-more-menu").innerText();
    assert(menuText.includes("置顶") && menuText.includes("置底"), `菜单应有置顶与置底，实际：${menuText.replace(/\n/g, "|")}`);
    await page.keyboard.press("Escape");
    await page.locator("body").click({ position: { x: 5, y: 5 } }).catch(() => {});
    // 失效模型扫描：面板必须能分清「可删」与「不可删」。
    // 反向断言是重点 —— 若「目录不可用」的项也能勾选，用户一次网络抖动
    // 就能误删整家供应商的全部模型。
    await page.getByRole("button", { name: "扫描失效模型" }).click();
    await page.locator(".stale-panel").waitFor({ timeout: 5000 });
    const staleBoxes = page.locator(".stale-list input[type=checkbox]");
    assert.equal(await staleBoxes.count(), 3, "夹具给了 3 条扫描结果");
    assert.equal(await staleBoxes.nth(1).isDisabled(), true, "healthy 项不可勾选");
    assert.equal(await staleBoxes.nth(2).isDisabled(), true, "目录不可用的项不可勾选");
    await staleBoxes.nth(0).check();
    assert((await page.locator(".stale-panel").innerText()).includes("目录不可用"), "面板要说明哪些供应商未能判定");
    await page.screenshot({ path: path.join(output, "stale-models.png"), fullPage: true });

    await page.screenshot({ path: path.join(output, "providers-desktop.png"), fullPage: true });

    // D4 级联设置：只在策略选成 cascade 时出现，且改动必须往返到配置。
    //
    // 「别的档位下不渲染」这条是重点：级联的两个参数在其余七档里
    // 不参与任何决策，摆在那里就是「开着没反应的开关」。
    const strategySelect = page.getByLabel("路由策略");
    await strategySelect.selectOption("balanced");
    await page.waitForTimeout(150);
    assert.equal(await page.locator(".cascade-strip").count(), 0, "非级联档位下不该出现级联设置");
    assert.equal(
      await strategySelect.locator("option").count(), 8,
      "策略下拉必须给出全部 8 档（含 smart 与 cascade），漏档等于用户选不到",
    );

    await strategySelect.selectOption("cascade");
    const cascadeStrip = page.locator(".cascade-strip");
    await cascadeStrip.waitFor({ timeout: 5000 });
    assert.equal(
      await page.evaluate(() => window.__fixtureConfig.cascade.max_escalations), 0,
      "夹具默认必须是关闭状态",
    );
    const cascadeText = await cascadeStrip.innerText();
    assert(cascadeText.includes("当前未启用"), `max_escalations=0 时必须说明级联未启用：${cascadeText}`);
    // 代价必须写在用户看得见的地方：改这个数字会把一次请求变成多次真实账单。
    assert(/非流式/.test(cascadeText), `必须写明只在非流式上生效：${cascadeText}`);
    assert(/不可用/.test(cascadeText), `必须写明决策端点不可用时不升级：${cascadeText}`);
    // 页面滚动发生在内部容器上，`fullPage` 截不到 route-strip 这一段 ——
    // 实测第一版截图里根本没有级联区（而断言全绿）。必须滚进视口再截。
    await cascadeStrip.scrollIntoViewIfNeeded();
    assert.equal(await cascadeStrip.isVisible(), true, "级联设置必须真的渲染在视口里");
    await page.screenshot({ path: path.join(output, "cascade-settings.png") });
    await cascadeStrip.screenshot({ path: path.join(output, "cascade-strip.png") });

    await cascadeStrip.getByLabel("最多升级次数", { exact: true }).fill("2");
    await page.waitForFunction(
      () => window.__fixtureConfig?.cascade?.max_escalations === 2, null, { timeout: 5000 },
    );
    assert.equal(
      await page.evaluate(() => window.__fixtureConfig.cascade.min_confidence), 0.6,
      "改升级次数不得抹掉阈值（spread 写错就是这种症状）",
    );
    await cascadeStrip.getByLabel("置信度低于它才升级", { exact: true }).fill("0.8");
    await page.waitForFunction(
      () => window.__fixtureConfig?.cascade?.min_confidence === 0.8, null, { timeout: 5000 },
    );
    assert.equal(
      await page.evaluate(() => window.__fixtureConfig.cascade.max_escalations), 2,
      "改阈值不得抹掉升级次数",
    );
    assert((await cascadeStrip.innerText()).includes("最多升 2 次"), "说明文字要跟着实际值走");
    await cascadeStrip.scrollIntoViewIfNeeded();
    await cascadeStrip.screenshot({ path: path.join(output, "cascade-settings-enabled.png") });

    // 越界值必须被界面夹住：配置可能被手改过，而 max_escalations=9
    // 在界面上看不出任何异常，却意味着最多 10 次真实上游调用。
    await cascadeStrip.getByLabel("最多升级次数", { exact: true }).fill("9");
    await page.waitForFunction(
      () => window.__fixtureConfig?.cascade?.max_escalations === 3, null, { timeout: 5000 },
    );
    assert.equal(
      await cascadeStrip.getByLabel("最多升级次数", { exact: true }).inputValue(), "3",
      "输入框本身也要显示夹取后的值",
    );

    // 切回去：后面的断言不该被这一次策略切换污染。
    await strategySelect.selectOption("balanced");
    await page.waitForFunction(
      () => window.__fixtureConfig?.routing_strategy === "balanced", null, { timeout: 5000 },
    );

    /* ------------------------------------------------------------------ */
    /* A5 账号型上游徽标                                                    */
    /* ------------------------------------------------------------------ */
    // 夹具里两家配了 runtime_id：一张指向存在的运行时、一张指向不存在的。
    //
    // 截图前先收起「更多」菜单：它展开时会**盖住徽标文字**，而断言读的是
    // innerText —— 那种情况下断言全绿、图上看不见，视觉验证就白做了。
    //
    // 这里**正面钉住两种关闭手势**：Escape 与点空白。此前两者都是坏的
    // （受控的 `<details open>` 谁都不关），测试只能循环点 summary 绕过 ——
    // 那等于把缺陷当成了测试的前提。先自己开一个，不依赖前面测试的残留状态。
    const openMenus = () => page.locator(".provider-more[open]").count();
    await page.locator(".provider-more > summary").first().click();
    await page.waitForFunction(
      () => document.querySelectorAll(".provider-more[open]").length === 1, null, { timeout: 3000 },
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelectorAll(".provider-more[open]").length === 0, null, { timeout: 3000 },
    );
    await page.screenshot({ path: path.join(output, "provider-menu-escape-closed.png"), fullPage: true });
    await page.locator(".provider-more > summary").first().click();
    await page.waitForFunction(
      () => document.querySelectorAll(".provider-more[open]").length === 1, null, { timeout: 3000 },
    );
    await page.locator("body").click({ position: { x: 5, y: 5 } });
    await page.waitForFunction(
      () => document.querySelectorAll(".provider-more[open]").length === 0, null, { timeout: 3000 },
    );
    await page.screenshot({ path: path.join(output, "provider-menu-outside-closed.png"), fullPage: true });
    assert.equal(await openMenus(), 0, "截图前菜单必须已收起");
    const runtimeBadges = page.locator(".provider-card .provider-runtime");
    assert.equal(
      await runtimeBadges.count(), 2,
      `夹具里有两家配了运行时（一条正常、一条指向不存在的），实际 ${await runtimeBadges.count()}`,
    );
    const runtimeCard = page.locator(".provider-card").filter({ hasText: "Anthropic" }).first();
    await runtimeCard.scrollIntoViewIfNeeded();
    const runtimeCardText = await runtimeCard.innerText();
    assert(runtimeCardText.includes("账号型上游"), `徽标要说明这是账号型上游：${runtimeCardText}`);
    // 只显示 id 等于没显示：用户配的是 label，界面上却是 codex-work。
    assert(runtimeCardText.includes("Codex（工作）"), `runtime_id 必须翻成人话：${runtimeCardText}`);
    assert(
      runtimeCardText.includes("不走上面的地址"),
      `必须说清请求不走 base_url —— 否则那一行「API Key：已保存」看起来仍然在生效：${runtimeCardText}`,
    );

    // 指向不存在的运行时必须在**卡片上**就报出来。
    // 少了这条，用户要等到真发请求时才看到「未知账号运行时」，离操作已经很远。
    const ghostCard = page.locator(".provider-card").filter({ hasText: "备用服务" }).first();
    const ghostText = await ghostCard.innerText();
    assert(ghostText.includes("找不到这个运行时"), `指向不存在的运行时必须当场说出来：${ghostText}`);

    // 反向：没配运行时的供应商**不该**出现这个徽标。
    const plainCard = page.locator(".provider-card").filter({ hasText: "本地 Ollama" }).first();
    assert(
      !(await plainCard.innerText()).includes("账号型上游"),
      "没配运行时的供应商不该出现这个徽标 —— 否则用户以为所有请求都走本机 CLI",
    );
    await runtimeCard.screenshot({ path: path.join(output, "provider-runtime-badge.png") });

    // Normal configuration actions must keep the runtime routing mode.
    await runtimeCard.getByRole("button", { name: "停用", exact: true }).click();
    await page.waitForFunction(() => window.__fixtureProviders.find(p => p.id === "anthropic")?.enabled === false);
    assert.equal(await runtimeCard.locator(".provider-runtime").count(), 1, "停用供应商不能清空账号运行时");
    await runtimeCard.getByRole("button", { name: "启用", exact: true }).click();
    await page.waitForFunction(() => window.__fixtureProviders.find(p => p.id === "anthropic")?.enabled === true);
    await runtimeCard.getByRole("button", { name: "配置", exact: true }).click();
    await page.locator(".provider-advanced > summary").click();
    await page.locator("#provider-note").fill("账号运行时配置回归");
    await page.getByRole("button", { name: "保存供应商", exact: true }).click();
    await page.locator(".provider-editor").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.__fixtureProviders.find(p => p.id === "anthropic")?.runtime_id), "codex-work");
    await runtimeCard.screenshot({ path: path.join(output, "provider-runtime-preserved.png") });

    /* A5 运行时管理：让另外三个 IPC 真的有消费者                        */
    const runtimesPanel = page.locator(".agent-runtimes");
    await runtimesPanel.scrollIntoViewIfNeeded();
    await runtimesPanel.locator("summary").click();
    await page.waitForTimeout(150);
    const panelText = await runtimesPanel.innerText();
    assert(panelText.includes("codex-work"), `夹具里的运行时必须列出来：${panelText}`);
    assert(panelText.includes("Codex（工作）"), `显示名要出来，只给 id 等于没给：${panelText}`);
    await runtimesPanel.screenshot({ path: path.join(output, "agent-runtimes.png") });

    // 新建：kind 下拉必须给出适配器表里的全部选项（只给 label 配不出 id）。
    const kindOptions = await runtimesPanel.getByLabel("运行时类型").locator("option").allInnerTexts();
    assert.equal(kindOptions.length, 6, `适配器下拉应有 6 项，实际 ${kindOptions.join("|")}`);
    assert(kindOptions.some(text => text.includes("codex")), `选项要同时给出 id 与人话：${kindOptions.join("|")}`);

    await runtimesPanel.getByLabel("运行时 id").fill("qoder-home");
    await runtimesPanel.getByLabel("运行时显示名").fill("Qoder（家里）");
    await runtimesPanel.getByLabel("运行时类型").selectOption("qoder");
    await runtimesPanel.getByRole("button", { name: "新建运行时" }).click();
    await page.waitForFunction(
      () => window.__fixtureAgentRuntimes?.some(r => r.id === "qoder-home"), null, { timeout: 5000 },
    );
    assert.equal(
      await page.evaluate(() => window.__fixtureAgentRuntimes.find(r => r.id === "qoder-home").kind), "qoder",
      "kind 必须来自下拉选择，不能是空串",
    );
    await page.waitForFunction(
      () => document.querySelector(".agent-runtimes")?.innerText.includes("qoder-home"), null, { timeout: 5000 },
    );

    // 删除被引用的那条：后端拒绝，界面必须把理由显示出来 ——
    // 静默失败会让用户以为删掉了，而 Provider 上还挂着一个指向空气的 runtime_id。
    await runtimesPanel.locator("li").filter({ hasText: "codex-work" }).getByRole("button", { name: "删除" }).click();
    await page.waitForFunction(
      () => document.querySelector(".providers-page")?.innerText.includes("还有 1 个供应商在用它"),
      null, { timeout: 5000 },
    );
    assert(
      await page.evaluate(() => window.__fixtureAgentRuntimes.some(r => r.id === "codex-work")),
      "被拒绝的删除不能真把它删掉",
    );

    // 删除没人用的那条：成功，且真的从清单里消失。
    await runtimesPanel.locator("li").filter({ hasText: "qoder-home" }).getByRole("button", { name: "删除" }).click();
    await page.waitForFunction(
      () => !window.__fixtureAgentRuntimes?.some(r => r.id === "qoder-home"), null, { timeout: 5000 },
    );

    // 工具栏按钮组必须单行排开，且完整落在视口内。
    // 2026-10-05 用户报：标题文字长时三个按钮折成两行，「添加供应商」被挤到
    // 第二行右侧留下空档。`.row` 是 flex-wrap: wrap，只靠它自己必然折行。
    const toolbarButtons = page.locator(".providers-toolbar .row > button");
    const btnCount = await toolbarButtons.count();
    assert.equal(btnCount, 4, `工具栏应有 4 个按钮，实际 ${btnCount}`);
    const tops = [];
    for (let i = 0; i < btnCount; i++) {
      tops.push((await toolbarButtons.nth(i).boundingBox()).y);
    }
    const firstTop = tops[0];
    for (const [i, y] of tops.entries()) {
      // 同一行意味着 y 相同；差 1px 容差避免亚像素抖动误报
      assert.ok(
        Math.abs(y - firstTop) < 1.5,
        `工具栏第 ${i + 1} 个按钮换行了：y=${y.toFixed(1)}，第 1 个 y=${firstTop.toFixed(1)}`,
      );
    }
    const lastBox = await toolbarButtons.nth(btnCount - 1).boundingBox();
    const vp = page.viewportSize();
    assert.ok(
      lastBox.x + lastBox.width <= vp.width,
      `「添加供应商」超出视口右边界：右缘 ${(lastBox.x + lastBox.width).toFixed(0)}px > ${vp.width}px`,
    );
    await page.getByRole("textbox", { name: "搜索供应商" }).fill("qwen-local");
    assert.equal(await page.locator(".provider-card").count(), 1);
    await page.getByRole("textbox", { name: "搜索供应商" }).fill("");
    await page.getByLabel("供应商状态筛选").selectOption("disabled");
    assert.equal(await page.locator(".provider-card").count(), 1);
    await page.getByLabel("供应商状态筛选").selectOption("all");
    await page.getByRole("button", { name: "＋ 添加供应商", exact: true }).click();
    await page.getByLabel("供应商名称", { exact: true }).fill("模型发现测试");
    await page.getByLabel("API 地址", { exact: true }).fill("https://example.test/v1/chat/completions");
    await page.getByLabel("API Key", { exact: true }).fill("fixture-only");
    await page.getByRole("button", { name: "获取支持模型", exact: true }).click();
    await page.locator(".catalog-item").first().waitFor();
    assert.equal(await page.getByLabel("API 地址", { exact: true }).inputValue(), "https://example.test/v1");
    await page.getByLabel("筛选模型能力").selectOption("free");
    assert.equal(await page.locator(".catalog-item").count(), 2);
    // 目录的模态能力以标签呈现，并可据此筛选。
    await page.getByLabel("筛选模型能力").selectOption("video");
    assert.equal(await page.locator(".catalog-item").count(), 1);
    assert((await page.locator(".catalog-item").first().innerText()).includes("视频"));
    await page.getByLabel("筛选模型能力").selectOption("all");
    await page.locator(".catalog-item").filter({ hasText: "Sample Chat" }).getByRole("checkbox").check();
    await page.locator(".catalog-item").filter({ hasText: "Unknown Chat" }).getByRole("checkbox").check();
    await page.getByRole("button", { name: "添加所选模型" }).click();
    const configured = page.locator(".configured-model");
    assert.equal(await configured.count(), 2);
    assert.equal(await configured.nth(0).getByLabel("上下文长度（tokens）").inputValue(), "131072");
    assert.equal(await configured.nth(1).getByLabel("上下文长度（tokens）").inputValue(), "32768");
    // 目录价格随模型带入，未提供的模型保持「未配置价格」。
    assert.equal(await configured.nth(0).getByLabel("输入价格").inputValue(), "1.5");
    assert.equal(await configured.nth(0).getByLabel("输出价格").inputValue(), "6");
    assert.equal(await configured.nth(0).getByLabel("缓存命中价").inputValue(), "0.15");
    assert.equal(await configured.nth(0).getByLabel("缓存创建价").inputValue(), "1.8");
    assert.equal(await configured.nth(1).getByLabel("输入价格").inputValue(), "");
    assert((await configured.nth(1).locator(".price-state").innerText()).includes("未配置价格"));
    // 只填一半价格必须被拒绝，且指明具体模型。
    await configured.nth(1).getByLabel("输入价格").fill("0.8");
    await page.getByRole("button", { name: "保存供应商", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "必须同时填写" }).waitFor();
    await configured.nth(1).getByLabel("输入价格").fill("");
    // 参数覆盖：受保护字段被拒绝，合法配置可保存。
    await configured.nth(0).locator(".overrides-block > summary").click();
    await configured.nth(0).getByLabel("温度覆盖").fill("0.25");
    await configured.nth(0).getByLabel("max_tokens 覆盖").fill("512");
    await configured.nth(0).getByLabel("额外请求体（JSON 对象）").fill('{"messages":[]}');
    await page.getByRole("button", { name: "保存供应商", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "受保护字段" }).waitFor();
    await configured.nth(0).getByLabel("额外请求体（JSON 对象）").fill('{"top_k": 12}');
    await configured.nth(0).getByRole("button", { name: "＋ 添加请求头" }).click();
    await configured.nth(0).getByLabel("请求头名称 1").fill("X-Tenant");
    await configured.nth(0).getByLabel("请求头值 1").fill("tenant-42");
    // 峰谷价：起止时间往返（16:30 → 00:30 = 跨午夜），倍率按百分比填。
    await configured.nth(0).locator(".price-rules > summary").click();
    await configured.nth(0).getByRole("button", { name: "＋ 添加时段" }).click();
    await configured.nth(0).getByLabel("时段名称 1").fill("谷时");
    await configured.nth(0).getByLabel("时段开始 1").fill("16:30");
    await configured.nth(0).getByLabel("时段结束 1").fill("00:30");
    await configured.nth(0).getByLabel("输入折扣 1").fill("50");
    await configured.nth(0).getByLabel("输出折扣 1").fill("25");
    // 非法时间必须被拒绝并指明模型与时段。
    await configured.nth(0).getByLabel("时段开始 1").fill("25:99");
    await page.getByRole("button", { name: "保存供应商", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "HH:MM" }).waitFor();
    await configured.nth(0).getByLabel("时段开始 1").fill("16:30");
    await configured.nth(0).getByLabel("上下文长度（tokens）").fill("65536");
    await page.getByRole("button", { name: "重新获取模型" }).click();
    await page.getByRole("status").filter({ hasText: "获取到" }).waitFor();
    assert.equal(await configured.nth(0).getByLabel("上下文长度（tokens）").inputValue(), "65536");
    assert(await page.locator(".catalog-item").filter({ hasText: "Sample Chat" }).getByRole("checkbox").isDisabled());
    await page.screenshot({ path: path.join(output, "model-discovery-desktop.png"), fullPage: true });
    await page.getByRole("button", { name: "保存供应商", exact: true }).click();
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    const saved = await page.evaluate(() => window.__fixtureSaved.at(-1));
    assert.equal(saved.models.length, 2);
    assert.equal(saved.models[0].context_window, 65536);
    assert.equal(saved.models[1].supports_tools, false);
    assert(!("source" in saved.models[0]));
    // 价格与参数覆盖必须整体提交，且未配置的模型保持 null 而不是 0。
    assert.equal(saved.models[0].price.prompt, 1.5);
    assert.equal(saved.models[0].price.completion, 6);
    assert.equal(saved.models[0].price.cache_read, 0.15);
    assert.equal(saved.models[0].price.cache_creation, 1.8);
    assert.equal(saved.models[0].price.currency, "usd");
    // 目录提供的输入长度分档必须随模型保留，长上下文估算才不会被低估。
    assert.deepEqual(saved.models[0].price.tiers, [{ min_prompt_tokens: 272000, prompt: 3, completion: 12, cache_read: 0.3, cache_creation: 3.6 }]);
    assert.equal(saved.models[1].price, null);
    assert.equal(saved.models[0].overrides.temperature, 0.25);
    assert.equal(saved.models[0].overrides.max_tokens, 512);
    assert.deepEqual(saved.models[0].overrides.extra_body, { top_k: 12 });
    assert.deepEqual(saved.models[0].overrides.extra_headers, [{ name: "X-Tenant", value: "tenant-42" }]);
    assert.equal(saved.models[1].overrides, null);
    // 峰谷价必须整体提交：跨午夜时间转成分钟数，百分比转成倍率。
    assert.equal(saved.models[0].price.rules.length, 1);
    assert.deepEqual(saved.models[0].price.rules[0], {
      label: "谷时", start_minute: 990, end_minute: 30, prompt_multiplier: 0.5, completion_multiplier: 0.25,
    });
    // 目录带出的模态能力随模型保存。
    assert.equal(saved.models[0].supports_video, true);
    assert.equal(saved.models[1].supports_tools, false);
    await page.getByRole("button", { name: "＋ 添加供应商", exact: true }).click();
    await page.getByLabel("API 地址", { exact: true }).fill("https://broken.test/v1");
    await page.getByRole("button", { name: "获取支持模型", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "401" }).waitFor();
    await page.locator(".selected-heading button").click();
    assert.equal(await page.locator(".configured-model").count(), 1);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    for (const viewport of [{ width: 900, height: 650 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `page overflow at ${viewport.width}`);
      // 工具栏按钮**不得折行**：2026-10-05 用户报障时三个按钮折成两行，
      // 「添加供应商」被挤到第二行左侧留下大片空档。
      //
      // 判据要量「按钮组容器宽度」而不是只量折不折 —— 折不折取决于容器有没有
      // 被左侧标题挤窄，而 flex 子项默认 min-width: auto 不会被压缩。
      // 扫描净宽区间（左侧导航 420px，工具栏净宽 = 视口 − 420）。
      const sidebarW = 420;
for (const net of [1080, 1000, 900, 820, 780, 700, 660, 620, 580, 520, 460, 420, 400]) {
        await page.setViewportSize({ width: net + sidebarW, height: 800 });
        await page.waitForTimeout(120);
        const m = await page.evaluate(() => {
          const bar = document.querySelector(".providers-toolbar");
          const row = bar && bar.querySelector(".row");
          const btns = [...document.querySelectorAll(".providers-toolbar .row > button")];
          return {
            rowW: row ? Math.round(row.getBoundingClientRect().width) : -1,
            rows: new Set(btns.map(n => Math.round(n.getBoundingClientRect().y))).size,
          };
        });
        assert.equal(m.rows, 1, `工具栏按钮在净宽 ${net}px（视口 ${net + sidebarW}）下折成 ${m.rows} 行`);
        assert.ok(m.rowW >= 290, `净宽 ${net}px 下按钮组被压到 ${m.rowW}px（应 >= 290）`);
      }
      await page.setViewportSize(viewport);
      await page.waitForTimeout(150);
      const probe1 = await page.locator(".providers-toolbar .row > button").evaluateAll(ns => ns.map(n => { const r = n.getBoundingClientRect(); return { y: Math.round(r.y), right: Math.round(r.right) }; }));
      console.log(`  [toolbar] 视口${viewport.width}px -> ${probe1.length} 个按钮, ${new Set(probe1.map(p => p.y)).size} 行, 最右 ${Math.max(...probe1.map(p => p.right))}`);
      await page.setViewportSize(viewport);
      await page.waitForTimeout(150);
      const probe2 = await page.locator(".providers-toolbar .row > button").evaluateAll(ns => ns.map(n => { const r = n.getBoundingClientRect(); return { y: Math.round(r.y), right: Math.round(r.right) }; }));
      console.log(`  [toolbar] ${viewport.width}px -> ${probe2.length} 个按钮, ${new Set(probe2.map(p => p.y)).size} 行, 最右 ${Math.max(...probe2.map(p => p.right))}`);
      // 工具栏按钮在 **900px**（用户报障时的宽度）不得折行。
      // 390px 是纵向布局，媒体查询已放开 wrap，三个按钮本就该分两行，
      // 所以只断言「都在视口内」。
      const barButtons = page.locator(".providers-toolbar .row > button");
      const barCount = await barButtons.count();
      assert.equal(barCount, 4, `工具栏应有 4 个按钮（刷新列表/刷新定价/扫描失效模型/添加供应商），实际 ${barCount} @${viewport.width}`);
      const ys = [];
      const boxes = [];
      for (let i = 0; i < barCount; i++) {
        const b = await barButtons.nth(i).boundingBox();
        ys.push(b.y); boxes.push(b);
      }
      if (viewport.width > 700) {
        for (const [i, y] of ys.entries()) {
          assert.ok(Math.abs(y - ys[0]) < 1.5, `按钮 ${i + 1} 在 ${viewport.width}px 下换行了：y=${y.toFixed(1)} vs ${ys[0].toFixed(1)}`);
        }
      }
      const lastBox = boxes[barCount - 1];
      assert.ok(lastBox.x + lastBox.width <= viewport.width + 1, `「添加供应商」超出视口 @${viewport.width}：右缘 ${(lastBox.x + lastBox.width).toFixed(0)}`);
      await page.screenshot({ path: path.join(output, `providers-${viewport.width}.png`), fullPage: true });
      await page.getByRole("button", { name: "＋ 添加供应商", exact: true }).click();
      assert(await page.evaluate(() => document.querySelector('.provider-editor').scrollWidth <= document.querySelector('.provider-editor').clientWidth), `dialog overflow at ${viewport.width}`);
      await page.screenshot({ path: path.join(output, `model-editor-${viewport.width}.png`), fullPage: true });
      await page.keyboard.press("Escape");
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    // 刷新定价：说明更新/跳过/未匹配的数量，且手工定价不被覆盖。
    await page.getByRole("button", { name: "刷新定价", exact: true }).click();
    const pricingMsg = page.getByRole("alert").filter({ hasText: "定价源返回" });
    await pricingMsg.waitFor();
    const pricingText = await pricingMsg.innerText();
    assert(pricingText.includes("更新 1 个"), pricingText);
    assert(pricingText.includes("跳过 1 个手工定价"), pricingText);
    assert(pricingText.includes("未在定价源中找到"), pricingText);
    // 手工定价的模型仍显示手工标记，说明未被刷新覆盖。
    assert((await page.locator(".provider-card").filter({ hasText: "多模态服务" }).innerText()).includes("vision-model"));
    await page.screenshot({ path: path.join(output, "pricing-refresh-desktop.png"), fullPage: true });

    /* ------------------------------------------------------------------ */
    /* D2 能力冲突（多来源账本）                                            */
    /* ------------------------------------------------------------------ */
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "能力与取舍", exact: true }).click();
    await page.locator(".capability-summary").waitFor({ timeout: 5000 });
    const factsTable = page.getByTestId("capability-facts");
    await factsTable.waitFor();
    const factsSearch = factsTable.getByLabel("搜索模型事实", { exact: true });
    await factsSearch.fill("vision-model");
    assert.equal(await factsTable.locator("tbody tr").count(), 1, "事实表须按模型筛选");
    assert((await factsTable.innerText()).includes("每 100 万"), "配置价格不依赖质量账本");
    const legacyFactsText = await factsTable.innerText();
    assert(legacyFactsText.includes("未确认支持：") && legacyFactsText.includes("旧布尔 false 未区分缺失和否定来源") && legacyFactsText.includes("不等于已实测不支持"), "旧布尔值不得伪称官方明确不支持");
    await factsSearch.fill("");
    const capSummary = await page.locator(".capability-summary").innerText();
    assert(/2 个模型的账本含条目或异常/.test(capSummary), `汇总要给出模型总数：${capSummary}`);
    assert(/1 个存在冲突/.test(capSummary), `汇总要给出冲突数：${capSummary}`);
    assert(/1 个至少一维有多个来源标签且数值未冲突/.test(capSummary), `汇总要区分多标签未冲突：${capSummary}`);

    const conflictCards = page.locator(".capability-card");
    assert.equal(await conflictCards.count(), 1, "夹具里只有一个真冲突（coding 0.9 vs 0.4）");
    const conflictText = await conflictCards.first().innerText();
    assert(conflictText.includes("openrouter/openrouter/free"), conflictText);
    assert(conflictText.includes("有冲突"), `必须标出「有冲突」：${conflictText}`);
    // 卡片要求的正是这一条：**把各来源的值都列出来**。
    // 只给胜出者的话，用户看到「我填的没生效」时没有任何线索。
    assert(
      conflictText.includes("0.90") && conflictText.includes("0.40"),
      `各来源的值都要列出来：${conflictText}`,
    );
    assert(
      conflictText.includes("手工") && conflictText.includes("社区"),
      `来源徽标都要有：${conflictText}`,
    );
    assert(conflictText.includes("生效"), `必须标出哪个来源生效：${conflictText}`);
    // 反向断言：两个来源给出**同一个值**不是冲突。
    // 少了这一条，把「多个标签数值未冲突」也标成冲突的实现照样全绿。
    assert(!conflictText.includes("claude-sonnet"), "一致的模型不该出现在冲突卡里");
    const agreeing = page.locator(".capability-agreeing");
    assert.equal(await agreeing.count(), 1, "一致的模型要收进折叠区，而不是消失");
    // 必须**展开**再读：折叠的 `<details>` 里 `innerText` 拿不到内容
    // （它只返回渲染出来的文本），断言会以「没列出」的形式假红。
    await agreeing.locator("summary").click();
    await page.waitForTimeout(150);
    assert((await agreeing.innerText()).includes("claude-sonnet"), "展开后要列出它");
    await page.screenshot({ path: path.join(output, "capability-conflicts.png"), fullPage: true });

    /* ------------------------------------------------------------------ */
    /* D5 Pareto 前沿                                                      */
    /* ------------------------------------------------------------------ */
    const paretoTable = page.locator(".pareto-table");
    await paretoTable.waitFor({ timeout: 5000 });
    const paretoText = await paretoTable.innerText();
    // 三个原始值都要摊开：只给前沿成员的话，用户不知道它们凭什么上榜。
    assert(paretoText.includes("0.80"), `质量原值要显示：${paretoText}`);
    assert(paretoText.includes("120.0 tok/s"), `速度原值要显示：${paretoText}`);
    assert(paretoText.includes("1.5 usd"), `价格原值要显示：${paretoText}`);
    // 被支配的必须写明**被谁**支配 —— 只画前沿会让用户以为没上榜的是数据缺失。
    assert(
      paretoText.includes("被 Anthropic · claude-sonnet 支配"),
      `被支配的候选要写明被谁支配：${paretoText}`,
    );
    assert.equal(await paretoTable.locator("tr.dominated").count(), 1, "夹具里只有一个被支配的候选");
    assert.equal(await paretoTable.locator("tr.on-front").count(), 3, "前沿上应有 3 个");
    // 诚实性：三维全缺的候选必须显示「数据不足」，而不是 0.00 或空白。
    const blankRow = paretoTable.locator("tr").filter({ hasText: "qwen-local" });
    const blankText = await blankRow.innerText();
    assert(
      (blankText.match(/数据不足/g) ?? []).length >= 2,
      `缺数据的维度必须显示「数据不足」：${blankText}`,
    );
    assert(!blankText.includes("0.00"), `数据不足不等于 0 分：${blankText}`);
    assert.equal(
      await blankRow.evaluate((el) => el.classList.contains("on-front")), true,
      "数据不足的候选不能被判成被支配 —— 缺数据既不是更好也不是更差",
    );
    await page.screenshot({ path: path.join(output, "capability-pareto.png"), fullPage: true });

    /* ------------------------------------------------------------------ */
    /* D5 打分分解                                                         */
    /* ------------------------------------------------------------------ */
    const explainSection = page.locator(".explain-section");
    await explainSection.waitFor({ timeout: 5000 });
    const candidates = explainSection.locator(".explain-candidate");
    assert.equal(await candidates.count(), 2, "夹具给了两个候选");
    // 第一条默认展开：用户进来第一眼就该看到明细，而不是一个折叠标题。
    const firstTable = candidates.first().locator(".explain-table");
    await firstTable.waitFor({ timeout: 5000 });
    const firstText = await firstTable.innerText();
    // 七个维度都要摊开（卡片要求「每个候选摊开显示各维原始值与加权后贡献」）。
    for (const label of ["健康", "剩余额度", "能力", "延迟", "任务匹配", "成本", "效率"]) {
      assert(firstText.includes(label), `维度「${label}」必须出现：${firstText}`);
    }
    assert(firstText.includes("0.600"), `能力原始值要显示：${firstText}`);
    assert(firstText.includes("0.35"), `权重要显示：${firstText}`);
    // 无样本与关闭的评分项分别解释，原说明继续来自后端。
    assert(firstText.includes("缺少本项样本"), `缺样本的维度要说明：${firstText}`);
    assert(firstText.includes("未参与评分"), `关闭的评分项须区分：${firstText}`);
    assert(firstText.includes("权重为 0，没有参与"), `权重为 0 的原因要写清：${firstText}`);
    assert(firstText.includes("不是 0 分"), `缺数据不等于 0 分：${firstText}`);
    // 不参与的候选必须标出来 —— 它的分数没有参与排序。
    const secondText = await candidates.nth(1).innerText();
    assert(secondText.includes("不参与"), `不参与的候选要标出来：${secondText}`);
    assert(secondText.includes("额度已耗尽"), `不参与的原因要显示：${secondText}`);
    // 上游名与别名不同时要提示 —— 上游报「模型不存在」时差的就是这个名字。
    assert(
      (await candidates.first().innerText()).includes("vendor/chat:free"),
      "实际发往上游的模型名要显示",
    );
    await page.screenshot({ path: path.join(output, "capability-explain.png"), fullPage: true });

    /* ------------------------------------------------------------------ */
    /* 本地模型与智能模式                                                  */
    /* ------------------------------------------------------------------ */
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "本地模型与智能", exact: true }).click();
    // 端点表：不可达的那行必须带原因，只显示「不可达」等于让用户自己去猜。
    // `tr:has-text()` 会连表头一起匹配到，用「整行文本完全等于」收紧。
    const runtimeRow = (url) => page.locator("tr").filter({
      has: page.locator(`td.mono:text-is("${url}")`),
    });
    const deadRow = runtimeRow("http://127.0.0.1:1");
    await deadRow.first().waitFor();
    assert((await deadRow.first().innerText()).includes("连接被拒绝"), `不可达端点必须显示具体原因：${await deadRow.first().innerText()}`);
    // 模型表：同族的两个模型只有 vision 不同，能力列必须按上游元数据区分。
    const q4 = page.locator("tr").filter({ has: page.locator(`td:text-is("qwen3.8:27b-q4_K_M")`) }).first();
    const q3 = page.locator("tr").filter({ has: page.locator(`td:text-is("batiai/qwen3.8-27b:q3")`) }).first();
    await q4.waitFor();
    await q3.waitFor();
    const q4Text = await q4.innerText();
    const q3Text = await q3.innerText();
    assert(q4Text.includes("视觉"), `有 vision 的模型必须标出来：${q4Text}`);
    assert(!q3Text.includes("视觉"), `上游说没有 vision 就不许显示有：${q3Text}`);
    assert(q4Text.includes("思考") && q4Text.includes("16.54 GB"), `磁盘占用与思考能力都要可见：${q4Text}`);
    await page.screenshot({ path: path.join(output, "local-models-desktop.png"), fullPage: true });

    // 智能模式页。tab 按钮同时带标签和提示文字，用 getByRole(name) 会被两个文本一起匹配。
    await page.locator(".local-tab").filter({ hasText: "智能模式" }).click();
    await page.getByText("Jev 决策端点", { exact: false }).first().waitFor();
    // 「置信度 ≠ 正确性」这条实测结论必须写在界面上，否则用户只会去调阈值。
    const smartCard = page.locator(".card").filter({ hasText: "智能模式" }).first();
    const smartText = await smartCard.innerText();
    assert(smartText.includes("置信度高不等于判得对"), `实测结论必须写进界面：${smartText}`);

    // 提示词预优化：先验关闭态——开关关着时其余输入框必须是禁用的。
    const refineCard = page.locator(".card").filter({ hasText: "提示词预优化" });
    await refineCard.waitFor();
    // 必须在界面上说明「Jev 产不出文本」，否则用户会以为开了就有改写。
    assert((await refineCard.innerText()).includes("产不出文本"), "必须说明 Jev 只判要不要改，不产文本");
    assert.equal(await refineCard.getByRole("checkbox").isChecked(), false, "预优化默认必须关闭");
    assert.equal(await refineCard.getByLabel("硬超时（毫秒）", { exact: true }).isDisabled(), true, "开关关着时其余字段应禁用");

    // 打开开关 → 字段解禁 → 改值 → 保存 → 配置里真的变了（往返）。
    //
    // 用 click + 轮询而不是 check()：`check()` 点击后**立刻**读 checked，
    // 而保存是异步的（onChange → patch → IPC → setCfg），
    // 那一刻读到的还是旧值，于是 check 判定「状态没变」并重试，
    // 重试的第二次点击又把它点回去了。这是竞态，不是应用缺陷。
    const refineCheckbox = refineCard.getByRole("checkbox");
    await refineCheckbox.click();
    await page.waitForFunction(
      () => window.__fixtureConfig?.smart_routing?.prompt_refine?.enabled === true,
      null, { timeout: 5000 },
    );
    await page.waitForTimeout(200);
    assert.equal(await refineCheckbox.isChecked(), true, "开关打开后受控状态必须跟着变");
    assert.equal(await refineCard.getByLabel("硬超时（毫秒）", { exact: true }).isDisabled(), false, "开关打开后字段必须解禁");

    await refineCard.getByLabel("硬超时（毫秒）", { exact: true }).fill("3500");
    await refineCard.getByLabel("含糊阈值（clarity 低于则改写）", { exact: true }).fill("0.6");
    await page.waitForFunction(
      () => window.__fixtureConfig?.smart_routing?.prompt_refine?.timeout_ms === 3500,
      null, { timeout: 5000 },
    );
    assert.equal(await page.evaluate(() => window.__fixtureConfig.smart_routing.prompt_refine.clarity_noul), 0.6);
    // 改别的字段时不得把预优化其它字段抹掉（spread 写错就是这种症状）。
    assert.equal(await page.evaluate(() => window.__fixtureConfig.smart_routing.prompt_refine.min_chars), 24, "改预优化时其它字段必须保持");
    // 回到配置再读一次，确认是持久化的结果而不是组件内的临时状态。
    assert.equal(await page.evaluate(() => window.__fixtureConfig.smart_routing.jev.model), "rl-agent", "改预优化不得影响同一对象里的其它配置段");
    await page.screenshot({ path: path.join(output, "prompt-refine-desktop.png"), fullPage: true });

    // 试跑分类器：必须显示 needs_refine（这是预优化的触发条件，界面上看不见就没法调）。
    await page.getByRole("button", { name: /查看 Jev 原始判定|试跑/ }).first().click();
    await page.getByText("值得改写", { exact: false }).first().waitFor();
    const probeCard = page.locator(".card").filter({ hasText: "值得改写" }).last();
    const probeText = await probeCard.innerText();
    // 判定来源必须写出来，否则用户分不清「启发式兜底」和「Jev 判的」。
    assert(/硬规则|Jev 决策|启发式/.test(probeText), `判定来源必须可见：${probeText}`);
    await page.screenshot({ path: path.join(output, "smart-probe-desktop.png"), fullPage: true });

    // 校准面板：必须真的跑一次，并把「净收益为负」如实显示。
    const calibCard = page.locator(".card").filter({ hasText: "校准：这个决策模型到底值不值得用" });
    await calibCard.waitFor();
    const calibIntro = await calibCard.innerText();
    assert(calibIntro.includes("只跑样本"), "必须说明校准不改配置：缺这句用户会以为命令擅自调了阈值");
    assert(calibIntro.includes("已知错判样本"), "必须说明默认样本里刻意留了错判那条");
    await calibCard.getByRole("button", { name: "用实测样本校准", exact: true }).click();
    await calibCard.locator(".calib-verdict").waitFor();
    const verdict = await calibCard.locator(".calib-verdict").innerText();
    assert(verdict.includes("净收益"), `结论必须给出净收益：${verdict}`);
    // 净收益为负要显示成错误态，不能是中性色——那是"别用它"的信号。
    const verdictClass = await calibCard.locator(".calib-verdict").getAttribute("class");
    assert(verdictClass.includes("err"), `净收益为负必须标成错误态：${verdictClass}`);
    // 混淆矩阵：3×3 里只该点亮实际出现的格子。
    const hit1 = await calibCard.locator(".calib-matrix td.hit").count();
    const miss = await calibCard.locator(".calib-matrix td.miss").count();
    assert.equal(hit1, 2, "矩阵里判对的格子数");
    assert.equal(miss, 1, "矩阵里判错的格子数");
    assert((await calibCard.locator(".calib-numbers").innerText()).includes("-1"), "净收益数字要可见");
    // 最危险的那条错判必须点名——它是"调阈值解决不了"的证据。
    const calibText = await calibCard.innerText();
    assert(calibText.includes("0.747"), `最高错判置信度要可见：${calibText.slice(0, 400)}`);
    assert(calibText.includes("高置信度不等于判得对"), "必须点明核心结论");
    await page.screenshot({ path: path.join(output, "calibration-desktop.png"), fullPage: true });

    // 自动拉起：默认关闭时其余字段必须禁用，且界面上要写明不可逆。
    const autoStartCard = page.locator(".card").filter({ hasText: "端点不可达时自动拉起" });
    await autoStartCard.waitFor();
    assert((await autoStartCard.innerText()).includes("不可逆"), "必须写明启动外部进程不可逆");
    assert.equal(await autoStartCard.getByRole("checkbox").isChecked(), false, "自动拉起默认必须关闭");
    // 关闭时整块路径输入**不渲染**（而不是 disabled）：
    // 渲染出来会让用户以为填了就生效。
    assert.equal(await autoStartCard.getByLabel("edgejev.exe 路径", { exact: true }).count(), 0, "开关关着时不该出现路径输入框");
    await autoStartCard.getByRole("checkbox").check();
    await page.waitForTimeout(200);
    const exePathBox = autoStartCard.getByLabel("edgejev.exe 路径", { exact: true });
    assert.equal(await exePathBox.count(), 1, "开关打开后路径输入框必须出现");
    assert.equal(await exePathBox.isDisabled(), false, "开关打开后路径字段可填");
    // 开关状态必须真的落到配置，而不是组件内临时状态。
    await page.waitForFunction(() => window.__fixtureConfig?.smart_routing?.jev?.auto_start?.enabled === true, null, { timeout: 5000 });
    assert.equal(await page.evaluate(() => window.__fixtureConfig.smart_routing.jev.base_url), "http://127.0.0.1:8009/v1/systemone", "开自动拉起不得改掉端点地址");
    assert.equal(await page.evaluate(() => window.__fixtureConfig.smart_routing.jev.auto_start.port), 8009, "端口默认值必须保留");
    // 明细必须能展开看逐条，否则用户无法自己核对。
    await calibCard.locator("details > summary").click();
    const detail = await calibCard.locator("details").innerText();
    assert(detail.includes("Jev 弃权"), "弃权条目要写明原因：${detail}");
    assert(detail.includes("置信度不足"), "弃权原因要具体：${detail}");

    // 联网搜索：Key 必须只显示掩码，完整值绝不能出现在界面上。
    await page.locator(".local-tab").filter({ hasText: "联网搜索" }).click();
    // 掩码只出现在 password 输入框的 placeholder 上，不在文本里——
    // 所以断言必须读属性，读 textContent 会永远为假。
    const keyBox = page.locator(".workspace-content input[type=password]").first();
    await keyBox.waitFor({ timeout: 5000 });
    const masked = await keyBox.getAttribute("placeholder");
    assert(masked === "tvly-****-abc", `Key 必须只以掩码出现：${masked}`);
    assert(!(await page.locator(".workspace-content").innerText()).includes("tvyl-abcdef123456"), "完整 Key 绝不能出现在界面上");

    // 「测试后端」是卡片标题（<h3>），触发按钮叫「搜索一次」。
    // 真跑一次搜索：结果必须逐条列出标题与链接，命中条数也要回显，
    // 否则用户无从判断后端是不是真的活着。

    // 真跑一次搜索：结果必须逐条列出标题与链接。
    await page.getByRole("textbox").last().fill("edgeJev 本机部署");
    await page.getByRole("button", { name: "搜索一次", exact: true }).click();
    await page.getByText("命中 2 条", { exact: false }).first().waitFor();
    const resultText = await page.locator(".local-result").first().innerText();
    assert(resultText.includes("edgeJev 部署说明"), `结果标题必须可见：${resultText}`);
    assert(resultText.includes("https://example.test/jev"), `结果链接必须可见：${resultText}`);
    await page.screenshot({ path: path.join(output, "web-search-desktop.png"), fullPage: true });

    // 后端下拉必须包含全部五个，且**值必须与后端 serde 名逐字一致**。
    // 写错值（bingcn / searxng）的后果不是「选不中」，而是保存后整个应用起不来。
    const backendOptions = await page.locator(".workspace-content select option").evaluateAll((els) =>
      els.map((e) => ({ value: e.getAttribute("value"), label: e.textContent ?? "" })),
    );
    const backendValues = backendOptions.map((o) => o.value);
    for (const expected of ["bing_cn", "duck_duck_go", "tavily", "brave", "sear_xng"]) {
      assert(backendValues.includes(expected), `后端下拉缺少 ${expected}，实际：${backendValues.join(",")}`);
    }
    assert(
      !backendValues.includes("bingcn") && !backendValues.includes("searxng"),
      `下拉里混进了错误拼法（会让应用起不来）：${backendValues.join(",")}`,
    );
    const bingLabel = backendOptions.find((o) => o.value === "bing_cn")?.label ?? "";
    assert(bingLabel.includes("必应"), `必应应有中文标签，实际：${bingLabel}`);
    await page.screenshot({ path: path.join(output, "search-backends.png"), fullPage: true });

    // DOM 属性断言过了**不等于人能看见** —— 下拉默认收起，截图里根本看不到选项。
    // 所以真选中一次再截，让必应中国出现在交付证据里而不只活在断言里。
    //
    // `selectOption` 之后**必须等保存落库**再读控件值：onChange → save() → IPC →
    // setCfg 是异步的，中间那一瞬组件重渲染，读到的仍是旧值。直接
    // `inputValue()` 会读到 `tavily` 而失败（实测踩过）。
    // 页面上有**多个** select（端点选择器在后端下拉之前），
    // 用 `.first()` 会选到端点选择器 —— 实测踩过：保存成功了但断言读的是另一个控件。
    // 必须按「含 bing_cn 选项」这个语义定位。
    const backendSelect = page.locator(".workspace-content select").filter({ has: page.locator("option[value=bing_cn]") });
    assert.equal(await backendSelect.count(), 1, "必须唯一定位到后端下拉");
    await backendSelect.selectOption("bing_cn");
    await page.waitForFunction(
      () => window.__fixtureConfig?.search?.backend === "bing_cn",
      null,
      { timeout: 5000 },
    );
    await backendSelect.waitFor({ state: "visible" });
    const calls = await page.evaluate(() => window.__fixtureDiag || []);
    assert.deepEqual(calls.slice(-1), ["bing_cn"], `后端切换必须真的发出 IPC：实际调用=${JSON.stringify(calls)}`);
    // 断言的是**控件当前值**而不是「保存调用发生过」：
    // 后端已经成功收到 bing_cn 但控件还显示 tavily，就是保存结果没回填到界面。
    assert.equal(
      await backendSelect.inputValue(),
      "bing_cn",
      `保存完成后控件值必须是 bing_cn，实际=${await backendSelect.inputValue()}`,
    );
    const bingHint = await page.locator(".workspace-content").innerText();
    assert(
      !bingHint.includes("必应中国") || bingHint.includes("免 Key"),
      `选中必应中国后不应出现需要 Key 的措辞：${bingHint.slice(0, 300)}`,
    );
    await page.screenshot({ path: path.join(output, "search-backend-bing-cn.png"), fullPage: true });

    // ── SearXNG 实例地址输入框（用户 2026-10-05 报告：选了 SearXNG 但没法填地址）──
    // 根因：后端 search::validate() 规定「选了 SearXNG 而 searxng_url 为空 → 整条保存拒绝」，
    // 而输入框的显隐条件是 `settings.backend === "sear_xng"`（**已保存**的值）。
    // 于是：选中的保存必然失败 → settings.backend 不变 → 输入框永不出现 → 用户被锁死。
    //
    // 所以断言必须打在「保存**之前**输入框就出现」上 ——
    // 等保存成功再断言，等于把 bug 本身当成了通过条件。
    await backendSelect.selectOption("sear_xng");
    const searxInput = page.getByPlaceholder("http://127.0.0.1:8888");
    await searxInput.waitFor({ timeout: 5000 });
    assert.equal(await searxInput.count(), 1, "刚选中 SearXNG（尚未保存）就必须出现地址输入框");
    // 输入框出现时，**已保存**的后端仍应停在旧值 —— 地址为空时后端必然拒绝。
    // 这两条合起来才是修复点：输入框不依赖保存（靠 shownBackend），提交仍然延后。
    //
    // 刻意**不**断言「有没有发过 IPC」：守卫去掉后它同样为 0（因为压根没发），
    // 断言它等于什么都测不到 —— 实测踩过：注入回归后测试仍然绿。
    // 真正的不变量是「输入框出现 ⟹ 用户能填」，由上面那条 waitFor + count 守住。
    const savedBeforeFill = await page.evaluate(() => window.__fixtureConfig?.search?.backend);
    assert.notEqual(
      savedBeforeFill,
      "sear_xng",
      `地址为空时后端不该被切成 SearXNG（配置仍应是 ${savedBeforeFill}）`,
    );
    // 真填一次并落库，确认这条路径通（不是只渲染了一个框）。
    await searxInput.fill("http://127.0.0.1:8888");
    await page.waitForFunction(
      () => window.__fixtureConfig?.search?.searxng_url === "http://127.0.0.1:8888",
      null,
      { timeout: 5000 },
    );
    // 后端也必须同步切过去：只存地址不改后端的话，界面显示的选中态是假的。
    await page.waitForFunction(
      () => window.__fixtureConfig?.search?.backend === "sear_xng",
      null,
      { timeout: 5000 },
    );
    await page.screenshot({ path: path.join(output, "search-backend-searxng.png"), fullPage: true });

    // 对照组：切走 SearXNG 后这个输入框必须消失 —— 免 Key 后端下留个
    // 无用的地址框会让人误以为所有后端都要配地址。
    await backendSelect.selectOption("bing_cn");
    await page.waitForFunction(
      () => window.__fixtureConfig?.search?.backend === "bing_cn",
      null,
      { timeout: 5000 },
    );
    assert.equal(
      await page.getByPlaceholder("http://127.0.0.1:8888").count(),
      0,
      "切走后端后 SearXNG 地址框必须消失",
    );
    await backendSelect.selectOption("bing_cn");
    // 对照组：换回需要 Key 的后端，Key 输入框必须重新出现。
    // 只断言「免 Key 时不提示」是不够的 —— 那可能只是因为输入框压根没渲染。
    await backendSelect.selectOption("tavily");
    await page.waitForFunction(
      () => window.__fixtureConfig?.search?.backend === "tavily",
      null,
      { timeout: 5000 },
    );
    assert.equal(await backendSelect.inputValue(), "tavily", "保存完成后应能切回 Tavily");
    const tavilyKeyBox = page.locator(".workspace-content input[type=password]").first();
    await tavilyKeyBox.waitFor({ timeout: 5000 });
    assert(
      (await tavilyKeyBox.getAttribute("placeholder")) === "tvly-****-abc",
      "切回 Tavily 后掩码 Key 框必须重新出现",

    );
    for (const width of [900, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `local-models overflow at ${width}`);
      await page.screenshot({ path: path.join(output, `local-models-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });

    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "用量与审计", exact: true }).click();
    // 分币种展示：两种币种必须分别出现，且不能相加成一个数。
    await page.locator(".spend-cards").waitFor();
    const spendText = await page.locator(".spend-cards").innerText();
    assert(spendText.includes("$0.0123"), `小额美元金额应保留 4 位有效精度：${spendText}`);
    assert(spendText.includes("¥1.50"), `人民币金额应独立展示：${spendText}`);
    const unpricedHint = await page.locator(".unpriced-hint").innerText();
    assert(unpricedHint.includes("未计入本地花费") && unpricedHint.includes("历史记录不会自动重算"));
    // 花表明细与未计价请求
    assert((await page.locator(".card").filter({ hasText: "近 30 天花费 · 按模型" }).innerText()).includes("vendor/chat:free"));
    assert((await page.locator(".requests-table").innerText()).includes("费用未核验"));
    // 计价档位与估算值都要能看到，便于对账。
    const requestsText = await page.locator(".requests-table").innerText();
    assert(requestsText.includes("历史用量未核验"), requestsText);
    assert(!requestsText.includes("谷时 · 输入≥272K 档"), "v2 legacy scalar price is not verified usage");
    assert(requestsText.includes("估 1,450"), requestsText);
    // Token 计数校准表：样本与比值来自真实日志，重置需要确认。
    const calibrationCard = page.locator(".card").filter({ hasText: "Token 计数校准" });
    const calibrationText = await calibrationCard.innerText();
    assert(calibrationText.includes("1.35×"), calibrationText);
    assert(calibrationText.includes("12"), calibrationText);
    const calibrationRegion = calibrationCard.locator(".calibration-table-scroll");
    assert.equal(await calibrationRegion.getAttribute("role"), "region");
    assert.equal(await calibrationRegion.getAttribute("aria-labelledby"), "calibration-title");
    assert.equal(await calibrationRegion.getAttribute("tabindex"), "0");
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "calibration page must not overflow at 390px");
    await calibrationRegion.scrollIntoViewIfNeeded();
    const calibrationOverflow = await calibrationRegion.evaluate((element) => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }));
    assert(calibrationOverflow.scrollWidth > calibrationOverflow.clientWidth, `calibration table must expose horizontal scrolling: ${JSON.stringify(calibrationOverflow)}`);
    await calibrationRegion.focus();
    assert.equal(await calibrationRegion.evaluate((element) => document.activeElement === element), true, "calibration scroll region must be keyboard focusable");
    const calibrationBeforeKey = await calibrationRegion.evaluate((element) => element.scrollLeft);
    await calibrationRegion.press("ArrowRight");
    await page.waitForFunction((before) => {
      const region = document.querySelector(".calibration-table-scroll");
      return region && document.activeElement === region && region.scrollLeft > before;
    }, calibrationBeforeKey, { timeout: 7000 });
    assert((await calibrationRegion.evaluate((element) => element.scrollLeft)) > calibrationBeforeKey, "calibration scroll region must respond to keyboard horizontal scrolling");
    await page.setViewportSize({ width: 1440, height: 1000 });
    await calibrationCard.getByRole("button", { name: "重置校准" }).click();
    assert.equal(await page.evaluate(() => window.__fixtureCalibrationsCleared === true), true);
    // 降级链展开：第一跳 429 失败、第二跳成功。
    await page.locator(".attempt-toggle").first().click();
    const retryableDetails = page.locator(".attempt-row").first();
    const chain = await retryableDetails.innerText();
    assert.equal(await retryableDetails.locator(".attempt-chain > li").count(), 2);
    assert.equal(await retryableDetails.locator(".attempt-chain").getByText("已停止降级", {exact: true}).count(), 0,
      "a retryable 429 followed by a success must not be shown as a stopped fallback");
    assert(chain.includes("限流服务"), `降级链应显示第一跳：${chain}`);
    assert(chain.includes("429"));
    assert(chain.includes("OpenRouter"));
    assert(chain.includes("上游返回 HTTP 429"));
    await page.locator(".attempt-toggle").first().click();

    // ---------- B3 审计筛选与导出 ----------
    // 筛选器必须真的改变结果集。反向断言是重点：夹具里的 query_requests
    // 若不按条件过滤（一律返回全部），「筛掉了一些行」这件事就永远成立不了。
    const rowCount = () => page.locator(".requests-table tbody tr.request-row").count();
    const allRows = await rowCount();
    assert(allRows >= 3, `素材至少 3 条，实际 ${allRows}`);
    // 命中总数要露出来 —— 只看当前页会让人以为「一共就这么点」
    const filterBar = page.locator(".audit-filters");
    assert((await filterBar.innerText()).includes("命中"), "筛选栏必须显示命中总数");

    await page.locator("#audit-only-errors").check();
    await page.waitForTimeout(400);
    const errRows = await rowCount();
    assert(errRows > 0 && errRows < allRows,
      `「只看有错误」必须筛掉一部分：全部 ${allRows} → 现在 ${errRows}`);
    await page.screenshot({ path: path.join(output, "audit-filter-errors.png"), fullPage: true });

    // 再叠一个「只看降级过」，结果只能更少（条件是 AND）
    await page.locator("#audit-only-fallbacks").check();
    await page.waitForTimeout(400);
    const bothRows = await rowCount();
    assert(bothRows <= errRows, `叠加条件后不该变多：${errRows} → ${bothRows}`);

    // 重置必须回到全量
    await page.locator("#audit-reset").click();
    await page.waitForTimeout(400);
    assert.equal(await rowCount(), allRows, "重置筛选后必须回到全部行");

    // 按状态类筛选：夹具里有一条 401
    await page.locator("#audit-status").fill("4xx");
    await page.waitForTimeout(400);
    const fourXX = await rowCount();
    assert(fourXX > 0 && fourXX < allRows, `4xx 应筛出部分行，实际 ${fourXX}/${allRows}`);
    await page.locator("#audit-status").fill("5xx");
    await page.waitForTimeout(400);
    assert.equal(await rowCount(), 0, "夹具里没有 5xx，应筛成空表");
    assert((await page.locator(".card").filter({ has: page.locator(".audit-filters") }).locator(".empty").innerText()).includes("暂无"),
      "筛成空表时要显示空态，而不是一张没有表头的怪表");
    await page.locator("#audit-reset").click();
    await page.waitForTimeout(400);

    // 导出：CSV 要带伴随列说明，JSONL 不带 —— 与后端同口径
    await page.locator("#audit-export-csv").click();
    await page.waitForTimeout(400);
    const csvExport = await page.evaluate(() => window.__lastExport);
    assert(csvExport && csvExport.command === "export_requests_v2" && csvExport.format === "csv", `应记录一次 CSV 导出：${JSON.stringify(csvExport)}`);
    assert((await page.locator(".msg.ok").innerText()).includes("_columns.md"),
      "CSV 导出的提示里要带列说明文件路径");

    await page.locator("#audit-export-jsonl").click();
    await page.waitForTimeout(400);
    const jsonlExport = await page.evaluate(() => window.__lastExport);
    assert(jsonlExport && jsonlExport.command === "export_requests_v2" && jsonlExport.format === "jsonl", "应记录一次 JSONL 导出");
    const okText = await page.locator(".msg.ok").innerText();
    assert(!okText.includes("_columns.md"), `JSONL 不该有列说明文件：${okText}`);

    // 导出要带上当前筛选条件：先筛再导，写出去的条件必须与界面一致
    await page.locator("#audit-only-errors").check();
    await page.waitForTimeout(400);
    await page.locator("#audit-export-jsonl").click();
    await page.waitForTimeout(400);
    const filteredExport = await page.evaluate(() => window.__lastExport);
    assert(filteredExport.command === "export_requests_v2" && filteredExport.filter && filteredExport.filter.only_errors === true,
      `导出必须带上当前筛选条件：${JSON.stringify(filteredExport.filter)}`);
    await page.locator("#audit-reset").click();
    await page.waitForTimeout(400);
    // 401 无重试：核对同一条尝试的真实状态和停止标记。
    const feedbackWritesBefore = await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "set_request_feedback").length);
    await page.getByRole("button", {name: "任务反馈与请求明细 2", exact: true}).click();
    const blockedDetails = page.locator(".attempt-row").last();
    const blockedAttempt = blockedDetails.locator(".attempt-chain > li");
    assert.equal(await blockedAttempt.count(), 1, "401 must not produce a fallback attempt");
    assert.equal(await blockedAttempt.locator(".attempt-target").innerText(), "失效密钥服务 · vendor/chat:free");
    assert.equal(await blockedAttempt.locator(".tag.err").innerText(), "401", "401 status must be visible");
    assert.equal(await blockedAttempt.locator(".tag.warn").innerText(), "已停止降级", "non-retryable marker must be visible");
    assert.equal(await blockedAttempt.locator(".attempt-reason").innerText(), "上游返回 HTTP 401: invalid api key");
    const feedback = blockedDetails.getByTestId("request-feedback");
    await feedback.getByText("服务器已保存：未确认 / 未评价 · 修订 0", {exact: true}).waitFor();
    assert.match(await feedback.innerText(), /请求编号 2 /);
    assert.equal(await feedback.getByRole("alert").count(), 0);
    assert.equal(await page.evaluate(() => window.__fixtureCalls.filter(cmd => cmd === "set_request_feedback").length), feedbackWritesBefore,
      "opening audit details must not write feedback");
    await page.screenshot({ path: path.join(output, "stats-spend-desktop.png"), fullPage: true });
    for (const width of [900, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `stats overflow at ${width}`);
      await page.screenshot({ path: path.join(output, `stats-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "会话上下文", exact: true }).click();
    await page.locator(".session-item").first().waitFor();
    await page.getByLabel("搜索会话").fill("空会话");
    assert.equal(await page.locator(".session-item").count(), 3, "输入尚未应用，不自动重读");
    await page.getByRole("button", {name:"搜索会话",exact:true}).click();
    await page.waitForFunction(() => document.querySelectorAll(".session-item").length === 1);
    assert.equal(await page.locator(".session-item").count(), 1);
    await page.getByRole("button", {name:"清空筛选",exact:true}).click();
    await page.waitForFunction(() => document.querySelectorAll(".session-item").length === 3);
    await page.locator(".session-item").filter({ hasText: "通用网关长上下文" }).click();
    await page.locator(".session-item").filter({ hasText: "快速切换验证" }).click();
    await page.getByText("这是快速切换后的正确会话内容。", { exact: true }).waitFor();
    await page.waitForTimeout(230);
    assert.equal(await page.locator(".session-message").count(), 1);
    assert((await page.locator(".session-message").innerText()).includes("快速切换后的正确会话内容"));
    await page.locator(".session-item").filter({ hasText: "通用网关长上下文" }).click();
    await page.locator(".session-message").nth(3).waitFor();
    await page.screenshot({ path: path.join(output, "sessions-desktop.png"), fullPage: true });
    await page.getByText("工具调用记录", { exact: true }).click();
    assert((await page.locator(".tool-calls[open]").innerText()).includes("read_config"));
    for (const viewport of [{ width: 900, height: 650 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      assert(await page.evaluate(() => document.querySelector('.session-detail-card').scrollWidth <= document.querySelector('.session-detail-card').clientWidth), `session overflow at ${viewport.width}`);
      await page.locator(".session-detail-heading").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(output, `sessions-${viewport.width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByRole("button", { name: "压缩上下文", exact: true }).click();
    await page.getByText("手动压缩已完成，重要任务信息已保留。", { exact: true }).waitFor();
    await page.locator(".session-item").filter({ hasText: "空会话" }).click();
    await page.getByText("该会话暂无可显示的消息", { exact: true }).waitFor();
    await page.getByRole("button", { name: "删除会话", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "会话已删除" }).waitFor();
    assert.equal(await page.locator(".session-item").count(), 2);
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "供应商", exact: true }).click();
    await page.getByLabel("OpenRouter 更多操作").click();
    await page.locator(".provider-more[open]").getByRole("button", { name: "查询额度 / 有效期", exact: true }).click();
    await page.getByLabel("额度查询适配器").selectOption("openrouter");
    await page.locator(".quota-result-header").filter({ hasText: "测试额度来源" }).waitFor();
    await page.waitForTimeout(230);
    assert(!(await page.locator(".provider-quota-dialog").innerText()).includes("旧请求来源"));
    assert((await page.locator(".quota-metric").nth(1).innerText()).includes("未提供"));
    assert.equal(await page.locator(".quota-expiration").count(), 2);
    await page.screenshot({ path: path.join(output, "quota-desktop.png"), fullPage: true });
    await page.getByLabel("额度查询适配器").selectOption("deepseek");
    await page.locator(".quota-error").filter({ hasText: "401" }).waitFor();
    assert.equal(await page.locator(".quota-metric").count(), 0);
    await page.getByLabel("额度查询适配器").selectOption("newapi");
    await page.locator(".quota-result-header").waitFor();
    assert.equal(await page.locator(".quota-metric").count(), 0);
    await page.getByLabel("额度查询适配器").selectOption("sub2api");
    await page.locator(".quota-metric").first().waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.evaluate(() => document.querySelector('.provider-quota-dialog').scrollWidth <= document.querySelector('.provider-quota-dialog').clientWidth));
    await page.screenshot({ path: path.join(output, "quota-390.png"), fullPage: true });
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1180, height: 760 });
    await page.getByRole("button", { name: "切换到深色主题", exact: true }).click();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    await page.screenshot({ path: path.join(output, "providers-dark.png"), fullPage: true });
    await page.getByRole("button", { name: "切换到浅色主题", exact: true }).click();
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "设置", exact: true }).click();
    // B2 预算闸门与模型白名单：列表必须先能显示出这两列。
    // 反向断言是重点 —— 夹具漏字段时前端读 `undefined.length` 会整页白屏，
    // 而「页面还在、表还在」这件事本身要能被断言到。
    // 用夹具里唯一的行标签定位，而不是按卡片标题文本找 ——
    // 表格所在的那张卡里并没有「远程访问 Key」这几个字（实测定位器超时）。
    const keyCard = page.locator("table").filter({ hasText: "受限设备" });
    await keyCard.waitFor({ timeout: 5000 });
    const keyText = await keyCard.innerText();
    assert(keyText.includes("月度预算") && keyText.includes("模型白名单"),
      `远程 Key 表必须有预算与白名单两列，实际：${keyText.replace(/\n/g, "|")}`);
    // micros 要按元显示，不能把 5000000 直接印出来
    assert(keyText.includes("5 USD"), `预算要按元显示，实际：${keyText.replace(/\n/g, "|")}`);
    assert(keyText.includes("gpt-4o, claude-*"), `白名单要逐条显示，实际：${keyText.replace(/\n/g, "|")}`);
    // 「不限」必须显示成不限，而不是 0
    const openRow = keyCard.locator("tr").filter({ hasText: "不限额设备" });
    assert((await openRow.innerText()).includes("不限"),
      "未设预算的 Key 要显示「不限」，显示 0 会让人以为上限是 0");
    await page.screenshot({ path: path.join(output, "remote-key-budget.png"), fullPage: true });

    // 打开编辑器：三个新字段都要在，且要把 micros 还原成元
    await keyCard.locator("tr").filter({ hasText: "受限设备" })
      .getByRole("button", { name: "编辑", exact: true }).click();
    const budgetInput = page.locator("#remote-key-budget");
    await budgetInput.waitFor({ timeout: 5000 });
    assert.equal(await budgetInput.inputValue(), "5",
      "5000000 micros 必须回填成 5（元），直接印 micros 会让用户改错量级");
    assert.equal(await page.locator("#remote-key-currency").inputValue(), "usd");
    assert.deepEqual(await page.locator("#remote-key-currency option").evaluateAll(nodes => nodes.map(n => n.value)), ["usd", "cny"]);
    assert.equal(await page.locator("#remote-key-models").inputValue(),
      "gpt-4o, claude-*");
    await page.screenshot({ path: path.join(output, "remote-key-budget-editor.png"), fullPage: true });

    // 改预算后保存，列表要跟着变 —— 证明 change 真的落到了夹具（= 后端）。
    await budgetInput.fill("-1");
    await page.getByRole("button", { name: "保存更改", exact: true }).click();
    await page.locator(".modal").getByRole("alert").filter({ hasText: "月度预算必须" }).waitFor({ timeout: 5000 });
    assert.equal(await page.evaluate(() => window.__fixtureRemoteKeyUpdates?.length ?? 0), 0,
      "非法预算必须在调用后端前拒绝");
    await page.screenshot({ path: path.join(output, "remote-key-invalid-budget.png"), fullPage: true });
    await budgetInput.fill("12.5");
    await page.getByRole("button", { name: "保存更改", exact: true }).click();
    await page.waitForTimeout(300);
    assert((await keyCard.innerText()).includes("12.5 USD"),
      `保存后列表要显示新预算，实际：${(await keyCard.innerText()).replace(/\n/g, "|")}`);
    assert.equal(await page.evaluate(() => window.__fixtureRemoteKeys.find(k => k.id === "rk-fixture-limited")?.budget_currency), "usd",
      "预算币种必须与真实审计使用的 usd 一致");
    // 反向：清空预算表示「不限」，不能变成 0
    await keyCard.locator("tr").filter({ hasText: "受限设备" })
      .getByRole("button", { name: "编辑", exact: true }).click();
    await page.locator("#remote-key-budget").fill("");
    await page.getByRole("button", { name: "保存更改", exact: true }).click();
    await page.waitForTimeout(300);
    const clearedRow = keyCard.locator("tr").filter({ hasText: "受限设备" });
    assert((await clearedRow.innerText()).includes("不限"),
      "清空预算必须回到「不限」，而不是变成 0 元上限");

    assert.equal(await page.getByLabel("OpenCode", { exact: true }).count(), 1, "接管面板必须提供 OpenCode");
    assert.equal(await page.getByLabel("Crush", { exact: true }).count(), 1, "接管面板必须提供 Crush");
    await page.getByRole("button", { name: "备份并写入配置", exact: true }).click();
    await page.getByText("C:/fixture/.codex/config.toml.backup-test", { exact: true }).waitFor();
    // CLI 检测：先只读检测（未安装的工具不得伪造成已安装），再查最新版本并更新与安装。
    await page.getByRole("button", { name: "检测本机 CLI", exact: true }).click();
    const cliCard = page.locator(".card").filter({ hasText: "本机 CLI 工具" });
    await cliCard.locator("table").waitFor();
    let cliText = await cliCard.innerText();
    assert(cliText.includes("Claude Code") && cliText.includes("2.0.0"), cliText);
    assert(cliText.includes("未检测到"), cliText);
    // 两类安装来源都要在界面上标出来，用户才能判断安装方式。
    assert(cliText.includes("官方脚本"), `脚本类工具必须标注来源：${cliText}`);
    // 未安装（没有本机路径可显示）时必须显示安装目标，而不是留空。
    assert((await cliCard.locator("tr").filter({ hasText: "Gemini CLI" }).innerText()).includes("@google/gemini-cli"), "未安装的 npm 工具要显示包名");
    assert((await cliCard.locator("tr").filter({ hasText: "Grok Build" }).innerText()).includes("官方安装脚本"), "未安装的脚本类工具要显示安装目标");
    // 逻辑自洽：每个按钮都能完成它声称的事。未查询最新版本时已安装工具显示「重新安装」（装到最新版），不是禁用的「更新」。
    const codexRow = cliCard.locator("tr").filter({ hasText: "Codex CLI" });
    assert.equal(await codexRow.getByRole("button", { name: "重新安装", exact: true }).isEnabled(), true, "未查询最新版本时也应能重新安装到最新版");
    assert.equal(await cliCard.getByRole("button", { name: "更新", exact: true }).count(), 0, "没有查到新版本时不应出现「更新」按钮");
    // 缺前置条件的分支：按钮禁用且卡片上必须给出原因。
    const continueRow = cliCard.locator("tr").filter({ hasText: "Continue CLI" });
    assert.equal(await continueRow.getByRole("button", { name: "安装", exact: true }).isDisabled(), true, "缺前置条件时必须禁用按钮");
    assert(cliText.includes("无法一键安装或更新"), `禁用原因必须显示在卡片上：${cliText}`);
    // 未安装的 npm 工具可以直接下载安装；脚本类已安装的提供「重新安装」且不比对版本。
    const geminiRow = cliCard.locator("tr").filter({ hasText: "Gemini CLI" });
    assert.equal(await geminiRow.getByRole("button", { name: "安装", exact: true }).isEnabled(), true, "未安装的 npm 工具必须可安装");
    const grokRow = cliCard.locator("tr").filter({ hasText: "Grok Build" });
    assert.equal(await grokRow.getByRole("button", { name: "安装", exact: true }).isEnabled(), true, "未安装的脚本类工具必须可安装");
    const cursorRow = cliCard.locator("tr").filter({ hasText: "Cursor CLI" });
    assert.equal(await cursorRow.getByRole("button", { name: "重新安装", exact: true }).isEnabled(), true, "脚本类已安装工具必须可重新安装");
    assert((await cursorRow.innerText()).includes("以脚本为准"), "脚本类不比对版本，必须说明以脚本为准");
    assert.equal(await page.evaluate(() => window.__fixtureInstalledCli ?? null), null, "检测阶段不得触发安装");
    await page.getByRole("button", { name: "检测并检查更新", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "可更新 1 个" }).waitFor();
    cliText = await cliCard.innerText();
    assert(cliText.includes("2.1.97"), cliText);
    assert(cliText.includes("可更新"), cliText);
    // 未安装的工具也要能看到将安装的版本，用户才知道点「安装」会装什么。
    assert((await geminiRow.innerText()).includes("0.59.0"), `未安装工具应显示可安装版本：${await geminiRow.innerText()}`);
    // 已安装且已是最新的工具不能提示「可更新」。
    const codexQueried = await codexRow.innerText();
    assert(codexQueried.includes("0.44.0"), codexQueried);
    assert(!codexQueried.includes("可更新"), `最新版本不应提示可更新：${codexQueried}`);
    await cliCard.locator("tr").filter({ hasText: "Claude Code" }).getByRole("button", { name: "更新", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "安装命令已执行" }).waitFor();
    assert.equal(await page.evaluate(() => window.__fixtureInstalledCli), "claude_code");
    // 更新后必须重新检测：版本刷新为新值，且不再提示可更新。
    const updatedRow = await cliCard.locator("tr").filter({ hasText: "Claude Code" }).innerText();
    assert(updatedRow.includes("2.1.97"), `更新后应重新检测出版本：${updatedRow}`);
    assert(!updatedRow.includes("可更新"), `更新后不应再提示可更新：${updatedRow}`);
    // 下载安装：未安装的 npm 工具点「安装」后，重新检测必须显示已安装。
    await geminiRow.getByRole("button", { name: "安装", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Gemini CLI 安装命令已执行" }).waitFor();
    assert.equal(await page.evaluate(() => window.__fixtureInstalledCli), "gemini_cli");
    const geminiAfter = await cliCard.locator("tr").filter({ hasText: "Gemini CLI" }).innerText();
    assert(geminiAfter.includes("已安装"), `安装后应重新检测出新状态：${geminiAfter}`);
    assert(!geminiAfter.includes("未检测到"), `安装后不应仍显示未检测到：${geminiAfter}`);
    // 脚本类：确认弹窗自动接受后执行官方安装脚本命令，并回显输出。
    await grokRow.getByRole("button", { name: "安装", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "Grok Build 安装命令已执行" }).waitFor();
    assert.equal(await page.evaluate(() => window.__fixtureInstalledCli), "grok_build");
    await page.screenshot({ path: path.join(output, "cli-tools-desktop.png"), fullPage: true });
    // 桌宠与 AI 监控：状态、进程列表、结束进程、Petdex 安装都必须走真实 IPC。
    const petCard = page.locator('[data-testid="pet-card"]');
    await petCard.scrollIntoViewIfNeeded();
    let petText = await petCard.innerText();
    assert(petText.includes("工作中"), `桌宠状态应显示工作中：${petText}`);
    assert(petText.includes("Codex CLI") && petText.includes("4321"), `运行中的 AI 工具必须列出进程与 PID：${petText}`);
    // 监控范围必须覆盖 AI 桌面应用，并标注类型（CLI / 桌面应用）；多进程按软件聚合。
    assert(petText.includes("Qoder IDE") && petText.includes("5678"), `AI 桌面应用必须在监控列表中：${petText}`);
    assert(petText.includes("CLI") && petText.includes("桌面应用"), `进程类型必须标注：${petText}`);
    assert(petText.includes("1 个"), `聚合视图必须显示进程数：${petText}`);
    assert(petText.includes("Snow Plum Lillia"), `已安装宠物必须列出：${petText}`);
    // 任务列表：来自工具会话日志，必须显示状态与项目（宠物动作据此切换）。
    assert(petText.includes("Qoder CLI") && petText.includes("进行中"), `任务状态必须展示：${petText}`);
    assert(petText.includes("Codex Desktop"), `任务前必须标记实际 AI 软件名：${petText}`);
    assert(petText.includes("清理界面乱码与提交历史"), `任务必须展示具体内容：${petText}`);
    assert(petText.includes("完善桌宠任务列表") && petText.includes("检查窗口定位回归"), `同一软件的任务必须全部列出：${petText}`);
    assert(petText.includes("最近内容" ) || petText.includes("已完成 configHash 调整"), `任务必须展示最近内容：${petText}`);
    assert(petText.includes("C:\\Users\\fixture"), `任务项目必须展示：${petText}`);
    // 任务表截图：状态标签必须是单行胶囊（不能把「进行中」竖排）。
    const statusChip = petCard.locator('[data-testid="pet-card-task-status"]').first();
    const chipBox = await statusChip.boundingBox();
    assert(
      chipBox.height < 32 && chipBox.width > 56,
    );
    await petCard.locator(".pet-task-table").screenshot({ path: path.join(output, "pet-task-table.png") });
    // 任务行定向操作：打开指定任务、打开项目目录，不依赖任意 PID。
    const qoderTaskRow = petCard.locator('[data-testid="pet-card-task-row"]').filter({ hasText: "Qoder CLI" });
    await qoderTaskRow.getByRole("button", { name: "定位", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "已打开任务 sess-1" }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__fixtureOpenedTask), { toolId: "qoder", sessionId: "sess-1" }, "任务定位必须下发任务标识与会话 ID");
    const codexTaskRow = petCard.locator('[data-testid="pet-card-task-row"]').filter({ hasText: "完善桌宠任务列表" });
    await codexTaskRow.getByRole("button", { name: "打开任务", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "已打开任务 sess-codex" }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__fixtureOpenedTask), { toolId: "codex_desktop", sessionId: "sess-codex" }, "Codex 任务必须走官方深链参数");
    await qoderTaskRow.getByRole("button", { name: "项目", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "已打开项目目录" }).waitFor();
    assert.equal(await page.evaluate(() => window.__fixtureOpenedProject), "C:\\Users\\fixture", "项目操作必须下发任务项目路径");
    // 宠物选择用下拉，选择后必须持久化（桌宠窗口据此切换）。
    await petCard.getByTestId("pet-select").selectOption("snow-plum-lillia");
    assert.equal(await page.evaluate(() => localStorage.getItem("llm-gateway-pet-slug")), "snow-plum-lillia", "选择宠物必须持久化");
    await petCard.getByRole("button", { name: "开启桌宠", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "桌宠已开启" }).waitFor();
    assert.equal(await page.evaluate(() => window.__fixturePetWindowOpen), true, "开启桌宠必须调用 open_pet_window");
    // 大小调整：滑块必须实时下发到窗口。
    await petCard.locator("#pet-scale").fill("150");
    assert.equal(await petCard.locator("#pet-scale").getAttribute("min"), "50", "大小滑块最小必须是 50%");
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__fixturePetScale), 1.5, "滑块必须把缩放比例下发给桌宠窗口");
    assert((await petCard.innerText()).includes("150%"), "界面必须回显当前大小");
    const codexProcessRow = petCard.locator("tr").filter({ hasText: "Codex CLI" });
    await codexProcessRow.getByRole("button", { name: "结束", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "已结束" }).waitFor();
    assert.equal(await page.evaluate(() => window.__fixtureStoppedTool), "codex", "结束操作必须按工具标识下发（由后端自行枚举进程）");
    await petCard.getByRole("button", { name: "浏览 Petdex 商店", exact: true }).click();
    await page.getByTestId("petdex-catalog").waitFor();
    assert((await page.getByTestId("petdex-catalog").innerText()).includes("moon-rabbit"), "商店输出必须原样展示");
    await petCard.getByLabel("宠物 slug").fill("moon-rabbit");
    await petCard.getByRole("button", { name: "从 Petdex 安装", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "已安装" }).waitFor();
    assert.equal(await page.evaluate(() => window.__fixturePetInstalled), "moon-rabbit", "安装宠物必须把经校验的 slug 传给后端");
    await page.screenshot({ path: path.join(output, "pet-card-desktop.png"), fullPage: true });
    for (const width of [900, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `settings overflow at ${width}`);
      await page.screenshot({ path: path.join(output, `cli-tools-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    // 接管后自检：先失败（上游不可用的真实场景），再成功，两种结果都要解释清楚。
    await page.evaluate(() => { window.__fixtureSelfCheckFails = true; });
    await page.getByRole("button", { name: "运行连通性自检", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "自检未通过" }).waitFor();
    await page.evaluate(() => { window.__fixtureSelfCheckFails = false; });
    await page.getByRole("button", { name: "运行连通性自检", exact: true }).click();
    await page.getByRole("status").filter({ hasText: "自检通过" }).waitFor();
    const selfCheckText = await page.getByRole("status").filter({ hasText: "自检通过" }).innerText();
    assert(selfCheckText.includes("openrouter/vendor/chat:free"), selfCheckText);
    // 自检必须常驻
    const selfCheckCard = page.locator(".card").filter({ hasText: "网关连通性自检" });
    assert((await selfCheckCard.innerText()).includes("端到端"), "自检卡片必须常驻可点");

    // 配置包导入：逐项报告结果、备份路径与需要重填的 Key 必须都展示出来。
    await page.getByRole("button", { name: "导入配置包", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "异地服务" }).waitFor();
    const importMsg = await page.getByRole("alert").filter({ hasText: "异地服务" }).innerText();
    assert(importMsg.includes("2 个 Provider") && importMsg.includes("5 个模型"));
    assert(importMsg.includes("C:/fixture/backup-20260912-010203"));
    assert(importMsg.includes("重新填写"));
    // 导入确实触发了本机 IPC，且导出的 config.toml 路径被传入。
    assert((await page.evaluate(() => window.__fixtureCalls)).includes("import_bundle"));
    // Existing configurations remain undisturbed, while help can be reopened explicitly.
    assert.equal(await page.getByTestId("onboarding-dialog").count(), 0);
    await page.getByTestId("help-menu-trigger").click();
    await page.getByTestId("open-user-manual").click();
    await page.getByTestId("user-manual-search").waitFor();
    assert.equal(await page.getByTestId("user-manual-section").count(), manualSections.length);
    await page.getByTestId("user-manual-search").fill("不会匹配的内容-xyz");
    await page.getByTestId("user-manual-empty").waitFor();
    await page.getByTestId("user-manual-search").fill("订阅");
    assert(await page.getByTestId("user-manual-section").count() > 0);
    assert(await page.getByTestId("user-manual-section").count() < manualSections.length);
    // 新增章节必须真的可被检索到，否则等于没写进手册。
    await page.getByTestId("user-manual-search").fill("重新安装");
    assert.equal(await page.getByTestId("user-manual-section").count(), 1, "CLI 工具章节必须能被检索");
    await page.getByTestId("user-manual-search").fill("");
    await page.getByTestId("user-manual-toc-item").filter({ hasText: "手动接入其他客户端" }).click();
    await page.getByTestId("user-manual-code").scrollIntoViewIfNeeded();
    assert((await page.getByTestId("user-manual-code").innerText()).includes("Read-Host"));
    for (const width of [1180, 900, 390]) {
      await page.setViewportSize({ width, height: 844 });
      assert(await page.evaluate(() => document.querySelector('.user-manual-dialog').scrollWidth <= document.querySelector('.user-manual-dialog').clientWidth), `manual overflow at ${width}`);
      await page.screenshot({ path: path.join(output, `user-manual-${width}.png`) });
    }
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".user-manual-dialog").count(), 0);
    const firstUse = await browser.newContext({ viewport: { width: 1180, height: 760 }, reducedMotion: "reduce" });
    await firstUse.addInitScript(fixture, { empty: true });
    const onboarding = await firstUse.newPage();
    onboarding.on("pageerror", error => errors.push(error.message));
    await onboarding.goto(baseUrl);
    await onboarding.getByTestId("onboarding-dialog").waitFor();
    assert(await onboarding.getByTestId("onboarding-previous").isDisabled());
    await onboarding.getByTestId("onboarding-next").click();
    await onboarding.getByTestId("onboarding-step-models").waitFor();
    await onboarding.getByTestId("onboarding-previous").click();
    await onboarding.getByTestId("onboarding-step-provider").waitFor();
    for (const width of [1180, 900, 390]) {
      await onboarding.setViewportSize({ width, height: 844 });
      assert(await onboarding.evaluate(() => document.querySelector('.onboarding-dialog').scrollWidth <= document.querySelector('.onboarding-dialog').clientWidth), `onboarding overflow at ${width}`);
      await onboarding.screenshot({ path: path.join(output, `onboarding-${width}.png`) });
    }
    await onboarding.getByTestId("onboarding-skip").click();
    assert.equal(await onboarding.evaluate(() => localStorage.getItem("llm-gateway-onboarding-v1")), "skipped");
    await onboarding.reload();
    await onboarding.getByRole("button", { name: "添加第一个供应商", exact: true }).waitFor();
    assert.equal(await onboarding.getByTestId("onboarding-dialog").count(), 0);
    await onboarding.getByTestId("help-menu-trigger").click();
    await onboarding.getByTestId("open-onboarding").click();
    for (let step = 0; step < 4; step++) await onboarding.getByTestId("onboarding-next").click();
    await onboarding.getByTestId("onboarding-complete").click();
    assert.equal(await onboarding.evaluate(() => localStorage.getItem("llm-gateway-onboarding-v1")), "completed");
    await onboarding.getByTestId("help-menu-trigger").click();
    await onboarding.getByTestId("open-onboarding").click();
    for (let step = 0; step < 3; step++) await onboarding.getByTestId("onboarding-next").click();
    await onboarding.getByTestId("onboarding-navigate-settings").click();
    await onboarding.getByRole("button", { name: "备份并写入配置", exact: true }).waitFor();
    const guideCalls = await onboarding.evaluate(() => window.__fixtureCalls);
    assert(!guideCalls.some(cmd => ["upsert_provider", "update_config", "apply_takeover", "test_provider", "discover_provider_models"].includes(cmd)));
    await firstUse.close();
    for (const failure of ["configFailure", "providerFailure"]) {
      const failedContext = await browser.newContext();
      await failedContext.addInitScript(fixture, { empty: true, [failure]: true });
      const failedPage = await failedContext.newPage();
      await failedPage.goto(baseUrl);
      await failedPage.getByRole("alert").filter({ hasText: "加载失败" }).waitFor();
      assert.equal(await failedPage.getByTestId("onboarding-dialog").count(), 0);
      await failedContext.close();
    }

    // 启动降级横幅：配置读坏时后端**仍要起来**（status 仍是 ready），
    // 但必须把「原配置没生效 + 备份在哪」显式告诉用户。
    // 少了横幅就是静默降级：界面上一切正常，用户以为自己的设置生效了。
    const degradedContext = await browser.newContext();
    await degradedContext.addInitScript(fixture, { bootWarning: "配置文件格式有误（TOML parse error at line 86），已回退到默认设置。原文件已保留在 config.corrupt-1791137918.toml" });
    const degradedPage = await degradedContext.newPage();
    await degradedPage.goto(baseUrl);
    await degradedPage.getByTestId("boot-notice").waitFor({ timeout: 8000 });
    const noticeText = await degradedPage.getByTestId("boot-notice").innerText();
    assert(noticeText.includes("配置未生效"), `横幅必须说明配置没生效：${noticeText}`);
    assert(noticeText.includes("config.corrupt-"), `横幅必须给出备份文件名：${noticeText}`);
    assert(noticeText.includes("已回退到默认设置"), `横幅必须说明回退行为：${noticeText}`);
    // 应用本身必须能用：横幅是警告，不是错误页。
    assert.equal(await degradedPage.getByRole("alert").filter({ hasText: "加载失败" }).count(), 0, "降级不等于启动失败");
    await degradedPage.screenshot({ path: path.join(output, "boot-degraded.png"), fullPage: true });
    // 可关闭
    await degradedPage.getByTestId("boot-notice-close").click();
    await degradedPage.waitForFunction(() => document.querySelector('[data-testid="boot-notice"]') === null, null, { timeout: 3000 });
    await degradedPage.screenshot({ path: path.join(output, "boot-degraded-dismissed.png"), fullPage: true });
    await degradedContext.close();

    // 对照组：没有降级时横幅**不得**出现。
    const normalContext = await browser.newContext();
    await normalContext.addInitScript(fixture);
    const normalPage = await normalContext.newPage();
    await normalPage.goto(baseUrl);
    await normalPage.locator(".workspace-header").waitFor({ timeout: 8000 });
    assert.equal(
      await normalPage.getByTestId("boot-notice").count(),
      0,
    );
    await normalContext.close();
    const offlineManual = await browser.newPage();
    const manualRequests = [];
    offlineManual.on("request", request => { if (/^https?:/.test(request.url())) manualRequests.push(request.url()); });
    await offlineManual.goto(pathToFileURL(path.resolve(__dirname, "../docs/使用手册.html")).href);
    assert.equal(await offlineManual.locator("main > section").count(), manualSections.length);
    await offlineManual.getByRole("link", { name: "查询额度、订阅与剩余时间", exact: true }).click();
    assert(offlineManual.url().endsWith("#quota"));
    for (const width of [900, 390]) {
      await offlineManual.setViewportSize({ width, height: 844 });
      assert(await offlineManual.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await offlineManual.screenshot({ path: path.join(output, `manual-html-${width}.png`) });
    }
    assert.deepEqual(manualRequests, []);
    // 启动动画：后端仍在 loading 时必须保持可见，不能退回白屏。
    const startupContext = await browser.newContext({ viewport: { width: 1180, height: 760 }, reducedMotion: "reduce" });
    await startupContext.addInitScript(() => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = {
        invoke: async (cmd) => {
          if (cmd === "get_boot_state") return { status: "loading", error: null };
          throw new Error("unexpected startup IPC: " + cmd);
        },
      };
    });
    const startupPage = await startupContext.newPage();
    await startupPage.goto(baseUrl);
    await startupPage.locator("#boot-splash").waitFor();
    const startupStatus = await startupPage.locator("[data-boot-status]").innerText();
    assert(startupStatus.includes("正在"), `启动动画必须保持可见并显示进度：${startupStatus}`);
    await startupPage.screenshot({ path: path.join(output, "boot-splash.png") });
    await startupContext.close();

    // 桌宠窗口：加载宠物资源、单击跳转主窗口、右键菜单可打开主窗口与隐藏桌宠。
    // 3 个任务 → 收起堆叠高度 = 66 + 18 * 2 + 12 + 12 = 126；窗口 = max(130 + 12, 126) = 142。
    const petContext = await browser.newContext({ viewport: { width: 468, height: 142 }, reducedMotion: "reduce" });
    await petContext.addInitScript(fixture);
    const petWindow = await petContext.newPage();
    petWindow.on("pageerror", error => errors.push(`pet: ${error.message}`));
    petWindow.on("dialog", dialog => dialog.accept());
    await petWindow.goto(`${baseUrl}/pet.html`);
    await petWindow.getByTestId("pet-root").waitFor();
    await petWindow.waitForTimeout(500);
    assert.equal(await petWindow.getByTestId("pet-placeholder").count(), 0, "宠物资源加载完成后不应保留占位提示");
    // 气泡态：只显示 AI 软件、任务标题和一行缩略，状态与时间保留在展开面板中。
    await petWindow.getByTestId("pet-bubble").waitFor();
    const bubbleText = await petWindow.getByTestId("pet-bubble").innerText();
    assert(bubbleText.includes("Qoder CLI") && bubbleText.includes("清理界面乱码与提交历史"), `气泡必须显示来源与任务标题：${bubbleText}`);
    assert(bubbleText.includes("configHash"), `气泡必须显示一行任务缩略：${bubbleText}`);
    // 多个任务 → 多个气泡自动堆叠；每个气泡可单独关闭，右上角是放大窗口图标。
    const bubbleItems = petWindow.getByTestId("pet-bubble-item");
    assert.equal(await bubbleItems.count(), 3, "每个任务一个气泡");
    const itemHeights = await bubbleItems.evaluateAll((nodes) =>
      nodes.map((node) => Math.round(node.getBoundingClientRect().height)),
    );
    assert(
      itemHeights.every((height) => height === 66),
      `每个气泡固定 66px：${itemHeights}`,
    );
    assert(
      await petWindow.getByTestId("pet-bubble").evaluate((element) => element.classList.contains("is-compact")),
      "多个气泡默认收起堆叠",
    );
    const compactTops = await bubbleItems.evaluateAll((nodes) =>
      nodes.map((node) => Math.round(node.getBoundingClientRect().top)),
    );
    assert.deepEqual(
      compactTops.map((top, index) => (index === 0 ? 0 : top - compactTops[index - 1])),
      [0, 18, 18],
      `堆叠步进必须是 18px：${compactTops}`,
    );
    let tailFlags = await bubbleItems.evaluateAll((nodes) =>
      nodes.map((node) => node.classList.contains("is-tail")),
    );
    assert.deepEqual(tailFlags, [true, false, false], `收起时尾巴挂在最前面的气泡：${tailFlags}`);
    assert.equal(await petWindow.getByTestId("pet-bubble-dismiss").count(), 3, "每个气泡都有自己的关闭按钮");
    assert.equal(await petWindow.getByTestId("pet-bubble-status").count(), 3, "每个气泡都有状态徽标");
    // 运行中的气泡文字带流光动画（无动画偏好下才应用，先模拟成 no-preference）。
    await petWindow.emulateMedia({ reducedMotion: "no-preference" });
    const runningTitle = petWindow.locator('[data-testid="pet-bubble-item"].is-running .pet-bubble-title strong').first();
    assert.equal(await runningTitle.count(), 1, "运行中的气泡必须带 is-running 标记");
    assert.equal(
      await runningTitle.evaluate((node) => getComputedStyle(node).animationName),
      "pet-running-shimmer",
    );
      "运行中的标题必须应用流光动画",
    assert(
      (await runningTitle.evaluate((node) => getComputedStyle(node).backgroundImage)).includes("linear-gradient"),
      "运行中的标题必须有渐变底色用于流光",
    );
    await petWindow.emulateMedia({ reducedMotion: "reduce" });
    // 运行中 = 实心方块，点击方块结束该软件进程（确认框由对话框处理器自动接受）。
    const runningBadge = petWindow.getByTestId("pet-bubble-status").first();
    assert.equal(await runningBadge.evaluate((node) => node.tagName.toLowerCase()), "button", "运行中的徽标必须是可点击按钮");
    assert.equal(await runningBadge.locator(".pet-bubble-stop-square").count(), 1, "运行中必须显示实心方块");
    await runningBadge.click();
    await petWindow.waitForTimeout(250);
    assert.equal(await petWindow.evaluate(() => window.__fixtureStoppedTool), "qoder", "点方块必须结束对应软件进程");
    assert.equal(
      await petWindow.getByTestId("pet-bubble-expand").locator("svg").count(),
      1,
      "右上角展开按钮必须是 Windows 放大图标",
    );
    const stackBox = await petWindow.getByTestId("pet-bubble").boundingBox();
    const petLayout = await petWindow.evaluate(() => window.__fixturePetLayout());
    assert(
      stackBox.height <= petLayout.height,
      `气泡堆叠不能被窗口裁掉：${JSON.stringify({ stackBox, petLayout })}`,
    );
    assert.equal(await petWindow.evaluate(() => window.__fixturePetExpanded), false, "默认显示任务气泡而不是完整面板");
    const expandBox = await petWindow.getByTestId("pet-bubble-expand").boundingBox();
    assert(
      expandBox.x + expandBox.width / 2 > stackBox.x + stackBox.width - 40,
      `展开按钮必须贴在气泡右侧：${JSON.stringify({ expandBox, stackBox })}`,
    );
    await petWindow.screenshot({ path: path.join(output, "pet-bubble.png") });
    // 鼠标悬浮：堆叠展开，尾巴移到最下面那个气泡上。
    await petWindow.getByTestId("pet-bubble").hover();
    await petWindow.waitForTimeout(250);
    assert.equal(await petWindow.evaluate(() => window.__fixturePetBubblesExpanded), true, "悬浮必须展开堆叠");
    assert.equal(await petWindow.evaluate(() => window.__fixturePetBubbleCount), 3, "展开必须把气泡数量上报给后端");
    assert(
      !(await petWindow.getByTestId("pet-bubble").evaluate((element) => element.classList.contains("is-compact"))),
      "展开后不再是收起态",
    );
    tailFlags = await bubbleItems.evaluateAll((nodes) => nodes.map((node) => node.classList.contains("is-tail")));
    assert.deepEqual(tailFlags, [false, false, true], `展开后尾巴挂在最下面那个气泡：${tailFlags}`);
    await petWindow.setViewportSize({ width: 468, height: 242 });
    await petWindow.screenshot({ path: path.join(output, "pet-bubble-expanded.png") });
    // 鼠标移开后堆叠必须收起，避免窗口一直占着高位。
    await petWindow.mouse.move(4, 4);
    await petWindow.waitForTimeout(300);
    assert.equal(await petWindow.evaluate(() => window.__fixturePetBubblesExpanded), false, "鼠标移开必须收起堆叠");
    // 关闭按钮默认隐藏，鼠标放到对应气泡上才出现。
    const hiddenDiag = await petWindow.evaluate(() => {
      const item = document.querySelector('[data-testid="pet-bubble-item"]');
      const btn = document.querySelector('[data-testid="pet-bubble-dismiss"]');
      return {
        itemHover: item ? item.matches(":hover") : null,
        btnClass: btn ? btn.className : null,
        btnOpacity: btn ? getComputedStyle(btn).opacity : null,
      };
    });
    assert.equal(hiddenDiag.btnOpacity, "0", `关闭按钮默认必须隐藏：${JSON.stringify(hiddenDiag)}`);
    await bubbleItems.first().hover();
    await petWindow.waitForTimeout(250);
    const dismissDiag = await petWindow.evaluate(() => {
      const item = document.querySelector('[data-testid="pet-bubble-item"]');
      const btn = document.querySelector('[data-testid="pet-bubble-dismiss"]');
      return {
        itemClass: item ? item.className : null,
        itemHover: item ? item.matches(":hover") : null,
        btnClass: btn ? btn.className : null,
        btnOpacity: btn ? getComputedStyle(btn).opacity : null,
      };
    });
    assert.equal(
      await petWindow.getByTestId("pet-bubble-dismiss").first().evaluate((node) => getComputedStyle(node).opacity),
      "1",
      `鼠标放在气泡上必须显示关闭按钮：${JSON.stringify(dismissDiag)}`,
    );
    await petWindow.getByTestId("pet-bubble").hover();
    await petWindow.waitForTimeout(250);
    // 单独关闭一个气泡：悬浮会让堆叠展开、气泡位移，所以点“鼠标当前所在气泡”的关闭按钮。
    await bubbleItems.first().hover();
    await petWindow.waitForTimeout(300);
    await petWindow
      .locator('[data-testid="pet-bubble-item"]:hover [data-testid="pet-bubble-dismiss"]')
      .first()
      .click();
    await petWindow.waitForTimeout(250);
    assert.equal(await bubbleItems.count(), 2, "关闭单个气泡后只移除那一个");
    assert.equal(await petWindow.evaluate(() => window.__fixturePetBubbleCount), 2, "关闭单个气泡必须上报新数量");
    // 屏幕右侧时后端返回 bubble_left，前端切换为“气泡在左、宠物在右”。
    await petWindow.evaluate(() => {
      window.__fixturePetBubbleLeft = true;
      window.__fixturePetBubblesExpanded = false;
      window.__fixtureEventHandlers["pet-layout-changed"]({ payload: window.__fixturePetLayout() });
    });
    assert(await petWindow.getByTestId("pet-root").evaluate((element) => element.classList.contains("is-bubble-left")), "靠屏幕右侧时气泡必须切到左侧");
    await petWindow.setViewportSize({ width: 468, height: 142 });
    await petWindow.screenshot({ path: path.join(output, "pet-bubble-left.png") });
    await petWindow.evaluate(() => {
      window.__fixturePetBubbleLeft = false;
      window.__fixtureEventHandlers["pet-layout-changed"]({ payload: window.__fixturePetLayout() });
    });
    // 逐个关闭剩余气泡后缩回宠物本体；任务徽标把气泡（含单独关闭的）一起恢复。
    for (let index = 0; index < 2; index += 1) {
      // 先把鼠标移开再悬浮，确保每次都会触发新的 mouseenter（按钮才会显示出来）。
      await petWindow.mouse.move(4, 4);
      await petWindow.waitForTimeout(200);
      await petWindow.getByTestId("pet-bubble-item").first().hover();
      await petWindow.waitForTimeout(300);
      await petWindow
        .locator('[data-testid="pet-bubble-item"]:hover [data-testid="pet-bubble-dismiss"]')
        .first()
        .click();
      await petWindow.waitForTimeout(300);
      assert.equal(
        await petWindow.getByTestId("pet-bubble-item").count(),
        1 - index,
        `第 ${index + 1} 次关闭后剩余气泡数量不对`,
    );
    }
    await petWindow.getByTestId("pet-bubble").waitFor({ state: "hidden" });
    assert.equal(await petWindow.evaluate(() => window.__fixturePetBubbleHidden), true, "关闭全部气泡必须同步窗口布局");
    await petWindow.getByTestId("pet-task-badge").click();
    await petWindow.getByTestId("pet-bubble").waitFor();
    assert.equal(await petWindow.evaluate(() => window.__fixturePetBubbleHidden), false, "任务徽标必须恢复气泡");
    assert.equal(await petWindow.getByTestId("pet-bubble-item").count(), 3, "恢复时被单独关闭的气泡也要回来");
    // 从气泡展开完整面板，继续验证状态、时间与定向操作。
    await petWindow.setViewportSize({ width: 468, height: 242 });
    await petWindow.getByTestId("pet-bubble-expand").click();
    await petWindow.setViewportSize({ width: 468, height: 372 });
    await petWindow.getByTestId("pet-hud").waitFor();
    assert.equal(await petWindow.evaluate(() => window.__fixturePetExpanded), true, "展开按钮必须恢复完整 HUD");
    const hudText = await petWindow.getByTestId("pet-hud").innerText();
    assert(hudText.includes("Qoder CLI") && hudText.includes("Codex Desktop"), `HUD 必须前置显示 AI 软件名：${hudText}`);
    assert(hudText.includes("清理界面乱码与提交历史") && hudText.includes("完善桌宠任务列表"), `HUD 必须显示具体任务内容：${hudText}`);
    assert(hudText.includes("2 个任务") && hudText.includes("已完成"), `HUD 必须保留状态与任务数量：${hudText}`);
    await petWindow.screenshot({ path: path.join(output, "pet-hud.png") });
    const qoderPetTask = petWindow.getByTestId("pet-task-row").filter({ hasText: "清理界面乱码与提交历史" });
    await qoderPetTask.click();
    await qoderPetTask.getByTestId("pet-task-detail").waitFor();
    await qoderPetTask.getByRole("button", { name: "定位", exact: true }).click();
    await petWindow.getByRole("status").filter({ hasText: "已打开任务 sess-1" }).waitFor();
    assert.deepEqual(await petWindow.evaluate(() => window.__fixtureOpenedTask), { toolId: "qoder", sessionId: "sess-1" }, "HUD 定位必须下发对应任务标识");
    const codexPetTask = petWindow.getByTestId("pet-task-row").filter({ hasText: "完善桌宠任务列表" });
    await codexPetTask.click();
    await codexPetTask.getByTestId("pet-task-detail").waitFor();
    await codexPetTask.getByRole("button", { name: "打开任务", exact: true }).click();
    await petWindow.getByRole("status").filter({ hasText: "已打开任务 sess-codex" }).waitFor();
    assert.deepEqual(await petWindow.evaluate(() => window.__fixtureOpenedTask), { toolId: "codex_desktop", sessionId: "sess-codex" }, "HUD 必须把指定 Codex 任务交给后端深链");
    await codexPetTask.getByRole("button", { name: "项目", exact: true }).click();
    await petWindow.getByRole("status").filter({ hasText: "已打开项目目录" }).waitFor();
    assert.equal(await petWindow.evaluate(() => window.__fixtureOpenedProject), "D:\\Java\\GitHub\\llm-auto", "HUD 项目操作必须下发任务项目路径");
    await qoderPetTask.click();
    await qoderPetTask.getByTestId("pet-task-detail").waitFor();
    await qoderPetTask.getByRole("button", { name: "结束", exact: true }).click();
    await petWindow.getByRole("status").filter({ hasText: "已结束 qoder" }).waitFor();
    assert.equal(await petWindow.evaluate(() => window.__fixtureStoppedTool), "qoder", "HUD 结束操作必须定向到任务对应的 AI 软件");
    // 收起完整面板后回到气泡态。
    await petWindow.getByTestId("pet-collapse-button").click();
    await petWindow.getByTestId("pet-hud").waitFor({ state: "hidden" });
    await petWindow.setViewportSize({ width: 468, height: 140 });
    await petWindow.getByTestId("pet-bubble").waitFor();
    assert.equal(await petWindow.evaluate(() => window.__fixturePetExpanded), false, "收起面板必须回到任务气泡");
    await petWindow.getByTestId("pet-stage").click();
    await petWindow.waitForTimeout(250);
    assert.equal(await petWindow.evaluate(() => window.__fixtureFocusedSection), "stats", "单击宠物本体必须跳转到用量页");
    assert.equal(await petWindow.evaluate(() => window.__fixtureDragStarted ?? false), false, "短按点击不应触发窗口拖动");
    // 轻移超过阈值必须立即开始拖动，不再依赖“按住 160ms 且指针不能离开宠物区域”。
    await petWindow.evaluate(() => {
      window.__fixturePetBubbleLeft = false;
      window.__fixtureDragStarted = false;
      window.__fixtureDragStarts = 0;
    });
    const dragBox = await petWindow.getByTestId("pet-stage").boundingBox();
    assert(dragBox, "宠物区域必须可用于拖动回归");
    const dragX = dragBox.x + dragBox.width / 2;
    const dragY = dragBox.y + dragBox.height / 2;
    await petWindow.mouse.move(dragX, dragY);
    await petWindow.mouse.down();
    await petWindow.mouse.move(dragX + 8, dragY, { steps: 2 });
    await petWindow.waitForTimeout(50);
    assert.equal(await petWindow.evaluate(() => window.__fixtureDragStarted), true, "移动超过阈值必须启动拖动");
    assert.equal(await petWindow.evaluate(() => window.__fixtureDragStarts), 1, "一次拖动只能发起一次 start_dragging");
    // 拖动期间即使后端返回左右切换，也要等窗口停稳后再应用，避免桌宠来回闪动。
    await petWindow.evaluate(() => {
      window.__fixturePetBubbleLeft = true;
      window.__fixtureEventHandlers["pet-layout-changed"]({ payload: window.__fixturePetLayout() });
    });
    assert.equal(
      await petWindow.getByTestId("pet-root").evaluate((element) => element.classList.contains("is-bubble-left")),
      false,
      "拖动过程中不得切换气泡方向",
    );
    await petWindow.mouse.up();
    await petWindow.waitForTimeout(260);
    assert.equal(
      await petWindow.getByTestId("pet-root").evaluate((element) => element.classList.contains("is-bubble-left")),
      true,
      "拖动停止后必须应用最终左右布局",
    );
    await petWindow.evaluate(() => {
      window.__fixturePetBubbleLeft = false;
      window.__fixtureEventHandlers["pet-layout-changed"]({ payload: window.__fixturePetLayout() });
    });
    // 右键弹出的是系统原生菜单（由 Rust 侧构建与消费），这里断言请求参数正确。
    await petWindow.getByTestId("pet-root").click({ button: "right" });
    await petWindow.waitForTimeout(250);
    const menuRequest = await petWindow.evaluate(() => window.__fixturePetMenu ?? null);
    assert(menuRequest !== null, "右键必须请求原生菜单（页面内菜单在极小窗口会显示不全）");
    assert.equal(menuRequest.slug, "snow-plum-lillia", "菜单必须带上当前宠物以便勾选");
    assert.equal(menuRequest.paused, false, "菜单必须带上暂停状态以显示正确文案");
    assert.equal(menuRequest.expanded, false, "菜单必须带上气泡/面板状态以显示正确文案");
    // 模拟原生菜单动作：切换宠物 → 持久化并重新加载资源。
    await petWindow.evaluate(() => {
      window.__fixturePetStatus.installed_pets.push({ slug: "moon-rabbit", display_name: "Moon Rabbit", description: null, version: "0.9.0", spritesheet_file: "spritesheet.webp", directory: "C:/Users/fixture/.petdex/pets/moon-rabbit" });
      window.__fixtureEventHandlers["pet-menu-action"]({ payload: { action: "select-pet", slug: "moon-rabbit" } });
    });
    assert.equal(await petWindow.evaluate(() => localStorage.getItem("llm-gateway-pet-slug")), "moon-rabbit", "菜单选择宠物必须持久化");
    await petWindow.waitForTimeout(400);
    assert.equal(await petWindow.evaluate(() => window.__fixturePetAssetSlug), "moon-rabbit", "切换宠物后必须重新加载对应资源");
    await petContext.close();
    assert.deepEqual(errors, []);
    const preview = await browser.newPage();
    await preview.goto(baseUrl);
    await preview.getByRole("heading", { name: "浏览器预览已隔离", exact: true }).waitFor();
    assert.equal(await preview.locator(".provider-card").count(), 0);
    console.log(`UI_SMOKE_OK: discovery, defaults, overrides, deduplication, sessions, switching races, compression, backup display, quota/expiry, first-use guidance, persisted skip/completion, manual search, offline HTML, themes, startup splash, pet HUD/actions, async page races, polling feedback, exact cache settings, VPN controls, external VPN status, official kernel install/rollback, redacted local diagnostics, account benefits/claim results/tokens/history, account runtime options/binding, responsive layouts and preview isolation; screenshots=${output}`);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
