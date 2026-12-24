// A terminal submit can time out before Codex records the input. Waiting,
// an empty composer, or an assistant reply alone cannot establish delivery.
// A later native *user* record does: like a confirmed subsequent AM prompt,
// it supersedes the old delivery warning, without resending anything.
export function hasLaterCodexInput(session, digest, now = Date.now()) {
  const failure = session?.deliveryError;
  if (session?.cli !== 'codex' || !session.codexRollout || !failure) return false;
  if (!['input-not-confirmed', 'input-not-submitted', 'input-not-ready'].includes(failure.code)) return false;
  if (digest?.activityError) return false;
  const failedAt = Date.parse(failure.at);
  const promptedAt = digest?.lastPromptTs;
  return Number.isFinite(failedAt) && typeof promptedAt === 'number'
    && Number.isFinite(promptedAt) && promptedAt > failedAt && promptedAt <= now;
}

// The digest read can await disk I/O. Compare the observation with the current
// store entry before clearing anything; another failure or repin wins the race.
export function recoverCodexDelivery(observed, digest, { store, isShared, unsubmittedInput }) {
  const current = store.get(observed.id);
  if (!current || current.deliveryError !== observed.deliveryError
      || current.codexRollout !== observed.codexRollout
      || current.codexSessionId !== observed.codexSessionId
      || isShared(current) || !hasLaterCodexInput(current, digest)
      || unsubmittedInput(current.id)) return current || observed;
  store.update(current.id, { deliveryError: undefined });
  return store.get(current.id);
}
