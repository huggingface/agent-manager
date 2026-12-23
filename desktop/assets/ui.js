const form = document.querySelector('form')
if (form.id === 'find') {
  form.onsubmit = e => { e.preventDefault(); launcher.find(form.elements[0].value) }
  onkeydown = e => { if (e.key === 'Escape') window.close() }
} else {
  launcher.list().then(({ spaces, secure }) => {
    if (!secure) {
      form.elements.token.disabled = true
      form.elements.token.placeholder = 'Unlock a system keyring to use tokens'
    }
    for (const space of spaces) {
      const row = document.createElement('div')
      const open = document.createElement('button')
      const remove = document.createElement('button')
      open.textContent = space.label
      const host = document.createElement('small')
      host.textContent = space.origin
      open.append(host)
      open.onclick = () => launcher.connect(space.id)
      remove.textContent = 'Forget'
      remove.onclick = async () => {
        if (confirm('Forget this Space and clear its session?')) {
          await launcher.remove(space.id)
          row.remove()
        }
      }
      row.append(open, remove)
      document.querySelector('#spaces').append(row)
    }
  })
  form.onsubmit = async e => {
    e.preventDefault()
    const { url, label, token } = form.elements
    const request = launcher.save(url.value, label.value, token.value.trim())
    token.value = ''
    try { await request } catch {
      document.querySelector('[role=alert]').textContent = 'Check the HTTPS Space URL, token format and system keyring.'
    }
  }
}
