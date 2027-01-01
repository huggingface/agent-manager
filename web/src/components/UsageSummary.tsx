import {
  ACCOUNT_QUOTA_NOTE, fmtBarCost, fmtQuotaPercent, fmtResetCompact, quotaAge,
  type TopBarHarnessItem, type QuotaSlot,
} from '../lib/topbarUsage';
import Logo from './Logo';

export function UsageMeter({ slot, color, stale = false }: { slot: QuotaSlot; color: string; stale?: boolean }) {
  return <span className={`us-track${!slot.available ? ' is-off' : ''}`} aria-hidden="true">
    {slot.available && <span className="us-fill" style={{
      width: `${slot.rawPct ?? slot.pct ?? 0}%`,
      background: stale ? 'var(--muted)' : slot.severity === 'danger' ? 'var(--danger)'
        : slot.severity === 'warn' ? 'var(--tu-warn)' : color,
    }} />}
  </span>;
}

export function AccountQuotaSummary({ items, full = false }: { items: TopBarHarnessItem[]; full?: boolean }) {
  if (!items.length) return null;
  const resetDate = (at?: number) => at ? new Intl.DateTimeFormat('en-GB', {
    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
  }).format(at * 1000) : '—';
  return <section className={`usage-account-summary${full ? ' is-full' : ''}`} aria-label="Account quota">
    <div className="us-section-head">
      <h3>Account quota</h3>
      <div className="us-limit-head" aria-hidden="true"><span /><span /><span>Used</span>{full && <span>Left</span>}<span>{full ? 'Resets (UTC)' : 'Resets in'}</span></div>
    </div>
    <div className="us-quota-list">
      {items.map((item) => <div className={`us-quota-item${item.stale ? ' is-stale' : ''}`} key={item.id} data-provider={item.id}>
        <div className="us-provider">
          <Logo cli={item.id} size={16} />
          <div><b>{item.label}</b>{item.groups?.length ? <span className="us-observed">{[...new Set(item.groups.map((group) => group.name))].join(', ')}</span> : null}<span className="us-observed">{quotaAge(item)}{item.stale ? ' · Stale' : ''}</span></div>
        </div>
        <div className="us-limits">
          {item.limits.map(({ label, group, slot }, index) => {
            const raw = slot.rawPct ?? slot.pct;
            const used = fmtQuotaPercent(raw, 2);
            const left = fmtQuotaPercent(raw == null ? null : 100 - raw, 2);
            const reset = slot.expired ? 'Reset passed' : slot.resetsAt ? fmtResetCompact(slot.resetsAt) : '—';
            return <div className={`us-limit${!['5h', '7d'].includes(label) ? ' is-named' : ''}`} key={`${group}-${label}-${index}`} aria-label={`${group ? group + ', ' : ''}${label}: ${slot.available ? used + ' used, ' + left + ' left' : slot.expired ? 'reset passed, awaiting a new reading' : 'unavailable'}`}>
              <span className="us-window" title={group ? `${group} · ${label}` : label}>{label}</span>
              <UsageMeter slot={slot} color={item.color} stale={item.stale} />
              <span className="us-number" title="Used">{slot.available ? used : '—'}</span>
              {full && <span className="us-number us-left" title="Left">{slot.available ? left : '—'}</span>}
              <span className="us-reset">{full && !slot.expired ? resetDate(slot.resetsAt) : reset}</span>
            </div>;
          })}
        </div>
      </div>)}
    </div>
    <p className="us-note">{ACCOUNT_QUOTA_NOTE}</p>
  </section>;
}

export function EstimatedCostSummary({ items }: { items: TopBarHarnessItem[] }) {
  if (!items.length) return null;
  return <section className="usage-cost-summary" aria-label="Estimated cost">
    <div className="us-cost-row us-section-head"><h3>Estimated cost</h3><span>Today</span><span>Last 7 days</span></div>
    {items.map((item) => <div className="us-cost-row" key={item.id} data-provider={item.id}>
      <span className="us-provider"><Logo cli={item.id} size={16} /><b>{item.label}</b></span>
      <span className="us-number">{fmtBarCost(item.costToday)}{item.unpriced && item.costToday != null ? '+' : ''}</span>
      <span className="us-number">{fmtBarCost(item.costWeek)}{item.unpriced && item.costWeek != null ? '+' : ''}</span>
      {item.unpriced && <span className="us-price-note">Lower bound: some model prices are missing.</span>}
    </div>)}
    <p className="us-note">Estimates use this Space’s token logs. Days start at 00:00 UTC.</p>
  </section>;
}
