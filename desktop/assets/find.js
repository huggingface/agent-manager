const form = document.querySelector('form')
form.onsubmit = e => { e.preventDefault(); launcher.find(form.elements[0].value) }
onkeydown = e => { if (e.key === 'Escape') window.close() }
