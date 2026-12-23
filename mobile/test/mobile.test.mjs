import test from 'node:test'
import assert from 'node:assert/strict'
import { fromLink, spaceOrigin, hubFor, route, retryDelay } from '../src/policy.ts'

const origin = 'https://my-team-agent-manager.hf.space'

test('strict direct URLs only', () => {
  assert.equal(spaceOrigin(origin.toUpperCase() + '/'), origin)
  for (const url of ['http://x.hf.space', 'https://user@x.hf.space', 'https://x.y.hf.space',
    'https://x.hf.space.example', 'https://x.hf.space:123', origin + '/..', origin + '?q', origin + '#x']) {
    assert.equal(spaceOrigin(url), null)
  }
})

test('Hub sign-in for standard and custom names', () => {
  assert.equal(hubFor(origin), 'https://huggingface.co/spaces/my-team/agent-manager')
  assert.equal(hubFor('https://custom.hf.space'), 'https://huggingface.co/login')
})

test('deep link can only prefill a Space origin', () => {
  const link = 'agentmanager://open?space=' + encodeURIComponent(origin)
  assert.equal(fromLink(link), origin)
  for (const url of [link + '#', link + '&token=x', link + '&space=' + origin,
    link.replace('open', 'open.evil'), link.replace('open', 'user@open'), 'https://open?space=' + origin,
    'agentmanager://open?space=javascript%3Aalert(1)', link + '%2Fadmin']) assert.equal(fromLink(url), null)
})

test('private Spaces reach sign-in, transient failures retry with bounded backoff', () => {
  for (const code of [302, 401, 403, 404]) assert.equal(route(code), 'login')
  for (const code of [202, 429, 500, 502, 503]) assert.equal(route(code), 'waking')
  assert.equal(route(0), 'offline')
  assert.equal(route(200), 'ready')
  assert.deepEqual([0, 1, 2, 3, 4, 100].map(retryDelay), [2000, 4000, 8000, 16000, 30000, 30000])
})
