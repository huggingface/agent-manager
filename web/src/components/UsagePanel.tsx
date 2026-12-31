import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../api';
import type { PeriodUsageBreakdown, ProviderUsage, Traces, TraceStats, UsageTokenBreakdown } from '../api';
import {
  DEFAULT_TRACE_SORT,
  firstTraceSortDirection,
  visibleTraceSessions,
  type TraceSort,
  type TraceSortKey,
} from '../lib/usageTraces';
import { beginUsageRequest, getCachedUsage, isProviderUsageCacheFresh, mergeProviderUsage } from '../lib/usageStore';
import { buildTopBarUsage, fmtAgo, fmtDetailCost, USAGE_PROVIDERS } from '../lib/topbarUsage';
import { AccountQuotaSummary } from './UsageSummary';
import Logo from './Logo';
import UsageOverview, { fmtCost, fmtTok } from './UsageOverview';

const PROVS = USAGE_PROVIDERS;

const TRACE_COLUMNS: { key: TraceSortKey; label: string }[] = [
  { key: 'agent', label: 'agent' },
  { key: 'turns', label: 'turns' },
  { key: 'prompts', label: 'prompts' },
  { key: 'tools', label: 'tools' },
  { key: 'web', label: 'web' },
  { key: 'tokensIn', label: 'tok in' },
  { key: 'tokensOut', label: 'tok out' },
  { key: 'lastTs', label: 'last active' },
];

const topTools = (tools: Record<string, number>) =>
  Object.entries(tools).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${v}`).join(' · ');

const TOKEN_COLUMNS: { key: keyof UsageTokenBreakdown; label: string; title?: string }[] = [
  { key: 'inputTokens', label: 'Uncached input' },
  { key: 'cacheReadTokens', label: 'Cache read' },
  { key: 'cacheCreationTokens', label: 'Cache write' },
  { key: 'cacheCreation1hTokens', label: '1h writes', title: 'Cache writes with a one-hour TTL' },
  { key: 'outputTokens', label: 'Output' },
  { key: 'reasoningOutputTokens', label: 'Reasoning', title: 'Reasoning tokens included in output' },
];

function PeriodBreakdown({ label, period, costUSD }: {
  label: string; period: PeriodUsageBreakdown; costUSD?: number;
}) {
  const columns = TOKEN_COLUMNS.filter(({ key }) =>
    period[key] != null || period.models.some((model) => model[key] != null));
  const hasModelCosts = period.models.some((model) => model.costUSD != null);
  const missingPricing = period.models.some((model) => model.missingPricing);
  if (!columns.length && !hasModelCosts) return null;

  return (
    <div className="table-scroll">
      <table className="usage-models">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">Model</th>
            {columns.map(({ key, label, title }) => <th key={key} scope="col" title={title}>{label}</th>)}
            {hasModelCosts && <th scope="col">Est. cost</th>}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Total</th>
            {columns.map(({ key }) => <td key={key}>{period[key] == null ? '—' : fmtTok(period[key])}</td>)}
            {hasModelCosts && <td>{costUSD == null ? '—' : fmtCost(costUSD) + (missingPricing ? '+' : '')}</td>}
          </tr>
          {period.models.map((model) => (
            <tr key={model.name}>
              <th scope="row">{model.name}</th>
              {columns.map(({ key }) => <td key={key}>{model[key] == null ? '—' : fmtTok(model[key])}</td>)}
              {hasModelCosts && <td title={model.missingPricing ? 'Some pricing is missing' : undefined}>
                {model.costUSD == null ? '—' : fmtCost(model.costUSD) + (model.missingPricing ? '+' : '')}
              </td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TraceRow({ label, cli, path, st, strong }: { label: string; cli?: string; path?: string | null; st: TraceStats; strong?: boolean }) {
  const cachePct = st.tokensIn + st.cacheRead > 0 ? Math.round((st.cacheRead / (st.tokensIn + st.cacheRead)) * 100) : 0;
  return (
    <tr className={strong ? 'tr-total' : undefined}>
      <td className="tr-agent" title={path || undefined}>
        {cli && <Logo cli={cli} size={12} />}
        <span>{label}</span>
      </td>
      <td>{st.turns}</td>
      <td>{st.prompts}</td>
      <td title={topTools(st.tools) || undefined}>{st.toolCalls}</td>
      <td>{st.web}</td>
      <td title={`${cachePct}% served from cache (${fmtTok(st.cacheRead)} cached)`}>{fmtTok(st.tokensIn)}</td>
      <td>{fmtTok(st.tokensOut)}</td>
      <td className="tr-when">{fmtAgo(st.lastTs)}</td>
    </tr>
  );
}

function TraceSortHeader({ column, sort, onSort }: {
  column: (typeof TRACE_COLUMNS)[number];
  sort: TraceSort;
  onSort: (key: TraceSortKey) => void;
}) {
  const active = sort.key === column.key;
  const direction = active ? sort.direction : firstTraceSortDirection(column.key);
  return (
    <th aria-sort={active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        type="button"
        className={`tr-sort${active ? ' active' : ''}`}
        aria-label={`Sort by ${column.label}${active ? `, currently ${direction === 'asc' ? 'ascending' : 'descending'}` : ''}`}
        onClick={() => onSort(column.key)}
      >
        <span>{column.label}</span>
        <span className="tr-sort-arrow" aria-hidden="true">{active ? (sort.direction === 'asc' ? '↑' : '↓') : ''}</span>
      </button>
    </th>
  );
}

function LocalUsageRow({ id, label, data }: { id: string; label: string; data: ProviderUsage | null | undefined }) {
  const unpriced = data?.unpricedModels?.length ? data.unpricedModels : null;
  const cost = (n: number | undefined) => n == null ? '—' : `${fmtDetailCost(n)}${unpriced ? '+' : ''}`;
  return <details className="usage-local-row" data-provider={id}>
    <summary>
      <span className="us-provider"><Logo cli={id} size={16} /><b>{label}</b></span>
      <span className="usage-local-values">
        <span><span className="us-period">Today</span><span className="us-number" title="Today, tokens">{data?.tokensToday == null ? '—' : fmtTok(data.tokensToday)}</span><span className="us-number" title="Today, estimated cost">{cost(data?.costToday)}</span></span>
        <span><span className="us-period">Last 7 days</span><span className="us-number" title="Last 7 days, tokens">{data?.tokensWeek == null ? '—' : fmtTok(data.tokensWeek)}</span><span className="us-number" title="Last 7 days, estimated cost">{cost(data?.costWeek)}</span></span>
      </span>
      <span className="usage-local-caret" aria-hidden="true">⌄</span>
    </summary>
    <div className="usage-local-detail">
      {data === undefined ? <p className="s-help">Loading report…</p> : data === null ? <p className="s-help">Report unavailable. Try Refresh.</p> : <>
        {!data.quota && <p className="s-help">No account quota reported. Estimates cover this Space’s token logs.</p>}
        {unpriced && <p className="s-help">Estimated cost is a lower bound — missing pricing for {unpriced.join(', ')}.</p>}
        {data.breakdownToday && <PeriodBreakdown label="Today" period={data.breakdownToday} costUSD={data.costToday} />}
        {data.breakdownWeek && <PeriodBreakdown label="Last 7 days" period={data.breakdownWeek} costUSD={data.costWeek} />}
        {!data.breakdownToday && !data.breakdownWeek && <p className="s-help">No model breakdown reported.</p>}
      </>}
    </div>
  </details>;
}

export default function UsagePanel() {
  const [prov, setProv] = useState<Record<string, ProviderUsage | null | undefined>>(() => getCachedUsage().usage?.providers ?? {});
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') setClock(Date.now()); };
    const interval = window.setInterval(tick, 60_000);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(interval); document.removeEventListener('visibilitychange', tick); };
  }, []);
  const mounted = useRef(true);
  const loading = useRef(false);
  const load = useCallback(async (force = false) => {
    if (loading.current) return;
    loading.current = true;
    if (mounted.current) { setRefreshing(true); setFailed(false); }
    await Promise.all(PROVS.map(async (p) => {
      if (!force && isProviderUsageCacheFresh(p.id, 300_000)) return;
      const seq = beginUsageRequest();
      try {
        const response = await api.getUsage(p.id);
        const data = response.providers[p.id] || {};
        mergeProviderUsage(p.id, data, seq);
        if (mounted.current) setProv((current) => ({ ...current, [p.id]: getCachedUsage().usage?.providers[p.id] ?? data }));
      } catch {
        if (mounted.current) { setFailed(true); setProv((current) => current[p.id] ? current : { ...current, [p.id]: null }); }
      }
    }));
    loading.current = false;
    if (mounted.current) setRefreshing(false);
  }, []);
  const [t, setT] = useState<Traces | null>(null);
  const [sort, setSort] = useState<TraceSort>(DEFAULT_TRACE_SORT);
  const sessions = useMemo(() => t ? visibleTraceSessions(t.sessions, sort) : [], [t, sort]);
  const activateSort = (key: TraceSortKey) => setSort((current) => current.key === key
    ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
    : { key, direction: firstTraceSortDirection(key) });
  useEffect(() => {
    mounted.current = true;
    void load();
    api.getTraces().then((r) => { if (mounted.current) setT(r); }).catch(() => {});
    return () => { mounted.current = false; };
  }, [load]);
  const model = buildTopBarUsage(prov, true, clock);
  const accountItems = model.items.filter((item) => item.kind === 'quota');
  const confirmedInactive = (data: ProviderUsage | null | undefined) =>
    data?.tokensWeek === 0 && data?.costWeek === 0;
  const visible = PROVS.filter((p) => !confirmedInactive(prov[p.id]));
  const inactive = PROVS.filter((p) => confirmedInactive(prov[p.id]));

  return (
    <div className="usage">
      <div className="usage-title"><h2>Usage</h2><button className="usage-refresh" disabled={refreshing} onClick={() => void load(true)} title="Reload reports; source observation times may remain unchanged">{refreshing ? 'Refreshing…' : 'Refresh'}</button></div>
      {failed && <p className="usage-read-error" role="status">Some reports could not be reloaded. Previous readings remain visible.</p>}
      {!!accountItems.length && <div className="usage-comparison"><AccountQuotaSummary items={accountItems} full /></div>}
      <section className="usage-comparison" aria-label="This Space">
        <div className="usage-local-head"><h3>This Space</h3><p className="us-note">Estimates use local token counts and model prices. Actual charges may differ. Days start at 00:00 UTC.</p></div>
        <div className="usage-local-columns" aria-hidden="true"><span /><span className="usage-local-values"><span><strong>Today</strong><span>Tokens</span><span>Est. cost</span></span><span><strong>Last 7 days</strong><span>Tokens</span><span>Est. cost</span></span></span><span /></div><div className="usage-local-mobile-head" aria-hidden="true"><span>Period</span><span>Tokens</span><span>Est. cost</span></div>
        {visible.map((p) => <LocalUsageRow key={p.id} id={p.id} label={p.label} data={prov[p.id]} />)}
        {!!inactive.length && <details className="usage-inactive"><summary>{inactive.length} providers with no recent activity</summary>{inactive.map((p) => <LocalUsageRow key={p.id} id={p.id} label={p.label} data={prov[p.id]} />)}</details>}
      </section>
      <UsageOverview providers={PROVS} current={prov} />

      <h3>Traces</h3>
      <div className="s-help">
        Parsed from every agent transcript stored on this Space (Claude, Codex, Antigravity, opencode, pi, Hermes, OpenClaw, fx) —
        hover the tools count for the breakdown, tokens-in for the cache share. Zero-token session rows are hidden;
        the total still counts traces of deleted agents and all other parsed activity.
      </div>
      <div className="table-scroll">
        <table className="traces-table">
          <thead>
            <tr>
              {TRACE_COLUMNS.map((column) => (
                <TraceSortHeader key={column.key} column={column} sort={sort} onSort={activateSort} />
              ))}
            </tr>
          </thead>
          <tbody>
            {!t ? (
              [0, 1, 2].map((i) => (
                <tr key={i}><td colSpan={8}><span className="skel" style={{ width: `${86 - i * 14}%` }} /></td></tr>
              ))
            ) : (
              <>
                {sessions.length === 0 && (
                  <tr className="tr-empty"><td colSpan={8}>No sessions with recorded tokens</td></tr>
                )}
                {sessions.map((s) => <TraceRow key={s.id} label={s.name} cli={s.cli} path={s.path} st={s} />)}
                <TraceRow label={`total (${t.totals.files} files)`} st={t.totals} strong />
              </>
            )}
          </tbody>
        </table>
      </div>

      <div className="s-help">
        Token counts reflect local logs on this Space. Claude and Codex quota reflect the latest local snapshots. Antigravity quota comes from the signed-in account.
      </div>
    </div>
  );
}
