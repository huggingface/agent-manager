import { ipcRenderer } from 'electron'
import { sumTabBarBadges } from './policy'

function readUnreadCount(): number | null {
  const bar = document.querySelector('.board-tabs-bar')
  if (bar) {
    return sumTabBarBadges(Array.from(bar.querySelectorAll('.board-tab-badge'), el => el.textContent))
  }
  // Keep the last badge count while AM Settings temporarily unmounts the top bar.
  if (document.querySelector('.app.app-suspended')) return null
  const switcher = document.querySelector('.board-switch-btn')
  if (switcher) {
    return sumTabBarBadges(Array.from(switcher.querySelectorAll('.brand-badge'), el => el.textContent))
  }
  return 0
}

window.addEventListener('DOMContentLoaded', () => {
  let pending = false
  let last = -1
  function refresh() {
    if (pending) return
    pending = true
    setTimeout(() => {
      pending = false
      const count = readUnreadCount()
      if (count !== null && count !== last) ipcRenderer.send('attention', last = count)
    }, 300)
  }
  new MutationObserver(refresh).observe(document.body, {
    childList: true, subtree: true, characterData: true, attributeFilter: ['class'],
  })
  refresh()
})
