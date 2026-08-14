/**
 * SSRF guard for the local HTTP(S) fetch provider: classifies IPv4/IPv6
 * addresses as public or private, resolves a request hostname to its
 * validated candidate addresses before connecting, and builds an undici
 * dispatcher pinned to that exact set. Pinning closes the gap between
 * validation and connect: a DNS answer that changes after the check
 * (rebinding) cannot route the connection anywhere the check did not
 * already approve — while still preserving fail-over between the
 * validated candidates for a dual-stack host.
 *
 * @module @deepseek-ai/dsh-web-fetch-http/private-network
 */

import { BlockList, isIP } from 'node:net'
import type { LookupFunction } from 'node:net'
import { lookup } from 'node:dns/promises'
import { Agent } from 'undici'
import { WebError } from '@deepseek-ai/dsh-web'

/**
 * Build the fixed set of non-public IPv4/IPv6 ranges this provider refuses by
 * default: loopback, "this network", RFC1918 private space, link-local, CGNAT
 * (RFC 6598), unique-local, and multicast, plus the IPv6 forms that carry an
 * arbitrary IPv4 address inside a v6 literal. `BlockList` matches a v4-mapped
 * IPv6 literal (`::ffff:a.b.c.d`) against the IPv4 rules automatically, so
 * v4-mapped addresses need no separate v6 entries; the deprecated
 * v4-compatible form (`::a.b.c.d`), 6to4, and Teredo do not get that treatment
 * and are blocked wholesale, because each can name any IPv4 target — including
 * a loopback or RFC1918 one — through a prefix the IPv4 rules never see.
 *
 * NAT64 (`64:ff9b::/96`) is deliberately absent: it is the standard way a
 * v6-only client reaches ordinary public IPv4 sites, so blocking it would
 * refuse legitimate public targets on those networks.
 */
function buildPrivateNetworks(): BlockList {
  const list = new BlockList()
  list.addSubnet('127.0.0.0', 8, 'ipv4') // loopback
  list.addSubnet('0.0.0.0', 8, 'ipv4') // "this network", including the unspecified address
  list.addSubnet('10.0.0.0', 8, 'ipv4') // RFC1918
  list.addSubnet('172.16.0.0', 12, 'ipv4') // RFC1918
  list.addSubnet('192.168.0.0', 16, 'ipv4') // RFC1918
  list.addSubnet('169.254.0.0', 16, 'ipv4') // link-local
  list.addSubnet('100.64.0.0', 10, 'ipv4') // CGNAT
  list.addSubnet('224.0.0.0', 4, 'ipv4') // multicast
  list.addSubnet('::', 96, 'ipv6') // v4-compatible, including :: unspecified and ::1 loopback
  list.addSubnet('2001::', 32, 'ipv6') // Teredo
  list.addSubnet('2002::', 16, 'ipv6') // 6to4
  list.addSubnet('fe80::', 10, 'ipv6') // link-local
  list.addSubnet('fc00::', 7, 'ipv6') // unique-local
  list.addSubnet('ff00::', 8, 'ipv6') // multicast
  return list
}

const PRIVATE_NETWORKS = buildPrivateNetworks()

/** Narrow a runtime IP-family tag to the two supported families, or `undefined` for neither. */
function narrowFamily(family: number): 4 | 6 | undefined {
  return family === 4 || family === 6 ? family : undefined
}

/**
 * Classify a literal IPv4 or IPv6 address as publicly routable. Returns
 * `false` (fails closed) for input that is not a valid IP literal. A
 * v4-mapped IPv6 literal (`::ffff:a.b.c.d` or its equivalent hex form) is
 * classified by its embedded IPv4 address.
 *
 * @param ip - a literal IPv4 or IPv6 address (no surrounding brackets).
 * @returns true when `ip` is outside every blocked range.
 */
export function isPublicAddress(ip: string): boolean {
  const family = narrowFamily(isIP(ip))
  if (family === undefined) return false
  return !PRIVATE_NETWORKS.check(ip, family === 4 ? 'ipv4' : 'ipv6')
}

/** One address a hostname resolved to, or a literal hostname classified directly. */
export interface ResolvedAddress {
  /** The literal IPv4 or IPv6 address (no surrounding brackets). */
  readonly address: string
  /** The address family. */
  readonly family: 4 | 6
}

/**
 * Every validated candidate address for one hostname, in resolver order.
 * Never empty: {@link resolvePublicAddress} either returns at least one
 * address or throws. Keeping the full set (not just one pinned address)
 * lets the pinned connector still fail over between address families —
 * the way an unguarded `fetch()` would via Happy Eyeballs — instead of
 * making a dual-stack host wholly dependent on its first-listed family.
 */
export type ResolvedAddresses = readonly [ResolvedAddress, ...ResolvedAddress[]]

/** Options for {@link resolvePublicAddress}. */
export interface ResolvePublicAddressOptions {
  /** When true, skip the private-network check; the address is still resolved and pinned. */
  readonly allowPrivateNetwork: boolean
}

/** Strip a WHATWG `URL.hostname` IPv6 literal's enclosing brackets (`[::1]` to `::1`); other input passes through unchanged. */
function stripIPv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

/** `signal.reason` is typed `any` (any value may be passed to `AbortController.abort()`); narrow it to a thrown `Error`. */
function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  return reason instanceof Error ? reason : new Error('aborted', { cause: reason })
}

/**
 * Await `work` but stop waiting once `signal` aborts; `work` itself keeps
 * running to its own completion since `dns.lookup` has no native
 * cancellation — only the caller's wait is cut short. Undefined `signal`
 * returns `work` unwrapped.
 */
function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work
  if (signal.aborted) return Promise.reject(abortReason(signal))
  const canceled = Promise.withResolvers<never>()
  const onAbort = (): void => { canceled.reject(abortReason(signal)) }
  signal.addEventListener('abort', onAbort, { once: true })
  return Promise.race([work, canceled.promise]).finally(() => { signal.removeEventListener('abort', onAbort) })
}

/**
 * Resolve every candidate address for `hostname`: a literal IP hostname is
 * classified directly (no DNS); otherwise every A/AAAA answer is returned.
 * Throws {@link WebError} `WEB_PROVIDER_ERROR` when resolution fails or
 * yields no address this provider can classify. A signal that aborts while
 * the DNS lookup is outstanding rejects with the signal's own reason
 * (unwrapped) rather than `WEB_PROVIDER_ERROR`, so the caller's existing
 * abort/timeout classification applies instead of a misleading "could not
 * resolve" message.
 */
async function candidatesFor(hostname: string, signal: AbortSignal | undefined): Promise<ResolvedAddresses> {
  const literal = stripIPv6Brackets(hostname)
  const literalFamily = narrowFamily(isIP(literal))
  if (literalFamily !== undefined) return [{ address: literal, family: literalFamily }]

  let results: { address: string; family: number }[]
  try {
    results = await abortable(lookup(hostname, { all: true, order: 'verbatim' }), signal)
  } catch (error) {
    if (signal?.aborted === true) throw error
    throw new WebError(`could not resolve host "${hostname}"`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
  const candidates = results.flatMap((result): ResolvedAddress[] => {
    const family = narrowFamily(result.family)
    return family === undefined ? [] : [{ address: result.address, family }]
  })
  const [first, ...rest] = candidates
  /* v8 ignore next 3 -- dns.lookup(all:true) rejects rather than resolving zero addresses; guards the family:0 resolver-bug sentinel. */
  if (first === undefined) {
    throw new WebError(`host "${hostname}" resolved to no usable addresses`, 'WEB_PROVIDER_ERROR')
  }
  return [first, ...rest]
}

/**
 * Resolve `hostname` to every validated candidate address, refusing a
 * private-network target unless allowed. Every candidate is checked — not
 * just the first — so a hostname whose DNS answer mixes a public and a
 * private address is refused as a whole. Throws {@link WebError} code
 * `PRIVATE_NETWORK_BLOCKED` naming the host and the `allowPrivateNetwork`
 * config gate.
 *
 * @param hostname - the request URL's hostname (bracketed form accepted for
 *   an IPv6 literal, matching WHATWG `URL.hostname`).
 * @param opts - `allowPrivateNetwork` to skip the check for a deployment that
 *   intentionally targets internal services.
 * @param signal - optional cancellation; a DNS lookup has no native abort
 *   support, so an outstanding lookup keeps running in the background but
 *   this call stops waiting on it once `signal` fires.
 * @returns every validated candidate address, in resolver order, for the
 *   pinned connector to fail over between (never empty).
 */
export async function resolvePublicAddress(
  hostname: string, opts: ResolvePublicAddressOptions, signal?: AbortSignal,
): Promise<ResolvedAddresses> {
  const candidates = await candidatesFor(hostname, signal)
  if (!opts.allowPrivateNetwork) {
    const blocked = candidates.find(candidate => !isPublicAddress(candidate.address))
    if (blocked !== undefined) {
      throw new WebError(
        `refused private-network target "${hostname}" (resolved to ${blocked.address}, not publicly routable); `
        + 'set allowPrivateNetwork: true to allow',
        'PRIVATE_NETWORK_BLOCKED',
      )
    }
  }
  return candidates
}

/**
 * Build a `net.connect`/`tls.connect`-compatible `lookup` that ignores the
 * hostname it is asked to resolve and always answers with `resolved` —
 * every member, not just one, when the caller asks for all addresses.
 * Wiring this into an undici `Agent`'s `connect.lookup` makes the socket
 * immune to DNS re-resolution between validation and connect: whatever
 * address the connection opens to is provably one {@link resolvePublicAddress}
 * already validated, never a fresh (and possibly rebound) answer. Answering
 * with the complete validated set (instead of only the first) preserves
 * Happy Eyeballs / dual-stack fail-over — every member already passed the
 * same validation, so returning all of them changes no security property.
 *
 * @param resolved - the addresses {@link resolvePublicAddress} already validated.
 * @returns a `lookup` function that always answers with `resolved`.
 */
export function pinnedLookup(resolved: ResolvedAddresses): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, resolved.map(({ address, family }) => ({ address, family })))
    } else {
      const [first] = resolved
      callback(null, first.address, first.family)
    }
  }
}

/**
 * Build a single-use undici dispatcher whose connections are pinned to
 * `resolved`. Callers close it (`await dispatcher.close()`) once the
 * request/response it served is fully drained; each dispatcher pools
 * connections for exactly the target set it was built for, so nothing else
 * may still be using it when closed.
 *
 * @param resolved - the addresses {@link resolvePublicAddress} already validated.
 * @returns a fresh dispatcher scoped to exactly this one pinned target set.
 */
export function pinnedDispatcher(resolved: ResolvedAddresses): Agent {
  return new Agent({ connect: { lookup: pinnedLookup(resolved) } })
}
