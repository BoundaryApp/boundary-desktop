/**
 * Address ranges a remote party must not reach through a proxy on this machine: the ranges in
 * the IANA IPv4 and IPv6 special-purpose address registries that aren't globally reachable,
 * plus multicast and the deprecated forms. Checked against both registries on 2026-12-15.
 *
 * Plain data, so the keys proxy (a `net.BlockList`) and the guest agents' Squid config (`dst`
 * ACL text) read one list.
 */
export type AddressRange = readonly [address: string, prefix: number];

export const NON_PUBLIC_V4: ReadonlyArray<AddressRange> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation (TEST-NET-1)
  ['192.88.99.0', 24], // 6to4 relay anycast, deprecated
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation (TEST-NET-2)
  ['203.0.113.0', 24], // documentation (TEST-NET-3)
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and the limited broadcast address
];

/** The IPv4-mapped range. Users that store IPv4 addresses in mapped form must leave it out. */
export const IPV4_MAPPED_V6: AddressRange = ['::ffff:0:0', 96];

export const NON_PUBLIC_V6: ReadonlyArray<AddressRange> = [
  ['::', 96], // unspecified, loopback and the deprecated IPv4-compatible form
  IPV4_MAPPED_V6,
  ['::ffff:0:0:0', 96], // IPv4-translated (SIIT)
  ['64:ff9b:1::', 48], // local-use IPv4/IPv6 translation
  ['100::', 64], // discard-only
  ['100:0:0:1::', 64], // dummy prefix
  ['2001::', 23], // IETF protocol assignments, including Teredo and benchmarking
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing (SRv6) SIDs
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local, deprecated
  ['ff00::', 8], // multicast
];
