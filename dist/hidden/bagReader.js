// bagReader.ts: reading the bags sealed to a set of cubes: asking the relays
// for them in pages, opening each with its cube's key, and handing it over
// whole. The one reader behind find and look (agent.ts openBags, which holds
// what it reads and notes the bag) and survey (survey.ts, which keeps
// nothing). It touches no state: what becomes of a bag is the caller's.
import { hexToBytes, tagValue } from '../nostr/event.js';
import { mergeAnswers, wholeAnswer } from '../nostr/relayOutcome.js';
import { bagKey } from '../space/regionKeys.js';
import { HIDDEN_KIND, bagEntries, unbag } from './bags.js';
import { InOrder } from './objectReads.js';
/** How many bags one relay answer is asked for, and how many such pages a bag read follows. */
export const BAG_PAGE = 500;
export const BAG_PAGES = 10;
/** The most event JSON one bag read keeps, in bytes, before it stops paging. */
export const BAG_BYTES = 32_000_000;
/** How many lookup ids one question carries. */
export const BAG_IDS = 50;
/**
 * Every bag sealed to these lookup ids, each author's newest, asked in
 * pages: a cube many authors use may hold more bags than one answer
 * carries, and a relay may cap an answer below BAG_PAGE, so the next,
 * older page (`until`) is asked while a page brings anything new, up to
 * BAG_PAGES pages and BAG_BYTES of events (review of #115). `complete`
 * when every relay that serves answered every page and nothing was cut:
 * only then may a bag missing from the answer be taken as gone.
 */
export async function bagEvents(source, ids) {
    const byId = new Map();
    let until;
    let bytes = 0;
    let complete = true;
    let cut = false;
    for (let page = 0; page < BAG_PAGES; page++) {
        const answers = await source.ask({ kinds: [HIDDEN_KIND], '#d': ids, limit: BAG_PAGE, ...(until !== undefined ? { until } : {}) });
        if (!wholeAnswer(answers, source.canonical))
            complete = false;
        const events = answers.flatMap((a) => a.events);
        let fresh = 0;
        for (const ev of events) {
            if (byId.has(ev.id))
                continue;
            bytes += JSON.stringify(ev).length;
            if (bytes > BAG_BYTES) {
                cut = true;
                break;
            }
            byId.set(ev.id, ev);
            fresh++;
        }
        if (cut || fresh === 0)
            break;
        until = Math.min(...events.map((e) => e.created_at));
        if (page === BAG_PAGES - 1) {
            // The last page brought something new: whether anything is left is asked, not assumed (review of #115).
            const rest = mergeAnswers(await source.ask({ kinds: [HIDDEN_KIND], '#d': ids, until, limit: 50 }));
            if (rest.some((e) => !byId.has(e.id)))
                cut = true;
        }
    }
    // Two relays (or two pages) may hold two versions of one author's bag: the newest (NIP-01).
    const newest = new Map();
    for (const ev of byId.values()) {
        const k = bagKey(tagValue(ev, 'd') ?? '', ev.pubkey);
        const had = newest.get(k);
        if (!had || ev.created_at > had.created_at || (ev.created_at === had.created_at && ev.id < had.id))
            newest.set(k, ev);
    }
    return { events: [...newest.values()], complete: complete && !cut, cut };
}
/**
 * Read the bags sealed to `keys`, BAG_IDS cubes at a time, each handed to
 * `onBag` as it opens, in the order of InOrder (objectReads.ts). `plane` is what an entry that names no plane is read
 * in (spec 7.6 Planes). `before`, asked ahead of every question with the
 * cubes it is about, and ahead of every bag with none, stops the read by
 * answering false; `unopened` counts the bags that came but were not opened.
 */
export async function readBags(source, keys, plane, onBag, before = () => true) {
    // The smallest cubes first, as their bags are opened (InOrder).
    const ids = [...keys.values()].sort((a, b) => a.height - b.height).map((k) => k.lookupId);
    const { reads } = source;
    let complete = true;
    let cuts = 0;
    let unopened = 0;
    const inOrder = new InOrder(reads, async ({ event, key }) => {
        if (!before(0))
            return null;
        const regionKey = hexToBytes(key.keyHex);
        const origin = { at: { x: BigInt(key.base.x), y: BigInt(key.base.y), z: BigInt(key.base.z) }, plane };
        const items = await unbag(event, regionKey, source.resolve, origin, key.height, reads);
        return { items, entries: await bagEntries(event, regionKey) };
    }, ({ event, key }, read, leftOut) => {
        if (read)
            onBag({ key, event, ...read, leftOut });
        else {
            complete = false;
            unopened++;
        }
    });
    for (let i = 0; i < ids.length; i += BAG_IDS) {
        const some = ids.slice(i, i + BAG_IDS);
        if (!before(some.length)) {
            complete = false;
            await inOrder.add([]);
            break;
        }
        const read = await bagEvents(source, some);
        if (!read.complete)
            complete = false;
        if (read.cut)
            cuts++;
        await inOrder.add(read.events.flatMap((event) => {
            const key = keys.get(tagValue(event, 'd') ?? '');
            return key ? [{ author: event.pubkey, height: key.height, event, key }] : [];
        }), i + BAG_IDS < ids.length);
    }
    return { complete, cuts, unopened };
}
//# sourceMappingURL=bagReader.js.map