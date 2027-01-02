import { CommandInputValidationError } from "@lando/sdk/errors";
import { DomainName, RouteHostname, isWildcardHostname } from "@lando/sdk/schema";
import { Schema } from "effect";
import type { OpenAppOptions } from "./open";

const isDomainName = Schema.is(DomainName);
const isRouteHostname = Schema.is(RouteHostname);
const FULL_URL = /^[a-z][a-z\d+.-]*:\/\//iu;
/** Git Bash rewrites `/user/login` to `C:/Program Files/Git/user/login`, and `#/inbox` to `#C:/...`. */
const WINDOWS_PATH = /^#?[a-z]:[/\\]/iu;

/** Put `--path` under a resolved URL. `new URL(path, url)` would drop the route prefix. */
export const joinOpenPath = (url: string, path: string): string => {
  const { origin, pathname } = new URL(url);
  return new URL(`${origin}${pathname.replace(/\/+$/u, "")}/${path.replace(/^[/\\]+/u, "")}`).href;
};

const invalidPath = (reason: string, message: string, remediation: string): CommandInputValidationError =>
  new CommandInputValidationError({
    target: "app:open",
    field: "path",
    kind: "flag",
    reason,
    message,
    remediation,
  });

/** Output masks a secret Lando knows wherever it appears, and a masked link opens nothing. */
export const maskedOpenPath = (): CommandInputValidationError =>
  invalidPath(
    "masked",
    "lando open can't print this URL, because --path contains a secret that Lando hides in its output.",
    "Let `lando open` launch your browser, which gets the full URL, or run `lando open --print` and add the path yourself.",
  );

export const validateOpenSelection = (options: OpenAppOptions): CommandInputValidationError | undefined => {
  const { hostname, path } = options;
  if (path !== undefined && WINDOWS_PATH.test(path)) {
    return invalidPath(
      "invalid",
      "lando open --path takes a page of the app, such as user/login, but received a Windows path.",
      "Leave off the leading slash. Git Bash rewrites a value that starts with / into a Windows path.",
    );
  }
  if (path !== undefined && FULL_URL.test(path)) {
    return invalidPath(
      "invalid",
      "lando open --path takes a page of the app, such as user/login, not a full URL.",
      "Pass only the part after the hostname.",
    );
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
      remediation:
        "Pass only the hostname; Lando adds the scheme, router port, and path prefix. Use --path to open a page.",
    });
  }
};
