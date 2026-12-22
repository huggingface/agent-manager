import type { ProviderUsage, Usage } from '../api';

let cachedUsage: Usage | null = null;
let cachedAt = 0;

export function getCachedUsage(): { usage: Usage | null; fetchedAt: number } {
  return { usage: cachedUsage, fetchedAt: cachedAt };
}

export function setCachedUsage(usage: Usage, nowMs = Date.now()): void {
  cachedUsage = usage;
  cachedAt = nowMs;
}

export function mergeProviderUsage(providerId: string, data: ProviderUsage, nowMs = Date.now()): void {
  const prevProviders = cachedUsage?.providers ?? {};
  cachedUsage = {
    providers: { ...prevProviders, [providerId]: data },
    generatedAt: new Date(nowMs).toISOString(),
  };
  cachedAt = nowMs;
}

export function resetUsageCache(): void {
  cachedUsage = null;
  cachedAt = 0;
}
