import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { spaceOrigin } from './policy'

export type Space = { id: string, label: string, origin: string }
export type Bounds = { x: number, y: number, width: number, height: number, maximized: boolean }
export type Settings = { spaces: Space[], encrypted?: string, active?: string, bounds?: Bounds, updates?: boolean }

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

export function upsert(data: Settings, raw: string, label: string): Space {
  const origin = spaceOrigin(raw)
  const id = data.spaces.find(s => s.origin === origin)?.id ?? randomUUID()
  const space = { id, origin, label }
  data.spaces = [...data.spaces.filter(s => s.id !== id), space]
  return space
}
