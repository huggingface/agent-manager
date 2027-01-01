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
  rawPct?: number;
  expired?: boolean;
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
  quotaSource: 'Checked' | 'Snapshot';
  stale: boolean;
  limits: AccountLimit[];
}

export interface AccountLimit {
  label: string;
  group?: string;
  slot: QuotaSlot;
}

/** Percentages are rounded for text only; meter fills retain the original value. */
export function fmtQuotaPercent(value: number | null | undefined, digits = 0): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const step = 10 ** -digits;
  const rounded = Number(value.toFixed(digits));
  if (value > 0 && rounded === 0) return `<${step}%`;
  if (value < 100 && rounded === 100) return `>${100 - step}%`;
  return `${rounded}%`;
}

export function quotaAge(item: TopBarHarnessItem): string {
  return item.quotaUpdatedAt ? `${item.quotaSource} ${fmtAgo(item.quotaUpdatedAt)}` : 'Age unknown';
}

export interface TopBarUsageModel {
  items: TopBarHarnessItem[];
  hiddenCount: number;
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

export const ACCOUNT_QUOTA_NOTE = 'Quota covers each signed-in account, including use elsewhere. Sessions may be billed separately via the API.';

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

function makeSlot(label: '5h' | '7d', win?: QuotaWindow | null, nowMs = Date.now()): QuotaSlot {
  if (!win || typeof win.usedPercent !== 'number' || !Number.isFinite(win.usedPercent) || win.usedPercent < 0 || win.usedPercent > 100) {
    return { label, available: false, pct: null, severity: 'normal' };
  }
  if (win.windowMinutes != null && win.windowMinutes !== (label === '5h' ? 300 : 10080)) {
    return { label, available: false, pct: null, severity: 'normal' };
  }
  const resetMs = typeof win.resetsAt === 'number' ? win.resetsAt * 1000 : NaN;
  const resetsAt = Number.isFinite(resetMs) && resetMs > 0 && resetMs <= 8.64e15 ? win.resetsAt : undefined;
  if (resetsAt && resetsAt * 1000 <= nowMs) {
    return { label, available: false, pct: null, severity: 'normal', expired: true, resetsAt };
  }
  const pct = clampPct(win.usedPercent);
  return {
    label,
    available: true,
    pct,
    rawPct: win.usedPercent,
    severity: severityOf(win.usedPercent),
    resetsAt,
  };
}

function groupedWindow(groups: AntigravityQuotaGroup[] | undefined, id: string): QuotaWindow | null {
  const buckets = groups?.flatMap((group) => group.buckets).filter((entry) =>
    entry.id === id && Number.isFinite(entry.remainingFraction)
    && entry.remainingFraction >= 0 && entry.remainingFraction <= 1);
  const bucket = buckets?.length === 1 ? buckets[0] : null;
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
  includeInactive = false,
  nowMs = Date.now(),
): TopBarUsageModel {
  if (!providers) return { items: [], hiddenCount: USAGE_PROVIDERS.length };

  const items: TopBarHarnessItem[] = [];
  for (const meta of USAGE_PROVIDERS) {
    const u = providers[meta.id];
    if (!u || (!includeInactive && !isActiveInLastWeek(u))) continue;

    const direct = [u.quota?.fiveHour, u.quota?.weekly].filter((win): win is QuotaWindow => !!win);
    const fiveHourWindow = direct.find((win) => win.windowMinutes === 300)
      ?? (u.quota?.fiveHour?.windowMinutes == null ? u.quota?.fiveHour : null);
    const weeklyWindow = direct.find((win) => win.windowMinutes === 10080)
      ?? (u.quota?.weekly?.windowMinutes == null ? u.quota?.weekly : null);
    let fiveHour = makeSlot('5h', fiveHourWindow, nowMs);
    let weekly = makeSlot('7d', weeklyWindow, nowMs);
    const groupedFiveHour = groupedWindow(u.quota?.groups, 'gemini-5h');
    const groupedWeekly = groupedWindow(u.quota?.groups, 'gemini-weekly');
    if (!fiveHour.available && groupedFiveHour) fiveHour = makeSlot('5h', groupedFiveHour, nowMs);
    if (!weekly.available && groupedWeekly) weekly = makeSlot('7d', groupedWeekly, nowMs);
    const limits: AccountLimit[] = u.quota?.groups?.length
      ? u.quota.groups.flatMap((group) => group.buckets.filter((bucket) =>
        Number.isFinite(bucket.remainingFraction) && bucket.remainingFraction >= 0 && bucket.remainingFraction <= 1)
        .sort((a, b) => (a.id === 'gemini-5h' ? 0 : a.id === 'gemini-weekly' ? 1 : 2)
          - (b.id === 'gemini-5h' ? 0 : b.id === 'gemini-weekly' ? 1 : 2))
        .map((bucket) => ({
          label: bucket.id === 'gemini-5h' ? '5h' : bucket.id === 'gemini-weekly' ? '7d' : bucket.name,
          group: group.name,
          slot: makeSlot(bucket.id === 'gemini-5h' ? '5h' : '7d', {
            usedPercent: 100 * (1 - bucket.remainingFraction), resetsAt: bucket.resetsAt,
          }, nowMs),
        })))
      : [
        { label: '5h', slot: fiveHour }, { label: '7d', slot: weekly },
        ...direct.filter((win) => typeof win.windowMinutes === 'number' && Number.isFinite(win.windowMinutes)
          && win.windowMinutes > 0 && ![300, 10080].includes(win.windowMinutes))
          .map((win) => ({ label: `${win.windowMinutes}m`, slot: makeSlot('5h', {
            usedPercent: win.usedPercent, resetsAt: win.resetsAt,
          }, nowMs) })),
        ...(u.quota?.opus ? [{ label: 'Opus weekly', slot: makeSlot('7d', u.quota.opus, nowMs) }] : []),
      ];
    // A passed reset invalidates the number, not evidence that this account has quota.
    const hasWindowQuota = limits.some((limit) => limit.slot.available || limit.slot.expired);
    const stamp = u.quota?.updatedAt;
    const observed = typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0 && stamp <= nowMs + 60_000 ? stamp : undefined;
    const stale = !observed || nowMs - observed > (meta.id === 'antigravity' ? 15 : 30) * 60_000;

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
      quotaUpdatedAt: observed,
      quotaSource: meta.id === 'antigravity' || u.quota?.source === 'live' ? 'Checked' : 'Snapshot',
      stale,
      limits,
    });
  }

  return {
    items,
    hiddenCount: Math.max(0, USAGE_PROVIDERS.length - items.length),
  };
}
