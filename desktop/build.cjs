const { buildSync } = require('esbuild')
require('node:fs').rmSync('dist', { recursive: true, force: true })
const options = { bundle: true, entryNames: '[name]', outdir: 'dist', target: 'es2022' }
buildSync({ ...options, platform: 'node', external: ['electron', 'electron-updater'],
  entryPoints: ['main', 'badge', 'launcher', 'policy', 'store', 'loopback'].map(name => 'src/' + name + '.ts'),
  define: { HF_OAUTH_CLIENT_ID: JSON.stringify(process.env.HF_OAUTH_CLIENT_ID || '') } })
buildSync({ ...options, entryPoints: ['src/ui.ts', '../apps/style.css'], loader: { '.woff2': 'file' } })
