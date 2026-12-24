import { ipcRenderer } from 'electron'

window.addEventListener('DOMContentLoaded', () => {
  let pending = false
  let last = -1
  function refresh() {
    if (pending) return
    pending = true
    setTimeout(() => {
      pending = false
      const count = document.querySelectorAll('.row.session.attention:not(.archived)').length
      if (count !== last) ipcRenderer.send('attention', last = count)
    }, 300)
  }
  new MutationObserver(refresh).observe(document.body, {
    childList: true, subtree: true, attributeFilter: ['class'],
  })
  refresh()
})
