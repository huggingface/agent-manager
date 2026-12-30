import { useEffect, useMemo, useState } from 'react';
import * as api from '../api';
import type { AntigravityQuotaGroup, PeriodUsageBreakdown, ProviderUsage, QuotaWindow, Traces, TraceStats, UsageTokenBreakdown } from '../api';
import {
  DEFAULT_TRACE_SORT,
  firstTraceSortDirection,
  visibleTraceSessions,
  type TraceSort,
  type TraceSortKey,
} from '../lib/usageTraces';
import { beginUsageRequest, mergeProviderUsage } from '../lib/usageStore';
import { fmtRemaining, quotaBucketLabel, quotaResetLabel } from '../lib/topbarUsage';
import Logo from './Logo';
import UsageOverview, { fmtCost, fmtTok } from './UsageOverview';

const PROVS = [
  { id: 'claude', label: 'Claude Code', color: '#d97757' },
  { id: 'codex', label: 'Codex', color: '#5eb6a6' },
  { id: 'antigravity', label: 'Antigravity CLI', color: '#3186ff' },
  { id: 'pi', label: 'pi', color: '#d08a6d' },
  { id: 'opencode', label: 'OpenCode', color: '#8a93a0' },
  { id: 'hermes', label: 'Hermes', color: '#a78bfa' },
  { id: 'openclaw', label: 'OpenClaw', color: '#c83636' },
];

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

const resetStr = (s?: number) => {
  if (!s) return '';
  const mins = Math.round((s * 1000 - Date.now()) / 60000);
  if (mins <= 0) return 'resetting';
  if (mins < 60) return `resets in ${mins}m`;
  return `resets in ${Math.floor(mins / 60)}h ${mins % 60}m`;
};
const fmtAgo = (ts: number) => {
  if (!ts) return '—';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};
const topTools = (tools: Record<string, number>) =>
  Object.entries(tools).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k} ${v}`).join(' · ');

function Bar({ label, q }: { label: string; q?: QuotaWindow }) {
  if (!q || q.usedPercent == null) return null;
  const pct = Math.max(0, Math.min(100, Math.round(q.usedPercent)));
  return (
    <div className="qrow">
      <span className="qlabel">{label}</span>
      <div className="qbar"><div className="qfill" style={{ width: `${pct}%` }} /></div>
      <span className="qpct">{pct}%<span className="s-muted"> {resetStr(q.resetsAt)}</span></span>
    </div>
  );
}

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

function SubscriptionQuota({ groups, updatedAt }: { groups: AntigravityQuotaGroup[]; updatedAt?: number }) {
  return (
    <details className="usage-breakdown">
      <summary>Subscription quota</summary>
      {updatedAt != null && <div className="s-help">Checked {fmtAgo(updatedAt)}</div>}
      {groups.map((group, index) => (
        <div key={index} className="table-scroll">
          <table className="usage-models">
            <caption>{group.name}</caption>
            <thead>
              <tr><th scope="col">Quota bucket</th><th scope="col">Remaining</th><th scope="col">Reset</th></tr>
            </thead>
            <tbody>
              {group.buckets.map((bucket) => (
                <tr key={bucket.id}>
                  <th scope="row">{quotaBucketLabel(bucket)}</th>
                  <td>{fmtRemaining(bucket.remainingFraction)}</td>
                  <td>{quotaResetLabel(bucket.resetsAt) || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </details>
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

export default function UsagePanel() {
  // Each provider loads independently (undefined = loading, null = failed), so
  // the page frame paints immediately and cards fill in as answers arrive —
  // one hung provider no longer blanks the whole page.
  const [prov, setProv] = useState<Record<string, ProviderUsage | null | undefined>>({});
  const [t, setT] = useState<Traces | null>(null);
  const [sort, setSort] = useState<TraceSort>(DEFAULT_TRACE_SORT);
  const sessions = useMemo(() => t ? visibleTraceSessions(t.sessions, sort) : [], [t, sort]);
  const activateSort = (key: TraceSortKey) => setSort((current) => current.key === key
    ? { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
    : { key, direction: firstTraceSortDirection(key) });
  useEffect(() => {
    let alive = true;
    for (const p of PROVS) {
      const seq = beginUsageRequest();
      api.getUsage(p.id)
        .then((r) => {
          const data = r.providers[p.id] || {};
          mergeProviderUsage(p.id, data, seq);
          if (alive) setProv((m) => ({ ...m, [p.id]: data }));
        })
        .catch(() => { if (alive) setProv((m) => ({ ...m, [p.id]: null })); });
    }
    api.getTraces().then((r) => { if (alive) setT(r); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  return (
    <div className="usage">
      <UsageOverview providers={PROVS} current={prov} />
      {PROVS.map((p) => {
        const d = prov[p.id];
        const q = d?.quota;
        const unpriced = d?.unpricedModels?.length ? d.unpricedModels : null;
        const costSuffix = unpriced ? '+ est.' : ' est.';
        const unpricedTitle = unpriced ? `Lower bound — missing pricing for ${unpriced.join(', ')}` : undefined;
        return (
          <div key={p.id} className="usage-card">
            <div className="usage-head">
              <span className="status" style={{ background: p.color }} />
              <b>{p.label}</b>
            </div>
            {d === undefined ? (
              <>
                <div className="usage-stats">
                  <div><span className="s-muted">Today</span><span className="skel" style={{ width: 64, height: 12, marginTop: 4 }} /></div>
                  <div><span className="s-muted">This week</span><span className="skel" style={{ width: 64, height: 12, marginTop: 4 }} /></div>
                </div>
                <div className="usage-quota"><span className="skel" style={{ width: '78%' }} /></div>
              </>
            ) : d === null ? (
              <div className="s-help">unavailable — is ccusage installed?</div>
            ) : (
              <>
                <div className="usage-stats">
                  <div>
                    <span className="s-muted">Today</span>
                    <b>{d.tokensToday == null ? '—' : `${fmtTok(d.tokensToday)} tok`}</b>
                    {d.costToday != null && <span className="s-muted" title={unpricedTitle}>{fmtCost(d.costToday)}{costSuffix}</span>}
                  </div>
                  <div>
                    <span className="s-muted">This week</span>
                    <b>{d.tokensWeek == null ? '—' : `${fmtTok(d.tokensWeek)} tok`}</b>
                    {d.costWeek != null && <span className="s-muted" title={unpricedTitle}>{fmtCost(d.costWeek)}{costSuffix}</span>}
                  </div>
                </div>
                {q?.groups?.length ? (
                  <SubscriptionQuota groups={q.groups} updatedAt={q.updatedAt} />
                ) : q ? (
                  <div className="usage-quota">
                    <Bar label="5-hour" q={q.fiveHour} />
                    <Bar label="Weekly" q={q.weekly} />
                    {!q.fiveHour && !q.weekly && <div className="s-help">No quota yet — run a session to populate.</div>}
                  </div>
                ) : p.id === 'antigravity' ? (
                  <div className="s-help">Subscription quota is unavailable. Check Google OAuth sign-in in Antigravity CLI 1.5.22 or later.</div>
                ) : ['opencode', 'pi', 'hermes', 'openclaw'].includes(p.id) ? (
                  <div className="s-help">No single quota — cost depends on the model provider used by each session.</div>
                ) : (
                  <div className="s-help">No quota yet — run a session to populate.</div>
                )}
                {unpriced && (
                  <div className="s-help">
                    Estimated cost is a lower bound — missing pricing for {unpriced.join(', ')}.
                  </div>
                )}
                {(d.breakdownToday || d.breakdownWeek) && (
                  <details className="usage-breakdown">
                    <summary>Token and model breakdown</summary>
                    {d.breakdownToday && <PeriodBreakdown label="Today" period={d.breakdownToday} costUSD={d.costToday} />}
                    {d.breakdownWeek && <PeriodBreakdown label="This week" period={d.breakdownWeek} costUSD={d.costWeek} />}
                  </details>
                )}
              </>
            )}
          </div>
        );
      })}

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
