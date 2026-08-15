import type { Mock } from 'vitest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { lookup as dnsLookup } from 'node:dns/promises'
import type { LookupAddress } from 'node:dns'
import { isPublicAddress, pinnedDispatcher, pinnedLookup, resolvePublicAddress } from '../src/private-network.ts'

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>()
  return { ...actual, lookup: vi.fn(actual.lookup) }
})

/**
 * `dns.promises.lookup` is overloaded; `vi.mocked()` collapses it to its
 * single-address signature, so `mockResolvedValueOnce` would only accept one
 * `LookupAddress`. This re-types the mock to the `{ all: true }` overload
 * `resolvePublicAddress` actually calls.
 */
type LookupAllFn = (hostname: string, options: { all: true; order: 'verbatim' }) => Promise<LookupAddress[]>
const mockedLookup = vi.mocked(dnsLookup) as unknown as Mock<LookupAllFn>

// Call-count and not-called assertions below must not depend on execution
// order or on how many earlier tests happened to resolve a hostname.
beforeEach(() => {
  mockedLookup.mockClear()
})

// Boundaries independently verified with Python's `ipaddress` module (not
// derived from this package's own BlockList construction).
describe('isPublicAddress', () => {
  const cases: { ip: string; expected: boolean; label: string }[] = [
    { ip: '127.0.0.1', expected: false, label: 'v4 loopback' },
    { ip: '127.255.255.255', expected: false, label: 'v4 loopback upper bound' },
    { ip: '0.0.0.0', expected: false, label: 'v4 unspecified' },
    { ip: '0.255.255.255', expected: false, label: '"this network" 0/8 upper bound' },
    { ip: '1.0.0.0', expected: true, label: 'just above "this network" 0/8' },
    { ip: '10.0.0.1', expected: false, label: 'RFC1918 10/8' },
    { ip: '10.255.255.255', expected: false, label: 'RFC1918 10/8 upper bound' },
    { ip: '172.16.0.0', expected: false, label: 'RFC1918 172.16/12 lower bound' },
    { ip: '172.31.255.255', expected: false, label: 'RFC1918 172.16/12 upper bound' },
    { ip: '172.15.255.255', expected: true, label: 'just below 172.16/12' },
    { ip: '172.32.0.0', expected: true, label: 'just above 172.16/12' },
    { ip: '192.168.0.1', expected: false, label: 'RFC1918 192.168/16' },
    { ip: '192.168.255.255', expected: false, label: 'RFC1918 192.168/16 upper bound' },
    { ip: '169.254.0.1', expected: false, label: 'v4 link-local' },
    { ip: '169.254.255.255', expected: false, label: 'v4 link-local upper bound' },
    { ip: '100.64.0.0', expected: false, label: 'CGNAT 100.64/10 lower bound' },
    { ip: '100.127.255.255', expected: false, label: 'CGNAT 100.64/10 upper bound' },
    { ip: '100.63.255.255', expected: true, label: 'just below CGNAT' },
    { ip: '100.128.0.0', expected: true, label: 'just above CGNAT' },
    { ip: '224.0.0.1', expected: false, label: 'v4 multicast lower bound' },
    { ip: '239.255.255.255', expected: false, label: 'v4 multicast upper bound' },
    { ip: '223.255.255.255', expected: true, label: 'just below v4 multicast' },
    { ip: '240.0.0.0', expected: true, label: 'reserved 240/4 is out of this guard\'s scope' },
    { ip: '8.8.8.8', expected: true, label: 'public v4' },
    { ip: '93.184.216.34', expected: true, label: 'public v4 (example.com-shaped)' },
    { ip: '::1', expected: false, label: 'v6 loopback' },
    { ip: '::', expected: false, label: 'v6 unspecified' },
    { ip: 'fe80::1', expected: false, label: 'v6 link-local' },
    { ip: 'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expected: false, label: 'v6 link-local upper bound' },
    { ip: 'fec0::1', expected: true, label: 'just above v6 link-local' },
    { ip: 'fc00::1', expected: false, label: 'v6 unique-local lower bound' },
    { ip: 'fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expected: false, label: 'v6 unique-local upper bound' },
    { ip: 'fe00::1', expected: true, label: 'just above v6 unique-local' },
    { ip: 'ff00::', expected: false, label: 'v6 multicast lower bound' },
    { ip: 'ff02::1', expected: false, label: 'v6 multicast (all-nodes)' },
    { ip: '2001:db8::1', expected: true, label: 'public-shaped v6' },
    { ip: '2606:4700:4700::1111', expected: true, label: 'public v6 (real-shaped)' },
    { ip: '::ffff:127.0.0.1', expected: false, label: 'v4-mapped loopback, dotted form' },
    { ip: '::ffff:10.1.2.3', expected: false, label: 'v4-mapped RFC1918, dotted form' },
    { ip: '::ffff:8.8.8.8', expected: true, label: 'v4-mapped public, dotted form' },
    { ip: '::ffff:7f00:1', expected: false, label: 'v4-mapped loopback, hex form (WHATWG URL normalizes to this)' },
    { ip: '::ffff:a01:203', expected: false, label: 'v4-mapped RFC1918, hex form' },
    { ip: '::127.0.0.1', expected: false, label: 'v4-compatible loopback (::/96), dotted form' },
    { ip: '::10.0.0.1', expected: false, label: 'v4-compatible RFC1918 (::/96), dotted form' },
    { ip: '::ffff:ffff', expected: false, label: 'v4-compatible ::/96 upper bound' },
    { ip: '::1:0:0', expected: true, label: 'just above ::/96' },
    { ip: '2002::', expected: false, label: '6to4 2002::/16 lower bound' },
    { ip: '2002:7f00:0001::', expected: false, label: '6to4 wrapping 127.0.0.1' },
    { ip: '2002:ffff:ffff:ffff:ffff:ffff:ffff:ffff', expected: false, label: '6to4 2002::/16 upper bound' },
    { ip: '2003::', expected: true, label: 'just above 6to4' },
    { ip: '2001::', expected: false, label: 'Teredo 2001::/32 lower bound' },
    { ip: '2001::1', expected: false, label: 'Teredo' },
    { ip: '2001:0:ffff:ffff:ffff:ffff:ffff:ffff', expected: false, label: 'Teredo 2001::/32 upper bound' },
    { ip: '2001:1::', expected: true, label: 'just above Teredo' },
    { ip: '64:ff9b::7f00:1', expected: true, label: 'NAT64 64:ff9b::/96 is deliberately not blocked' },
    { ip: 'not-an-ip', expected: false, label: 'unparseable input fails closed' },
    { ip: '', expected: false, label: 'empty string fails closed' },
  ]

  it.each(cases)('classifies $ip as public=$expected ($label)', ({ ip, expected }) => {
    expect(isPublicAddress(ip)).toBe(expected)
  })
})

describe('resolvePublicAddress: literal IP hostnames (no DNS)', () => {
  it('classifies a literal public IPv4 hostname directly', async () => {
    const resolved = await resolvePublicAddress('93.184.216.34', { allowPrivateNetwork: false })
    expect(resolved).toEqual([{ address: '93.184.216.34', family: 4 }])
    expect(dnsLookup).not.toHaveBeenCalled()
  })

  it('refuses a literal private IPv4 hostname by default, naming the host and the config gate', async () => {
    await expect(resolvePublicAddress('127.0.0.1', { allowPrivateNetwork: false }))
      .rejects.toMatchObject({ code: 'PRIVATE_NETWORK_BLOCKED' })
    await expect(resolvePublicAddress('127.0.0.1', { allowPrivateNetwork: false }))
      .rejects.toThrow(/127\.0\.0\.1.*allowPrivateNetwork/)
  })

  it('allows a literal private IPv4 hostname when allowPrivateNetwork is true', async () => {
    const resolved = await resolvePublicAddress('127.0.0.1', { allowPrivateNetwork: true })
    expect(resolved).toEqual([{ address: '127.0.0.1', family: 4 }])
  })

  it('classifies a bracketed literal IPv6 hostname directly, stripping the brackets', async () => {
    await expect(resolvePublicAddress('[::1]', { allowPrivateNetwork: false }))
      .rejects.toMatchObject({ code: 'PRIVATE_NETWORK_BLOCKED' })
    const resolved = await resolvePublicAddress('[::1]', { allowPrivateNetwork: true })
    expect(resolved).toEqual([{ address: '::1', family: 6 }])
    expect(dnsLookup).not.toHaveBeenCalled()
  })
})

describe('resolvePublicAddress: real DNS resolution', () => {
  it('refuses "localhost" by default (real dual-stack loopback resolution)', async () => {
    await expect(resolvePublicAddress('localhost', { allowPrivateNetwork: false }))
      .rejects.toMatchObject({ code: 'PRIVATE_NETWORK_BLOCKED' })
  })

  it('allows "localhost" when allowPrivateNetwork is true, returning every real loopback candidate', async () => {
    const resolved = await resolvePublicAddress('localhost', { allowPrivateNetwork: true })
    expect(resolved.length).toBeGreaterThan(0)
    for (const candidate of resolved) expect(['127.0.0.1', '::1']).toContain(candidate.address)
  })

  it('maps a real unresolvable hostname to WEB_PROVIDER_ERROR', async () => {
    await expect(resolvePublicAddress('this-should-not-exist-anywhere.invalid', { allowPrivateNetwork: true }))
      .rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })
})

describe('resolvePublicAddress: mocked DNS resolution', () => {
  it('checks every resolved address, not just the pinned one: a mixed public+private answer is refused', async () => {
    const mixedAnswer = [
      { address: '203.0.113.10', family: 4 },
      { address: '10.1.2.3', family: 4 },
    ]
    mockedLookup.mockResolvedValueOnce(mixedAnswer).mockResolvedValueOnce(mixedAnswer)
    await expect(resolvePublicAddress('mixed.test', { allowPrivateNetwork: false }))
      .rejects.toMatchObject({ code: 'PRIVATE_NETWORK_BLOCKED' })
    await expect(resolvePublicAddress('mixed.test', { allowPrivateNetwork: false }))
      .rejects.toThrow(/10\.1\.2\.3/)
  })

  it('returns every candidate, in resolver order, when every resolved address is public', async () => {
    mockedLookup.mockResolvedValueOnce([
      { address: '203.0.113.10', family: 4 },
      { address: '203.0.113.20', family: 4 },
    ])
    const resolved = await resolvePublicAddress('multi-public.test', { allowPrivateNetwork: false })
    expect(resolved).toEqual([
      { address: '203.0.113.10', family: 4 },
      { address: '203.0.113.20', family: 4 },
    ])
  })

  it('requests all addresses in resolver order, unsorted', async () => {
    mockedLookup.mockResolvedValueOnce([{ address: '203.0.113.10', family: 4 }])
    await resolvePublicAddress('order-check.test', { allowPrivateNetwork: false })
    expect(dnsLookup).toHaveBeenCalledWith('order-check.test', { all: true, order: 'verbatim' })
  })

  it('ignores a resolved entry whose family is neither 4 nor 6 (the documented resolver-bug sentinel)', async () => {
    mockedLookup.mockResolvedValueOnce([
      { address: 'garbage', family: 0 },
      { address: '203.0.113.10', family: 4 },
    ])
    const resolved = await resolvePublicAddress('bug-sentinel.test', { allowPrivateNetwork: false })
    expect(resolved).toEqual([{ address: '203.0.113.10', family: 4 }])
  })
})

// dns.lookup has no native AbortSignal support, so resolvePublicAddress races
// an outer signal against it by hand; these pin that a caller's deadline is
// still honored even though the underlying lookup keeps running unobserved.
describe('resolvePublicAddress: signal-aware DNS wait', () => {
  it('stops waiting once the signal aborts while the DNS lookup is still pending', async () => {
    mockedLookup.mockImplementationOnce(() => new Promise(() => {})) // never resolves
    const controller = new AbortController()
    const promise = resolvePublicAddress('hangs.test', { allowPrivateNetwork: false }, controller.signal)
    controller.abort(new Error('caller gave up'))
    await expect(promise).rejects.toThrow('caller gave up')
  })

  it('an already-aborted signal rejects immediately with its own reason, not WEB_PROVIDER_ERROR', async () => {
    mockedLookup.mockImplementationOnce(() => new Promise(() => {})) // never resolves
    const controller = new AbortController()
    controller.abort(new Error('pre-aborted'))
    await expect(resolvePublicAddress('pre-aborted.test', { allowPrivateNetwork: false }, controller.signal))
      .rejects.toThrow('pre-aborted')
  })

  it('a genuine DNS failure still maps to WEB_PROVIDER_ERROR when a live (non-aborted) signal is provided', async () => {
    mockedLookup.mockRejectedValueOnce(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }))
    const controller = new AbortController()
    await expect(resolvePublicAddress('unreachable.test', { allowPrivateNetwork: false }, controller.signal))
      .rejects.toMatchObject({ code: 'WEB_PROVIDER_ERROR' })
  })

  it('wraps a non-Error abort reason (AbortSignal.reason is untyped) into a thrown Error', async () => {
    mockedLookup.mockImplementationOnce(() => new Promise(() => {})) // never resolves
    const controller = new AbortController()
    controller.abort('just a plain string reason')
    await expect(resolvePublicAddress('non-error-reason.test', { allowPrivateNetwork: false }, controller.signal))
      .rejects.toThrow(Error)
  })
})

describe('pinnedLookup', () => {
  const resolved = [{ address: '203.0.113.10', family: 4 }] as const

  it('answers the all-addresses shape with the pinned address regardless of the hostname asked for', () => {
    const callback = vi.fn()
    pinnedLookup(resolved)('totally-different-hostname.example', { all: true }, callback)
    expect(callback).toHaveBeenCalledWith(null, [{ address: '203.0.113.10', family: 4 }])
  })

  it('answers the single-address shape (the first candidate) when options.all is not set', () => {
    const callback = vi.fn()
    pinnedLookup(resolved)('totally-different-hostname.example', {}, callback)
    expect(callback).toHaveBeenCalledWith(null, '203.0.113.10', 4)
  })

  it('answers with every validated candidate, not just the first, preserving Happy Eyeballs fail-over for a dual-stack host', () => {
    const dualStack = [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '203.0.113.10', family: 4 },
    ] as const
    const callback = vi.fn()
    pinnedLookup(dualStack)('totally-different-hostname.example', { all: true }, callback)
    expect(callback).toHaveBeenCalledWith(null, [
      { address: '2606:4700:4700::1111', family: 6 },
      { address: '203.0.113.10', family: 4 },
    ])
  })
})

describe('pinnedDispatcher', () => {
  it('builds a dispatcher that can be closed without ever being used', async () => {
    const dispatcher = pinnedDispatcher([{ address: '203.0.113.10', family: 4 }])
    await dispatcher.close()
  })
})
