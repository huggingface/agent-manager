import type { ProviderUsage, Usage } from '../api';
import { USAGE_PROVIDERS } from './topbarUsage';

const ALL_PROVIDER_IDS = USAGE_PROVIDERS.map((p) => p.id);

let nextSeq = 0;
let cachedProviders: Record<string, ProviderUsage> = {};
let providerSeq: Record<string, number> = {};
let providerFetchedAt: Record<string, number> = {};
let generatedAt = '';

/**
 * Allocates a strictly monotonic request sequence number before issuing a
 * `/api/usage` request so out-of-order responses (even started in the same ms)
 * can never overwrite newer reads.
 */
export function beginUsageRequest(): number {
  return ++nextSeq;
}

export function getCachedUsage(): { usage: Usage | null; fetchedAt: number } {
  const keys = Object.keys(cachedProviders);
  if (keys.length === 0) return { usage: null, fetchedAt: 0 };
  let minAll = Infinity;
  for (const id of ALL_PROVIDER_IDS) {
    const t = providerFetchedAt[id] ?? 0;
    if (t < minAll) minAll = t;
  }
  return {
    usage: { providers: { ...cachedProviders }, generatedAt },
    fetchedAt: minAll === Infinity ? 0 : minAll,
  };
}

/** Receipt freshness only; never a substitute for quota.updatedAt. */
export function isProviderUsageCacheFresh(id: string, ttlMs: number, nowMs = Date.now()): boolean {
  const at = providerFetchedAt[id] ?? 0;
  return at > 0 && nowMs - at < ttlMs;
}

/**
 * True only when every known provider has its own accepted write within `ttlMs`.
 * Neither a partial UsagePanel merge nor a rejected stale aggregate can mark
 * missing/expired providers fresh.
 */
export function isUsageCacheFresh(ttlMs: number, nowMs = Date.now()): boolean {
  return ALL_PROVIDER_IDS.every((id) => {
    const t = providerFetchedAt[id] ?? 0;
    return t > 0 && nowMs - t < ttlMs;
  });
}

/**
 * Merges a full `/api/usage` response per provider, rejecting any provider entry
 * whose sequence number is older than the already-stored write for that provider.
 */
export function setCachedUsage(
  usage: Usage,
  seq = beginUsageRequest(),
  nowMs = Date.now(),
): Usage {
  const next = { ...cachedProviders };
  const incoming = usage.providers ?? {};
  let acceptedAny = false;
  for (const id of new Set([...ALL_PROVIDER_IDS, ...Object.keys(incoming)])) {
    const prevSeq = providerSeq[id] ?? 0;
    if (seq < prevSeq) continue;
    providerSeq[id] = seq;
    providerFetchedAt[id] = nowMs;
    acceptedAny = true;
    if (incoming[id]) next[id] = incoming[id];
    else delete next[id];
  }
  if (acceptedAny) {
    cachedProviders = next;
    generatedAt = usage.generatedAt || new Date(nowMs).toISOString();
  }
  return { providers: { ...cachedProviders }, generatedAt };
}

/**
 * Merges a single per-provider response (e.g., from UsagePanel) without marking
 * other providers fresh, and rejects responses older than the stored write for
 * that provider.
 */
export function mergeProviderUsage(
  providerId: string,
  data: ProviderUsage,
  seq = beginUsageRequest(),
  nowMs = Date.now(),
): void {
  const prevSeq = providerSeq[providerId] ?? 0;
  if (seq < prevSeq) return;
  providerSeq[providerId] = seq;
  providerFetchedAt[providerId] = nowMs;
  cachedProviders = { ...cachedProviders, [providerId]: data };
  generatedAt = new Date(nowMs).toISOString();
}

export function resetUsageCache(): void {
  nextSeq = 0;
  cachedProviders = {};
  providerSeq = {};
  providerFetchedAt = {};
  generatedAt = '';
}
