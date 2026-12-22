import type { ProviderUsage, Usage } from '../api';
import { USAGE_PROVIDERS } from './topbarUsage';

const ALL_PROVIDER_IDS = USAGE_PROVIDERS.map((p) => p.id);

let cachedProviders: Record<string, ProviderUsage> = {};
let providerRequestedAt: Record<string, number> = {};
let providerFetchedAt: Record<string, number> = {};
let fullFetchedAt = 0;
let generatedAt = '';

export function getCachedUsage(): { usage: Usage | null; fetchedAt: number } {
  const keys = Object.keys(cachedProviders);
  if (keys.length === 0) return { usage: null, fetchedAt: 0 };
  return {
    usage: { providers: { ...cachedProviders }, generatedAt },
    fetchedAt: oldestRequiredFetchedAt(),
  };
}

function oldestRequiredFetchedAt(): number {
  let minAll = Infinity;
  for (const id of ALL_PROVIDER_IDS) {
    const t = providerFetchedAt[id] ?? 0;
    if (t < minAll) minAll = t;
  }
  return Math.max(fullFetchedAt, minAll === Infinity ? 0 : minAll);
}

/**
 * True only when a complete aggregate fetch is still within `ttlMs`, OR every
 * known provider has its own fresh entry within `ttlMs`. A partial merge from
 * UsagePanel (e.g., 1 provider succeeded and 6 failed) never marks the cache fresh.
 */
export function isUsageCacheFresh(ttlMs: number, nowMs = Date.now()): boolean {
  if (fullFetchedAt > 0 && nowMs - fullFetchedAt < ttlMs) return true;
  return ALL_PROVIDER_IDS.every((id) => {
    const t = providerFetchedAt[id] ?? 0;
    return t > 0 && nowMs - t < ttlMs;
  });
}

/**
 * Merges a full `/api/usage` response, rejecting per-provider writes whose
 * request started earlier than an already-stored write for that provider.
 */
export function setCachedUsage(usage: Usage, requestedAt = Date.now(), nowMs = Date.now()): Usage {
  const next = { ...cachedProviders };
  const incoming = usage.providers ?? {};
  for (const id of new Set([...ALL_PROVIDER_IDS, ...Object.keys(incoming)])) {
    const prevReq = providerRequestedAt[id] ?? 0;
    if (requestedAt < prevReq) continue;
    providerRequestedAt[id] = requestedAt;
    providerFetchedAt[id] = nowMs;
    if (incoming[id]) next[id] = incoming[id];
    else delete next[id];
  }
  cachedProviders = next;
  if (nowMs > fullFetchedAt) fullFetchedAt = nowMs;
  generatedAt = usage.generatedAt || new Date(nowMs).toISOString();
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
  requestedAt = Date.now(),
  nowMs = Date.now(),
): void {
  const prevReq = providerRequestedAt[providerId] ?? 0;
  if (requestedAt < prevReq) return;
  providerRequestedAt[providerId] = requestedAt;
  providerFetchedAt[providerId] = nowMs;
  cachedProviders = { ...cachedProviders, [providerId]: data };
  generatedAt = new Date(nowMs).toISOString();
}

export function resetUsageCache(): void {
  cachedProviders = {};
  providerRequestedAt = {};
  providerFetchedAt = {};
  fullFetchedAt = 0;
  generatedAt = '';
}
