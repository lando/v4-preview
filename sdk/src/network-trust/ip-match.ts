const ipv4 = (text: string): number | undefined => {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/u.test(part)) return undefined;
    const octet = Number(part);
    if (octet > 255) return undefined;
    value = value * 256 + octet;
  }
  return value;
};

const ipv6 = (text: string): ReadonlyArray<number> | undefined => {
  let expanded = text;
  if (text.includes(".")) {
    const tailStart = text.lastIndexOf(":") + 1;
    const tail = ipv4(text.slice(tailStart));
    if (tailStart === 0 || tail === undefined) return undefined;
    expanded = `${text.slice(0, tailStart)}${(tail >>> 16).toString(16)}:${(tail & 0xffff).toString(16)}`;
  }
  const halves = expanded.split("::");
  if (halves.length > 2) return undefined;
  const [leftHalf = "", rightHalf = ""] = halves;
  const left = leftHalf === "" ? [] : leftHalf.split(":");
  const right = rightHalf === "" ? [] : rightHalf.split(":");
  const count = left.length + right.length;
  if (halves.length === 2 ? count >= 8 : count !== 8) return undefined;
  if (![...left, ...right].every((group) => /^[\da-f]{1,4}$/iu.test(group))) return undefined;
  return [
    ...left.map((group) => Number.parseInt(group, 16)),
    ...Array.from({ length: 8 - count }, () => 0),
    ...right.map((group) => Number.parseInt(group, 16)),
  ];
};

const ipWords = (text: string): ReadonlyArray<number> | undefined => {
  const host = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  if (host.includes(":")) return ipv6(host);
  const value = ipv4(host);
  return value === undefined ? undefined : [value >>> 16, value & 0xffff];
};

/** Literal-only comparison; IPv4 and IPv6 retain separate address families. */
export const matchesIpPattern = (host: string, pattern: string): boolean => {
  const [address, prefix, extra] = pattern.split("/");
  if (address === undefined || extra !== undefined) return false;
  const network = ipWords(address);
  const candidate = ipWords(host);
  if (network === undefined || candidate === undefined || network.length !== candidate.length) return false;
  const bits = network.length * 16;
  if (prefix !== undefined && !/^\d{1,3}$/u.test(prefix)) return false;
  const prefixBits = prefix === undefined ? bits : Number(prefix);
  if (prefixBits > bits) return false;
  return network.every((word, index) => {
    const significantBits = Math.min(16, Math.max(0, prefixBits - index * 16));
    const mask = (0xffff << (16 - significantBits)) & 0xffff;
    const candidateWord = candidate[index];
    return candidateWord !== undefined && (candidateWord & mask) === (word & mask);
  });
};

export type IpAddressClass = "loopback" | "link-local" | "private" | "public";

const CLASS_RANK: Readonly<Record<IpAddressClass, number>> = {
  public: 0,
  private: 1,
  "link-local": 2,
  loopback: 3,
};

const strictestClass = (first: IpAddressClass, second: IpAddressClass): IpAddressClass =>
  CLASS_RANK[first] >= CLASS_RANK[second] ? first : second;

const u32 = (high: number | undefined, low: number | undefined): number =>
  (((high ?? 0) << 16) | (low ?? 0)) >>> 0;

const stripBrackets = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const classifyIpv4 = (address: number): IpAddressClass => {
  const first = (address >>> 24) & 0xff;
  const second = (address >>> 16) & 0xff;
  if (first === 0 || first === 127) return "loopback";
  if (first === 169 && second === 254) return "link-local";
  if (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127)
  )
    return "private";
  return "public";
};

const classifyIpv6 = (words: ReadonlyArray<number>): IpAddressClass => {
  const first = words[0] ?? 0;
  const second = words[1] ?? 0;
  const last = words[7] ?? 0;
  if (words.slice(0, 7).every((word) => word === 0) && (last === 0 || last === 1)) return "loopback";
  if ((first & 0xffc0) === 0xfe80) return "link-local";
  if ((first & 0xfe00) === 0xfc00) return "private";
  const isZero = (start: number, end: number): boolean => words.slice(start, end).every((word) => word === 0);
  const embedded = classifyIpv4(u32(words[6], words[7]));
  // IPv4-mapped, IPv4-translated, and IPv4-compatible forms embed an IPv4 address in the low bits.
  if (isZero(0, 5) && words[5] === 0xffff) return embedded;
  if (isZero(0, 4) && words[4] === 0xffff && words[5] === 0) return embedded;
  if (isZero(0, 6)) return embedded;
  // NAT64 well-known and local-use prefixes embed an IPv4 address; local-use is non-global.
  if (first === 0x0064 && second === 0xff9b && isZero(2, 6)) return embedded;
  if (first === 0x0064 && second === 0xff9b && words[2] === 0x0001)
    return isZero(3, 6) ? strictestClass("private", embedded) : "private";
  // 6to4 embeds the IPv4 address in the second and third words.
  if (first === 0x2002) return classifyIpv4(u32(words[1], words[2]));
  // Teredo embeds the server IPv4 un-obfuscated and the client IPv4 XORed with 0xffff.
  if (first === 0x2001 && second === 0x0000)
    return strictestClass(
      classifyIpv4(u32(words[2], words[3])),
      classifyIpv4(u32((words[6] ?? 0) ^ 0xffff, (words[7] ?? 0) ^ 0xffff)),
    );
  return "public";
};

/**
 * Classify an IP literal (IPv4, IPv6, bracketed IPv6, or an IPv4-embedding IPv6
 * transition form) into the redirect network-safety class. Returns `undefined`
 * for hostnames and malformed addresses.
 */
export const classifyIpLiteral = (host: string): IpAddressClass | undefined => {
  const candidate = stripBrackets(host);
  if (candidate.includes(":")) {
    const words = ipv6(candidate);
    return words === undefined ? undefined : classifyIpv6(words);
  }
  const value = ipv4(candidate);
  return value === undefined ? undefined : classifyIpv4(value);
};

/**
 * Lexical loopback detection without DNS: `localhost`, `*.localhost`, and
 * loopback or unspecified IP literals (including IPv4-embedding IPv6 forms).
 */
export const isLexicalLoopbackHost = (host: string): boolean => {
  const lowered = host.toLowerCase();
  const normalized = lowered.endsWith(".") ? lowered.slice(0, -1) : lowered;
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  return classifyIpLiteral(normalized) === "loopback";
};
