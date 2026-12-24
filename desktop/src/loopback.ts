import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

let server: Server | undefined
export function stop() {
  server?.close()
  server?.closeAllConnections()
  server = undefined
}

export async function redirect(receive: (url: string) => boolean) {
  stop()
  const listener = createServer((req, res) => {
    const valid = req.method === 'GET' && req.headers.host === host && req.url?.startsWith('/callback?') &&
      receive('http://' + host + req.url)
    res.writeHead(valid ? 200 : 400, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'", 'Referrer-Policy': 'no-referrer' })
    res.end(valid ? 'Return to Agent Manager. You can close this tab.' : 'Invalid or expired sign-in.')
    if (valid) listener.close()
  })
  server = listener
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  const host = '127.0.0.1:' + (listener.address() as AddressInfo).port
  setTimeout(() => listener.close(), 305000).unref()
  return 'http://' + host + '/callback'
}
