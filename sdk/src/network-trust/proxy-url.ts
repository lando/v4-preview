/** A proxy variable may hold just `host:port`, which clients read as an HTTP proxy. */
export const parseProxyUrl = (
  value: string,
): { readonly host: string; readonly hostname: string; readonly hasCredentials: boolean } | undefined => {
  const url = value.includes("://") ? value : `http://${value}`;
  if (!URL.canParse(url)) return undefined;
  const { host, hostname, username, password } = new URL(url);
  return {
    host,
    hostname: hostname.replace(/^\[|\]$/gu, ""),
    hasCredentials: username !== "" || password !== "",
  };
};

/** Edits the text instead of serializing a URL, which drops a default port that curl then replaces with 1080. */
export const proxyUrlWithHost = (url: string, host: string): string => {
  const scheme = url.indexOf("://");
  const authority = scheme === -1 ? 0 : scheme + 3;
  const path = url.slice(authority).search(/[/?#]/u);
  const end = path === -1 ? url.length : authority + path;
  const start = Math.max(authority, url.lastIndexOf("@", end - 1) + 1);
  const port = url.indexOf(":", url[start] === "[" ? url.indexOf("]", start) : start);
  return url.slice(0, start) + host + url.slice(port === -1 || port > end ? end : port);
};
