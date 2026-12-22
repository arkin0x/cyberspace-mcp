// pretendRelay.ts: a relay inside this process, for looking at a plan before
// anything of it is public. It stands in for the WebSocket class, so whatever
// address is asked for, the answer comes from the events it was given and no
// connection is ever opened. It takes nothing: an EVENT is refused.

import { matchFilters, type Filter } from 'nostr-tools/filter'
import type { NostrEvent } from '../nostr/event.js'

/** A WebSocket class whose every connection is answered from `events`. */
export function pretendRelay(events: readonly NostrEvent[]): unknown {
  const stored = [...events].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
  return class {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSING = 2
    static readonly CLOSED = 3
    readyState = 0
    onopen: ((ev: unknown) => void) | null = null
    onerror: ((ev: unknown) => void) | null = null
    onclose: ((ev: unknown) => void) | null = null
    onmessage: ((ev: { data: string }) => void) | null = null

    constructor() {
      setImmediate(() => {
        if (this.readyState !== 0) return
        this.readyState = 1
        this.onopen?.({})
      })
    }

    private say(...message: unknown[]): void {
      setImmediate(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(message) }) })
    }

    send(data: string): void {
      const [verb, id, ...rest] = JSON.parse(data) as [string, unknown, ...unknown[]]
      if (verb === 'EVENT') this.say('OK', (id as NostrEvent).id, false, 'blocked: this relay is only pretend')
      if (verb !== 'REQ') return
      const filters = rest as Filter[]
      const limit = Math.min(...filters.map((f) => f.limit ?? Infinity))
      let sent = 0
      for (const e of stored) {
        if (sent >= limit) break
        if (matchFilters(filters, e)) { this.say('EVENT', id, e); sent++ }
      }
      this.say('EOSE', id)
    }

    close(): void {
      if (this.readyState === 3) return
      this.readyState = 3
      setImmediate(() => this.onclose?.({}))
    }
  }
}
