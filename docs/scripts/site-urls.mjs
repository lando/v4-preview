import { configuredSiteOrigins } from "../src/lib/source-links.ts";

export function createSiteUrlPolicy(site, previewOrigin) {
  const origins = configuredSiteOrigins(site);
  const urlRewriteExpressions = [...origins].map((origin) => {
    const [scheme, authority] = origin.split("://");
    const escapedAuthority = authority.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return {
      pattern: new RegExp(`^${scheme}://(?:[^/?#]*@)?${escapedAuthority}(?=[/?#]|$)`),
      replacement: previewOrigin,
    };
  });
  return {
    urlRewriteExpressions,
    linksToSkip: async (link) => {
      const { origin } = new URL(link);
      return origin !== previewOrigin && !origins.has(origin);
    },
    toLocalUrl: (url) => {
      if (origins.has(url.origin)) {
        return new URL(`${previewOrigin}${url.pathname}${url.search}${url.hash}`);
      }
      return url.origin === previewOrigin ? url : undefined;
    },
  };
}
