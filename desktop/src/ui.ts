import { mount } from '../../apps/ui.ts'
import type { Run } from '../../apps/hub.ts'

mount((window as Window & typeof globalThis & {launcher: {run: Run}}).launcher.run)
