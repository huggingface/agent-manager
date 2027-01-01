import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../api';
import type { Usage } from '../api';
import {
  ACCOUNT_QUOTA_NOTE, buildTopBarUsage, fmtBarCost, fmtQuotaPercent, fmtResetCompact, quotaAge,
  type QuotaSeverity, type QuotaSlot, type TopBarHarnessItem,
} from '../lib/topbarUsage';
import { AccountQuotaSummary, EstimatedCostSummary } from './UsageSummary';
import { beginUsageRequest, getCachedUsage, isUsageCacheFresh, resetUsageCache, setCachedUsage } from '../lib/usageStore';
import Logo from './Logo';

const REFRESH_MS = 5 * 60 * 1000;
const INITIAL_DELAY_MS = 350;

function fillColor(severity: QuotaSeverity, baseColor: string): string {
  if (severity === 'danger') return 'var(--danger)';
  if (severity === 'warn') return 'var(--tu-warn)';
  return baseColor;
}

function slotTooltip(slot: QuotaSlot): string {
  if (!slot.available || slot.pct == null) return `${slot.label}: ${slot.expired ? 'reset passed; awaiting a new reading' : 'n/a'}`;
  const reset = fmtResetCompact(slot.resetsAt);
  return `${slot.label}: ${fmtQuotaPercent(slot.rawPct ?? slot.pct)} used${reset ? ` (resets in ${reset})` : ''}`;
}

function hasStandardWindows(item: TopBarHarnessItem): boolean {
  return [item.fiveHour, item.weekly].some((slot) => slot.available || slot.expired);
}

function itemTooltip(item: TopBarHarnessItem): string {
  const parts: string[] = [item.label];
  if (item.kind === 'quota') {
    if (hasStandardWindows(item)) {
      parts.push(slotTooltip(item.fiveHour));
      parts.push(slotTooltip(item.weekly));
    } else {
      parts.push(...item.limits.filter((limit) => limit.slot.available)
        .map((limit) => `${limit.group ? limit.group + ': ' : ''}${limit.label}: ${fmtQuotaPercent(limit.slot.rawPct ?? limit.slot.pct)} used`));
    }
    parts.push(quotaAge(item));
    if (item.stale) parts.push('Stale');
    parts.push(ACCOUNT_QUOTA_NOTE);
  }
  if (item.kind === 'cost') {
    const suffix = item.unpriced ? '+' : '';
    parts.push(`Estimated Today ${fmtBarCost(item.costToday)}${item.costToday != null ? suffix : ''} · 7d ${fmtBarCost(item.costWeek)}${item.costWeek != null ? suffix : ''}`);
  }
  return parts.join(' · ');
}

function QuotaBarRow({ slot, color }: { slot: QuotaSlot; color: string }) {
  if (!slot.available || slot.pct == null) {
    return (
      <span className="tu-row is-off" aria-label={`${slot.label} ${slot.expired ? 'reset passed' : 'unavailable'}`}>
        <span className="tu-lbl">{slot.label}</span>
        <span className="tu-track" aria-hidden="true" />
        <span className="tu-val">–</span>
      </span>
    );
  }
  const barWidth = slot.rawPct ?? slot.pct;
  return (
    <span className="tu-row">
      <span className="tu-lbl">{slot.label}</span>
      <span className="tu-track" aria-hidden="true">
        <span
          className="tu-fill"
          style={{ width: `${barWidth}%`, background: fillColor(slot.severity, color) }}
        />
      </span>
      <span className={`tu-val${slot.severity !== 'normal' ? ` is-${slot.severity}` : ''}`}>{fmtQuotaPercent(slot.rawPct ?? slot.pct)}</span>
    </span>
  );
}

function CostWindowRows({ item }: { item: TopBarHarnessItem }) {
  const suffix = item.unpriced ? '+' : '';
  return (
    <>
      <span className="tu-row">
        <span className="tu-lbl">Today</span>
        <span className="tu-val tu-val-cost">{fmtBarCost(item.costToday)}{item.costToday != null ? suffix : ''}</span>
      </span>
      <span className="tu-row">
        <span className="tu-lbl">7d</span>
        <span className="tu-val tu-val-cost">{fmtBarCost(item.costWeek)}{item.costWeek != null ? suffix : ''}</span>
      </span>
    </>
  );
}

export default function TopBarUsage({
  onOpenUsage,
  onPopoverOpenChange,
  fetchUsage = api.getUsage,
  initialDelayMs = INITIAL_DELAY_MS,
}: {
  onOpenUsage: () => void;
  /** Lets BoardShell mark embedded board frames non-interactive while the popover is open. */
  onPopoverOpenChange?: (open: boolean) => void;
  /** Injectable for tests; defaults to `/api/usage`. */
  fetchUsage?: () => Promise<Usage>;
  /** Injectable for tests; defaults to a short idle delay so boot requests finish first. */
  initialDelayMs?: number;
}) {
  const [usage, setUsage] = useState<Usage | null>(() => getCachedUsage().usage);
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [clock, setClock] = useState(Date.now);
  const [isPhone, setIsPhone] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 720px)').matches
      : false,
  );
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const lastTriggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onPopoverOpenChange?.(false);
    };
  }, [onPopoverOpenChange]);

  const openPopover = useCallback((trigger: HTMLButtonElement) => {
    lastTriggerRef.current = trigger;
    setOpen(true);
    onPopoverOpenChange?.(true);
  }, [onPopoverOpenChange]);

  const closePopover = useCallback((restoreFocus: boolean) => {
    restoreFocusRef.current = restoreFocus;
    setOpen(false);
    onPopoverOpenChange?.(false);
  }, [onPopoverOpenChange]);

  useEffect(() => {
    if (!open && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      const isVisible = (el: HTMLElement | null): el is HTMLElement =>
        !!el && el.isConnected && el.getClientRects().length > 0;
      if (isVisible(lastTriggerRef.current)) {
        lastTriggerRef.current.focus();
      } else {
        const fallback = rootRef.current?.querySelectorAll<HTMLButtonElement>('.tu-item');
        if (fallback) {
          for (const btn of fallback) {
            if (isVisible(btn)) { btn.focus(); break; }
          }
        }
      }
    }
  }, [open]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(max-width: 720px)');
    const onChange = (e: MediaQueryListEvent) => {
      setIsPhone(e.matches);
      if (e.matches) closePopover(false);
    };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [closePopover]);

  const load = useCallback(async (force = false) => {
    if (inFlightRef.current) return;
    if (!force && isUsageCacheFresh(REFRESH_MS)) {
      const snap = getCachedUsage();
      if (mountedRef.current) setUsage(snap.usage);
      return;
    }
    inFlightRef.current = true;
    if (force && mountedRef.current) setRefreshing(true);
    const seq = beginUsageRequest();
    try {
      const next = await fetchUsage();
      const merged = setCachedUsage(next, seq);
      if (mountedRef.current) { setUsage(merged); setLoadError(false); }
    } catch {
      if (mountedRef.current) setLoadError(true);
    } finally {
      inFlightRef.current = false;
      if (force && mountedRef.current) setRefreshing(false);
    }
  }, [fetchUsage]);

  useEffect(() => {
    const delay = isUsageCacheFresh(REFRESH_MS) ? 0 : initialDelayMs;
    const startTimer = window.setTimeout(() => { if (document.visibilityState === 'visible') void load(false); }, delay);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      setClock(Date.now());
      if (!isUsageCacheFresh(REFRESH_MS)) void load(true);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(startTimer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, initialDelayMs]);

  useEffect(() => {
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') setClock(Date.now()); }, 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const model = useMemo(() => buildTopBarUsage(usage?.providers, false, clock), [usage, clock]);

  useEffect(() => {
    if (open && model.items.length === 0) closePopover(false);
  }, [open, model.items.length, closePopover]);

  useEffect(() => {
    if (!open) return undefined;
    popoverRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closePopover(true);
        return;
      }
      if (e.key === 'Tab') {
        const dialog = popoverRef.current;
        if (!dialog) return;
        const focusable = Array.from(
          dialog.querySelectorAll<HTMLElement>('button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'),
        ).filter((el) => el.getClientRects().length > 0);
        if (focusable.length === 0) {
          e.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === dialog || active === first || !dialog.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !dialog.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, closePopover]);

  if (model.items.length === 0) return null;

  const toggleFromTrigger = (btn: HTMLButtonElement) => {
    if (isPhone) { onOpenUsage(); return; }
    if (open) closePopover(true);
    else openPopover(btn);
  };

  return (
    <div ref={rootRef} className="topbar-usage" role="region" aria-label="Active harness usage (last 7 days)">
      <div className="tu-strip-full" tabIndex={0} aria-label="Providers; scroll horizontally for more">
        {model.items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`tu-item${item.kind === 'cost' ? ' is-cost' : ''}${item.kind === 'quota' && (item.stale || loadError) ? ' is-stale' : ''}${open ? ' on' : ''}`}
            onClick={(e) => toggleFromTrigger(e.currentTarget)}
            title={itemTooltip(item)}
            aria-expanded={open}
            aria-haspopup="dialog"
            data-provider={item.id}
          >
            <span className="tu-mode"><Logo cli={item.id} size={13} /><span>{item.kind === 'quota' ? 'Used' : 'Est.'}</span></span>
            <span className="tu-stack">
              {item.kind === 'quota' && !hasStandardWindows(item) ? <span className="tu-named-limits">View limits</span> : item.kind === 'quota' ? (
                <>
                  <QuotaBarRow slot={item.fiveHour} color={item.color} />
                  <QuotaBarRow slot={item.weekly} color={item.color} />
                </>
              ) : (
                <CostWindowRows item={item} />
              )}
            </span>
          </button>
        ))}
      </div>

      {open && (
        <>
          <div className="tu-backdrop" onClick={() => closePopover(true)} aria-hidden="true" />
          <div
            ref={popoverRef}
            className="tu-popover"
            role="dialog"
            aria-label="Harness usage details"
            tabIndex={-1}
          >
            <div className="tu-pop-list">
              <AccountQuotaSummary items={model.items.filter((item) => item.kind === 'quota')} />
              <EstimatedCostSummary items={model.items.filter((item) => item.kind === 'cost')} />
            </div>
            {loadError && <p className="usage-read-error" role="status">Could not reload the report. Previous readings remain visible.</p>}
            <div className="tu-pop-foot">
              <button type="button" className="tu-pop-refresh" onClick={() => void load(true)} disabled={refreshing} title="Reload usage report">
                {refreshing ? 'Refreshing…' : 'Refresh'}
              </button>
              <button
                type="button"
                className="tu-pop-link"
                onClick={() => { closePopover(false); onOpenUsage(); }}
              >
                Full usage →
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** Test helper to clear the module-level snapshot cache between test cases. */
export function _resetTopBarUsageCache() {
  resetUsageCache();
}
