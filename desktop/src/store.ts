import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spaceOrigin } from './policy'

export type Space = { id: string, label: string, origin: string, encrypted?: string }
export type Bounds = { x: number, y: number, width: number, height: number, maximized: boolean }
export type Settings = { spaces: Space[], active?: string, bounds?: Bounds, updates?: boolean }

export function readSettings(path: string): Settings {
  if (!existsSync(path)) return { spaces: [] }
  const data: Settings = JSON.parse(readFileSync(path, 'utf8'))
  for (const s of data.spaces) {
    if (!/^[a-f0-9-]{36}$/.test(s.id) || spaceOrigin(s.origin) !== s.origin || typeof s.label !== 'string') {
      throw Error('Invalid saved Space')
    }
  }
  return data
}

export function save(path: string, data: Settings) {
  writeFileSync(path + '.tmp', JSON.stringify(data), { mode: 0o600 })
  renameSync(path + '.tmp', path)
}

export function upsert(data: Settings, raw: string, label: string, token: string,
                       encrypt: (text: string) => Buffer): Space {
  const origin = spaceOrigin(raw)
  const id = data.spaces.find(s => s.origin === origin)?.id ?? randomUUID()
  const space: Space = { id, origin, label: label.trim().slice(0, 50) || new URL(origin).hostname }
  if (token) {
    if (!/^hf_[a-zA-Z0-9]+$/.test(token)) throw Error('Invalid token format')
    space.encrypted = encrypt(JSON.stringify({ origin, token })).toString('base64')
  }
  data.spaces = [...data.spaces.filter(s => s.id !== id), space]
  return space
}

export function decryptToken(s: Space, decrypt: (bytes: Buffer) => string): string {
  if (!s.encrypted) return ''
  const value = JSON.parse(decrypt(Buffer.from(s.encrypted, 'base64')))
  if (value.origin !== s.origin) throw Error('Space mismatch')
  return value.token
}
