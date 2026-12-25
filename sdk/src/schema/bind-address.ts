import { Schema } from "effect";

// ============================================================================
// Bind addresses - whole IPv4 or IPv6 literals and their canonical spelling
// ============================================================================

const IPV4_PATTERN = /^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$/u;
const IPV6_GROUP_PATTERN = /^[0-9A-Fa-f]{1,4}$/u;

const isIpv4Address = (value: string): boolean =>
  IPV4_PATTERN.test(value) && value.split(".").every((part) => Number(part) <= 255);

/** Groups of one `::`-free side of an IPv6 literal; the last may be an embedded IPv4 address. */
const ipv6GroupCount = (side: string, mayEndInIpv4: boolean): number | undefined => {
  if (side === "") return 0;
  const groups = side.split(":");
  const last = groups.at(-1) ?? "";
  const embeddedIpv4 = mayEndInIpv4 && isIpv4Address(last);
  const hexGroups = embeddedIpv4 ? groups.slice(0, -1) : groups;
  if (!hexGroups.every((group) => IPV6_GROUP_PATTERN.test(group))) return undefined;
  return hexGroups.length + (embeddedIpv4 ? 2 : 0);
};

const isIpv6Address = (value: string): boolean => {
  const sides = value.split("::");
  if (sides.length > 2) return false;
  const [head = "", tail] = sides;
  if (tail === undefined) return ipv6GroupCount(head, true) === 8;
  const headCount = ipv6GroupCount(head, false);
  const tailCount = ipv6GroupCount(tail, true);
  return headCount !== undefined && tailCount !== undefined && headCount + tailCount <= 7;
};

const isBindAddress = (value: string): boolean => isIpv4Address(value) || isIpv6Address(value);

/**
 * Host IP address used for explicit endpoint publication: a whole IPv4 dotted quad or a whole
 * IPv6 literal in any RFC 4291 text form. Brackets, zone ids, and surrounding text are refused.
 */
export const BindAddress = Schema.String.annotate({
  description: "IPv4 or IPv6 host address to bind a published port to.",
}).pipe(
  Schema.check(
    Schema.makeFilter(isBindAddress, {
      message: "Expected a whole IPv4 or IPv6 address without brackets or a zone id.",
      toJsonSchema: () => ({ format: "ip" }),
    }),
  ),
);
export type BindAddress = typeof BindAddress.Type;

/**
 * The one spelling of an IP address, for comparing and projecting physical publications:
 * equivalent IPv6 spellings (`::1`, `0:0:0:0:0:0:0:1`) become the compressed lowercase form.
 * Text that is not a whole address, such as an engine's empty host IP, is returned unchanged.
 */
export const canonicalBindAddress = (address: string): string => {
  if (!isIpv6Address(address)) return address;
  // The WHATWG host serializer compresses the longest zero run and lowercases hex groups.
  return new URL(`http://[${address}]/`).hostname.slice(1, -1);
};
