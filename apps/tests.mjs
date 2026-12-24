import test from 'node:test'
import assert from 'node:assert/strict'
import { challenge, deviceClient, Login, mobileCallback } from './auth.ts'
import { parseSpace, docker, Hub } from './hub.ts'

const site = 'https://my-team-manager.hf.space'
const id = 'my-team/manager'
const space = { id, host: site, subdomain: 'my-team-manager', sdk: 'docker', private: true,
  cardData: { title: 'Agent Manager' }, runtime: { stage: 'RUNNING' } }

test('parse IDs, Hub links and discovered Space hosts without guessing namespace boundaries', () => {
  for (const value of [id, ' https://huggingface.co/spaces/' + id + '/ ', site, site.toUpperCase() + '/']) {
    assert.equal(parseSpace(value, docker([space])), id)
  }
  for (const value of ['a/b/..', 'a/b?token=hi', 'a//b', 'a/../x', 'https://hf.co/spaces/' + id,
    site + '.bad', site + '/url', 'https://other.hf.space', 'my-team/%2e%2e']) {
    assert.throws(() => parseSpace(value, docker([space])))
  }
})

test('discover Docker Spaces by title or ID and keep an all-Docker fallback', () => {
  const rows = docker([space, { ...space, sdk: 'gradio' },
    { ...space, cardData: {}, id: 'user/other' }, { ...space, cardData: {}, id: 'user/agent-manager-v2', private: false }])
  assert.deepEqual(rows.map(s => [s.am, s.private]), [[true, true], [false, true], [true, false]])
})

test('PKCE S256 vector, state, exact callback, one exchange, no client secret', async () => {
  assert.equal(await challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  let params
  const login = new Login('public', async (endpoint, body) => {
    assert.equal(endpoint, 'token')
    params = new URLSearchParams(body)
    return { accessToken: 'test' }
  })
  await login.begin(mobileCallback)
  const q = new URL(login.uri).searchParams
  const state = q.get('state')
  assert.ok(state.length >= 43)
  const url = mobileCallback + '?code=a&state=' + state
  for (const bad of [url + '#frag', url + '&code=b', url + '&state=other', url.replace('oauth', 'elsewhere'),
    url.replace('callback', 'callback/'), url.replace(state, 'wrong'), 'https://evil.test/?code=a&state=' + state]) {
    assert.equal(login.callback(bad), false)
  }
  assert.equal(login.callback(url), true)
  assert.equal(login.callback(url), false)
  assert.equal((await login.poll()).access, 'test')
  assert.equal(q.get('code_challenge_method'), 'S256')
  assert.equal(q.get('code_challenge'), await challenge(params.get('code_verifier')))
  assert.equal(params.get('redirect_uri'), mobileCallback)
  assert.ok(!params.has('client_secret'))
  await assert.rejects(login.poll())
})

test('device authorization honors default interval, slow_down and refresh rotation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const replies = [{ verification_uri: 'https://hf.co/oauth/device', user_code: 'show', device_code: 'private', expires_in: 300 },
    { error: 'authorization_pending' }, { error: 'slow_down' },
    { access_token: 'first', refresh_token: 'refresh', expires_in: 3600 },
    { access_token: 'second', refresh_token: 'rotated', expires_in: 3600 }]
  const login = new Login('', async (path, form) => {
    const data = new URLSearchParams(form)
    assert.equal(data.get('client_id'), deviceClient)
    if (path === 'device') assert.ok(data.get('scope').includes('read-repos'))
    else if (data.has('refresh_token')) assert.equal(data.get('refresh_token'), 'refresh')
    else assert.equal(data.get('device_code'), 'private')
    return replies.shift()
  })
  assert.equal(await login.begin(), 'show')
  assert.equal(await login.poll(), 5000)
  for (const wait of [5000, 10000]) {
    t.mock.timers.tick(5000)
    assert.equal(await login.poll(), wait)
  }
  t.mock.timers.tick(10000)
  const first = await login.poll()
  assert.equal(first.access, 'first')
  assert.equal((await login.refresh(first)).refresh, 'rotated')
})

async function fixture(t) {
  const calls = [], opened = [], visits = [], probes = []
  const options = { space: { ...space }, status: 200, duplicate: 200 }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('whoami-v2')) return Response.json({ name: 'my-team' })
    if (url.endsWith('duplicate')) return Response.json({}, { status: options.duplicate })
    if (url.includes('?')) return Response.json([options.space])
    if (url.endsWith('/jwt')) return Response.json({ token: 'test.jwt.only', exp: Date.now() / 1000 + 600 })
    return Response.json(options.space)
  })
  const hub = new Hub({
    client: '', write: async () => true, stop() {},
    probe: async (...args) => { probes.push(args); return options.status },
    open: async (...args) => { opened.push(args) },
    browser: async url => { visits.push(url) },
  })
  const result = await hub.run('token', 'hf_fixture')
  assert.equal(result.user.name, 'my-team')
  assert.ok(!JSON.stringify(result).includes('hf_fixture'))
  return { run: hub.run.bind(hub), calls, opened, visits, probes, options }
}

test('account credential only on Hub API calls, no redirects, only Space JWT reaches native view', async t => {
  const { run, calls, opened, probes } = await fixture(t)
  await run('list')
  await run('open', site)
  assert.deepEqual(probes, [[site, 'test.jwt.only']])
  assert.deepEqual(opened[0].slice(0, 3), [id, site, 'test.jwt.only'])
  assert.equal(calls.length, 4)
  for (const { url, init } of calls) {
    assert.ok(url.startsWith('https://huggingface.co/api/'))
    assert.equal(init.headers.Authorization, 'Bearer hf_fixture')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
  }
})

test('private duplicate posts once, waits through build and sleep, opens after health succeeds', async t => {
  const { run, calls, opened, options, probes } = await fixture(t)
  options.space.runtime = { stage: 'BUILDING' }
  assert.match((await run('create', 'manager')).status, /Building/)
  options.space.runtime.stage = 'SLEEPING'
  assert.match((await run('watch')).status, /Waking/)
  assert.equal(probes.length, 1)
  assert.equal(opened.length, 0)
  options.space.runtime.stage = 'RUNNING'
  await run('watch')
  assert.equal(opened.length, 1)
  const writes = calls.filter(c => c.init.method === 'POST')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].url, 'https://huggingface.co/api/spaces/lvwerra/agent-manager-template/duplicate')
  assert.deepEqual(JSON.parse(writes[0].init.body), { repository: id, visibility: 'private', hardware: 'cpu-basic' })
})

test('permission refusal needs explicit browser handoff, cancel stops pending opens', async t => {
  const { run, options, visits, opened } = await fixture(t)
  options.duplicate = 403
  assert.equal((await run('create', 'manager')).duplicate, true)
  assert.equal(visits.length, 0)
  options.space.runtime = { stage: 'BUILDING' }
  await run('duplicate', 'manager')
  assert.deepEqual(visits, ['https://huggingface.co/spaces/lvwerra/agent-manager-template?duplicate=true'])
  await run('cancel')
  options.space.runtime.stage = 'RUNNING'
  assert.ok((await run('watch')).error)
  assert.equal(opened.length, 0)
})

test('no remote page on public repos, other hosts, non-Docker apps or masked 404s', async t => {
  const { run, options, opened, probes } = await fixture(t)
  for (const patch of [{ private: false }, { sdk: 'gradio' }, { host: site + '.example' }, { id: 'board/other' }]) {
    options.space = { ...space, ...patch }
    assert.ok((await run('open', id)).error)
  }
  assert.equal(probes.length, 0)
  options.space = space
  options.status = 404
  assert.ok((await run('open', id)).error)
  assert.equal(opened.length, 0)
})

test('stale discovery cannot silently send a Space credential to a replacement host', async t => {
  const { run, options, probes } = await fixture(t)
  await run('list')
  options.space.host = 'https://huggingfaceswarms-msgboard.hf.space'
  assert.ok((await run('open', site)).error)
  assert.equal(probes.length, 0)
})

test('health retries offline and unavailable instances without opening early', async t => {
  const { run, options, opened } = await fixture(t)
  options.status = 0
  assert.equal((await run('open', id)).delay, 5000)
  for (const status of [202, 429, 503]) {
    options.status = status
    assert.equal((await run('watch')).delay, 5000)
  }
  assert.equal(opened.length, 0)
  options.status = 200
  await run('watch')
  assert.equal(opened.length, 1)
})

test('an expired device request never reaches token exchange', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const login = new Login('', async endpoint => {
    assert.equal(endpoint, 'device')
    return { verification_uri: 'https://hf.co/oauth/device', user_code: 'visible', device_code: 'hidden', expires_in: 300 }
  })
  await login.begin()
  t.mock.timers.tick(300000)
  await assert.rejects(login.poll(), /expired/)
})
