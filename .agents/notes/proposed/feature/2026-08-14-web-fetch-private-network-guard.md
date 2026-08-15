# Agent Note: Private-network guard for web_fetch

Status: proposed

English | [中文](2026-08-14-web-fetch-private-network-guard.zh.md)

## Problem

The local HTTP(S) fetch provider (`dsh-web-fetch-http`, id `http`) that backs the model-facing `web_fetch` tool fetches whatever URL the model supplies with no check on where that URL's hostname actually resolves. A model — or a page it already fetched, feeding a follow-up URL — can point `web_fetch` at loopback, RFC1918, link-local, or other internal-only addresses and reach services never meant to answer requests from outside the host: cloud metadata endpoints, admin panels on `127.0.0.1`, container-internal services on a private subnet.

A literal-hostname string check is not sufficient. A public-looking hostname can resolve to a private address, and — worse — can resolve differently the second time it is looked up (DNS rebinding), so a hostname validated as public at check time can still route to a private address by the time the socket actually connects, unless the connection is pinned to the exact address the check approved.

## Proposal

Add a `private-network.ts` module to `dsh-web-fetch-http`:

- `isPublicAddress(ip)` classifies a literal IPv4/IPv6 address as public or private using `node:net`'s `BlockList` over a fixed range set: loopback, "this network" (`0.0.0.0/8`), RFC1918, link-local, CGNAT (RFC 6598), unique-local, and multicast. `BlockList` matches a v4-mapped IPv6 literal (`::ffff:a.b.c.d` or its hex form) against the IPv4 rules automatically, so no separate v6 entries are needed for that case. The IPv6 forms that embed an arbitrary IPv4 address without that treatment are blocked wholesale by prefix — v4-compatible `::/96`, 6to4 `2002::/16`, and Teredo `2001::/32` — because each can otherwise name a loopback or RFC1918 target through a prefix the IPv4 rules never see. NAT64 `64:ff9b::/96` is deliberately excluded: it is how a v6-only network reaches ordinary public IPv4 sites, so blocking it would refuse legitimate public targets.
- `resolvePublicAddress(hostname, { allowPrivateNetwork })` resolves and returns every candidate address for a hostname (not just one) — a literal IP hostname is classified directly with no DNS call; otherwise every A/AAAA answer comes from `dns.promises.lookup(hostname, { all: true, order: 'verbatim' })`. Every candidate is checked, not just the first, so a hostname whose DNS answer mixes a public and a private address is refused as a whole. Refusal throws `WebError` code `PRIVATE_NETWORK_BLOCKED`, naming the blocked host and the `allowPrivateNetwork` config gate; a DNS resolution failure maps to `WEB_PROVIDER_ERROR`.
- `pinnedDispatcher(resolved)` builds an undici `Agent` whose `connect.lookup` ignores whatever hostname it is asked to resolve and always answers with the already-validated candidate set — every member, not just one, when the connector asks for all addresses. This closes the TOCTOU gap (the socket that opens is provably one of the addresses the check approved, never a second and possibly rebound resolution) while preserving Happy Eyeballs fail-over across the validated candidates for a dual-stack host, since every member already passed the same check.

`HttpFetchProvider.followAndRead()`'s per-hop loop calls both: every hop — the initial request and each same-origin redirect target — resolves and validates fresh before connecting, using a fresh per-hop dispatcher that is closed once that hop's response is drained or the hop errors. A hostname whose DNS answer changes between hops is caught on the later hop even though an earlier hop passed. The plugin's schemastery `Config` gains `allowPrivateNetwork: boolean` (default `false`) for a deployment that intentionally targets internal services (development fixtures, internal tooling).

## Undici pinning mechanics

Node's global `fetch` is undici's fetch, which accepts a non-standard `dispatcher` option (an `undici.Dispatcher`) alongside the standard `RequestInit` fields. `lookup` matches `net.connect`'s custom-lookup contract: `(hostname, options, callback) => void`; when Node's `autoSelectFamily` sets `options.all`, `callback` takes an address array rather than a single address. A dispatcher is not reused across hops — each hop gets a fresh `Agent` with zero pre-existing pooled connections, so there is no possibility of a later hop's request being served over an earlier hop's still-open (and differently pinned) socket.

## Alternatives considered

**Literal hostname prefix/string check, no DNS resolution.** Rejected. Neither reference implementation surveyed does this correctly (OpenCode does a prefix check then fetches without pinning; Claude Code relies on a centralized hostname blocklist). A hostname string check cannot see what the hostname actually resolves to, so it cannot catch a public-looking hostname that resolves to a private address, and does nothing about rebinding between check and connect.

**Validate the resolved address, then let `fetch()` perform its own DNS resolution at connect time.** Rejected. This reopens the exact TOCTOU gap the guard exists to close — nothing stops the connect-time resolution from returning a different (rebound) answer than the one just validated. Pinning via a custom `connect.lookup` is what makes validation and connection provably use the same address.

**One long-lived `Agent` per provider instance, updating a mutable "current pin" before each hop.** Rejected in favor of a fresh per-hop `Agent`. A shared Agent pools connections per origin; since same-origin redirects share a hostname, a stale open socket from an earlier hop could in principle be reused for a later hop's request before the connector consults the updated pin, making the actual serving address ambiguous. A fresh per-hop Agent has no pre-existing sockets, so the pin for that hop is unconditionally the address used for it.

**Skip DNS-resolved hostnames, block only literal-IP hostnames.** Rejected. Most real SSRF targets are reached through a resolvable hostname, not a literal IP; skipping DNS resolution would leave the primary attack surface uncovered.

**Pin to only the first validated candidate, discarding the rest.** Rejected. Every candidate already passes the identical validation, so keeping only one costs nothing security-wise but disables Happy Eyeballs / dual-stack fail-over — an availability regression on a network where the first-listed address family (commonly IPv6) is impaired, relative to what an unguarded `fetch()` would do.

## Acceptance criteria

- `isPublicAddress` classifies loopback, "this network", RFC1918, link-local, CGNAT, unique-local, and multicast addresses as private, along with the v4-carrying IPv6 forms — v4-mapped (dotted and hex), v4-compatible, 6to4, and Teredo — while NAT64 stays public; addresses outside those ranges are public, and boundary cases are verified against an independent CIDR implementation, not just this package's own range construction.
- `resolvePublicAddress` resolves a literal IP hostname directly (no DNS call), resolves a non-literal hostname via `dns.promises.lookup`, checks every candidate address, and throws `PRIVATE_NETWORK_BLOCKED` naming the host and `allowPrivateNetwork` when any candidate is private and the option is unset.
- A live loopback server is refused by `HttpFetchProvider.fetch()` by default and served when `allowPrivateNetwork: true`; a same-origin redirect chain re-validates its second hop independently of the first, blocking a later hop even when the first hop passed. A dedicated end-to-end test proves the connection is genuinely pinned (not re-resolved): an unresolvable hostname reaches a live loopback server once its address is mocked and validated.
- `pinnedLookup` answers an `{ all: true }` request with every validated candidate, not just one, so a dual-stack host keeps its fail-over path.
- The plugin's `Config` default for `allowPrivateNetwork` is `false`, verified through the real Loader-composed plugin, not just the provider constructor.
- A keyless ACP snapshot (`web-fetch-private-blocked`) drives the assembled application at the default setting and pins the refusal the model actually reads, including the `Error: ` prefix the tool registry adds and the durable `PRIVATE_NETWORK_BLOCKED` code on the `tool/result`.
- Per-file coverage on the package's `src/` is 100%.

## Risks

The fixed range list is not the complete IANA special-purpose registry — documentation and benchmarking ranges are not blocked, and NAT64 is excluded on purpose. A deployment with a stricter threat model needs an additional check outside this provider. There is no per-domain allowlist and no proxy-hop policy; a deployment that fronts outbound fetches with a proxy is not specially validated by this guard. A fresh `undici.Agent` per hop gives up cross-hop connection pooling for the safety property of an unambiguous per-hop pin — this package already re-fetches per hop and is not a high-throughput proxy, so the cost is accepted.

Pinning depends on Node's global `fetch()` honoring a `dispatcher` built from the userland `undici` package this guard imports directly — a different copy from the undici version each Node runtime bundles internally as that global `fetch`. Nothing here detects the two drifting apart; if a future Node release's bundled undici stops accepting (or changes the semantics of) a userland `Agent`'s `dispatcher`/`connect.lookup`, the pin could silently stop taking effect — falling through to the connector's own DNS resolution — rather than failing loudly. This is the likely silent-degradation path and warrants a compatibility check across supported Node versions.
