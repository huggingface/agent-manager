const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { spaceOrigin, webUrl, inside, headersFor, hubPage } = require('../dist/policy')
const { save, readSettings, upsert, decryptToken } = require('../dist/store')
const origin = 'https://you-agent-manager.hf.space'
const token = 'hf_fixture'

test('canonical Space and corresponding Hub page', () => {
  assert.equal(spaceOrigin('  ' + origin.toUpperCase() + '/ '), origin)
  assert.equal(hubPage(origin), 'https://huggingface.co/spaces/you/agent-manager')
  assert.equal(hubPage('https://x-other.hf.space'), undefined)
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

test('disk round trip, token binding, unique partitions and removal by resaving', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-desktop-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const file = path.join(tmp, 'config.json')
  const data = readSettings(file)
  const space = upsert(data, origin, 'Home', token, text => Buffer.from(text).reverse())
  const second = upsert(data, 'https://two.hf.space', 'Work', '')
  assert.notEqual(second.id, space.id)
  data.active = space.id
  data.bounds = { x: 0, y: 0, width: 980, height: 720, maximized: true }
  save(file, data)
  assert.deepEqual(readSettings(file), data)
  assert.equal(fs.readFileSync(file, 'utf8').includes(token), false)
  const decrypt = buf => buf.reverse().toString()
  assert.equal(decryptToken(space, decrypt), token)
  assert.throws(() => decryptToken({ ...space, origin: second.origin }, decrypt))
  assert.throws(() => upsert(data, origin, '', token, () => { throw Error('keyring locked') }))
  assert.equal(upsert(data, origin, 'Again', '').id, space.id)
  assert.equal(data.spaces.length, 2)
  assert.ok(data.spaces.every(s => !s.encrypted))
})
