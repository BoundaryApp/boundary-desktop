import net from 'node:net';

import { NON_PUBLIC_V4, NON_PUBLIC_V6 } from '../../../shared/utils/nonPublicRanges';

// Upstream addresses the `/keys/` route refuses (ADR 0082 §3.4). The bridge runs on the Mac and
// can reach the user's network; the worker otherwise can't this way. The list started from
// iron-proxy's `_DEFAULT_UPSTREAM_DENY_CIDRS` and is now the shared non-public list.

// One list per family: a BlockList checks IPv4 addresses against its IPv4-mapped IPv6 rules
// too, so `::ffff:0:0/96` in a shared list would deny every IPv4 address.
const v4 = new net.BlockList();
const v6 = new net.BlockList();
for (const [address, prefix] of NON_PUBLIC_V4) v4.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of NON_PUBLIC_V6) v6.addSubnet(address, prefix, 'ipv6');

/** The eight 16-bit groups of an IPv6 address `net.isIP` accepted, without any zone. */
function ipv6Groups(address: string): number[] {
  let text = address.split('%')[0];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const parse = (part: string | undefined) => (part ? part.split(':').map((group) => parseInt(group, 16)) : []);
  const front = parse(head);
  const back = parse(tail);
  return tail === undefined ? front : [...front, ...new Array<number>(8 - front.length - back.length).fill(0), ...back];
}

function ipv4From(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/**
 * The IPv4 address a translation prefix carries, where the network that delivers it may be the
 * user's own: NAT64's well-known prefix `64:ff9b::/96` (an IPv6-only network with DNS64 gives
 * every IPv4-only host one of these, so the prefix itself can't be refused) and 6to4 `2002::/16`.
 */
function embeddedIpv4(address: string): string | null {
  const groups = ipv6Groups(address);
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    return ipv4From(groups[6], groups[7]);
  }
  if (groups[0] === 0x2002) return ipv4From(groups[1], groups[2]);
  return null;
}

/** True for an address in a denied range, and for anything that isn't an IP address. */
export function isDeniedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return true;
  if (family === 4) return v4.check(address, 'ipv4');
  const plain = address.split('%')[0];
  if (v6.check(plain, 'ipv6')) return true;
  const inner = embeddedIpv4(plain);
  return inner !== null && v4.check(inner, 'ipv4');
}
