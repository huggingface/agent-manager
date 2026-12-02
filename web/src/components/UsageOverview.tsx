import { useEffect, useMemo, useState } from 'react';
import { getUsage, type ProviderUsage, type UsageRange } from '../api';

type Provider = { id: string; label: string; color: string };
type UsageByProvider = Record<string, ProviderUsage | null | undefined>;
type Metric = 'tokens' | 'costUSD';

export const fmtTok = (n = 0) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
export const fmtCost = (n: number) => `$${n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(3)}`;

const dayMs = 86_400_000;
const shortDate = new Intl.DateTimeFormat('en', { month: 'numeric', day: 'numeric', timeZone: 'UTC' });
const fullDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const totalFor = (rows: Record<Metric, number>[], metric: Metric) =>
  rows.reduce((sum, row) => sum + row[metric], 0);

function calendar(providers: readonly Provider[], data: UsageByProvider, days: UsageRange) {
  const today = Date.now();
  const reports = providers.map((p) => new Map(data[p.id]?.daily?.map((day) => [day.date, day])));
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(today - (days - index - 1) * dayMs).toISOString().slice(0, 10);
    const sources = providers.map((p, i) => {
      const day = reports[i].get(date);
      return { ...p, tokens: day?.tokens ?? 0, costUSD: day?.costUSD ?? 0 };
    });
    return { date, sources, tokens: totalFor(sources, 'tokens'), costUSD: totalFor(sources, 'costUSD') };
  });
}

export default function UsageOverview({ providers, current }: { providers: readonly Provider[]; current: UsageByProvider }) {
  const [days, setDays] = useState<UsageRange>(7);
  const [metric, setMetric] = useState<Metric>('tokens');
  const [loadMonth, setLoadMonth] = useState(false);
  const [monthly, setMonthly] = useState<UsageByProvider>({});
  const [selectedDate, selectDate] = useState<string>();
  const data = days === 7 ? current : monthly;
  const series = useMemo(() => calendar(providers, data, days), [providers, data, days]);

  useEffect(() => {
    if (!loadMonth) return;
    let alive = true;
    for (const p of providers) {
      getUsage(p.id, 30)
        .then((report) => { if (alive) setMonthly((previous) => ({ ...previous, [p.id]: report.providers[p.id] || {} })); })
        .catch(() => { if (alive) setMonthly((previous) => ({ ...previous, [p.id]: null })); });
    }
    return () => { alive = false; };
  }, [loadMonth, providers]);

  const pending = providers.some((p) => data[p.id] === undefined);
  const unavailable = providers.filter((p) => data[p.id] !== undefined && !data[p.id]?.daily);
  const hasReport = providers.some((p) => data[p.id]?.daily);
  const lowerBound = providers.some((p) => data[p.id]?.daily && data[p.id]?.unpricedModels?.length);
  const format = metric === 'tokens' ? fmtTok : fmtCost;
  const max = Math.max(...series.map((day) => day[metric]));
  const selected = series.find((day) => day.date === selectedDate) ??
    [...series].reverse().find((day) => day[metric] > 0) ?? series[series.length - 1];

  return (
    <section className="usage-overview" aria-labelledby="usage-overview-title">
      <div className="usage-overview-header">
        <h3 id="usage-overview-title">Overview</h3>
        <div className="usage-overview-controls">
          <div className="seg" role="group" aria-label="Usage range">
            {([7, 30] as const).map((range) => (
              <button key={range} type="button" className={days === range ? 'on' : ''} aria-pressed={days === range}
                onClick={() => { setDays(range); if (range === 30) setLoadMonth(true); }}>
                {range} days
              </button>
            ))}
          </div>
          <div className="seg" role="group" aria-label="Usage metric">
            {([['tokens', 'Tokens'], ['costUSD', 'Estimated cost']] as const).map(([key, label]) => (
              <button key={key} type="button" className={metric === key ? 'on' : ''} aria-pressed={metric === key}
                onClick={() => setMetric(key)}>{label}</button>
            ))}
          </div>
        </div>
      </div>
      <div className="usage-stats">
        <div><span className="s-muted">Tokens</span><b>{hasReport ? fmtTok(totalFor(series, 'tokens')) : '—'}</b></div>
        <div><span className="s-muted">Estimated cost</span><b>{hasReport ? fmtCost(totalFor(series, 'costUSD')) + (lowerBound ? '+' : '') : '—'}</b></div>
      </div>
      {pending && <p className="s-help">Loading provider history…</p>}
      {!!unavailable.length && <p className="s-help">History unavailable for {unavailable.map((p) => p.label).join(', ')}.</p>}
      {lowerBound && <p className="s-help">Estimated cost is a lower bound for providers with missing prices.</p>}
      {!pending && hasReport && max <= 0 && <p className="s-help">No recorded {metric === 'tokens' ? 'tokens' : 'estimated cost'} in this range.</p>}
      {max > 0 && (
        <>
          <ul className="usage-overview-legend" aria-label="Harnesses">
            {providers.map((p) => <li key={p.id}><span className="status" style={{ background: p.color }} />{p.label}</li>)}
          </ul>
          <div className="table-scroll">
            <div className={`usage-chart${days === 30 ? ' usage-chart-month' : ''}`}>
              <div className="usage-chart-scale" aria-hidden="true">
                {[max, metric === 'tokens' ? Math.round(max / 2) : max / 2, 0].map((v, i) => <span key={i}>{format(v)}</span>)}
              </div>
              <div>
                <div className="usage-chart-bars" style={{ gridTemplateColumns: `repeat(${days}, minmax(0, 1fr))` }}>
                  {series.map((day, index) => (
                    <button key={day.date} type="button" className="usage-chart-day"
                      aria-label={`${fullDate.format(new Date(day.date))}, ${format(day[metric])}${metric === 'tokens' ? ' tokens' : ' estimated'}`}
                      aria-pressed={selected.date === day.date} tabIndex={selected.date === day.date ? 0 : -1}
                      onClick={() => selectDate(day.date)} onMouseEnter={() => selectDate(day.date)} onFocus={() => selectDate(day.date)}
                      onKeyDown={(event) => {
                        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                        event.preventDefault();
                        const next = index + (event.key === 'ArrowLeft' ? -1 : 1);
                        (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
                      }}>
                      <span className="usage-chart-stack" aria-hidden="true" style={{ height: `${day[metric] / max * 100}%` }}>
                        {day.sources.filter((source) => source[metric] > 0).map((source) => (
                          <span key={source.id} style={{ flex: `0 0 ${source[metric] / day[metric] * 100}%`, background: source.color }} />
                        ))}
                      </span>
                    </button>
                  ))}
                </div>
                <div className="usage-chart-dates" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${days}, minmax(0, 1fr))` }}>
                  {series.map(({ date }, index) => (
                    <span key={date}>{(days === 7 || index === days - 1 || index % 7 === 0) ? shortDate.format(new Date(date)) : ''}</span>
                  ))}
                </div>
              </div>
            </div>
          </div>
          <div className="usage-chart-detail">
            <b>{fullDate.format(new Date(selected.date))}</b>
            <span>{format(selected[metric])}{metric === 'tokens' ? ' tokens' : ' estimated'}</span>
            {selected.sources.filter((source) => source[metric] > 0).map((source) => (
              <span key={source.id}><span className="status" style={{ background: source.color }} />{source.label} {format(source[metric])}</span>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
