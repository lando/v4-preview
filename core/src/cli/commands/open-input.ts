import { CommandInputValidationError } from "@lando/sdk/errors";
import { DomainName, RouteHostname, isWildcardHostname } from "@lando/sdk/schema";
import { Schema } from "effect";
import type { OpenAppOptions } from "./open";

const isDomainName = Schema.is(DomainName);
const isRouteHostname = Schema.is(RouteHostname);
/** A control character or backslash, which URL parsers drop or read as `/`. */
const UNSAFE_CHARACTER = /[\p{Cc}\\]/u;
const ENCODED_UNSAFE_CHARACTER = /%(?:[01][0-9a-f]|7f|5c)/iu;
/**
 * A `.` or `..` segment as browsers, the router, and servers read one: the dots may be
 * percent-encoded, Traefik ignores a `;` suffix, and nginx decodes `%2f` to a separator.
 */
const DOT_SEGMENT = /(?:\/|%2f)(?:\.|%2e){1,2}(?=\/|%2f|;|$)/iu;

const isOpenPath = (path: string): boolean => {
  const [pathname = ""] = path.split(/[?#]/u, 1);
  return (
    /^\/(?!\/)/u.test(path) &&
    !UNSAFE_CHARACTER.test(path) &&
    !ENCODED_UNSAFE_CHARACTER.test(pathname) &&
    !DOT_SEGMENT.test(pathname)
  );
};

/** Append a validated `--path` to a resolved URL. `new URL(path, url)` would drop the route prefix. */
export const joinOpenPath = (url: string, path: string): string => {
  const { origin, pathname } = new URL(url);
  // The parser trims trailing spaces, which would turn `/.. ` into a parent hop.
  const suffix = path.replaceAll(" ", "%20");
  return new URL(`${origin}${pathname.replace(/\/+$/u, "")}${suffix}`).href;
};

export const validateOpenSelection = (options: OpenAppOptions): CommandInputValidationError | undefined => {
  const { hostname, path } = options;
  if (path !== undefined && !isOpenPath(path)) {
    return new CommandInputValidationError({
      target: "app:open",
      field: "path",
      kind: "flag",
      reason: "invalid",
      message: "lando open --path must start with a single / and stay under the resolved URL.",
      remediation: "Pass a path such as /user/login, without `.` or `..` segments or a backslash.",
    });
  }
  if (hostname === undefined) return undefined;
  const conflict = options.service !== undefined ? "service" : options.all === true ? "all" : undefined;
  if (conflict !== undefined) {
    return new CommandInputValidationError({
      target: "app:open",
      field: conflict,
      kind: "flag",
      reason: "conflict",
      message: `lando open: a hostname cannot be combined with --${conflict}.`,
      remediation: `Pass the hostname alone, or drop it and use --${conflict}.`,
    });
  }
  if (isWildcardHostname(hostname)) {
    const pattern = isRouteHostname(hostname) ? hostname : "The argument";
    return new CommandInputValidationError({
      target: "app:open",
      field: "hostname",
      kind: "arg",
      reason: "pattern",
      message: `${pattern} is a hostname pattern, and a pattern names no single URL.`,
      remediation: "Pass a hostname the pattern matches.",
    });
  }
  if (!isDomainName(hostname)) {
    return new CommandInputValidationError({
      target: "app:open",
      field: "hostname",
      kind: "arg",
      reason: "invalid",
      message: "lando open takes a hostname such as docs.app.lndo.site, without a scheme, port, or path.",
      remediation: "Pass only the hostname; Lando adds the scheme, router port, and path prefix.",
    });
  }
};
