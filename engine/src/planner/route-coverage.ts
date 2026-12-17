import { certificateNameForHostname, isWildcardHostname } from "@lando/sdk/schema";

export interface RouteCoverageGap {
  readonly message: string;
  /** Nearest pattern a certificate can cover, when one keeps the route's domain. */
  readonly replacement?: string;
  /** Single-label domain under which no wildcard certificate can sit. */
  readonly singleLabelDomain?: string;
}

const singleLabelWildcardMessage = (hostname: string, domain: string): string =>
  domain === ""
    ? `HTTPS route ${JSON.stringify(hostname)} cannot get a certificate: TLS certificates do not allow a wildcard without a domain after "*.". A wildcard needs at least two domain labels after "*." such as "*.demo.localhost" or "*.lndo.site".`
    : `HTTPS route ${JSON.stringify(hostname)} cannot get a certificate: TLS certificates do not allow a wildcard over a single-label domain such as ${JSON.stringify(`*.${domain}`)}. A wildcard needs at least two domain labels after "*." such as "*.demo.localhost" or "*.lndo.site".`;

/**
 * HTTPS routes need a certificate, and certificates allow a wildcard only in the leftmost label
 * above a domain with at least two labels. Lint (Landofile paths) and final plan validation
 * (generated routes) share this one rule.
 */
export const httpsRouteCoverageGap = (
  hostname: string,
  scheme: "http" | "https" | "both" | undefined,
): RouteCoverageGap | undefined => {
  if (scheme === "http" || certificateNameForHostname(hostname) !== undefined) return undefined;
  const labels = hostname.split(".");
  const lastWildcard = labels.findLastIndex(isWildcardHostname);
  const domain = labels.slice(lastWildcard + 1).join(".");
  if (!labels.slice(1).some(isWildcardHostname)) {
    // Every wildcard sits in the leftmost label, so only a suffix of fewer than two labels fails.
    return {
      message: singleLabelWildcardMessage(hostname, domain),
      ...(domain === "" ? {} : { singleLabelDomain: domain }),
    };
  }
  const replacement = domain === "" ? undefined : certificateNameForHostname(`*.${domain}`);
  const parent = domain === "" ? labels.slice(0, lastWildcard).join(".") : domain;
  const singleLabelDomain = parent !== "" && !parent.includes(".") ? parent : undefined;
  return {
    message: `HTTPS route ${JSON.stringify(hostname)} cannot get a certificate: certificates allow a wildcard only in the leftmost label.`,
    ...(replacement === undefined ? {} : { replacement }),
    ...(singleLabelDomain === undefined ? {} : { singleLabelDomain }),
  };
};

export const httpsAlternative = (gap: RouteCoverageGap): string => {
  if (gap.replacement !== undefined) return `Use ${JSON.stringify(gap.replacement)} to serve it over HTTPS`;
  if (gap.singleLabelDomain !== undefined)
    return `Use an exact hostname such as ${JSON.stringify(`app.${gap.singleLabelDomain}`)} or a wildcard with at least two domain labels such as ${JSON.stringify(`*.app.${gap.singleLabelDomain}`)} to serve it over HTTPS`;
  return "Use an exact hostname or a wildcard with at least two domain labels to serve it over HTTPS";
};
