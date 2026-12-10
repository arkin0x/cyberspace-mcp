// bagFit.ts: what goes by reference so a bag fits.
//
// Ported from ONOSENDAI src/lib/bagFit.ts at commit cb23913c (origin/v2;
// owner, 2026-11-09). A shard is hidden by reference when it is large by
// itself (bags.ts REFERENCE_THRESHOLD_BYTES). A bag of many shards just under
// that size grows past what one bag may be (BAG_SAFE_BYTES) anyway. So a write
// that would pass the cap stores what it is writing by reference instead,
// through the same mechanism: a kind 33331 object sealed with the bag's own
// key, named by an `a` reference (spec 7.6, DECK-0003 3.4). The largest of the
// entries being written goes first, then the next, until the bag fits. Only
// when it still does not fit is the write refused, in BAG_SAFE_BYTES' words.
//
// Only the entries a write is writing are candidates. Entries already standing
// in the bag keep their form: one turned into a reference gets a new event id,
// which its rows, its finds and every comment on it name. Only shards (kind
// 3330) of the writer's own, signed: a by-reference payload is defined for the
// kind 33331 object alone (DECK-0003 3.4), and an inline shard's content is
// exactly that payload.
//
// Trimmed: ONOSENDAI also moves other entries (messages, keys, chests, audio,
// shards already standing) out into sealed entries, kind 33335 (spec 7.6
// Sealed entries). This server neither writes nor reads those; a bag that
// would need them to fit is refused here, as it was before this file.
//
// Pure. Sizes are measured without sealing anything: AES-GCM's ciphertext
// length follows the plaintext's (sealedLength), so a bag's signed size is
// known from its entries alone, exactly.
import { attributed } from '../nostr/event.js';
import { BAG_SAFE_BYTES, HIDDEN_KIND, OBJECT_KIND, SHARD_KIND, bagTemplateAround, entryKey, isReference } from './bags.js';
/** The inline kinds a write may move by reference to fit a bag: the shard, whose referenced form is the kind 33331 object. */
export const REFERENCEABLE_KINDS = new Set([SHARD_KIND]);
const encoder = new TextEncoder();
/** Bytes of a string in UTF-8, as a relay counts them. */
export function utf8Bytes(s) {
    return encoder.encode(s).length;
}
/** The base64 length of `nonce || ciphertext || tag` for this many plaintext bytes (spec 7.6 cipher): 12 + bytes + 16, padded. */
export function sealedLengthOfBytes(bytes) {
    return 4 * Math.ceil((12 + bytes + 16) / 3);
}
/** The base64 length of `nonce || ciphertext || tag` for this plaintext (ONOSENDAI sealedLength). */
export function sealedLength(plaintext) {
    return sealedLengthOfBytes(utf8Bytes(plaintext));
}
/**
 * An event's size once signed, in UTF-8 bytes (ONOSENDAI lib/bagSize.ts
 * signedBytes): the template as this server signs it (the client tag added,
 * signEvent), with an id, a pubkey and a signature of their fixed lengths.
 */
export function signedBytes(template) {
    return utf8Bytes(JSON.stringify({ ...attributed(template), id: '0'.repeat(64), pubkey: '0'.repeat(64), sig: '0'.repeat(128) }));
}
/** Why a bag of this many bytes is not written, or null when it fits (ONOSENDAI bagSizeRefusal). */
export function bagSizeRefusal(bytes) {
    if (bytes <= BAG_SAFE_BYTES)
        return null;
    return `Too large for one bag: ${bytes} of ${BAG_SAFE_BYTES} bytes. Nothing was sent.`;
}
/**
 * A measure of a bag's signed size from its entries, without encrypting them
 * (ONOSENDAI bagBytes): bags.ts bagTemplateAround with an empty ciphertext,
 * plus the ciphertext's exact length. Base64 needs no escaping in JSON, so the
 * two add. Each entry's JSON length is kept by identity, so a plan that tries
 * one conversion after another (planFit) measures a large bag in time linear
 * in its entries, not in its bytes.
 */
export function bagMeter(lookupId, height, settings, place, createdAt = Math.floor(Date.now() / 1000)) {
    const lengths = new WeakMap();
    const lengthOf = (e) => {
        let n = lengths.get(e);
        if (n === undefined) {
            n = utf8Bytes(JSON.stringify(e));
            lengths.set(e, n);
        }
        return n;
    };
    return (entries) => {
        let plain = 2 + Math.max(0, entries.length - 1);
        for (const e of entries)
            plain += lengthOf(e);
        return signedBytes(bagTemplateAround(entries, '', lookupId, height, createdAt, HIDDEN_KIND, settings, place)) + sealedLengthOfBytes(plain);
    };
}
/**
 * The reference an inline entry would become, under `d`, or null when it is
 * not one a write may move: a shard (REFERENCEABLE_KINDS) of `owner`'s, signed,
 * with its point. The point is its `C`, as referenceTo writes it.
 */
export function referenceFor(entry, owner, d, relayHint) {
    if (isReference(entry) || !REFERENCEABLE_KINDS.has(entry.kind) || entry.pubkey !== owner)
        return null;
    if (typeof entry.sig !== 'string' || entry.sig.length === 0 || typeof entry.content !== 'string')
        return null;
    const at = entry.tags.find((t) => t[0] === 'C')?.[1];
    if (!at)
        return null;
    return { key: entry.id, bytes: utf8Bytes(JSON.stringify(entry)), ref: ['a', `${OBJECT_KIND}:${owner}:${d}`, relayHint, at], d, payload: entry.content };
}
/** The entries with these candidates in their reference form. */
export function withReferences(entries, refs) {
    if (refs.size === 0)
        return [...entries];
    return entries.map((e) => (isReference(e) ? e : refs.get(entryKey(e))?.ref ?? e));
}
/**
 * Which candidates go by reference so the bag fits: none when it fits as it
 * is, else the largest first, one at a time, until `refused` says it fits.
 * `refusal` is the words when even all of them by reference do not fit; the
 * write is refused then, before anything is sent.
 */
export function planFit(entries, candidates, refused) {
    const convert = new Map();
    let why = refused(entries);
    if (!why)
        return { convert, refusal: null };
    for (const c of [...candidates].sort((a, b) => b.bytes - a.bytes)) {
        convert.set(c.key, c);
        why = refused(withReferences(entries, convert));
        if (!why)
            return { convert, refusal: null };
    }
    return { convert, refusal: why };
}
/** The longest relay URL of a set: the hint a reference is measured with before its object goes out, so the bag still fits whichever relay it names. */
export function widestHint(relays) {
    return relays.reduce((a, b) => (b.length > a.length ? b : a), '');
}
//# sourceMappingURL=bagFit.js.map