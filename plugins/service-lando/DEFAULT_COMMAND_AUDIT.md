# Default start commands and the planned service user

Most bundled service types install a default container `command` when the author
declared neither `command:` nor `entrypoint:`. Several of those defaults are
shell scripts that write a configuration file before exec'ing the daemon. Every
service feature also applies the author's `user:` through `setUser`, which
becomes the container `User`, so a generated launcher runs as the planned
identity rather than as root.

A launcher that writes into a root-owned path therefore fails whenever the
author sets a non-root `user:`. The container exits on its own start command,
and the next operation against it, such as a rebuild, an exec, or a healthcheck, fails
against a container that is already gone, which hides the real cause.

This file records every bundled default command, what it writes, and whether it
survives a non-root `user:`. Keep it current when a service type gains, loses,
or changes a default command.

## Reproducing a failure

Use this procedure when verifying a default command; source review alone does
not establish live runtime behavior. Put the
service in a Landofile with a non-root `user:` that exists in the image, then
start it:

```yaml
name: nonroot-repro
services:
  web:
    type: <type>
    user: <non-root user from the image>
```

```bash
lando start
lando logs -s web
```

A launcher that still assumes root exits during start. The logs carry the
launcher's own error, a permission denial on the write target in the table,
rather than a daemon error. A launcher that survives goes in the table as
`works`; one that does not gets a row describing the write target and a fix
section below.

## Audit

| Service type / mode | Source | Runtime write targets | Non-root `user:` | Status |
| --- | --- | --- | --- | --- |
| `apache` | `src/services/apache.ts` `apacheStartCommand` | none | works | **fixed** |
| stock `php:*` via `apache` (default) | `src/services/php-via.ts` `apacheStartCommand` | no launcher config writes; piped access/error logs | works on `80` under the Podman providers' low-port setting (below), or on any `port:` at or above 1024; default `/var/www` home prepared for `www-data` | earlier managed-provider checks recorded below; expanded ownership suite not yet live-verified here |
| `php:*` via `fpm` | `src/services/php-via.ts` `fpmStartCommand` | `/tmp/lando-php-fpm.conf` | works | **fixed** |
| `nginx` with `backend:` | `src/services/nginx.ts` `phpFastcgiCommand` | `/tmp/lando-nginx.conf` | works | **fixed** |
| `nginx` without `backend:` | `src/services/nginx.ts` via `src/services/static.ts` `defaultStaticCommand` | `/tmp/lando-nginx.conf` | works | **fixed** |
| `static` / `static:nginx` | `src/services/static.ts` `defaultStaticCommand` | `/tmp/lando-nginx.conf` | works | **fixed** |
| `solr` with `cores:` | `src/services/solr.ts` | `/var/solr/data/<core>/conf`, under a `/var/solr` fresh volume initialized by the provider for the planned user | works | **fixed** |
| `minio` | `src/services/minio.ts` | `mkdir` under `/data`, a fresh volume initialized by the provider for the planned user | works | **fixed** |
| `varnish` without a VCL bind | `src/services/varnish.ts` | `/tmp/lando-backend.vcl` | write works; binding its default `:80` depends on the provider (below) | safe write, low port |
| `redis` with `password:` | `src/services/redis.ts` | `/tmp/lando-redis.conf` | works | safe |
| `php:*` via `cli` | `src/services/php-via.ts` `PHP_CLI_KEEP_ALIVE` | none | works | safe |
| `node`, `go`, `python`, `ruby`, `dotnet` | respective `src/services/*.ts` | none | works | safe |
| `memcached`, `valkey`, `redis` without `password:` | respective `src/services/*.ts` | none | works | safe |
| `static:caddy` | `src/services/static.ts` | none | write-free; binding its default `:80` depends on the provider (below) | safe write, low port |
| `postgres`, `mongodb` with `configFiles.server` | `src/services/postgres.ts`, `src/services/mongodb.ts` | none; the command only names a config path | works | safe |

Service types with no Lando-emitted default command (`compose`, `lando`,
`mariadb`, `mysql`, `mssql`, `mailhog`, `mailpit`, `phpmyadmin`, `tomcat`,
`rabbitmq`, `localstack`, `elasticsearch`, `opensearch`, `meilisearch`, `xhgui`) are
out of scope here: their images own startup, and Lando adds no write.
For catalog SQL Server, the activation credential worker, not a startup
wrapper, creates the configured database when it is missing.

Build steps are also out of scope. They declare `user: "root"` and run during
the image build, not as container PID 1, so a non-root service user cannot
starve them.

## How Apache was fixed

Apache's launcher no longer writes anything. The same directives it used to
write into `/usr/local/apache2/conf/extra/lando-webroot.conf` are passed to
`httpd-foreground` as repeated `-c` arguments. Apache reads those arguments as
consecutive lines of one synthetic configuration stream at the stage that
previously processed `-c 'Include ...'`, so a `<Directory>` section spans the
arguments exactly as it spanned the file's lines and the resulting configuration
is unchanged.

The launcher also overrides `PidFile` to `/tmp/lando-httpd.pid`. Apache's
compiled default resolves under the root-owned `/usr/local/apache2/logs`, and
`httpd` exits when it cannot create its pid file, so the override is the second
half of removing root from the start path.

The same two moves do not transfer verbatim to every row. Nginx and php-fpm
took a different shape, described below: neither accepts arbitrary
command-line directives, so each is pointed at a whole file under `/tmp`
instead. Solr and MinIO write into data trees that live on named volumes, so
moving the write was never an option there; the provider initializes the fresh
volume root for the planned user instead, described in its own section below.

## How the Apache-served PHP launcher was fixed

The PHP image is Debian's Apache, not the Alpine `httpd` layout.
`apache2.conf` reads
`IncludeOptional sites-enabled/*.conf` and the package ships `000-default.conf`
enabled, whose `<VirtualHost *:80>` pins `DocumentRoot /var/www/html`. A `-c`
directive is applied after the whole configuration tree is read, but it lands on
the main server, and a virtual host keeps its own `DocumentRoot` through the
merge. A directive alone therefore cannot move the document root while that site is
enabled. A root build step retires the enabled site. With no authored `port:`,
the main server answers requests; with an authored port, the launcher emits
`Listen <port>` and a generated `<VirtualHost *:<port>>` carrying the serving
directives. Neither path writes startup configuration into `/etc/apache2`.

Configuration writes were not the only non-root hazard. Opening the image's
log symlinks through `/dev/stdout`, `/dev/stderr`, or `/proc/self/fd/*` can fail
with `EACCES` when a non-root process reopens a runtime-owned descriptor path.
The launcher now saves inherited stderr with `exec 3>&2` before starting
Apache. Global directives configure a piped `CustomLog` through `/bin/cat` to
stdout and a piped `ErrorLog` through `/bin/sh -c 'exec /bin/cat >&3'` to the
saved stderr. Shell descriptor duplication uses the inherited open descriptor
without reopening an fd path. Saving stderr matters because Apache can redirect
a piped logger's own stderr to stdout; using `>&2` inside that logger would
mix error records into the access stream.

Previously recorded live checks on the managed `lando` provider verified HTTP serving as `www-data`
on port `8080`, one stdout access record per request, stderr PHP errors, and
successful stop/start. Root controls covered both the omitted-port main server
and an explicit-port virtual host. A non-root control without `port:` failed
for privileged-port binding rather than reopening the error-log path. These
observations predate the Podman low-port setting described below and describe
that runtime configuration, not every provider or host.
They are not evidence that the expanded three-case ownership suite has run.

These logging directives are outside the generated virtual host, so both the
main-server and authored-port shapes inherit them. The root build step also
removes `/etc/apache2/conf-enabled/other-vhosts-access-log.conf`: `CustomLog`
is additive, and leaving that include enabled would retain a second access log
that tries to open the image's log path. No startup chmod, chown, or config
rewrite is needed. Log content remains available through `lando logs`.

No `PidFile` override is needed here, unlike the `apache` row. The PHP image
already creates `APACHE_RUN_DIR` and `APACHE_LOCK_DIR` mode `1777`. That writable
runtime-directory setup does not by itself prove that reopening log descriptors
is safe. Omitting `port:` leaves the `80` listener. See
[low ports](#residual-low-ports-under-a-non-root-user) for bind permissions.

This preparation and launcher apply only when Lando owns stock PHP startup.
A custom `image:`, a normalized Compose `build.context`, or an authored
`command:`/`entrypoint:` opts out of the generated Apache setup. A contextual
build remains custom even when the planner also supplies the stock image
reference. Additive `build.artifact` or `build.app` scripts alone do not opt out.
Custom builds also own PHP prerequisite and binary installs and FPM/CLI startup;
explicit Composer packages and Xdebug environment/tooling remain active.

The resolved policy is computed once in `php-runtime-policy.ts` and passed to
the PHP feature and app-feature views. Artifact ownership and process ownership
are separate: an authored process on a stock artifact keeps stock installers
but opts out of process preparation. Only generated processes get implicit
pathless console aliases. Apache's `access` selects stdout and `error` selects
stderr, with the selected source id on returned chunks. The default log view
reads console once; aliases add neither file followers nor redirect build steps.

## How the nginx-family launchers were fixed

`nginx` with `backend:` and `static` / `static:nginx` used to write a server
block into `/etc/nginx/conf.d/default.conf`, which is root-owned on the image.
Each launcher now writes a complete nginx main configuration to
`/tmp/lando-nginx.conf` and runs `nginx -c /tmp/lando-nginx.conf -g 'daemon off;'`.

Standalone `nginx` uses the same static server-block helper as `static:nginx`.
It serves `webroot:` (default `.`, relative to the `/app` mount; absolute container paths also work) and listens on `port:` (default `80`),
with the same writable configuration paths and Lando error pages. An authored
`command:` or `entrypoint:` opts out of the generated nginx launcher and the default-site replacement.

The generated file is a whole configuration rather than a `conf.d` snippet
because `-c` replaces the main configuration file; there is no flag that adds
one more include. The file follows the image's own `nginx.conf` with three
deltas:

- `pid /tmp/lando-nginx.pid;`. The compiled default lives under `/var/run`,
  which a non-root master cannot create.
- Five flat temp paths under `/tmp`: `lando-nginx-client-body`, `-proxy`,
  `-fastcgi`, `-uwsgi`, and `-scgi`. They are flat on purpose. nginx creates
  each temp directory with a single `mkdir`, not `mkdir -p`, so a nested path
  such as `/tmp/lando-nginx/client-body` fails at startup when the parent is
  missing.
- The Lando `server { }` block inlined where the image had
  `include /etc/nginx/conf.d/*.conf;`.

`-c` makes the configuration file's own directory the configuration prefix, so
every `include` in the generated file names an absolute path. A bare
`include fastcgi_params;` would resolve to `/tmp/fastcgi_params` and nginx would
refuse to start. The image's `access_log` and `error_log`
targets are symlinks to the container's stdout and stderr, so any identity can
open them and no log path needed to move.

`user nginx;` is emitted only when Lando planned a root service. Under a
non-root master nginx ignores the directive and prints a warning on every
start, so the launcher leaves it out in that case rather than ship a known
warning.

Verified against the real image: as uid `101`, a static site serves `200` with
`Content-Type: text/html` and a missing path serves the Lando 404 page.

## How the FPM launcher was fixed

`php:*` via `fpm` used to write its `listen` override into
`/usr/local/etc/php-fpm.d/zz-lando-listen.conf`, also root-owned. The launcher
now writes `/tmp/lando-php-fpm.conf` and runs
`php-fpm -y /tmp/lando-php-fpm.conf`.

The generated file is two parts: `include=/usr/local/etc/php-fpm.conf`, then a
`[www]` section carrying `listen = <port>`. The image's own `php-fpm.conf` is
only `[global]` plus an absolute `include=/usr/local/etc/php-fpm.d/*.conf`, so
including it pulls the whole stock tree in unchanged. `[www]` is already
declared by three of the bundled files; re-opening the pool merges into the
same pool, and the later `listen` wins.

The stock FPM configuration sends both access and error records to stderr.
Its `access` and `error` catalog aliases therefore select the same pipe, not
separate producers. `lando info` reports `console/stderr` for both; no fake
file path or redirect is needed.

Under a non-root master php-fpm logs that the pool's `user` and `group`
directives are ignored. That is a notice, not a failure, and the right response
is to leave it alone. Silencing it by writing into `php-fpm.d` would put the
root-owned write back.

Verified against the real image: as uid `33`, php-fpm listens on the authored
port.

## How the Solr and MinIO data trees were fixed

Both launchers write into a named volume at start: Solr's `precreate-core` and
the `configFiles.dir` overlay copy under `/var/solr`, MinIO's bucket `mkdir` under
`/data`. Those writes cannot move to `/tmp`; the volume is the point. So the
fix changes who owns the tree rather than where the write goes.

When a service plans a `user:` that the image does not already seed ownership
for, the planner stamps `VolumeMountPlan.initialization` (`planned-user`) on
the volume mount instead of emitting an image build step. When the provider
creates a fresh volume, it runs Lando's static `init-volume-roots` helper
against the service's image with the volume mounted at its planned target
before starting the service, so image copy-up runs first and the planned user
owns the tree from the first start without rebuilding the image.

Initialization is stamped only when it is needed. Solr's image ships `/var/solr`
owned by `solr` (uid `8983`), so `solr`, `8983`, `root`, `0`, and the default
plan get no initialization on `/var/solr` (while `/home/solr` gets
`planned-user` initialization instead of a build step, letting stock Solr run
its published image directly). MinIO's image runs as root and declares only
`root`; its `/data` is a bare `VOLUME` with nothing behind it, so any non-root
user gets `planned-user` initialization and `root` or the default plan gets
nothing.

A numeric uid is always accepted, because a uid can always be given ownership.
A user name is accepted only when the service type declares it for its image.
When the planner cannot know the user exists, because the name is undeclared or
because the Landofile supplies its own `image:` or `build:` so the type's
identity no longer describes the container, it refuses during planning with a
`DataTreeOwnershipCapabilityError`. The error names the service, the mounted
data tree (`target`), and the fully qualified Landofile option that has to
change, and it fires before any provider action.

One limit:

- An existing volume is not repaired. The provider initializes ownership only
  for volumes whose current generation carries an uninitialized creation
  receipt, so a volume left by an earlier start keeps whatever ownership it
  already has until it is removed. Because initialization runs against the
  volume itself rather than through an image build step, inherited `VOLUME`
  declarations (such as MinIO's `/data`) work uniformly across both Podman and
  Docker builders.

Verified against the real images on Podman 6.0.1: as uid `10001`, Solr
precreates its cores and applies a `configFiles.dir` overlay, and MinIO creates its
bucket and serves. One host-side requirement surfaced for Solr: the
`configFiles.dir` directory is bind-mounted read-only, so it has to be readable by
the planned user. A `0700` host directory is not, and `0755` is.

## Where the shared error pages live

`/usr/share/lando/errors/403.html` and `404.html` are served by three Lando-owned
web servers. `landoErrorPageFiles()` in `src/services/http-errors.ts` delivers
them as read-only inline mounts through `addInlineFileMounts()`, so nothing
writes them as PID 1 or during an image build, and a non-root service user never
needs permission on that tree. A launcher that needs the pages adds those mounts
and then only references the paths.

## Residual: low ports under a non-root user

Removing the writes does not by itself let a non-root process bind a port
below 1024. `static:caddy` and `varnish` still listen on `80` by default.

The Podman providers (`lando` and `podman`) settle this at container creation,
not in the service type. A container with its own network namespace is created
with `net.ipv4.ip_unprivileged_port_start=0` unless the service's `sysctls:`
already sets that key, so a non-root process can bind any container port. The
setting is scoped to the container's network namespace: host and machine-guest
port policy are unchanged, and host port publication is a separate path. A
container that shares the host's or another container's namespace does not get
the default. On managed Podman, PHP's built-in server (as `www-data`) and
nginx (as `nginx`) both answered HTTP on container port `80` after this change.

The `docker` provider adds no setting, so Docker Engine's own policy decides
there. Lando does not warn about, probe, or reject a low port under a non-root
user.

`nginx`, `static`, `apache`, and `php:*` via `apache` derive their listener
from `port:`. To run on a runtime with a restricted low-port policy, choose a
port at or above 1024, such as `8080`. `nginx` and
`static` template `port:` into the generated `listen` directive. `apache` emits
`Listen <port>` as a `-c` directive and deletes the image's `Listen 80` from
`/usr/local/apache2/conf/httpd.conf` during the image build; `php:*` via
`apache` emits `Listen <port>`, wraps the generated document-root, directory,
and error-page directives in `<VirtualHost *:<port>>`, and deletes the image's
`Listen 80` from `/etc/apache2/ports.conf` during the build. Without an
authored `port:` neither type adds listener-specific edits. Stock PHP still
gets the logging and default-site preparation described above. An
authored `command:` or `entrypoint:` skips the generated launcher and the image
edit, so that launcher owns `Listen`. A custom `image:` or `build.context` on
`php:*` does the same.
A custom `image:` on `apache` still gets the generated start command, but skips
`Listen` and the image edit, because that image may not ship `httpd.conf`.
`php:*` via `fpm` listens on `9000` and never had the problem.

Two mechanisms were considered and rejected for the service type itself:

- Requesting `cap_add: ["NET_BIND_SERVICE"]` through the Compose extension.
  `findUnsupportedComposeKnob` fails closed when the active provider declares no
  `composeKnobs`, and `@lando/provider-docker` declares none. This would
  reject otherwise valid plans without establishing their actual bind permission.
- Reading provider capabilities inside the feature. `ServiceFeatureContext`
  deliberately exposes no provider or capability accessor; a feature may only
  emit intent.

For `static:caddy` and `varnish` that leaves the bind to the provider, as
described above, or to an authored `command:`/`entrypoint:`, not to `port:`.
