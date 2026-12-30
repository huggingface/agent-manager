import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../api';
import type { Usage } from '../api';
import {
  ACCOUNT_QUOTA_NOTE,
  buildTopBarUsage,
  fmtAgo,
  fmtBarCost,
  fmtDetailCost,
  fmtDetailTokens,
  fmtRemaining,
  fmtResetCompact,
  quotaBucketLabel,
  quotaResetLabel,
  type QuotaSeverity,
  type QuotaSlot,
  type TopBarHarnessItem,
} from '../lib/topbarUsage';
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
  if (!slot.available || slot.pct == null) return `${slot.label}: n/a`;
  const reset = fmtResetCompact(slot.resetsAt);
  return `${slot.label}: ${slot.pct}%${reset ? ` (resets in ${reset})` : ''}`;
}

function itemTooltip(item: TopBarHarnessItem): string {
  const parts: string[] = [item.label];
  if (item.kind === 'quota') {
    parts.push(slotTooltip(item.fiveHour));
    parts.push(slotTooltip(item.weekly));
  }
  if (item.costToday != null || item.costWeek != null) {
    const suffix = item.unpriced ? '+' : '';
    const prefix = item.id === 'antigravity' ? 'Estimated ' : '';
    parts.push(`${prefix}1d ${fmtBarCost(item.costToday)}${suffix} · 7d ${fmtBarCost(item.costWeek)}${suffix}`);
  }
  return parts.join(' · ');
}

function QuotaBarRow({ slot, color }: { slot: QuotaSlot; color: string }) {
  if (!slot.available || slot.pct == null) {
    return (
      <span className="tu-row is-off" aria-label={`${slot.label} unavailable`}>
        <span className="tu-lbl">{slot.label}</span>
        <span className="tu-track" aria-hidden="true" />
        <span className="tu-val">–</span>
      </span>
    );
  }
  const barWidth = Math.max(4, slot.pct);
  return (
    <span className="tu-row">
      <span className="tu-lbl">{slot.label}</span>
      <span className="tu-track" aria-hidden="true">
        <span
          className="tu-fill"
          style={{ width: `${barWidth}%`, background: fillColor(slot.severity, color) }}
        />
      </span>
      <span className={`tu-val${slot.severity !== 'normal' ? ` is-${slot.severity}` : ''}`}>{slot.pct}%</span>
    </span>
  );
}

function CostWindowRows({ item }: { item: TopBarHarnessItem }) {
  const suffix = item.unpriced ? '+' : '';
  return (
    <>
      <span className="tu-row">
        <span className="tu-lbl">1d</span>
        <span className="tu-val tu-val-cost">{fmtBarCost(item.costToday)}{item.costToday ? suffix : ''}</span>
      </span>
      <span className="tu-row">
        <span className="tu-lbl">7d</span>
        <span className="tu-val tu-val-cost">{fmtBarCost(item.costWeek)}{item.costWeek ? suffix : ''}</span>
      </span>
    </>
  );
}

function PopoverQuotaRow({ slot, color }: { slot: QuotaSlot; color: string }) {
  if (!slot.available || slot.pct == null) {
    return (
      <div className="tu-pop-bar is-off">
        <span className="tu-pop-lbl">{slot.label}</span>
        <span className="tu-pop-track" aria-hidden="true" />
        <span className="tu-pop-val">n/a</span>
      </div>
    );
  }
  const reset = fmtResetCompact(slot.resetsAt);
  return (
    <div className="tu-pop-bar">
      <span className="tu-pop-lbl">{slot.label}</span>
      <span className="tu-pop-track" aria-hidden="true">
        <span
          className="tu-pop-fill"
          style={{ width: `${Math.max(3, slot.pct)}%`, background: fillColor(slot.severity, color) }}
        />
      </span>
      <span className={`tu-pop-val${slot.severity !== 'normal' ? ` is-${slot.severity}` : ''}`}>
        {slot.pct}%{reset ? <span className="tu-pop-reset"> ({reset})</span> : null}
      </span>
    </div>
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
        const fallback = rootRef.current?.querySelectorAll<HTMLButtonElement>('.tu-compact-btn, .tu-item');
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
      if (mountedRef.current) setUsage(merged);
    } catch {
      /* keep last good snapshot silently; top bar never throws errors into view */
    } finally {
      inFlightRef.current = false;
      if (force && mountedRef.current) setRefreshing(false);
    }
  }, [fetchUsage]);

  useEffect(() => {
    if (isPhone) return undefined;
    const delay = isUsageCacheFresh(REFRESH_MS) ? 0 : initialDelayMs;
    const startTimer = window.setTimeout(() => { void load(false); }, delay);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !isUsageCacheFresh(REFRESH_MS)) {
        void load(true);
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(startTimer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load, initialDelayMs, isPhone]);

  const model = useMemo(() => buildTopBarUsage(usage?.providers), [usage]);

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

  if (isPhone || model.items.length === 0) return null;

  const toggleFromTrigger = (btn: HTMLButtonElement) => {
    if (open) closePopover(true);
    else openPopover(btn);
  };

  return (
    <div ref={rootRef} className="topbar-usage" role="region" aria-label="Active harness usage (last 7 days)">
      <div className="tu-strip-full">
        {model.items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`tu-item${open ? ' on' : ''}`}
            onClick={(e) => toggleFromTrigger(e.currentTarget)}
            title={itemTooltip(item)}
            aria-expanded={open}
            aria-haspopup="dialog"
            data-provider={item.id}
          >
            <Logo cli={item.id} size={13} />
            <span className="tu-stack">
              {item.kind === 'quota' ? (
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

      {model.compact && (
        <button
          type="button"
          className={`tu-compact-btn${open ? ' on' : ''}`}
          onClick={(e) => toggleFromTrigger(e.currentTarget)}
          title="Active harness usage (last 7 days)"
          aria-label={`Usage: ${model.compact.label}`}
          aria-expanded={open}
          aria-haspopup="dialog"
        >
          <span
            className="tu-compact-dot"
            style={{ background: fillColor(model.compact.severity, model.compact.color) }}
            aria-hidden="true"
          />
          <span className={`tu-compact-val${model.compact.severity !== 'normal' ? ` is-${model.compact.severity}` : ''}`}>
            {model.compact.label}
          </span>
          <span className="tu-compact-caret" aria-hidden="true">▾</span>
        </button>
      )}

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
            <div className="tu-pop-head">
              <strong>Usage (last 7d)</strong>
              <button
                type="button"
                className="tu-pop-refresh"
                onClick={() => void load(true)}
                disabled={refreshing}
                title="Refresh usage"
              >
                {refreshing ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
            <div className="tu-pop-list">
              {model.items.map((item) => {
                const suffix = item.unpriced ? '+' : '';
                return (
                  <div key={item.id} className="tu-pop-item" data-provider={item.id}>
                    <div className="tu-pop-ihead">
                      <span className="tu-pop-name">
                        <Logo cli={item.id} size={13} />
                        <span>{item.label}</span>
                      </span>
                      <span className="tu-pop-cost">
                        {item.id === 'antigravity' && (item.costToday != null || item.costWeek != null) ? 'est. ' : null}
                        {item.costToday != null ? `${fmtDetailCost(item.costToday)}${suffix} 1d` : null}
                        {item.costToday != null && item.costWeek != null ? ' · ' : null}
                        {item.costWeek != null ? `${fmtDetailCost(item.costWeek)}${suffix} 7d` : null}
                      </span>
                    </div>
                    {item.kind === 'quota' ? (
                      <div className="tu-pop-bars">
                        <PopoverQuotaRow slot={item.fiveHour} color={item.color} />
                        <PopoverQuotaRow slot={item.weekly} color={item.color} />
                      </div>
                    ) : item.groups?.length ? (
                      <div className="tu-pop-meta">
                        {item.tokensWeek != null ? `${fmtDetailTokens(item.tokensWeek)} tok (7d)` : null}
                        <div>Account quota{item.quotaUpdatedAt != null && ` · Checked ${fmtAgo(item.quotaUpdatedAt)}`}</div>
                        {item.groups.map((g) => (
                          <div key={g.name} className="tu-pop-group">
                            <span>{g.name}</span>
                            {g.buckets.slice(0, 3).map((b) => {
                              const reset = quotaResetLabel(b.resetsAt);
                              return (
                                <span key={b.id} className="tu-pop-bucket">
                                  {quotaBucketLabel(b)}: {fmtRemaining(b.remainingFraction)} left
                                  {reset && ` · ${reset}`}
                                </span>
                              );
                            })}
                          </div>
                        ))}
                        <div>{ACCOUNT_QUOTA_NOTE}</div>
                      </div>
                    ) : (
                      <div className="tu-pop-meta">
                        {item.tokensWeek != null ? `${fmtDetailTokens(item.tokensWeek)} tok in last 7d` : 'Active in last 7d'}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="tu-pop-foot">
              <span className="tu-pop-hidden">
                {model.hiddenCount > 0 ? `${model.hiddenCount} unused hidden` : 'All harnesses active'}
              </span>
              <button
                type="button"
                className="tu-pop-link"
                onClick={() => { closePopover(false); onOpenUsage(); }}
              >
                Full Usage →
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
