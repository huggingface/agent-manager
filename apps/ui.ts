import type { Result, Row, Run } from './hub.ts'

const mark = '<svg class="mark" viewBox="0 0 28 24" fill="currentColor" aria-hidden="true"><path fill-rule="evenodd" d="M0 0H28V24H24V4H20V24H16V4H12V24H8V14H4V24H0ZM4 4H8V10H4Z"/></svg>'
const glyph = (path: string) => '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="' + path + '"/></svg>'
const arrow = glyph('M8 5l5 5-5 5')
const grid = glyph('M3 3h5v5H3z M12 3h5v5h-5z M3 12h5v5H3z M12 12h5v5h-5z')
const plus = glyph('M10 3v14 M3 10h14')
const lock = glyph('M5 8h10v9H5z M7 8V6a3 3 0 0 1 6 0v2 M10 12v1')
const back = '<button id="back" class="quiet">← Back</button>'
const el = (id: string) => document.getElementById(id)!
const on = (id: string, fn: () => void) => { el(id).onclick = fn }
const input = () => document.querySelector('input')!
const form = (fn: (value: string) => void) => {
  document.querySelector('form')!.onsubmit = event => { event.preventDefault(); fn(input().value.trim()) }
}

export function mount(run: Run, push?: () => void) {
  const root = document.querySelector('main')!
  let user: Result['user']
  let generation = 0
  let prefill = ''
  let timer: number
  let screen = 'start'
  let retry: (() => void) | undefined

  // Only static markup is interpolated. All Hub data goes through DOM properties.
  function card(name: string, body: string) {
    screen = name
    clearTimeout(timer)
    retry = undefined
    generation++
    root.innerHTML = '<header>' + mark + 'Agent Manager</header><section>' + body +
      '<p role="alert" id="error"></p></section>' + (user ?
      '<footer><span id="avatar"></span><span id="name"></span><button class="quiet" id="logout">Sign out</button></footer>' : '')
    if (user) {
      el('name').textContent = '@' + user.name + (user.temporary ? ' · This session only' : '')
      el('avatar').textContent = user.name[0].toUpperCase()
      if (user.avatar) {
        const image = new Image()
        image.alt = ''
        image.referrerPolicy = 'no-referrer'
        image.onload = () => document.getElementById('avatar')?.replaceChildren(image)
        image.src = user.avatar
      }
      on('logout', async () => {
        await run('cancel')
        if (await call('signout')) {
          user = undefined
          prefill = ''
          signin()
        }
      })
    }
  }

  function message(text: string) { el('error').textContent = text }

  async function call(action: string, value?: string) {
    const current = generation
    const result: Result = await run(action, value).catch(() => ({ error: 'Could not complete that action. Please try again.' }))
    if (current !== generation) return
    if (result.error) { message(result.error); return }
    if (result.prefill) prefill = result.prefill
    if (result.user) {
      user = result.user
      if (prefill) existing()
      else choice()
    }
    return result
  }

  function signin() {
    card('login', `
      <h1>Welcome to Agent Manager</h1>
      <p>Sign in to open your private Space or create a new one.</p>
      <button id="login" class="primary"><span aria-hidden="true">🤗</span> Sign in with Hugging Face</button>
      <details><summary>Or paste an HF access token</summary>
        <form><input type="password" aria-label="HF access token" autocomplete="off" spellcheck="false" required placeholder="hf_…">
        <button>Sign in</button></form>
        <p class="hint"><button class="link" id="tokens">Create a token ↗</button> with read access to your private Space.</p>
      </details>`)
    on('tokens', () => void call('tokens'))
    on('login', async () => {
      const button = el('login') as HTMLButtonElement
      button.disabled = true
      button.textContent = 'Starting sign-in…'
      const result = await call('login')
      button.disabled = false
      button.textContent = '🤗 Sign in with Hugging Face'
      if (!result) return
      card('auth', `<h1>Finish signing in</h1>` + (result.code ?
        '<p>Enter this code on Hugging Face. Only approve the matching request from the Hugging Face CLI.</p><button id="code" title="Copy code"></button>' :
        '<p>Approve access in your browser, then return here.</p>') +
        '<button class="primary" id="again">Open browser ↗</button><button id="cancel" class="quiet">Cancel</button>')
      if (result.code) {
        el('code').textContent = result.code
        on('code', async () => {
          try {
            await navigator.clipboard.writeText(result.code!)
            el('again').textContent = 'Code copied · Open browser ↗'
          } catch { message('Enter the code manually in your browser.') }
        })
      }
      on('again', () => void call('browser'))
      on('cancel', cancel)
      const poll = async () => {
        const response = await call('poll')
        if (response?.delay) timer = window.setTimeout(poll, response.delay)
        else if (!response && screen === 'auth') {
          const error = el('error').textContent
          cancel()
          message(error || 'Please try signing in again.')
        }
      }
      timer = window.setTimeout(poll, result.delay)
      // Render the code first, before switching away to the system browser.
      requestAnimationFrame(() => {
        if (screen === 'auth') void call('browser')
      })
    })
    form(async value => {
      input().value = ''
      await call('token', value)
    })
  }

  function choice() {
    card('choice', `<h1>Choose your Agent Manager</h1>
      <p>Agent Manager runs in a private Hugging Face Space.</p>
      <button class="choice" id="existing">${grid}<span>Use an existing Agent Manager<small>Find a Space or enter its name</small></span>${arrow}</button>
      <button class="choice" id="new">${plus}<span>Create a new Agent Manager<small>Start from the official template</small></span>${arrow}</button>` +
      (push ? '<button id="push" class="quiet">Enable notifications</button>' : ''))
    on('existing', existing)
    on('new', create)
    if (push) on('push', push)
  }

  function existing() {
    card('existing', back + `<h1>Open a Space</h1>
      <form><input placeholder="owner/name" autocorrect="off" autocapitalize="none" spellcheck="false" aria-label="Space name" required>
      <button class="accent">Open</button></form>
      <div class="bar"><strong id="filter">Agent Manager Spaces</strong><button class="link" id="all" hidden>All Docker Spaces</button></div>
      <div id="list">Looking for Spaces…</div>`)
    on('back', choice)
    input().value = prefill
    prefill = ''
    form(value => watch('open', value))
    void call('list').then(result => {
      if (screen !== 'existing') return
      if (!result?.rows) { el('list').textContent = 'Enter a Space name above to open it directly.'; return }
      const render = (all: boolean) => {
        const rows = result.rows!.filter(s => all || s.am)
        el('filter').textContent = all ? 'Docker Spaces' : 'Agent Manager Spaces'
        el('all').textContent = all ? 'Agent Manager only' : 'All Docker Spaces'
        el('all').hidden = false
        on('all', () => render(!all))
        el('list').replaceChildren(...rows.map(row))
        if (!rows.length) el('list').textContent = 'No matches. Try another name or create a new Space.'
      }
      render(false)
    })
  }

  function row(space: Row) {
    const item = document.createElement('article')
    item.innerHTML = '<div><strong></strong><small></small></div><button>Open</button>'
    item.querySelector('strong')!.textContent = space.id
    const status = item.querySelector('small')!
    status.innerHTML = (space.private ? lock + 'Private' : 'Public') + '<i></i>'
    status.append(space.stage)
    status.dataset.stage = space.stage
    const button = item.querySelector('button')!
    button.disabled = !space.private
    button.onclick = () => watch('open', space.id)
    return item
  }

  function create() {
    card('create', back + `<h1>Create a private Space</h1>
      <p>Duplicate <b>lvwerra/agent-manager-template</b> on CPU Basic. Mount a private read-write bucket at <b>/data</b> before signing in to your agents.</p>
      <label for="repo" id="owner"></label><form><input id="repo" required autocapitalize="none" spellcheck="false" value="agent-manager">
      <button class="accent">Create</button></form>
      <button id="duplicate" class="quiet">Duplicate in your browser ↗</button>`)
    el('owner').textContent = user!.name + '/'
    on('back', choice)
    form(value => watch('create', value))
    on('duplicate', () => watch('duplicate', input().value))
  }

  async function watch(action: string, value: string) {
    card('waiting', '<h1 id="status">Connecting…</h1><p id="id"></p><button class="quiet" id="cancel">Cancel</button>')
    on('cancel', cancel)
    el('id').textContent = value
    const current = generation
    const check = async (next: string) => {
      retry = undefined
      const result = await call(next, value)
      if (generation !== current) return
      if (!result || result.duplicate) {
        el('status').textContent = result?.duplicate ? 'Finish on the Hub' : 'Could not connect'
        el('cancel').textContent = 'Back'
        if (result?.duplicate) {
          el('id').textContent = 'This login cannot create a Space directly. Duplicate as ' + result.id + ' and select Private.'
          const open = document.createElement('button')
          open.className = 'primary'
          open.textContent = 'Duplicate in browser ↗'
          open.onclick = () => watch('duplicate', value)
          el('cancel').before(open)
        }
        return
      }
      el('id').textContent = (action === 'duplicate' ? 'Choose Private and use the name ' : '') + result.id
      el('status').textContent = result.status ?? 'Opening Agent Manager…'
      if (result.delay) {
        retry = () => { clearTimeout(timer); void check('watch') }
        timer = window.setTimeout(retry, result.delay)
      }
    }
    await check(action)
  }

  function cancel() {
    void run('cancel')
    if (user) choice()
    else signin()
  }

  card('start', '<p>Checking your account…</p>')
  void call('restore').then(result => {
    if (screen !== 'start') return
    const error = el('error').textContent
    if (!result?.user) signin()
    if (error) message(error)
  })
  return {
    back() {
      if (['choice', 'login', 'start'].includes(screen)) return false
      cancel()
      return true
    },
    resume() { retry?.() },
    link(value: string) {
      prefill = value
      if (user) existing()
    },
    closed(failed: boolean) {
      cancel()
      if (failed) message('Space unavailable. Reopen it to renew access or check your permissions.')
    },
  }
}
