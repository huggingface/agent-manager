import { parseSpace, spaceHost } from '../../apps/hub.ts'

// A custom URL or notification can prefill the form. Opening still requires a tap.
export function fromLink(raw: string) {
  if (!/^agentmanager:\/\/open\?space=[^&#\s]+$/.test(raw)) return null
  const value = new URL(raw).searchParams.get('space') ?? ''
  try { return spaceHost(value) || parseSpace(value) } catch { return null }
}
