import type { AntigravityQuotaBucket, AntigravityQuotaGroup, ProviderUsage, QuotaWindow } from '../api';

export interface UsageProviderMeta {
  id: string;
  label: string;
  shortLabel: string;
  color: string;
}

export const USAGE_PROVIDERS: readonly UsageProviderMeta[] = [
  { id: 'claude', label: 'Claude Code', shortLabel: 'Claude', color: '#d97757' },
  { id: 'codex', label: 'Codex', shortLabel: 'Codex', color: '#5eb6a6' },
  { id: 'antigravity', label: 'Antigravity CLI', shortLabel: 'AGY', color: '#3186ff' },
  { id: 'pi', label: 'pi', shortLabel: 'pi', color: '#d08a6d' },
  { id: 'opencode', label: 'OpenCode', shortLabel: 'OpenCode', color: '#8a93a0' },
  { id: 'hermes', label: 'Hermes', shortLabel: 'Hermes', color: '#a78bfa' },
  { id: 'openclaw', label: 'OpenClaw', shortLabel: 'OpenClaw', color: '#c83636' },
];

export type QuotaSeverity = 'normal' | 'warn' | 'danger';

export interface QuotaSlot {
  label: '5h' | '7d';
  available: boolean;
  pct: number | null;
  severity: QuotaSeverity;
  resetsAt?: number;
}

export interface TopBarHarnessItem {
  id: string;
  label: string;
  shortLabel: string;
  color: string;
  /** Use available plan windows; otherwise show local estimated costs. */
  kind: 'quota' | 'cost';
  fiveHour: QuotaSlot;
  weekly: QuotaSlot;
  costToday: number | null;
  costWeek: number | null;
  tokensToday: number | null;
  tokensWeek: number | null;
  unpriced: boolean;
  groups?: AntigravityQuotaGroup[];
  quotaUpdatedAt?: number;
}

export interface TopBarUsageModel {
  items: TopBarHarnessItem[];
  hiddenCount: number;
  compact: {
    label: string;
    color: string;
    severity: QuotaSeverity;
  } | null;
}

export function severityOf(pct: number): QuotaSeverity {
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warn';
  return 'normal';
}

export function clampPct(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v)));
}

export function fmtBarCost(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–';
  if (n <= 0) return '$0';
  if (n >= 1000) return `$${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  if (n >= 100) return `$${Math.round(n)}`;
  if (n >= 10) return `$${n.toFixed(1).replace(/\.0$/, '')}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return '<$0.01';
}

export function fmtDetailCost(n: number): string {
  return `$${n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(3)}`;
}

export function fmtDetailTokens(n = 0): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

export const ACCOUNT_QUOTA_NOTE = 'This balance belongs to the signed-in account. Sessions may be billed separately via the API.';

export const fmtAgo = (ts: number) => {
  if (!ts) return '—';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
};

// The CLI names these windows "… Limit Remaining". Both views already label the balance.
export function quotaBucketLabel(bucket: AntigravityQuotaBucket): string {
  if (bucket.id === 'gemini-weekly') return 'Weekly';
  if (bucket.id === 'gemini-5h') return '5-hour';
  return bucket.name;
}

// Whole percentages can make a partially used weekly allowance look full.
export const fmtRemaining = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 2 }).format;

export function fmtResetCompact(resetsAt?: number, nowMs = Date.now()): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return '';
  const mins = Math.round((resetsAt * 1000 - nowMs) / 60_000);
  if (mins <= 0) return 'resetting';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 48) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function quotaResetLabel(resetsAt?: number): string {
  const reset = fmtResetCompact(resetsAt);
  return reset && reset !== 'resetting' ? `resets in ${reset}` : reset;
}

function makeSlot(label: '5h' | '7d', win?: QuotaWindow | null): QuotaSlot {
  if (!win || typeof win.usedPercent !== 'number' || !Number.isFinite(win.usedPercent)) {
    return { label, available: false, pct: null, severity: 'normal' };
  }
  const pct = clampPct(win.usedPercent);
  return {
    label,
    available: true,
    pct,
    severity: severityOf(pct),
    resetsAt: win.resetsAt,
  };
}

function groupedWindow(groups: AntigravityQuotaGroup[] | undefined, id: string): QuotaWindow | null {
  const bucket = groups?.flatMap((group) => group.buckets).find((entry) =>
    entry.id === id && Number.isFinite(entry.remainingFraction)
    && entry.remainingFraction >= 0 && entry.remainingFraction <= 1);
  return bucket ? {
    usedPercent: (1 - bucket.remainingFraction) * 100,
    resetsAt: bucket.resetsAt,
  } : null;
}

export function isActiveInLastWeek(u?: ProviderUsage | null): boolean {
  if (!u) return false;
  return (u.tokensWeek ?? 0) > 0 || (u.costWeek ?? 0) > 0;
}

/**
 * Selects harnesses used in the last 7 days and maps them into the stacked
 * top-bar representation:
 * - Subscription plans with 5h/7d rate-limit windows render two stacked bars
 *   (no monetary values in the bar; an unavailable 5h or 7d slot is greyed out).
 * - Any active harness without usable plan windows renders equal-weight
 *   1d and 7d estimated-cost rows, regardless of provider.
 */
export function buildTopBarUsage(
  providers?: Record<string, ProviderUsage | null | undefined> | null,
): TopBarUsageModel {
  if (!providers) return { items: [], hiddenCount: USAGE_PROVIDERS.length, compact: null };

  const items: TopBarHarnessItem[] = [];
  for (const meta of USAGE_PROVIDERS) {
    const u = providers[meta.id];
    if (!isActiveInLastWeek(u)) continue;

    let fiveHour = makeSlot('5h', u?.quota?.fiveHour);
    let weekly = makeSlot('7d', u?.quota?.weekly);
    if (!fiveHour.available) fiveHour = makeSlot('5h', groupedWindow(u?.quota?.groups, 'gemini-5h'));
    if (!weekly.available) weekly = makeSlot('7d', groupedWindow(u?.quota?.groups, 'gemini-weekly'));
    const hasWindowQuota = fiveHour.available || weekly.available;

    items.push({
      id: meta.id,
      label: meta.label,
      shortLabel: meta.shortLabel,
      color: meta.color,
      kind: hasWindowQuota ? 'quota' : 'cost',
      fiveHour,
      weekly,
      costToday: typeof u?.costToday === 'number' && Number.isFinite(u.costToday) ? u.costToday : null,
      costWeek: typeof u?.costWeek === 'number' && Number.isFinite(u.costWeek) ? u.costWeek : null,
      tokensToday: typeof u?.tokensToday === 'number' && Number.isFinite(u.tokensToday) ? u.tokensToday : null,
      tokensWeek: typeof u?.tokensWeek === 'number' && Number.isFinite(u.tokensWeek) ? u.tokensWeek : null,
      unpriced: Boolean(u?.unpricedModels?.length),
      groups: u?.quota?.groups?.length ? u.quota.groups : undefined,
      quotaUpdatedAt: u?.quota?.updatedAt,
    });
  }

  let compact: TopBarUsageModel['compact'] = null;
  let worstPct = -1;
  let worstColor = '';
  for (const item of items) {
    if (item.kind !== 'quota') continue;
    for (const slot of [item.fiveHour, item.weekly]) {
      if (slot.available && slot.pct != null && slot.pct > worstPct) {
        worstPct = slot.pct;
        worstColor = item.color;
      }
    }
  }
  if (worstPct >= 0) {
    compact = {
      label: `${worstPct}%`,
      color: worstColor,
      severity: severityOf(worstPct),
    };
  } else if (items.length > 0) {
    const costItems = items.filter((it) => it.kind === 'cost');
    if (costItems.length > 0) {
      const weekSum = costItems.reduce((sum, it) => sum + (it.costWeek ?? 0), 0);
      compact = {
        label: fmtBarCost(weekSum),
        color: costItems[0].color,
        severity: 'normal',
      };
    } else {
      compact = {
        label: '–',
        color: items[0].color,
        severity: 'normal',
      };
    }
  }

  return {
    items,
    hiddenCount: Math.max(0, USAGE_PROVIDERS.length - items.length),
    compact,
  };
}
