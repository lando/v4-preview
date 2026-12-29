import { CommandInputValidationError } from "@lando/sdk/errors";
import { DomainName, RouteHostname, isWildcardHostname } from "@lando/sdk/schema";
import { Schema } from "effect";
import type { OpenAppOptions } from "./open";

const isDomainName = Schema.is(DomainName);
const isRouteHostname = Schema.is(RouteHostname);
const QUERY_OR_FRAGMENT = /[?#]/u;
const VALID_PERCENT = /%([0-9A-Fa-f]{2})/gu;

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const invalidOpenPathError = (): CommandInputValidationError =>
  new CommandInputValidationError({
    target: "app:open",
    field: "path",
    kind: "flag",
    reason: "invalid",
    message: "lando open --path must start with / and stay under the resolved URL.",
    remediation: "Pass a path that starts with a single / such as /user/login.",
  });

const pathnameOf = (path: string): string => {
  const split = path.search(QUERY_OR_FRAGMENT);
  return split === -1 ? path : path.slice(0, split);
};

const suffixOf = (path: string): string => {
  const split = path.search(QUERY_OR_FRAGMENT);
  return split === -1 ? "" : path.slice(split);
};

/** Decode well-formed `%HH` sequences and leave malformed escapes in place. */
const decodeValidPercentSequences = (value: string): string =>
  value.replace(VALID_PERCENT, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

const matrixNameOf = (segment: string): string => {
  const semicolon = segment.indexOf(";");
  return semicolon === -1 ? segment : segment.slice(0, semicolon);
};

const isDotName = (name: string): boolean => name === "." || name === "..";

const isDotSegment = (segment: string): boolean => {
  const name = matrixNameOf(segment);
  return isDotName(name) || isDotName(decodeValidPercentSequences(name));
};

export const validateOpenPath = (path: string): CommandInputValidationError | undefined => {
  if (
    path === "" ||
    !path.startsWith("/") ||
    path.startsWith("//") ||
    hasControlChar(path) ||
    path.includes("\\")
  ) {
    return invalidOpenPathError();
  }
  const pathname = pathnameOf(path);
  for (const segment of pathname.split("/")) {
    if (segment === "") continue;
    if (isDotSegment(segment)) return invalidOpenPathError();
    const decoded = decodeValidPercentSequences(segment);
    if (hasControlChar(decoded) || decoded.includes("\\")) {
      return invalidOpenPathError();
    }
  }
};

/**
 * Append a validated `--path` under a resolved URL without using `new URL(path, base)`,
 * which drops a route prefix, treats `//host` and `/\\host` as a host, and lets dot
 * segments escape the prefix. Trailing slashes are trimmed from the base path only.
 */
export const joinOpenUrlPath = (baseUrl: string, path: string): string | undefined => {
  const base = URL.parse(baseUrl);
  if (base === null) return undefined;
  const joined = `${base.origin}${base.pathname.replace(/\/+$/u, "")}${pathnameOf(path)}${suffixOf(path)}`;
  const result = URL.parse(joined);
  if (result === null || result.origin !== base.origin) return undefined;
  return joined;
};

export const validateOpenSelection = (options: OpenAppOptions): CommandInputValidationError | undefined => {
  if (options.path !== undefined) {
    const pathError = validateOpenPath(options.path);
    if (pathError !== undefined) return pathError;
  }
  const { hostname } = options;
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
