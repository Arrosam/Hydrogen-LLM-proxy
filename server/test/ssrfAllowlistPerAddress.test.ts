/**
 * SsrfGuard: per-address allowlisting and always-blocked cloud metadata.
 *
 * Black-box regression suite for two rules:
 *  1. An allowlist entry that is an IP or a CIDR exempts ONLY the addresses it
 *     matches. A host resolving to an exempt address AND a disallowed one is
 *     rejected (the classic DNS answer-mixing bypass). Hostname entries (exact
 *     or ".suffix") stay a whole-host override.
 *  2. Cloud metadata endpoints stay blocked even with allowPrivate, unless an
 *     allowlist entry names them explicitly.
 *
 * No real network: DNS is replaced by an in-memory table. A hostname missing
 * from the table fails resolution, so nothing can leak to the OS resolver.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import nodeDns from "node:dns";
import { SsrfGuard, UpstreamUrlError } from "../src/core/upstream/ssrf";

interface FakeRecord {
  address: string;
  family: 4 | 6;
}

/** hostname -> addresses the fake resolver answers with. */
const dnsTable = vi.hoisted(() => new Map<string, string[]>());

const fakeLookup = vi.hoisted(() => {
  const NOT_FOUND = "ENOTFOUND";
  return async (host: string, options?: { all?: boolean }): Promise<unknown> => {
    const netModule = await import("node:net");
    const literalFamily = netModule.isIP(host);
    const addresses = literalFamily ? [host] : dnsTable.get(host);
    if (!addresses || addresses.length === 0) {
      throw Object.assign(new Error(`getaddrinfo ${NOT_FOUND} ${host}`), { code: NOT_FOUND });
    }
    const records = addresses.map((address) => ({ address, family: netModule.isIP(address) }));
    return options?.all ? records : records[0];
  };
});

// Cover both import styles of the promise resolver (default object and named).
vi.mock("node:dns/promises", () => ({ default: { lookup: fakeLookup }, lookup: fakeLookup }));

/** Every literal the suite relies on, named once. */
const A = {
  host: {
    plain: "upstream.test",
    internal: "internal.example",
    corpSuffix: ".corp.example",
    corpMember: "a.corp.example",
    corpLookalike: "acorp.example",
  },
  entry: {
    tenSlash8: "10.0.0.0/8",
    lanHost: "192.168.1.50",
    lanSlash24: "192.168.1.0/24",
    ulaHost: "fd12::1",
    aliyunMetadata: "100.100.100.200",
  },
  v4: {
    public: "8.8.8.8",
    loopback: "127.0.0.1",
    inTen: "10.1.2.3",
    tenOther: "10.0.0.5",
    lanHost: "192.168.1.50",
    // BVA edges of 10.0.0.0/8
    belowTen: "9.255.255.255",
    tenFirst: "10.0.0.0",
    tenLast: "10.255.255.255",
    aboveTen: "11.0.0.0",
    // BVA edges of 192.168.1.0/24
    belowLan: "192.168.0.255",
    lanFirst: "192.168.1.0",
    lanLast: "192.168.1.255",
    aboveLan: "192.168.2.0",
    // cloud metadata and CGNAT neighbours
    linkLocalMetadata: "169.254.169.254",
    aliyunMetadata: "100.100.100.200",
    belowAliyunMetadata: "100.100.100.199",
    aboveAliyunMetadata: "100.100.100.201",
  },
  v6: {
    ula: "fd12::1",
    linkLocal: "fe80::1",
    ec2Metadata: "fd00:ec2::254",
    ec2Neighbour: "fd00:ec3::254",
  },
} as const;

const guard = (allowPrivate: boolean, allowlist: readonly string[] = []) =>
  new SsrfGuard({ allowPrivate, allowlist: () => [...allowlist] });

const urlForHost = (host: string) => `http://${host}/`;
const urlForIp = (ip: string) => urlForHost(net.isIPv6(ip) ? `[${ip}]` : ip);

/** Point `host` at `addresses` in the fake resolver and return its URL. */
function resolving(host: string, addresses: readonly string[]): string {
  dnsTable.set(host, [...addresses]);
  return urlForHost(host);
}

const expectAllowed = (g: SsrfGuard, url: string) => expect(g.assertAllowed(url)).resolves.toBeUndefined();
const expectRejected = (g: SsrfGuard, url: string) => expect(g.assertAllowed(url)).rejects.toBeInstanceOf(UpstreamUrlError);

async function expectResolvesTo(g: SsrfGuard, url: string, host: string, addresses: readonly string[]) {
  const resolution = await g.resolveAllowed(url);
  expect(resolution.host).toBe(host);
  expect(resolution.addresses.map((a: FakeRecord) => a.address)).toEqual([...addresses]);
}

beforeEach(() => {
  dnsTable.clear();
  vi.restoreAllMocks();
  // The callback module exposes the same promise resolver; cover that route too.
  vi.spyOn(nodeDns.promises, "lookup").mockImplementation(fakeLookup as never);
});

// Technique: Decision Table.
//   entry kind | resolved set                    | allowPrivate | expected
//   CIDR       | {match}                         | false        | allow
//   CIDR       | {match, metadata}               | false        | REJECT
//   IP         | {match, loopback}               | false        | REJECT
//   IP         | {match, public}                 | false        | allow both
//   CIDR       | {public (no match)}             | false        | allow
//   IPv6 IP    | {match}                         | false        | allow
//   IPv6 IP    | {match, link-local}             | false        | REJECT
describe("IP/CIDR allowlist entries exempt only the addresses they match", () => {
  it("CIDR entry, host resolves only inside it: allowed and that address is returned", async () => {
    const url = resolving(A.host.plain, [A.v4.inTen]);
    await expectResolvesTo(guard(false, [A.entry.tenSlash8]), url, A.host.plain, [A.v4.inTen]);
  });

  it("CIDR entry, host resolves inside it AND to link-local metadata: rejected", async () => {
    const url = resolving(A.host.plain, [A.v4.inTen, A.v4.linkLocalMetadata]);
    await expectRejected(guard(false, [A.entry.tenSlash8]), url);
  });

  it("CIDR entry, mixed answer is rejected whatever the record order", async () => {
    const url = resolving(A.host.plain, [A.v4.linkLocalMetadata, A.v4.inTen]);
    await expectRejected(guard(false, [A.entry.tenSlash8]), url);
  });

  it("CIDR entry plus allowPrivate still rejects a mixed answer containing metadata", async () => {
    const url = resolving(A.host.plain, [A.v4.inTen, A.v4.linkLocalMetadata]);
    await expectRejected(guard(true, [A.entry.tenSlash8]), url);
  });

  it("IP entry, host resolves to it AND to loopback with allowPrivate false: rejected", async () => {
    const url = resolving(A.host.plain, [A.v4.lanHost, A.v4.loopback]);
    await expectRejected(guard(false, [A.entry.lanHost]), url);
  });

  it("IP entry, host resolves to it AND to a public address: allowed, both returned", async () => {
    const answer = [A.v4.lanHost, A.v4.public];
    const url = resolving(A.host.plain, answer);
    await expectResolvesTo(guard(false, [A.entry.lanHost]), url, A.host.plain, answer);
  });

  it("CIDR entry that matches nothing does not stop a public resolution", async () => {
    const url = resolving(A.host.plain, [A.v4.public]);
    await expectResolvesTo(guard(false, [A.entry.tenSlash8]), url, A.host.plain, [A.v4.public]);
  });

  it("IPv6 literal entry, host resolves only to it: allowed", async () => {
    const url = resolving(A.host.plain, [A.v6.ula]);
    await expectResolvesTo(guard(false, [A.entry.ulaHost]), url, A.host.plain, [A.v6.ula]);
  });

  it("IPv6 literal entry, host resolves to it AND to a link-local address: rejected", async () => {
    const url = resolving(A.host.plain, [A.v6.ula, A.v6.linkLocal]);
    await expectRejected(guard(false, [A.entry.ulaHost]), url);
  });

  it("control: without any entry the same private resolution is rejected", async () => {
    const url = resolving(A.host.plain, [A.v4.inTen]);
    await expectRejected(guard(false), url);
  });
});

// Technique: Equivalence Partitioning -- hostname entries (exact / suffix) are
// one partition that overrides the whole host; non-matching names are another.
describe("hostname allowlist entries remain a whole-host override", () => {
  it("exact hostname entry allows a host resolving to a private address", async () => {
    const url = resolving(A.host.internal, [A.v4.tenOther]);
    await expectResolvesTo(guard(false, [A.host.internal]), url, A.host.internal, [A.v4.tenOther]);
  });

  it("suffix entry allows a member host resolving to a private address", async () => {
    const url = resolving(A.host.corpMember, [A.v4.tenOther]);
    await expectResolvesTo(guard(false, [A.host.corpSuffix]), url, A.host.corpMember, [A.v4.tenOther]);
  });

  it("a different host resolving to the same private address is still rejected", async () => {
    const url = resolving(A.host.plain, [A.v4.tenOther]);
    await expectRejected(guard(false, [A.host.internal, A.host.corpSuffix]), url);
  });

  // Error guessing: a suffix must match on a label boundary, not as a substring.
  it("suffix entry does not cover a look-alike host that merely ends with the same letters", async () => {
    const url = resolving(A.host.corpLookalike, [A.v4.tenOther]);
    await expectRejected(guard(false, [A.host.corpSuffix]), url);
  });
});

// Technique: Boundary Value Analysis on CIDR edges, with IP-literal URL hosts.
describe("IP-literal URL hosts against IP/CIDR entries", () => {
  it("a literal equal to an allowlisted IP is allowed", async () => {
    await expectAllowed(guard(false, [A.entry.lanHost]), urlForIp(A.v4.lanHost));
  });

  it("a literal inside an allowlisted CIDR is allowed", async () => {
    await expectAllowed(guard(false, [A.entry.tenSlash8]), urlForIp(A.v4.inTen));
  });

  it.each([
    ["just below the range (public anyway)", A.v4.belowTen],
    ["first address of the range", A.v4.tenFirst],
    ["last address of the range", A.v4.tenLast],
    ["just above the range (public anyway)", A.v4.aboveTen],
  ])("10.0.0.0/8 edge, %s: %s is allowed", async (_label, ip) => {
    await expectAllowed(guard(false, [A.entry.tenSlash8]), urlForIp(ip));
  });

  it.each([
    ["first address of the range", A.v4.lanFirst],
    ["last address of the range", A.v4.lanLast],
  ])("192.168.1.0/24 edge, %s: %s is allowed", async (_label, ip) => {
    await expectAllowed(guard(false, [A.entry.lanSlash24]), urlForIp(ip));
  });

  it.each([
    ["just below the range", A.v4.belowLan],
    ["just above the range", A.v4.aboveLan],
  ])("192.168.1.0/24 edge, %s: %s is rejected when allowPrivate is false", async (_label, ip) => {
    await expectRejected(guard(false, [A.entry.lanSlash24]), urlForIp(ip));
  });
});

// Technique: Decision Table (address class x allowPrivate x explicit entry)
// with Boundary Value Analysis on the neighbours of each metadata address.
//   address            | allowPrivate | entry | expected
//   169.254.169.254    | true         | no    | REJECT (control)
//   100.100.100.200    | true         | no    | REJECT
//   100.100.100.199/201| true         | no    | allow (ordinary CGNAT)
//   100.100.100.199/201| false        | no    | REJECT
//   fd00:ec2::254      | true         | no    | REJECT
//   other unique-local | true         | no    | allow
//   other unique-local | false        | no    | REJECT
//   100.100.100.200    | true         | yes   | allow (explicit override)
describe("cloud metadata endpoints stay blocked even with allowPrivate", () => {
  it("169.254.169.254 is rejected with allowPrivate true (control)", async () => {
    await expectRejected(guard(true), urlForIp(A.v4.linkLocalMetadata));
  });

  it("100.100.100.200 is rejected with allowPrivate true", async () => {
    await expectRejected(guard(true), urlForIp(A.v4.aliyunMetadata));
  });

  it("a host resolving to 100.100.100.200 is rejected with allowPrivate true", async () => {
    const url = resolving(A.host.plain, [A.v4.aliyunMetadata]);
    await expectRejected(guard(true), url);
  });

  it.each([A.v4.belowAliyunMetadata, A.v4.aboveAliyunMetadata])(
    "CGNAT neighbour %s is allowed with allowPrivate true",
    async (ip) => {
      await expectAllowed(guard(true), urlForIp(ip));
    },
  );

  it.each([A.v4.belowAliyunMetadata, A.v4.aboveAliyunMetadata, A.v4.aliyunMetadata])(
    "CGNAT address %s is rejected with allowPrivate false",
    async (ip) => {
      await expectRejected(guard(false), urlForIp(ip));
    },
  );

  it("fd00:ec2::254 is rejected with allowPrivate true", async () => {
    await expectRejected(guard(true), urlForIp(A.v6.ec2Metadata));
  });

  it("a host resolving to fd00:ec2::254 is rejected with allowPrivate true", async () => {
    const url = resolving(A.host.plain, [A.v6.ec2Metadata]);
    await expectRejected(guard(true), url);
  });

  it.each([A.v6.ec2Neighbour, A.v6.ula])("unique-local %s is allowed with allowPrivate true", async (ip) => {
    await expectAllowed(guard(true), urlForIp(ip));
  });

  it.each([A.v6.ec2Neighbour, A.v6.ula, A.v6.ec2Metadata])(
    "unique-local %s is rejected with allowPrivate false",
    async (ip) => {
      await expectRejected(guard(false), urlForIp(ip));
    },
  );

  it("an explicit allowlist entry for 100.100.100.200 overrides the metadata block", async () => {
    await expectAllowed(guard(true, [A.entry.aliyunMetadata]), urlForIp(A.v4.aliyunMetadata));
  });

  it("the explicit entry exempts only itself: a host mixing it with 169.254.169.254 is rejected", async () => {
    const url = resolving(A.host.plain, [A.v4.aliyunMetadata, A.v4.linkLocalMetadata]);
    await expectRejected(guard(true, [A.entry.aliyunMetadata]), url);
  });
});
