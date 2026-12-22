// pretendRelay.ts: a relay inside this process, for looking at a plan before
// anything of it is public. It stands in for the WebSocket class, so whatever
// address is asked for, the answer comes from the events it was given and no
// connection is ever opened. It takes nothing: an EVENT is refused.
import { matchFilters } from 'nostr-tools/filter';
/** A WebSocket class whose every connection is answered from `events`. */
export function pretendRelay(events) {
    const stored = [...events].sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
    return class {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSING = 2;
        static CLOSED = 3;
        readyState = 0;
        onopen = null;
        onerror = null;
        onclose = null;
        onmessage = null;
        constructor() {
            setImmediate(() => {
                if (this.readyState !== 0)
                    return;
                this.readyState = 1;
                this.onopen?.({});
            });
        }
        say(...message) {
            setImmediate(() => { if (this.readyState === 1)
                this.onmessage?.({ data: JSON.stringify(message) }); });
        }
        send(data) {
            const [verb, id, ...rest] = JSON.parse(data);
            if (verb === 'EVENT')
                this.say('OK', id.id, false, 'blocked: this relay is only pretend');
            if (verb !== 'REQ')
                return;
            const filters = rest;
            const limit = Math.min(...filters.map((f) => f.limit ?? Infinity));
            let sent = 0;
            for (const e of stored) {
                if (sent >= limit)
                    break;
                if (matchFilters(filters, e)) {
                    this.say('EVENT', id, e);
                    sent++;
                }
            }
            this.say('EOSE', id);
        }
        close() {
            if (this.readyState === 3)
                return;
            this.readyState = 3;
            setImmediate(() => this.onclose?.({}));
        }
    };
}
//# sourceMappingURL=pretendRelay.js.map