// hiddenWorld.ts: an agent on fake relays, and hiders who are not the agent
// putting things at places, for the tests of what reads them (survey,
// playtest). Every key is made here and thrown away; nothing leaves the
// process.

import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Plane } from 'cyberspace-core'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { Agent, type AgentConfig } from '../src/agent.js'
import { HIDDEN_KIND, SHARD_KIND, bagTemplate, chestInnerTemplate, keyInnerTemplate, messageInnerTemplate, rumorOf, type BagEntry, type KeyItem } from '../src/hidden/bags.js'
import { sealEntries } from '../src/hidden/chests.js'
import { regionKeyAt } from '../src/hidden/crypto.js'
import { bytesToHex, hexToBytes, nowSeconds, signEvent } from '../src/nostr/event.js'
import { createServer } from '../src/server.js'
import type { Calibration } from '../src/space/calibration.js'
import { positionHex, type Position } from '../src/space/coords.js'
import { KEY_GENERATED_BY, StateDir } from '../src/state/dir.js'
import { FakeNetwork, type FakeRelay } from './fakeRelay.js'

export const cal: Calibration = { version: 1, at: Date.now(), fingerprint: 'test', cantorMsByHeight: { 12: 10, 14: 60, 16: 400 }, sha256PerSec: 2_000_000 }

export const plus = (p: Position, dx: number, dy = 0, dz = 0): Position => ({ x: p.x + BigInt(dx), y: p.y + BigInt(dy), z: p.z + BigInt(dz) })
export const xyz = (p: Position, plane: Plane): Record<string, string | number> => ({ x: p.x.toString(), y: p.y.toString(), z: p.z.toString(), plane })

/** A box of `size` gibsons a side from its gibson's low corner, as an SNO payload. */
export function crate(name: string, size = 1): Record<string, unknown> {
  const vertices: number[][] = []
  for (const x of [0, size]) for (const y of [0, size]) for (const z of [0, -size]) vertices.push([x, y, z])
  return { v: 2, name, unit: 0, mode: 'solid', vertices, colors: vertices.map(() => 1), faces: [[0, 1, 2], [1, 3, 2], [4, 6, 5], [5, 6, 7]], origin: 'corner' }
}

/** Someone who hides things: signs with a throwaway key (or the test agent's own, `keyOf`), and seeds the relays directly. */
export class Hider {
  readonly sk: Uint8Array
  readonly pubkey: string
  constructor(private readonly relays: FakeRelay[], private readonly plane: Plane, sk: Uint8Array = generateSecretKey()) {
    this.sk = sk
    this.pubkey = getPublicKey(sk)
  }

  shard(payload: Record<string, unknown>, at: Position, plane = this.plane): BagEntry {
    return signEvent({ kind: SHARD_KIND, created_at: nowSeconds() - 60, content: JSON.stringify(payload), tags: [['C', positionHex(at, plane)], ['-']] }, this.sk)
  }
  message(text: string, at: Position, plane = this.plane): BagEntry {
    return rumorOf(messageInnerTemplate(text, at, plane, nowSeconds() - 60), this.pubkey)
  }
  key(key: KeyItem, at: Position): BagEntry {
    return signEvent(keyInnerTemplate(key, at, this.plane, nowSeconds() - 60), this.sk)
  }
  chest(name: string, lockPubkey: string, holds: unknown[], at: Position, door?: number): BagEntry {
    const sealed = sealEntries(holds as BagEntry[], lockPubkey)
    return signEvent(chestInnerTemplate({ name, lockPubkey, senderPubkey: sealed.senderPubkey, requires: '', payload: sealed.payload, ...(door ? { door } : {}) }, at, this.plane, nowSeconds() - 60), this.sk)
  }
  /** Any event at a place: a kind this server does not read. */
  other(kind: number, at: Position): BagEntry {
    return signEvent({ kind, created_at: nowSeconds() - 60, content: '{}', tags: [['C', positionHex(at, this.plane)]] }, this.sk)
  }
  /** Put a bag holding these in the cube of `height` that holds `at`; `key` in place of the cube's own, for a room. */
  async bag(at: Position, height: number, entries: BagEntry[], key?: { key: Uint8Array; lookupId: string }): Promise<void> {
    const k = key ?? regionKeyAt(at, height, 20)
    const bag = signEvent(await bagTemplate(entries, k.key, k.lookupId, height, nowSeconds() - 60, HIDDEN_KIND), this.sk)
    for (const r of this.relays) r.seed(bag)
  }
}

export interface World {
  agent: Agent
  dir: string
  relays: FakeRelay[]
  log: string[]
  call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; data: Record<string, unknown>; isError: boolean }>
  stop: () => Promise<void>
}

/** An agent with a fresh throwaway key on fake relays at these URLs, called as an MCP client calls it. */
export async function world(urls: string[], config: Partial<AgentConfig> = {}): Promise<World> {
  const network = new FakeNetwork()
  const relays = urls.map((u) => network.add(u))
  const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-world-'))
  StateDir.open(dir)
  writeFileSync(join(dir, 'key'), JSON.stringify({ generatedBy: KEY_GENERATED_BY, secret: bytesToHex(generateSecretKey()), createdAt: 'test' }), { mode: 0o600 })
  const log: string[] = []
  const agent = await Agent.start({
    stateDir: dir, relays: urls, capCallSeconds: 30, capSessionSeconds: 120, maxSidestepHeight: 24, allowRespawn: false,
    websocketImplementation: network.WebSocket, calibration: cal, relayMaxWaitMs: 1000, ordersPollMs: 0, noticeRelays: urls, log: (l) => { log.push(l) }, ...config,
  })
  const server = createServer(agent, (l) => { log.push(l) })
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: 'test', version: '0' })
  await client.connect(clientSide)
  return {
    agent, dir, relays, log,
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args })
      return { text: (r.content as Array<{ text?: string }>).map((c) => c.text ?? '').join('\n'), data: (r.structuredContent ?? {}) as Record<string, unknown>, isError: !!r.isError }
    },
    stop: async () => { await client.close(); await agent.stop() },
  }
}

/** The throwaway key a test's agent was given. */
export const keyOf = (w: World): Uint8Array => hexToBytes((JSON.parse(readFileSync(join(w.dir, 'key'), 'utf8')) as { secret: string }).secret)

/** Every file under a directory with a hash of what it holds. The lock is left out: its heartbeat rewrites it. */
export function filesOf(dir: string, at = ''): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of readdirSync(join(dir, at)).sort()) {
    const path = join(at, name)
    if (path.startsWith('lock')) continue
    if (statSync(join(dir, path)).isDirectory()) Object.assign(out, filesOf(dir, path))
    else out[path] = createHash('sha256').update(readFileSync(join(dir, path))).digest('hex')
  }
  return out
}
