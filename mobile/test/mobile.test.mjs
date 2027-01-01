import test from 'node:test'
import assert from 'node:assert/strict'
import { spaceHost as spaceOrigin } from '../../apps/hub.ts'
import { fromLink } from '../src/policy.ts'

const origin = 'https://my-team-agent-manager.hf.space'

test('strict direct URLs only', () => {
  assert.equal(spaceOrigin(origin.toUpperCase() + '/'), origin)
  for (const url of ['http://x.hf.space', 'https://user@x.hf.space', 'https://x.y.hf.space',
    'https://x.hf.space.example', 'https://x.hf.space:123', origin + '/..', origin + '?q', origin + '#x']) {
    assert.equal(spaceOrigin(url), null)
  }
})

test('deep link can only prefill a Space origin', () => {
  const link = 'agentmanager://open?space=' + encodeURIComponent(origin)
  assert.equal(fromLink(link), origin)
  for (const url of [link + '#', link + '&token=x', link + '&space=' + origin,
    link.replace('open', 'open.evil'), link.replace('open', 'user@open'), 'https://open?space=' + origin,
    'agentmanager://open?space=javascript%3Aalert(1)', link + '%2Fadmin']) assert.equal(fromLink(url), null)
})

test('owner/name links only prefill the selector and cannot trigger OAuth', () => {
  assert.equal(fromLink('agentmanager://open?space=owner%2Fname'), 'owner/name')
  assert.equal(fromLink('agentmanager://oauth/callback?code=wrong'), null)
  assert.equal(fromLink('agentmanager://open?space=..%2Fname'), null)
})
import '../../apps/tests.mjs'
