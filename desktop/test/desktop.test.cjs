const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spaceOrigin, webUrl, inside, headersFor, sumTabBarBadges } = require('../dist/policy')
const { save, readSettings, upsert } = require('../dist/store')
const origin = 'https://you-agent-manager.hf.space'
const token = 'hf_fixture'

test('canonical Space', () => {
  assert.equal(spaceOrigin('  ' + origin.toUpperCase() + '/ '), origin)
})

test('reject credentials, schemes, host tricks, paths, ports and URL data', () => {
  for (const value of ['http://x.hf.space', 'https://x.hf.space.evil.test', origin + ':443',
    'https://x@a.hf.space', origin + '?token=hi', origin + '/a/..', origin + '#', 'file:///tmp',
    'https://a.b.hf.space', 'https://hf.space', 'https://-x.hf.space', 'https://a\\b.hf.space']) {
    assert.throws(() => spaceOrigin(value), value)
  }
})

test('only web destinations may reach the default browser', () => {
  for (const url of ['javascript:void(0)', 'file:///etc', 'mailto:hi', 'data:,hi', 'https://a:b@host', 'about:blank', 'bad']) {
    assert.equal(webUrl(url), undefined)
  }
  assert.ok(webUrl('https://github.com'))
  assert.ok(webUrl('http://localhost:8080'))
  assert.equal(inside('https://github.com', origin), false)
  assert.equal(inside('https://huggingface.co/oauth/authorize?client_id=1', origin), true)
  assert.equal(inside('https://huggingface.co.evil.test/login', origin), false)
})

test('only exact HTTPS and WSS match, including on redirects', () => {
  const initial = { Accept: '*/*' }
  const sent = headersFor(origin + '/api', initial, origin, token, true)
  assert.equal(sent.Authorization, 'Bearer ' + token)
  assert.equal(headersFor(origin.replace('https:', 'wss:') + '/ws', {}, origin, token, true).Authorization, sent.Authorization)
  for (const url of ['http://you-agent-manager.hf.space', 'ws://you-agent-manager.hf.space',
    'https://elsewhere.hf.space', origin + '.other.com', origin + ':444', origin + '@evil.test',
    'https://huggingface.co/login', 'https://huggingfaceswarms-msgboard.hf.space', 'blob:' + origin + '/id', 'bad']) {
    assert.deepEqual(headersFor(url, sent, origin, token, true), initial, url)
  }
  assert.deepEqual(headersFor(origin, sent, origin, token, false), initial)
  assert.deepEqual(headersFor(origin, { authorization: 'Basic other' }, origin, token, true), { authorization: 'Basic other' })
})

test('disk round trip, unique partitions and stable IDs', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-desktop-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const file = path.join(tmp, 'config.json')
  const data = readSettings(file)
  const space = upsert(data, origin, 'you/agent-manager')
  const second = upsert(data, 'https://two.hf.space', 'Work')
  assert.notEqual(second.id, space.id)
  data.active = space.id
  data.bounds = { x: 0, y: 0, width: 980, height: 720, maximized: true }
  save(file, data)
  assert.deepEqual(readSettings(file), data)
  assert.equal(fs.readFileSync(file, 'utf8').includes(token), false)
  assert.equal(upsert(data, origin, 'Again').id, space.id)
  assert.equal(data.spaces.length, 2)
  assert.ok(data.spaces.every(s => !s.encrypted))
})

test('loopback accepts the matching request only on its ephemeral callback URI', async t => {
  const { redirect, stop } = require('../dist/loopback')
  t.after(stop)
  const uri = await redirect(value => value === uri + '?state=fixture')
  assert.match(uri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/)
  assert.equal((await fetch(uri + '/x?state=fixture')).status, 400)
  assert.equal((await fetch(uri + '?state=wrong')).status, 400)
  assert.equal((await fetch(uri + '?state=fixture')).status, 200)
})

test('tab bar unread badges sum cleanly across numeric, capped and invalid values', () => {
  assert.equal(sumTabBarBadges([]), 0)
  assert.equal(sumTabBarBadges(['3']), 3)
  assert.equal(sumTabBarBadges(['3', ' 12 ', '0']), 15)
  assert.equal(sumTabBarBadges(['99+', '4']), 103)
  assert.equal(sumTabBarBadges(['', null, undefined, 'abc', '-5', '12px', '2']), 2)
})

require('../../apps/tests.mjs')
