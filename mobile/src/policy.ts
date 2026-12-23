export type Space = { origin: string, label: string }

export function spaceOrigin(raw: string) {
  const value = raw.trim()
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.hf\.space\/?$/i.test(value)) return null
  return new URL(value).origin
}

export function hubFor(origin: string) {
  const owner = new URL(origin).hostname.match(/^(.+)-agent-manager\.hf\.space$/)?.[1]
  return owner ? 'https://huggingface.co/spaces/' + owner + '/agent-manager' : 'https://huggingface.co/login'
}

// Links may select a saved destination or prefill the URL; never import data.
export function fromLink(raw: string) {
  if (!/^agentmanager:\/\/open\?space=[^&#\s]+$/.test(raw)) return null
  return spaceOrigin(new URL(raw).searchParams.get('space') ?? '')
}

export function route(status: number) {
  if (status === 401 || status === 403 || status === 404 || (status >= 300 && status < 400)) return 'login'
  if (status === 202 || status === 429 || status >= 500) return 'waking'
  if (status >= 200 && status < 300) return 'ready'
  return 'offline'
}

export function retryDelay(attempt: number) {
  return Math.min(30, 2 ** Math.min(attempt + 1, 5)) * 1000
}
