import { renderHttpStatusPage } from "@lando/container-runtime/http-status-page";

import type { InlineFileMount } from "./_inline-mounts.ts";

export const LANDO_ERROR_PAGE_DIR = "/usr/share/lando/errors" as const;

const LANDO_ERROR_PAGE_STATUSES = [403, 404] as const;

/** The exact bytes a server sends for a Lando-owned error page. */
export const landoErrorPageBytes = (status: 403 | 404): string => renderHttpStatusPage(`server-${status}`);

/** The shared 403/404 pages, delivered as read-only inline mounts. */
export const landoErrorPageFiles = (): ReadonlyArray<InlineFileMount> =>
  LANDO_ERROR_PAGE_STATUSES.map((status) => ({
    target: `${LANDO_ERROR_PAGE_DIR}/${String(status)}.html`,
    content: landoErrorPageBytes(status),
  }));

export const nginxErrorPageConfigLines = (): ReadonlyArray<string> => [
  "  error_page 403 /_lando/errors/403.html;",
  "  error_page 404 /_lando/errors/404.html;",
  "  location ^~ /_lando/errors/ {",
  "    internal;",
  `    alias ${LANDO_ERROR_PAGE_DIR}/;`,
  "  }",
];

/**
 * Caddy handlers for the shared pages.
 *
 * `file_server` preserves the error's status when it runs inside
 * `handle_errors`, so only 403 and 404 are routed here and every other error
 * keeps Caddy's own response.
 */
export const caddyErrorPageConfigLines = (): ReadonlyArray<string> => [
  "\thandle_errors {",
  "\t\t@landoError expression `{err.status_code} in [403, 404]`",
  "\t\thandle @landoError {",
  `\t\t\troot * ${JSON.stringify(LANDO_ERROR_PAGE_DIR)}`,
  "\t\t\trewrite * /{err.status_code}.html",
  "\t\t\tfile_server",
  "\t\t}",
  "\t}",
];

/** Apache directives, one per element, ready to hand to a launcher as `-c` arguments. */
export const apacheErrorPageDirectives = (): ReadonlyArray<string> => [
  `Alias "/_lando/errors/" "${LANDO_ERROR_PAGE_DIR}/"`,
  `<Directory "${LANDO_ERROR_PAGE_DIR}">`,
  "AllowOverride None",
  "Require all granted",
  "</Directory>",
  "ErrorDocument 403 /_lando/errors/403.html",
  "ErrorDocument 404 /_lando/errors/404.html",
];
