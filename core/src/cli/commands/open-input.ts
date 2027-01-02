import { CommandInputValidationError } from "@lando/sdk/errors";
import { DomainName, RouteHostname, isPageName, isWildcardHostname } from "@lando/sdk/schema";
import { Schema } from "effect";
import type { OpenAppOptions } from "./open";

const isDomainName = Schema.is(DomainName);
const isRouteHostname = Schema.is(RouteHostname);
const FULL_URL = /^[a-z][a-z\d+.-]*:\/\//iu;
/** Git Bash rewrites `/user/login` to `C:/Program Files/Git/user/login`, and `#/inbox` to `#C:/...`. */
const WINDOWS_PATH = /^#?[a-z]:[/\\]/iu;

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
export const maskedOpenPath = (source: "path" | "target"): CommandInputValidationError =>
  new CommandInputValidationError({
    target: "app:open",
    field: source,
    kind: source === "path" ? "flag" : "arg",
    reason: "masked",
    message: "lando open can't print this URL, because it contains a secret that Lando hides in its output.",
    remediation:
      "Let `lando open` launch your browser, which gets the full URL, or run `lando open --print` and add the path yourself.",
  });

/** A target and a flag that both say what to open. */
const conflict = (target: "page" | "page or hostname", flag: "service" | "all" | "path") =>
  new CommandInputValidationError({
    target: "app:open",
    field: flag,
    kind: "flag",
    reason: "conflict",
    message: `lando open: a ${target} cannot be combined with --${flag}.`,
    remediation: `Pass the ${target} alone, or drop it and use --${flag}.`,
  });

/** A page already says which path to open. Only the Landofile can tell a page from a hostname. */
export const pagePathConflict = (): CommandInputValidationError => conflict("page", "path");

export const validateOpenSelection = (options: OpenAppOptions): CommandInputValidationError | undefined => {
  const { target, path } = options;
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
  if (target === undefined) return undefined;
  if (options.service !== undefined) return conflict("page or hostname", "service");
  if (options.all === true) return conflict("page or hostname", "all");
  if (isWildcardHostname(target)) {
    const pattern = isRouteHostname(target) ? target : "The argument";
    return new CommandInputValidationError({
      target: "app:open",
      field: "target",
      kind: "arg",
      reason: "pattern",
      message: `${pattern} is a hostname pattern, and a pattern names no single URL.`,
      remediation: "Pass a hostname the pattern matches.",
    });
  }
  if (!isPageName(target) && !isDomainName(target)) {
    return new CommandInputValidationError({
      target: "app:open",
      field: "target",
      kind: "arg",
      reason: "invalid",
      message:
        "lando open takes a page name such as admin, or a hostname such as docs.app.lndo.site without a scheme, port, or path.",
      remediation:
        "Pass only the hostname; Lando adds the scheme, router port, and path prefix. Use --path to open a page the Landofile does not name.",
    });
  }
};
