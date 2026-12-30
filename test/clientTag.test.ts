// clientTag.test.ts: the NIP-89 client tag (D5, 2026-11-09). The kind 0
// profile carries ["client", "cyberspace-mcp", "", "", "<version>"], so
// arrivals of cyberspace-mcp agents can be counted apart from ONOSENDAI's
// (which signs ["client", "ONOSENDAI"]). NIP-89's third and fourth elements
// are a kind 31990 handler address and its relay hint; there is none, so both
// are empty, and the fifth is this copy's version (2026-11-23), so ONOSENDAI's
// AGENTS panel can tell an operator their agent runs an old copy.
// Every event the agent signs gets it in one place, signEvent (event.ts), so
// this also scans the source for a way around it, as ONOSENDAI's
// clientTagGuard.test.ts does: a raw finalizeEvent anywhere else must be one
// of the events that is never attributed (relay auth, the NIP-17 seal and
// wrap, which must reveal nothing, and a wallet request signed with the
// wallet connection's own key, never the agent's).

import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { generateSecretKey } from 'nostr-tools/pure'
import { Agent } from '../src/agent.js'
import { attributed, bytesToHex, CLIENT_NAME, CLIENT_TAG, clientTag } from '../src/nostr/event.js'
import { readVersion } from '../src/version.js'
import { runningVersion } from '../src/updates.js'
import type { Calibration } from '../src/space/calibration.js'
import { KEY_GENERATED_BY, StateDir } from '../src/state/dir.js'
import { FakeNetwork } from './fakeRelay.js'

const SRC = new URL('../src/', import.meta.url).pathname
const CANONICAL = 'wss://canonical.example'
const cal: Calibration = { version: 1, at: Date.now(), fingerprint: 'test', cantorMsByHeight: { 12: 10, 14: 60, 16: 400 }, sha256PerSec: 2_000_000 }

function sources(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...sources(path))
    else if (name.endsWith('.ts')) out.push(path)
  }
  return out
}

describe('the client tag', () => {
  const running: Agent[] = []
  afterAll(async () => { for (const a of running) await a.stop() })

  it('is ["client", "cyberspace-mcp", "", "", <version>], added once, and never to an auth event', () => {
    const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string
    expect(CLIENT_NAME).toBe('cyberspace-mcp')
    expect(CLIENT_TAG).toEqual(['client', 'cyberspace-mcp', '', '', version])
    expect(attributed({ kind: 0, created_at: 1, tags: [], content: '{}' }).tags).toEqual([['client', 'cyberspace-mcp', '', '', version]])
    // A template that already names a client (one mined over its own tags) is left as it is.
    expect(attributed({ kind: 0, created_at: 1, tags: [['client', 'cyberspace-mcp']], content: '{}' }).tags).toEqual([['client', 'cyberspace-mcp']])
    expect(attributed({ kind: 22242, created_at: 1, tags: [], content: '' }).tags).toEqual([])
  })

  it('carries just the version, the one update notices compare, and by name only when there is none', () => {
    expect(readVersion()).toBe(runningVersion())
    expect(clientTag('1.2.3')).toEqual(['client', 'cyberspace-mcp', '', '', '1.2.3'])
    expect(clientTag(null)).toEqual(['client', 'cyberspace-mcp'])
    // NIP-89 readers skip an empty handler address: nothing there to fetch.
    expect(CLIENT_TAG[2]).toBe('')
    expect(CLIENT_TAG[3]).toBe('')
    expect(CLIENT_TAG).toHaveLength(5)
  })

  it('is on the kind 0 profile identity publishes, exactly once', async () => {
    const network = new FakeNetwork()
    const canonical = network.add(CANONICAL)
    const dir = mkdtempSync(join(tmpdir(), 'cyberspace-mcp-client-'))
    StateDir.open(dir)
    writeFileSync(join(dir, 'key'), JSON.stringify({ generatedBy: KEY_GENERATED_BY, secret: bytesToHex(generateSecretKey()), createdAt: 'test' }), { mode: 0o600 })
    const a = await Agent.start({
      stateDir: dir, relays: [CANONICAL], capCallSeconds: 30, capSessionSeconds: 120, maxSidestepHeight: 24, allowRespawn: false,
      websocketImplementation: network.WebSocket, calibration: cal, relayMaxWaitMs: 1000, name: 'counted',
    })
    running.push(a)
    await a.identity({})
    const profile = canonical.published.find((e) => e.kind === 0 && e.pubkey === a.pubkey)
    expect(profile).toBeDefined()
    expect(profile!.tags.filter((t) => t[0] === 'client')).toEqual([[...CLIENT_TAG]])
  }, 30_000)

  it('cannot be signed around: a raw finalizeEvent outside signEvent is only for events that are never attributed', () => {
    const allowed: Record<string, RegExp> = {
      // The one signing path: signEvent attributes the template.
      'nostr/event.ts': /finalizeEvent\(attributed\(template\)/,
      // NIP-42 relay auth (kind 22242): a proof handed to one relay, never published.
      'agent.ts': /signAuth: async \(t\) => finalizeEvent\(t, this\.sk\)/,
      'prepared/command.ts': /signAuth: async \(t\) => finalizeEvent\(t, sk\)/,
      'doctor.ts': /signAuth: async \(t\) => finalizeEvent\(t, secret\)/,
      // Relay auth for a survey, signed with a key made for that one read, never the agent's.
      'hidden/quietReader.ts': /signAuth: async \(t\) => finalizeEvent\(t, once\)/,
      // The NIP-17 seal (empty tags by the NIP) and the gift wrap (reveals nothing).
      'nostr/dm.ts': /finalizeEvent\(\{ kind: (SEAL_KIND|WRAP_KIND),/,
      // Gravity wells and Auroras: "A writer writes the tags above and no others" (DECK-0010 §8.8.4, §8.12.4). signStanding refuses any other kind.
      'prepared/gameItems.ts': /const e = finalizeEvent\(template, secretKey\)/,
      // Relay auth and wallet requests, signed with the wallet connection's own key, never the agent's.
      'nwc.ts': /finalizeEvent\(t, sk\)|finalizeEvent\(\{ kind: NWC_REQUEST_KIND,/,
      // Block layers (kind 33339), signed by the builder key: a layer "MUST NOT carry ... a client tag" (DECK-0009 §5.1).
      'blocks/blocks.ts': /const ev = finalizeEvent\(template, this\.builder\.secret\(\)\)/,
    }
    for (const file of sources(SRC)) {
      const name = relative(SRC, file)
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!/\b(finalizeEvent|schnorr\.sign)\s*\(/.test(line) || /^\s*(\/\/|\*)/.test(line)) continue
        expect(allowed[name], `${name}: ${line.trim()}`).toBeDefined()
        expect(allowed[name].test(line), `${name}: ${line.trim()}`).toBe(true)
      }
    }
  })
})
