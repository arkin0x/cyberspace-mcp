// locks.ts: the lock of a region or a room (DECK-0004 §3.8), ported from
// ONOSENDAI src/lib/locks.ts. Every bag key, a region's location key or a
// room's, has one: a public key a chest or a door can be sealed to, so that
// it opens for whoever has stood in that region or been in that room.
//
//   lock_secret = SHA-256( UTF-8("cyberspace:lock") || bag_key )
//   lock        = its BIP-340 x-only public key
//
// A key whose hash is no valid secret has no lock (about one in 2^128).
import { createHash } from 'node:crypto';
import { getPublicKey } from 'nostr-tools/pure';
import { bytesToHex } from '../nostr/event.js';
/** The domain prefix of a lock secret: 15 ASCII bytes. */
export const LOCK_KDF_PREFIX = 'cyberspace:lock';
/** The lock of a bag key: the public key things are sealed to, and the secret that opens them. */
export function lockOf(bagKey) {
    if (bagKey.length !== 32)
        throw new Error('A lock needs a 32-byte bag key.');
    const secret = new Uint8Array(createHash('sha256').update(LOCK_KDF_PREFIX, 'utf8').update(bagKey).digest());
    try {
        return { pubkey: getPublicKey(secret), secretHex: bytesToHex(secret) };
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=locks.js.map