// sounds.ts: hidden sounds (kind 1063, DECK-0007) as ONOSENDAI writes them
// (src/lib/audioItem.ts): the item, and the encrypted file it names. The
// file is sealed on this machine with a key of its own; putting it on a file
// server is public and signed by somebody, so it is not done here.

import { createHash, randomBytes, webcrypto } from 'node:crypto'
import type { Plane } from 'cyberspace-core'
import { AUDIO_KIND, MAX_ABOUT, MAX_ITEM_NAME, audioItemOf } from '../hidden/bags.js'
import { bytesToHex, hexToBytes, type EventTemplate } from '../nostr/event.js'
import { positionHex, type Position } from '../space/coords.js'

/** The largest file ONOSENDAI takes, before it is sealed. */
export const SOUND_MAX_BYTES = 25 * 1024 * 1024
const TAG_BYTES = 16
const FETCH_MS = 60_000

/** An encrypted file on a file server, and what opens it. */
export interface SoundFile {
  url: string
  mime: string
  /** sha256 of the file as it is on the server, sealed. */
  hash: string
  /** sha256 of the sound itself. */
  originalHash?: string
  size?: number
  key: string
  nonce: string
}

export interface Sound {
  title: string
  about: string
  file: SoundFile
  autoplay: boolean
  loop: boolean
  retrigger: 'once' | 'auto'
  /** Radius in gibsons of full volume, and of silence. */
  fade?: number
  fadeEnd?: number
  walkOnly: boolean
}

export function soundTemplate(s: Sound, at: Position, plane: Plane, createdAt: number): EventTemplate {
  const f = s.file
  return {
    kind: AUDIO_KIND, created_at: createdAt, content: s.about.trim().slice(0, MAX_ABOUT),
    tags: [
      ['C', positionHex(at, plane)], ['title', s.title.trim().slice(0, MAX_ITEM_NAME)], ['url', f.url], ['m', f.mime], ['x', f.hash],
      ...(f.originalHash ? [['ox', f.originalHash]] : []), ...(f.size ? [['size', String(f.size)]] : []),
      ['encryption-algorithm', 'aes-gcm'], ['decryption-key', f.key], ['decryption-nonce', f.nonce],
      ...(s.autoplay ? [['autoplay']] : []), s.loop ? ['loop'] : ['retrigger', s.retrigger],
      ...(s.fade !== undefined ? [['fade', String(s.fade)]] : []), ...(s.fadeEnd !== undefined ? [['fade-end', String(s.fadeEnd)]] : []),
      ...(s.walkOnly ? [['walk']] : []), ['-'],
    ],
  }
}

/** The widest full-volume radius in a cube of this height: from its centre to a corner (DECK-0007 §4.1). */
export function fadeCap(height: number): number {
  return Math.floor((Math.sqrt(3) * 2 ** height) / 2)
}
export function fadeEndCap(height: number): number {
  const cap = fadeCap(height)
  return Math.max(cap + 1, Math.floor((11 * cap) / 10))
}

/** Why every reader would drop this sound, or a radius the app would not write; null when it is good. */
export function soundRefusal(s: Sound, height: number): string | null {
  if (!audioItemOf(soundTemplate(s, { x: 0n, y: 0n, z: 0n }, 0, 0))) return "its file's fields are not ones a reader takes: an https address ending in the file's hash, an audio type, a 64-character key and a 24-character nonce"
  const whole = (n: number | undefined): boolean => n === undefined || (Number.isInteger(n) && n >= 0)
  if (!whole(s.fade) || !whole(s.fadeEnd)) return 'fade and fadeEnd are whole gibsons'
  if ((s.fade ?? 0) > fadeCap(height)) return `fade is at most ${fadeCap(height)} gibsons in an h${height} bag`
  if (s.fadeEnd !== undefined && (s.fadeEnd <= (s.fade ?? 0) || s.fadeEnd > fadeEndCap(height))) return `fadeEnd is past fade, and at most ${fadeEndCap(height)} gibsons in an h${height} bag`
  return null
}

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')

/** A sound sealed on this machine: the file to upload, named by its hash, and what goes in the plan once it is up. */
export async function sealSound(plain: Uint8Array, mime: string): Promise<{ sealed: Uint8Array; file: SoundFile }> {
  if (plain.length === 0 || plain.length > SOUND_MAX_BYTES) throw new Error(`a sound is 1 to ${SOUND_MAX_BYTES} bytes`)
  const key = randomBytes(32)
  const nonce = randomBytes(12)
  const k = await webcrypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt'])
  const sealed = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, plain))
  const hash = sha256(sealed)
  return { sealed, file: { url: `https://YOUR-FILE-SERVER/${hash}`, mime, hash, originalHash: sha256(plain), size: sealed.length, key: bytesToHex(key), nonce: bytesToHex(nonce) } }
}

/** Whether the file is where the plan says and opens with its key. Null when it does, or why not, without its address. */
export async function soundFileRefusal(f: SoundFile, fetcher: typeof fetch): Promise<string | null> {
  let body: Uint8Array
  try {
    const r = await fetcher(f.url, { signal: AbortSignal.timeout(FETCH_MS), redirect: 'error' })
    if (!r.ok) return `its file server answered ${r.status}`
    if (Number(r.headers.get('content-length') ?? 0) > SOUND_MAX_BYTES + TAG_BYTES) return 'its file is too large'
    body = new Uint8Array(await r.arrayBuffer())
  } catch {
    return 'its file could not be fetched'
  }
  if (sha256(body) !== f.hash) return 'the file there is another one: its hash differs'
  try {
    const k = await webcrypto.subtle.importKey('raw', new Uint8Array(hexToBytes(f.key)), 'AES-GCM', false, ['decrypt'])
    const plain = new Uint8Array(await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(hexToBytes(f.nonce)) }, k, new Uint8Array(body)))
    return f.originalHash && sha256(plain) !== f.originalHash ? 'the sound inside is another one: its hash differs' : null
  } catch {
    return 'its file does not open with the key and nonce given'
  }
}
