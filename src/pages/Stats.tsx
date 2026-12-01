import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import ClientUsagePanel from "./ClientUsagePanel";
import { useClientUsageReview, type ClientUsageReviewNavigation } from "./ClientUsageReview";
import RequestTimingSummary from "./RequestTimingSummary";
import RequestGenerationSummary from "./RequestGenerationSummary";
import RequestObservationContext from "./RequestObservationContext";
import RequestTimingDetails, { projectRequestTiming } from "./RequestTiming";
import RequestControlModes from "./RequestControlModes";
import RequestGeneration from "./RequestGeneration";
import NativeUsagePanel, { isUnverifiedPersonalUsage, NativeRequestUsage } from "./NativeUsagePanel";
import AuditUsageV2, { AuditBodyStatus, V2Count } from "./AuditUsageV2";
import RequestFeedback from "./RequestFeedback";
import RequestDecision from "./RequestDecision";
import FeedbackCoverage from "./FeedbackCoverage";
import ConversationFeedback, { conversationFilterScope } from "./ConversationFeedback";
import { useConversationVerdictOwner, type ConversationVerdictOwner } from "./conversationLease";
import { api, AuditFilter, AuditPageV2, FeedbackCoverage as Coverage, formatMoney, SpendBucket, SpendByDimension, SpendDaily, StatsOverviewV2, TokenCalibration, UsageStatsV2 } from "../api";

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function formatNumber(value: number | null | undefined) {
  return value == null || !Number.isFinite(value) ? "未知" : new Intl.NumberFormat("zh-CN").format(value);
}

function formatTime(timestamp: number) {
  return new Date(timestamp * 1000).toLocaleTimeString();
}

/** 分币种金额；没有任何计价请求时明确显示「未计价」，不显示成 0。 */
function MoneyLines({ buckets, empty }: { buckets: SpendBucket[]; empty: string }) {
  if (buckets.length === 0) return <span className="muted spend-empty">{empty}</span>;
  return (
    <span className="money-lines">
      {buckets.map((bucket) => (
        <span className="money-line" key={bucket.currency}>
          <strong>{formatMoney(bucket.cost, bucket.currency)}</strong>
          <span className="muted">{formatNumber(bucket.requests)} 次请求</span>
        </span>
      ))}
    </span>
  );
}

function dimensionRows(rows: SpendByDimension[], showModel: boolean) {
  return rows.map((row, index) => (
    <tr key={`${row.provider_id}-${row.model ?? ""}-${row.currency}-${index}`}>
      <td>{row.provider}</td>
      {showModel && <td className="mono breakable">{row.model ?? "-"}</td>}
      <td>{row.currency.toUpperCase()}</td>
      <td>{formatNumber(row.requests)}</td>
      <td>{formatNumber(row.prompt_tokens)} / {formatNumber(row.completion_tokens)}</td>
      <td>{formatMoney(row.cost, row.currency)}</td>
    </tr>
  ));
}

function projectAttempt(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.provider !== "string" || typeof raw.model !== "string") return null;
  const unsigned = (candidate: unknown) => typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0 ? candidate : null;
  return {
    provider_id: typeof raw.provider_id === "string" ? raw.provider_id : "",
    provider: raw.provider,
    model: raw.model,
    status: unsigned(raw.status),
    latency_ms: unsigned(raw.latency_ms),
    reason: typeof raw.reason === "string" ? raw.reason : null,
    ok: typeof raw.ok === "boolean" ? raw.ok : null,
    retryable: typeof raw.retryable === "boolean" ? raw.retryable : null,
    timing: raw.timing,
    generation: raw.generation,
    wire_modes: raw.wire_modes,
    observation_context: raw.observation_context,
  };
}

function attemptStatus(record: NonNullable<ReturnType<typeof projectAttempt>>) {
  const timing = projectRequestTiming(record.timing);
  if (timing) {
    if (timing.terminal === "completed") {
      // An observed HTTP completion does not override a failed outer attempt.
      if (record.ok === false) return <span className="tag err">{record.status == null ? "失败" : `${record.status} · 失败`}</span>;
      return <span className="tag ok">完成</span>;
    }
    if (timing.terminal === "failed") return <span className="tag err">失败</span>;
    if (timing.terminal === "cancelled") return <span className="tag warn">已取消</span>;
    if (timing.terminal === "incomplete") return <span className="tag err">未完整结束</span>;
    return <span className="tag warn">观察未结束</span>;
  }
  if (record.ok) return <span className="tag ok">选路成功</span>;
  if (record.ok === null) return <span className="tag warn">结果未知</span>;
  if (record.status === null) return <span className="tag err">失败</span>;
  return <span className="tag err">{record.status}</span>;
}

function attemptList(attempts: unknown) {
  const records = Array.isArray(attempts) ? attempts.map(projectAttempt).filter(record => record !== null) : [];
  if (records.length === 0) {
    return <div className="empty attempt-empty">该请求没有尝试明细（可能是旧版本记录）。</div>;
  }
  return (
    <ol className="attempt-chain">
      {records.map((record, index) => (
        <li key={`${record.provider_id}-${record.model}-${index}`}>
          <span className="attempt-index">{index + 1}</span>
          <span className="attempt-target mono breakable">{record.provider} · {record.model}</span>
          {attemptStatus(record)}
          <span className="muted">记录耗时 {record.latency_ms == null ? "未知" : `${record.latency_ms}ms`}</span>
          {record.reason && <span className="muted breakable attempt-reason">{record.reason}</span>}
          {record.ok === false && record.retryable === false && <span className="tag warn">已停止降级</span>}
          <RequestTimingDetails value={record.timing}/>
          <RequestGeneration value={record.generation} attemptOk={record.ok === true} completed={projectRequestTiming(record.timing)?.terminal === "completed"} mode={projectRequestTiming(record.timing)?.mode ?? null}/>
          <RequestControlModes value={record.wire_modes}/>
          <RequestObservationContext value={record.observation_context} providerId={record.provider_id}/>
        </li>
      ))}
    </ol>
  );
}

export default function StatsPage(navigation: ClientUsageReviewNavigation) {
  // A pending native review owns its lease until it settles, even across navigation.
  // Unmount the rest of Stats on departure so polling and exports keep their lifecycle.
  const review = useClientUsageReview(navigation);
  const verdictOwner = useConversationVerdictOwner(navigation);
  // The final tab can stay active when two native navigation intents are batched.
  return navigation.active ? <StatsContent key={navigation.navigationEpoch} review={review} verdictOwner={verdictOwner}/> : null;
}

function StatsContent({review,verdictOwner}: {review: ReactNode;verdictOwner:ConversationVerdictOwner}) {
  const [stats, setStats] = useState<StatsOverviewV2 | null>(null);
  const [calibrations, setCalibrations] = useState<TokenCalibration[]>([]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: "err" | "ok"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const loadRef = useRef<() => Promise<void>>(async () => {});
  const mounted = useRef(false);
  const lifecycle = useRef(0);
  const calibrationRevision = useRef(0);

  // ---------- B3 审计筛选 ----------
  //
  // 筛选条件与「本页条数 / 命中总数 / 还有更多」都放在这里。
  const [filter, setFilter] = useState<AuditFilter>({});
  const filterIntent = useRef({filter, scopeEpoch: 0});
  const [coverage, setCoverage] = useState<{value: Coverage | null; filter: AuditFilter; error: string | null} | null>(null);
  const [auditRead, setAuditRead] = useState<{filter: AuditFilter; page: AuditPageV2 | null; failed: boolean} | null>(null);
  const [usageRead, setUsageRead] = useState<{filter: AuditFilter; value: UsageStatsV2 | null} | null>(null);
  const [exporting, setExporting] = useState(false);
  const [fromTime, setFromTime] = useState("");
  const [toTime, setToTime] = useState("");
  const [timeError, setTimeError] = useState<string | null>(null);
  const pageOffset = filter.offset ?? 0;
  // Object identity distinguishes a new A in an A → B → A filter change.
  const currentAudit = auditRead?.filter === filter ? auditRead : null;
  const rows = currentAudit?.page?.rows ?? [];
  const total = currentAudit?.page?.total;
  const truncated = currentAudit?.page?.truncated ?? false;
  const canExport = !exporting && !currentAudit?.failed && (total ?? 0) > 0 && !timeError;

  const applyFilter = (next: AuditFilter) => {
    const previous = filterIntent.current;
    const changed = conversationFilterScope(previous.filter) !== conversationFilterScope(next);
    // Fence the old selection before React commits; A → B → A still needs a fresh view.
    if (changed) verdictOwner.clearSelection();
    filterIntent.current = {filter: next, scopeEpoch: previous.scopeEpoch + (changed ? 1 : 0)};
    setFilter(next);
  };
  // A changed filter starts at the first audit page.
  const patchFilter = (next: Partial<AuditFilter>) => applyFilter({ ...filterIntent.current.filter, ...next, offset: 0 });

  const changeTimes = (from: string, to: string) => {
    setFromTime(from); setToTime(to);
    const start = from ? new Date(from).getTime() / 1000 : null;
    const end = to ? new Date(to).getTime() / 1000 : null;
    if ((start !== null && !Number.isFinite(start)) || (end !== null && !Number.isFinite(end)) ||
        (start !== null && end !== null && start > end)) {
      setTimeError("时间范围无效或开始时间晚于结束时间；列表仍显示上次有效筛选结果。"); return;
    }
    setTimeError(null);
    patchFilter({ from_ts: start, to_ts: end });
  };
  useEffect(() => { setExpanded(null); }, [filter]);

  const load = () => loadRef.current();

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      lifecycle.current++;
    };
  }, []);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    let timer: number | undefined;
    const loadCurrent = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      setRefreshing(true);
      const revision = calibrationRevision.current;
      try {
        const [overview, audit, calibration, feedback, usage] = await Promise.allSettled([
          api.statsOverviewV2(),
          api.queryRequestsV2({ ...filter, limit: 120 }),
          api.listTokenCalibrations(),
          api.feedbackCoverage(filter),
          api.usageStatsV2(filter),
        ] as const);
        if (!active) return;
        setCoverage({filter,value:feedback.status === "fulfilled" ? feedback.value : null,error:feedback.status === "rejected" ? "人工反馈覆盖读取失败；未显示为零。" : null});
        setAuditRead(previous => audit.status === "fulfilled"
          ? {filter, page:audit.value, failed:false}
          : {filter, page:previous?.filter === filter ? previous.page : null, failed:true});
        setUsageRead({filter, value:usage.status === "fulfilled" ? usage.value : null});
        if (overview.status === "fulfilled" && audit.status === "fulfilled" && calibration.status === "fulfilled" && usage.status === "fulfilled") {
          setStats(overview.value);
          if (revision === calibrationRevision.current) setCalibrations(calibration.value);
          setLoadError(null);
        } else {
          const failed = [overview, audit, calibration, usage].find(result => result.status === "rejected");
          if (failed?.status === "rejected") setLoadError(`加载统计失败：${errorText(failed.reason)}`);
        }
      } catch (error) {
        if (active) setLoadError(`加载统计失败：${errorText(error)}`);
      } finally {
        inFlight = false;
        if (active) setRefreshing(false);
      }
    };
    const poll = async () => {
      await loadCurrent();
      if (active) timer = window.setTimeout(() => void poll(), 5000);
    };
    loadRef.current = loadCurrent;
    void poll();
    return () => {
      active = false;
      window.clearTimeout(timer);
      if (loadRef.current === loadCurrent) loadRef.current = async () => {};
    };
  }, [filter]);

  /**
   * 导出当前筛选条件下的**全部**命中记录。
   *
   * 路径由用户选（系统保存对话框）。不自己拼一个「下载目录」路径 ——
   * 桌面应用里用户对「文件去哪了」的预期只有他自己知道。
   */
  const exportAudit = async (format: "jsonl" | "csv") => {
    if (!canExport) return;
    const exportFilter = { ...filter, offset: 0, limit: null };
    const version = lifecycle.current;
    const isCurrent = () => mounted.current && lifecycle.current === version;
    setExporting(true);
    setMsg(null);
    try {
      const dest = await api.pickSavePath({
        defaultPath: `llm-gateway-audit.${format}`,
        filters:
          format === "csv"
            ? [{ name: "CSV", extensions: ["csv"] }]
            : [{ name: "JSON Lines", extensions: ["jsonl"] }],
      });
      // 用户取消 → 什么都不做，也不报错（取消不是失败）
      if (!dest || !isCurrent()) return;
      const result = await api.exportRequestsV2(exportFilter, format, dest);
      if (!isCurrent()) return;
      setMsg({
        kind: "ok",
        text: `已导出 ${formatNumber(result.written)} 条到 ${result.path}${
          result.columns_doc ? `（列说明：${result.columns_doc}）` : ""
        }`,
      });
    } catch (error) {
      if (isCurrent()) setMsg({ kind: "err", text: `导出失败：${errorText(error)}` });
    } finally {
      if (isCurrent()) setExporting(false);
    }
  };

  const spend = stats?.spend;
  const daily: SpendDaily[] = spend?.daily ?? [];
  const usage = stats?.usage_stats;
  const providerLabels = new Map(stats?.provider_distribution.map(provider => [provider.provider_id, provider.provider]));

  return (
    <div>
      <div className="spread page-heading">
        <div>
          <h2>用量与审计</h2>
          <div className="sub">统计窗口为最近 24 小时，每 5 秒刷新一次；总请求数为保留日志的累计值。花费与按天分布来自本地日聚合表。</div>
        </div>
        <button onClick={() => void load()} disabled={refreshing}>{refreshing ? "刷新中" : "刷新"}</button>
      </div>

      {loadError && <div role="alert" className="msg err">{loadError}</div>}
      {loadError && stats && <p role="status" className="muted">概览仍显示上次成功读取的结果，可能已过期。</p>}
      {msg && <div role={msg.kind === "err" ? "alert" : "status"} className={`msg ${msg.kind}`}>{msg.text}</div>}

      <ClientUsagePanel/>
      {review}
      <NativeUsagePanel usage={usage?.usage_coverage.native_usage} byModel={usage?.by_model.map(item => ({
        provider_id:item.provider_id, provider:providerLabels.get(item.provider_id) ?? item.provider_id ?? "未记录供应商",
        model:item.model, usage:item.usage_coverage.native_usage,
      }))}/>
      <RequestTimingSummary value={stats?.request_timings}/>
      <RequestGenerationSummary value={stats?.request_timings}/>
      <FeedbackCoverage value={coverage?.filter === filter ? coverage.value : null} loading={refreshing} error={coverage?.filter === filter ? coverage.error : null}/>
      <ConversationFeedback filter={filter} scopeEpoch={filterIntent.current.scopeEpoch} verdictOwner={verdictOwner}/>
      <div className="grid4" style={{ marginBottom: 14 }}>
        <div className="stat">
          <div className="k">近 24 小时请求</div>
          <div className="v">{formatNumber(stats?.today_requests)}</div>
          <div className="muted stat-detail">累计 {formatNumber(stats?.total_requests)}</div>
        </div>
        <div className="stat">
          <div className="k">成功率</div>
          <div className="v">{stats ? `${(stats.success_rate * 100).toFixed(1)}%` : "-"}</div>
          <div className="muted stat-detail">成功请求 / 全部请求</div>
        </div>
        <div className="stat">
          <div className="k">平均延迟</div>
          <div className="v">{stats ? `${formatNumber(stats.avg_latency_ms)}ms` : "-"}</div>
          <div className="muted stat-detail">均值 · 有效样本 {formatNumber(stats?.latency_sample_count)}</div>
          <div className="muted stat-detail">P50 {stats?.latency_p50_ms == null ? "未知" : `${formatNumber(stats.latency_p50_ms)}ms`} · P95 {stats?.latency_p95_ms == null ? "未知" : `${formatNumber(stats.latency_p95_ms)}ms`}</div>
        </div>
        <div className="stat">
          <div className="k">故障转移</div>
          <div className="v">{formatNumber(stats?.total_fallbacks)}</div>
          <div className="muted stat-detail">
            {stats ? `${stats.fallback_request_count} 个请求，${(stats.fallback_rate * 100).toFixed(1)}%` : "-"}
          </div>
        </div>
      </div>

      <div className="grid2" style={{ marginBottom: 14 }}>
        <div className="stat">
          <div className="k">输入 token</div>
          <div className="v"><V2Count coverage={usage?.usage_coverage.prompt_tokens}/></div>
          <div className="muted stat-detail">近 24 小时 prompt tokens</div>
        </div>
        <div className="stat">
          <div className="k">输出 token</div>
          <div className="v"><V2Count coverage={usage?.usage_coverage.completion_tokens}/></div>
          <div className="muted stat-detail">近 24 小时 completion tokens</div>
        </div>
      </div>

      <AuditUsageV2 stats={usage} scope="最近 24 小时"/>
      {(usage?.usage_coverage.native_usage.native_requests ?? 0) > 0 && <p className="sub">下方花费沿用本地日聚合口径，不代表平台完整账单；独立调用的 API 参考费用及覆盖见上方最近 24 小时专节。</p>}
      <div className="grid3 spend-cards">
        <div className="stat">
          <div className="k">今日花费</div>
          <div className="v"><MoneyLines buckets={spend?.today ?? []} empty="暂无计价请求" /></div>
          <div className="muted stat-detail">UTC 自然日</div>
        </div>
        <div className="stat">
          <div className="k">近 7 天花费</div>
          <div className="v"><MoneyLines buckets={spend?.days7 ?? []} empty="暂无计价请求" /></div>
          <div className="muted stat-detail">含今日</div>
        </div>
        <div className="stat">
          <div className="k">近 30 天花费</div>
          <div className="v"><MoneyLines buckets={spend?.days30 ?? []} empty="暂无计价请求" /></div>
          <div className="muted stat-detail">含今日</div>
        </div>
      </div>
      {spend && (
        <div className="spend-note muted">
          {spend.note}
          {spend.unpriced_requests_30d > 0 && (
            <span className="unpriced-hint"> 近 30 天还有 {formatNumber(spend.unpriced_requests_30d)} 个请求未计入本地花费：可能缺少价格、缺少用量，或独立账号实际账单未知。本节不包含独立账号的 API 参考费用，详见请求明细。调整模型价格仅影响后续请求，历史记录不会自动重算。</span>
          )}
        </div>
      )}

      {daily.length > 0 && (
        <div className="card table-card">
          <div className="spread" style={{ marginBottom: 10 }}>
            <strong>近 14 天花费</strong>
            <span className="muted" style={{ fontSize: 12 }}>按 UTC 自然日，分币种</span>
          </div>
          <table>
            <thead>
              <tr>
                <th>日期</th>
                <th>币种</th>
                <th>请求</th>
                <th>花费</th>
              </tr>
            </thead>
            <tbody>
              {daily.map((day, index) => (
                <tr key={`${day.day}-${day.currency}-${index}`}>
                  <td className="mono">{day.day}</td>
                  <td>{day.currency.toUpperCase()}</td>
                  <td>{formatNumber(day.requests)}</td>
                  <td>{formatMoney(day.cost, day.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card table-card">
        <div className="spread" style={{ marginBottom: 10 }}>
          <strong>供应商调用分布</strong>
          <span className="muted" style={{ fontSize: 12 }}>最近 24 小时</span>
        </div>
        {!stats || stats.provider_distribution.length === 0 ? (
          <div className="empty">暂无已路由请求</div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>供应商</th>
                <th>请求</th>
                <th>成功</th>
                <th>输入 token</th>
                <th>输出 token</th>
                <th>降级尝试</th>
              </tr>
            </thead>
            <tbody>
              {stats.provider_distribution.map((provider) => (
                <tr key={provider.provider_id ?? provider.provider}>
                  <td>{provider.provider}</td>
                  <td>{formatNumber(provider.requests)}</td>
                  <td>{formatNumber(provider.successful_requests)}</td>
                  <td><V2Count coverage={usage?.by_provider.find(item => item.provider_id === provider.provider_id)?.usage_coverage.prompt_tokens}/></td>
                  <td><V2Count coverage={usage?.by_provider.find(item => item.provider_id === provider.provider_id)?.usage_coverage.completion_tokens}/></td>
                  <td>{formatNumber(provider.fallback_attempts)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <div className="spread" style={{ marginBottom: 10 }}>
          <strong id="provider-spend-title">近 30 天花费 · 按供应商</strong>
          <span className="muted" style={{ fontSize: 12 }}>只统计配置了价格的模型</span>
        </div>
        {/* Keep the heading outside the table's horizontal scroll area. */}
        {!spend || spend.by_provider.length === 0 ? (
          <div className="empty">暂无计价请求。为模型填写价格后才会显示金额。</div>
        ) : (
          <div className="provider-spend-scroll" role="region" aria-labelledby="provider-spend-title" tabIndex={0}>
            <table className="provider-spend-table">
              <thead>
                <tr>
                  <th>供应商</th>
                  <th>币种</th>
                  <th>请求</th>
                  <th>Token（输入 / 输出）</th>
                  <th>花费</th>
                </tr>
              </thead>
              <tbody>{dimensionRows(spend.by_provider, false)}</tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card">
        <div className="spread" style={{ marginBottom: 10 }}>
          <strong id="model-spend-title">近 30 天花费 · 按模型</strong>
          <span className="muted" style={{ fontSize: 12 }}>只统计配置了价格的模型</span>
        </div>
        {!spend || spend.by_model.length === 0 ? (
          <div className="empty">暂无计价请求。为模型填写价格后才会显示金额。</div>
        ) : (
          <div className="model-spend-scroll" role="region" aria-labelledby="model-spend-title" tabIndex={0}>
            <table className="model-spend-table">
              <thead>
                <tr>
                  <th>供应商</th>
                  <th>模型</th>
                  <th>币种</th>
                  <th>请求</th>
                  <th>Token（输入 / 输出）</th>
                  <th>花费</th>
                </tr>
              </thead>
              <tbody>{dimensionRows(spend.by_model, true)}</tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card table-card">
        <div className="spread" style={{ marginBottom: 10 }}>
          <strong id="calibration-title">Token 计数校准</strong>
          <div className="row">
            <span className="muted" style={{ fontSize: 12 }}>比值 = 上游实际 / 本地估算，用于让上下文预算贴近真实口径</span>
            <button
              className="ghost"
              disabled={!calibrations.length}
              onClick={() => {
                if (!window.confirm("清空校准样本后，估算会回到未校准状态（比值 1.0），直到积累新样本。确定继续吗？")) return;
                const version = lifecycle.current;
                const isCurrent = () => mounted.current && lifecycle.current === version;
                void (async () => {
                  try {
                    const removed = await api.clearTokenCalibrations();
                    if (!isCurrent()) return;
                    calibrationRevision.current++;
                    setCalibrations([]);
                    setMsg({ kind: "ok", text: `已清空 ${removed} 条校准记录` });
                  } catch (error) {
                    if (isCurrent()) setMsg({ kind: "err", text: `清空校准失败：${errorText(error)}` });
                  }
                })();
              }}
            >
              重置校准
            </button>
          </div>
        </div>
        {calibrations.length === 0 ? (
          <div className="empty">还没有可用于校准的样本。发出几次成功请求后，这里会显示每个模型的估算偏差。</div>
        ) : (
          <div className="calibration-table-scroll" role="region" aria-labelledby="calibration-title" tabIndex={0}>
            <table className="calibration-table">
              <thead>
                <tr>
                  <th>供应商</th>
                  <th>模型</th>
                  <th>样本</th>
                  <th>比值</th>
                  <th>最近更新</th>
                </tr>
              </thead>
              <tbody>
                {calibrations.map((row) => (
                  <tr key={`${row.provider_id}-${row.model}`}>
                    <td className="breakable">{row.provider_id}</td>
                    <td className="mono breakable">{row.model}</td>
                    <td>{formatNumber(row.samples)}</td>
                    <td>{row.ratio.toFixed(2)}×</td>
                    <td className="muted" style={{ fontSize: 11 }}>{new Date(row.updated_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="card audit-table-card">
        <strong>最近请求</strong>
        {/* B3 审计筛选。放在表格上方而不是折叠面板里：
            筛选条件看不见时，用户会以为「记录变少了」而不是「被筛掉了」。 */}
        <div className="audit-filters" style={{ marginTop: 10 }}>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <label className="audit-field">
              <span>供应商</span>
              <input
                id="audit-provider"
                placeholder="全部"
                value={filter.provider ?? ""}
                onChange={(event) => patchFilter({ provider: event.target.value || null })}
              />
            </label>
            <label className="audit-field">
              <span>模型</span>
              <input
                id="audit-model"
                placeholder="全部"
                value={filter.model ?? ""}
                onChange={(event) => patchFilter({ model: event.target.value || null })}
              />
            </label>
            <label className="audit-field">
              <span>状态</span>
              <input
                id="audit-status"
                placeholder="2xx / 4xx / 429"
                value={filter.status ?? ""}
                onChange={(event) => patchFilter({ status: event.target.value || null })}
              />
            </label>
            <label className="audit-field">
              <span>币种</span>
              <input
                id="audit-currency"
                placeholder="全部"
                value={filter.currency ?? ""}
                onChange={(event) => patchFilter({ currency: event.target.value || null })}
              />
            </label>
            <label className="audit-field">
              <span>成本下限</span>
              <input
                id="audit-min-cost"
                type="number"
                step="0.01"
                placeholder="不限"
                value={filter.min_cost ?? ""}
                onChange={(event) =>
                  patchFilter({
                    min_cost: event.target.value === "" ? null : Number(event.target.value),
                  })
                }
              />
            </label>
            <label className="audit-field">
              <span>成本上限</span>
              <input
                id="audit-max-cost"
                type="number"
                step="0.01"
                placeholder="不限"
                value={filter.max_cost ?? ""}
                onChange={(event) =>
                  patchFilter({
                    max_cost: event.target.value === "" ? null : Number(event.target.value),
                  })
                }
              />
            </label>
            <label className="audit-check">
              <input
                id="audit-only-errors"
                type="checkbox"
                checked={filter.only_errors ?? false}
                onChange={(event) => patchFilter({ only_errors: event.target.checked })}
              />
              <span>只看有错误</span>
            </label>
            <label className="audit-check">
              <input
                id="audit-only-fallbacks"
                type="checkbox"
                checked={filter.only_fallbacks ?? false}
                onChange={(event) => patchFilter({ only_fallbacks: event.target.checked })}
              />
              <span>只看降级过</span>
            </label>
            <label className="audit-field"><span>开始时间（本机时区）</span>
              <input id="audit-from-time" type="datetime-local" value={fromTime} onChange={e => changeTimes(e.target.value, toTime)}/>
            </label>
            <label className="audit-field"><span>结束时间（本机时区）</span>
              <input id="audit-to-time" type="datetime-local" value={toTime} onChange={e => changeTimes(fromTime, e.target.value)}/>
            </label>
            <button
              id="audit-reset"
              className="ghost"
              disabled={refreshing}
              onClick={() => { applyFilter({}); setFromTime(""); setToTime(""); setTimeError(null); }}
            >
              重置筛选
            </button>
            <button
              id="audit-export-jsonl"
              disabled={!canExport}
              onClick={() => void exportAudit("jsonl")}
            >
              导出 JSONL
            </button>
            <button
              id="audit-export-csv"
              disabled={!canExport}
              onClick={() => void exportAudit("csv")}
            >
              导出 CSV
            </button>
          </div>
          {timeError && <p role="alert" className="msg err">{timeError}</p>}
          <div className="row" style={{ marginTop: 10 }}>
            <button id="audit-prev" disabled={refreshing || pageOffset === 0 || !!timeError} onClick={() => applyFilter({ ...filterIntent.current.filter, offset: Math.max(0, pageOffset - 120) })}>上一页</button>
            <button id="audit-next" disabled={refreshing || !truncated || !!timeError} onClick={() => applyFilter({ ...filterIntent.current.filter, offset: pageOffset + 120 })}>下一页</button>
            <span role="status">{total === undefined ? (currentAudit?.failed ? "审计列表读取失败" : "正在读取当前筛选") : <>当前 {rows.length ? `${formatNumber(pageOffset + 1)}–${formatNumber(pageOffset + rows.length)}` : "0"} / 共 {formatNumber(total)} 条</>}</span>
          </div>
          <div className="sub" style={{ marginTop: 6, marginBottom: 0 }}>
            {/* 命中总数必须露出来：只看当前 120 条会让人以为「一共就这么点」。 */}
            命中 <strong>{formatNumber(total)}</strong> 条
            {truncated && <>（每页最多 120 条，可继续翻页）</>}
            。原始导出涵盖完整筛选范围；存在超限或无法读取的正文时不会写入文件。
          </div>
        </div>
        {currentAudit?.failed && currentAudit.page && <p className="muted">审计列表仍显示上次读取的结果。</p>}
        <AuditUsageV2 stats={usageRead?.filter === filter ? usageRead.value : null} scope="当前筛选"/>
        <div style={{ marginTop: 10 }}>
          {!currentAudit?.page ? null : rows.length === 0 ? (
            <div className="empty">暂无记录</div>
          ) : (
            <div className="audit-table-scroll" role="region" aria-label="最近请求表格" tabIndex={0}><table className="requests-table">
              <thead>
                <tr>
                  <th style={{ width: 76 }}>时间</th>
                  <th>调用方</th>
                  <th>请求模型</th>
                  <th>实际路由</th>
                  <th style={{ width: 68 }}>状态</th>
                  <th style={{ width: 82 }}>延迟</th>
                  <th className="audit-reading-column">Token（输入 / 输出）</th>
                  <th className="audit-reading-column">花费</th>
                  <th className="audit-reading-column">计价档位</th>
                  <th style={{ width: 70 }}>降级</th>
                  <th>错误</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((request, index) => {
                  const validId = Number.isSafeInteger(request.id) && request.id > 0;
                  const rowKey = validId ? `audit-${request.id}` : `legacy-${request.ts}-${index}`;
                  const isExpanded = expanded === rowKey;
                  const hasAttempts = Array.isArray(request.attempts) && request.attempts.length > 0;
                  const nativeUsage = request.usage_evidence.kind === "native" ? request.usage_evidence.native : undefined;
                  const personalUnverified = isUnverifiedPersonalUsage(nativeUsage);
                  return (
                    <Fragment key={rowKey}>
                      <tr
                        className={hasAttempts || validId ? "request-row clickable" : "request-row"}
                        onClick={() => (hasAttempts || validId) && setExpanded(isExpanded ? null : rowKey)}
                      >
                        <td className="muted" style={{ fontSize: 11 }}>{formatTime(request.ts)}</td>
                        <td className="mono muted"><span className="audit-identifier">{request.client ?? "-"}</span></td>
                        <td className="mono"><span className="audit-identifier">{request.requested_model}</span></td>
                        <td className="mono muted">
                          <span className="audit-identifier">{request.routed_provider ? `${request.routed_provider}/${request.routed_model ?? "-"}` : "-"}</span>
                        </td>
                        <td>
                          {request.status === null ? (
                            <span className="tag warn">-</span>
                          ) : (
                            <span className={`tag ${request.status < 400 ? "ok" : "err"}`}>{request.status}</span>
                          )}
                        </td>
                        <td>{request.latency_ms === null ? "-" : `${request.latency_ms}ms`}</td>
                        <td>
                          {formatNumber(personalUnverified ? null : nativeUsage?.prompt_tokens)} / {formatNumber(personalUnverified ? null : nativeUsage?.completion_tokens)}
                          <div><AuditBodyStatus body={request.attempts_body} kind={request.usage_evidence.kind}/></div>
                          {request.estimated_prompt_tokens !== null && (
                            <span className="muted" style={{ fontSize: 10 }} title="本地估算值；与左侧实际值对比即可看出估算偏差">
                              {" "}（估 {formatNumber(request.estimated_prompt_tokens)}）
                            </span>
                          )}
                          {nativeUsage && <NativeRequestUsage usage={nativeUsage}/>}
                        </td>
                        <td>
                          {nativeUsage && !personalUnverified ? <span className="muted">API 参考费用见用量明细</span> : <span className="muted">用量／费用未核验</span>}
                        </td>
                        <td className="muted breakable" style={{ fontSize: 11 }}>{personalUnverified ? "无可信用量或费用收据" : nativeUsage ? "请求时参考单价" : "未知"}</td>
                        <td>
                          {hasAttempts || validId ? (
                            <button type="button" className="ghost attempt-toggle" aria-expanded={isExpanded} aria-label={validId ? `任务反馈与请求明细 ${request.id}` : undefined}>
                              {request.fallback_attempts} · {isExpanded ? "收起" : "明细"}
                            </button>
                          ) : request.fallback_attempts}
                        </td>
                        <td className="muted breakable">{request.error ?? ""}</td>
                      </tr>
                      {isExpanded && (
                        <tr className="attempt-row">
                          <td colSpan={11}>
                            <div className="attempt-title">降级链（按尝试顺序）</div>
                            {attemptList(request.attempts)}
                            <RequestDecision value={request.route_decision}/>
                            {validId ? <RequestFeedback requestId={request.id} onDiscard={() => {
                              if (mounted.current) setMsg({kind: "err", text: "详情已关闭，未保存的反馈未写入；原记录未改。"});
                            }}/> : <p className="muted">该记录没有可安全编辑的请求编号，不能保存反馈。</p>}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table></div>
          )}
        </div>
      </div>
    </div>
  );
}
