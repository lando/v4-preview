const appendScanPath = (base: string, path: string): string =>
  `${base.endsWith("/") ? base : `${base}/`}${path.replace(/^\/+/u, "")}`;

/**
 * The text a parsed hostname is compared against. IPv6 literals compare by address, because the
 * parser expands and compresses any admitted spelling (`0:0:0:0:0:0:0:1` becomes `::1`).
 */
const hostKey = (host: string): string => {
  const bare = host.replace(/^\[|\]$/gu, "").toLowerCase();
  if (!bare.includes(":")) return bare;
  const parsed = URL.parse(`http://[${bare}]/`);
  return parsed === null ? bare : parsed.hostname.replace(/^\[|\]$/gu, "").toLowerCase();
};

/**
 * A scan address is requestable only when a URL parser accepts the joined text and keeps the host
 * the address names: `web.123` is rejected and `127.1` is rewritten, so neither can be probed.
 */
export const prepareScanAddress = (
  address: { readonly url: string; readonly host: string },
  path: string,
): { readonly url: string; readonly problem?: string } => {
  const url = appendScanPath(address.url, path);
  const parsed = URL.parse(url);
  return parsed !== null && hostKey(parsed.hostname) === hostKey(address.host)
    ? { url }
    : { url, problem: `${url} is not a URL Lando can request` };
};
