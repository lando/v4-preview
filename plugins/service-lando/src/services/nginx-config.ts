import { PortablePath } from "@lando/sdk/schema";
import type { LauncherCommandOptions, ServiceImageIdentity } from "@lando/sdk/services";
import { ServiceConfigIssue } from "./_feature-helpers.ts";
import type { InlineFileMount } from "./_inline-mounts.ts";
import { NGINX_DEFAULT_IMAGE } from "./default-images.ts";

export const stockNginxLauncherOptions = { projectUser: true } as const satisfies LauncherCommandOptions;

// Verified /etc/passwd in nginx:1.30-alpine (linux/amd64), config:
// sha256:d5f49e5ab196322ceaca86fd802279f6ace122b19c43fa67d80b029f23936f53.
// nginx:x:101:101:nginx:/var/cache/nginx:/sbin/nologin
// The worker's passwd home, /var/cache/nginx, must not become a home store.
export const stockNginxIdentity: ServiceImageIdentity = {
  defaultUser: "root",
  homes: { root: "/root" },
  projectUser: { name: "nginx", uid: 101, gid: 101 },
  projectUserDefault: { launcherImage: NGINX_DEFAULT_IMAGE },
};

/**
 * Where a generated nginx launcher writes its configuration.
 *
 * `/tmp` is mode `1777` in every nginx image Lando ships, so the planned
 * service user can always write here. The image's own `/etc/nginx` tree stays
 * read-only to the running process, and nothing widens permissions on it.
 */
export const NGINX_CONFIG_PATH = "/tmp/lando-nginx.conf" as const;

/** Where the master process writes its pid; the image default is root-owned. */
export const NGINX_PID_PATH = "/tmp/lando-nginx.pid" as const;

/** Where the image's own `nginx.conf` says the pid is, which is where `nginx -s reload` looks. */
const NGINX_IMAGE_PID_PATH = "/run/nginx.pid" as const;

const NGINX_CONFIG_HEREDOC = "LANDO_NGINX_CONF" as const;

/**
 * nginx creates each temp directory with a single `mkdir`, not `mkdir -p`, so
 * every path here is a leaf directly under `/tmp`. A nested path fails at
 * startup with `mkdir() ... failed (2: No such file or directory)`.
 */
const NGINX_TEMP_PATHS: ReadonlyArray<readonly [directive: string, path: string]> = [
  ["client_body_temp_path", "/tmp/lando-nginx-client-body"],
  ["proxy_temp_path", "/tmp/lando-nginx-proxy"],
  ["fastcgi_temp_path", "/tmp/lando-nginx-fastcgi"],
  ["uwsgi_temp_path", "/tmp/lando-nginx-uwsgi"],
  ["scgi_temp_path", "/tmp/lando-nginx-scgi"],
];

/** The image's own default site, replaced by a comment-only inline mount. */
export const NGINX_DEFAULT_CONF_PATH = "/etc/nginx/conf.d/default.conf" as const;

// Outside the image's HTTP-level conf.d glob: this file is included inside server {}.
export const NGINX_SERVER_CONFIG_TARGET = PortablePath.make("/etc/nginx/lando-server.conf");

export const nginxServerConfigLines = (enabled: boolean): ReadonlyArray<string> =>
  enabled ? [`  include ${NGINX_SERVER_CONFIG_TARGET};`] : [];

/**
 * Comment-only content that neutralizes the image's own `default.conf`.
 *
 * A generated launcher owns the main configuration and declares its server
 * block there, but it still includes the rest of `conf.d` so an author's own
 * drop-in keeps working. The stock file would otherwise claim `localhost` on
 * the same port and answer requests from `/usr/share/nginx/html`.
 */
export const NGINX_DEFAULT_CONF_CONTENT =
  "# Lando replaces the image default site with its generated server block.\n" as const;

export const nginxDefaultSiteFile: InlineFileMount = {
  target: NGINX_DEFAULT_CONF_PATH,
  content: NGINX_DEFAULT_CONF_CONTENT,
};

/**
 * Whether the planned identity is the superuser, and so whether nginx can act
 * on a `user` directive at all.
 *
 * `user:` is an unrestricted string, so accept every spelling of root a
 * container accepts: the bare name, any numeric zero, and either with a group
 * suffix.
 */
const runsAsRoot = (user: string | undefined): boolean => {
  if (user === undefined) return true;
  const principal = (user.split(":")[0] ?? "").trim();
  return principal === "" || principal === "root" || /^0+$/u.test(principal);
};

const rejectUnquotableLine = (line: string): void => {
  if (/[\r\n]/u.test(line)) {
    throw new ServiceConfigIssue(
      ["backend"],
      "nginx configuration lines cannot contain a line break.",
      "Set backend to a single service name.",
    );
  }
  if (line.trim() === NGINX_CONFIG_HEREDOC) {
    throw new Error(`nginx configuration lines cannot be the literal ${NGINX_CONFIG_HEREDOC}.`);
  }
};

/**
 * The complete nginx configuration a generated launcher runs.
 *
 * `nginx -c` replaces the main configuration file rather than adding a
 * `conf.d` drop-in, so this reproduces the image's own `nginx.conf` and then
 * sends logs to the console, moves the pid and temp paths under `/tmp`, and
 * makes nginx-generated redirects relative. The caller's http-level
 * lines (its server block plus anything that block depends on, such as a
 * `map`) are declared here instead of arriving through the replaced stock
 * `default.conf`. The rest of `conf.d` is still included. `-c` makes this
 * file's own directory the configuration prefix, so every `include` here names
 * an absolute path; a bare
 * `fastcgi_params` would resolve under `/tmp` and nginx would refuse to start.
 */
export const renderNginxConfig = (input: {
  readonly user: string | undefined;
  readonly httpBlock: ReadonlyArray<string>;
}): string => {
  for (const line of input.httpBlock) rejectUnquotableLine(line);
  return [
    // A non-root master cannot change worker identity, and nginx warns twice
    // when asked to; emit the directive only where it can be honored.
    ...(runsAsRoot(input.user) ? ["user nginx;"] : []),
    "worker_processes auto;",
    "error_log /dev/stderr notice;",
    `pid ${NGINX_PID_PATH};`,
    "events {",
    "  worker_connections 1024;",
    "}",
    "http {",
    "  include /etc/nginx/mime.types;",
    "  default_type application/octet-stream;",
    `  log_format main '$remote_addr - $remote_user [$time_local] "$request" '`,
    `                  '$status $body_bytes_sent "$http_referer" '`,
    `                  '"$http_user_agent" "$http_x_forwarded_for"';`,
    "  access_log /dev/stdout main;",
    ...NGINX_TEMP_PATHS.map(([directive, path]) => `  ${directive} ${path};`),
    "  sendfile on;",
    "  keepalive_timeout 65;",
    // Relative nginx-generated redirects retain the browser's scheme and router port.
    "  absolute_redirect off;",
    ...input.httpBlock,
    "  include /etc/nginx/conf.d/*.conf;",
    "}",
  ].join("\n");
};

/**
 * The launcher a Lando-owned nginx service runs as PID 1.
 *
 * The configuration is written where the planned user can write and nginx is
 * pointed at it explicitly, so the command needs no permission on any path the
 * image owns and runs unchanged as a non-root `user:`. Where it can, it links the
 * pid file to the image's own path, so `nginx -s reload` reaches this master.
 * `httpBlock` supplies the generated server and the http-level directives it
 * depends on.
 */
export const nginxLauncherCommand = (input: {
  readonly user: string | undefined;
  readonly httpBlock: ReadonlyArray<string>;
}): ReadonlyArray<string> => [
  "sh",
  "-c",
  [
    "set -eu",
    `cat > ${NGINX_CONFIG_PATH} <<'${NGINX_CONFIG_HEREDOC}'`,
    renderNginxConfig(input),
    NGINX_CONFIG_HEREDOC,
    `if [ -w /run ]; then ln -sf ${NGINX_PID_PATH} ${NGINX_IMAGE_PID_PATH}; fi`,
    `exec nginx -c ${NGINX_CONFIG_PATH} -g 'daemon off;'`,
  ].join("\n"),
];
