# @lando/service-lando

This package supplies the `lando` service base and the bundled language-runtime
and data-store `ServiceType` implementations. Use this reference when extending
the service catalog or checking which defaults a service type contributes.

The `lando` binary includes this package. Library consumers do not receive the
catalog by default: enable bundled discovery or contribute your own service-type
Layers. See [Embedding Lando](../../docs/embedding.md) for runtime configuration.

## Framework presets

Language-runtime `ServiceType`s accept an optional `framework:` field that
selects port, environment, and supported root-context defaults. It does not
start an application server. Framework presets are pure config:
they supply defaults you can change in the Landofile. Port-bearing listener
variables are derived from `port:` and must not disagree with it; ordinary
host and framework environment defaults remain overridable.

The table below lists the `framework:` values `@lando/service-lando` ships
presets for today. Only `php`, `python`, and `ruby` accept `framework:` (and
each rejects values outside its list); every other service type rejects
`framework:` because it has no framework presets. The generated [service type version reference](../../docs/reference/service-types.mdx)
lists the shipped runtime matrix and pinned artifacts directly from ServiceType metadata.

| Type       | Supported `framework:` values        | Notes                                                                                                                       |
| ---------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `php`      | `wordpress`, `symfony`, `none`       | Stock images include mysqli; `wordpress` installs checksum-verified WP-CLI, and sets `WP_CLI_ALLOW_ROOT=1`. `symfony` makes Lando-owned Apache send paths that match no file to `/index.php`. Every stock PHP image gets `conf.d/10-lando-baseline.ini` (`memory_limit = 1G`, `post_max_size = 128M`, `upload_max_filesize = 100M`, `opcache.revalidate_freq = 0` to pick up PHP edits on the next web request, and the other settings in [See the PHP baseline](../../docs/guides/services/php-customization.mdx#see-the-php-baseline)); `ini:` on the service overrides it: a flat map of php.ini directive names that Lando renders to `conf.d/zzz-landofile.ini`, read after every other ini file and applied by `lando restart` without an image rebuild. See [Change PHP settings](../../docs/guides/services/php-settings.mdx). `extensions:` adds PHP extensions by name to the stock image; the generated [PHP extension reference](../../docs/reference/php-extensions.mdx) lists each one's source, version, and PHP versions. `xhprof: true` profiles every web request and `xhprof: trigger` only those with `XHPROF_TRIGGER`, both send the results to the app's `xhgui` service, and `lando xhprof on\|off\|status` switches between the two without a restart. A script is profiled when its environment sets `XHPROF_TRIGGER`. Uses `webroot:` (relative to the app mount, default `.`) and `allowOverride:` (default `false`). |
| `node`     | n/a                                  | Bare `node` uses a version inferred from `.nvmrc` and compatible `package.json` engines under optional `packageRoot`. Catalog Node types provision the exact Yarn or pnpm pin from the nearest declaring `package.json` and share npm and pnpm downloads across apps unless `packageCache: false`. A custom image or replacement Compose build owns its toolchain. Set `command:` to start a dev server; Node has no framework presets and rejects `framework:`. |
| `python`   | `django`, `fastapi`, `flask`, `none` | Stock images include pinned `uv` across rebuilds; custom images own their toolchain. Framework presets set port (django/fastapi 8000, flask 5000) and environment defaults. |
| `ruby`     | `rails`, `sinatra`, `none`           | `rails` defaults to `webroot: public`; `sinatra` and `none` default to `.`. Sinatra uses port 4567; Rails and plain Ruby use 3000. Set `webroot:` or `port:` to override these defaults. Rails also supplies development environment defaults. |
| `go`       | n/a                                  | Go has no framework presets (Echo, Fiber, Gin, Chi, or others) and rejects `framework:`. Lando sets `PORT` (default `8080`); author `port:`, `environment:`, and `command:` directly. |
| `dotnet`   | n/a                                  | Uses the .NET SDK image, mounts the app at `/app`, and persists the NuGet package cache. |
| `mssql`    | n/a                                  | Runs SQL Server Developer Edition with persistent database storage and `sqlcmd` tooling. |
| `phpmyadmin` | n/a                                | Serves phpMyAdmin and wires it to app-local MySQL or MariaDB services unless `hosts:` is set. |
| `adminer` | n/a | Serves Adminer and wires it to app-local PostgreSQL, MySQL, MariaDB, and declared SQLite files. |
| `desktop` | n/a | Runs an X display at `:0` for other services to draw on and serves a passwordless noVNC viewer on its HTTP endpoint. |
| `xhgui` | n/a | Shows the XHProf profiles that PHP services with `xhprof:` in the same app send to it. Keeps them in its own SQLite volume. |

The data-store, search-engine, base, and webserver `ServiceType`s (`mariadb`,
`mysql`, `mssql`, `postgres`, `mongodb`, `redis`, `valkey`, `memcached`, `rabbitmq`,
`minio`, `localstack`, `mailpit`, `mailhog`, `solr`, `elasticsearch`, `opensearch`, `meilisearch`,
`phpmyadmin`, `adminer`, `desktop`, `xhgui`, `nginx`, `apache`, `tomcat`, `varnish`, `static`, `lando`, `compose`) do not define framework presets and reject `framework:`.

## Authored web settings

When a catalog Node image needs building, Lando downloads the selected Yarn or
pnpm release on the host, using the configured registry, proxy, and certificate
trust. It verifies the release and copies the extracted package into the image.
A cached exact release needs no registry access. The installed launcher works
offline for any service user; installing project dependencies can still need
network access. Lando does not install or invoke Corepack for this feature.

For Yarn 2.0.0 through 2.4.0, upgrade to 2.4.1 or later or use a custom image.
Yarn Classic before 1.22.21 can still reject a conflicting project manifest.
Global installs such as `pnpm add -g` and `yarn global` are outside the guarantee.
An edited pin takes effect on the next converging `lando start`.

Stock PHP adds the app mount's `vendor/bin` and `bin`, in that order, to
the front of `PATH`. Stock Node adds `node_modules/.bin` from the same mount.
These entries apply to the service process and commands run in its environment.
They aren't added when the mount is disabled, its target contains `:`, or the
service sets `environment.PATH`. A custom image or replacement Compose build
keeps its own `PATH`; additive build steps don't replace the stock image.

Ruby resolves `webroot:` relative to `appMount.target` (default `/app`) or accepts an absolute container path. For example, `framework: rails` with `webroot: frontend/public` sets `LANDO_WEBROOT` and the Ruby extension webroot to `/app/frontend/public`. This does not change the working directory or start Rails; author `working_dir:` and `command:` as needed. With `appMount: false`, Ruby omits implicit context defaults. An explicit relative or absolute `webroot:` then fails planning unless another composed feature declares and handles it. Remove the authored root or enable the mount to use built-in Ruby context.

Explicit `webroot:` requires a final feature whose `validateEffective` callback returns `webroot` in `handledServiceFields`. A `config.webroot` property alone does not claim support. The feature must use the root for its supported context or generated server configuration; the claim does not promise HTTP serving. If no active feature handles the field, planning rejects the authored root before cache lookup.

Ruby, Python, and Go retain the direct-argv keep-alive command `tail -f /dev/null` until you author `command:`; authored `entrypoint:` is preserved too. Every type composing the `lando` base, including `type: lando` with a custom `image:`, enables native container init by default. The runtime's init is PID 1 and forwards stop signals to its direct child. Only `type: compose` (the `l337` base) leaves `init` to the provider default. Set `init: false` when the image supplies its own init or its process must own PID 1 signal handling and child reaping; an authored value always wins over the base default and over feature contributions.

Apache serves the app root by default. Set `webroot:` to a path relative to it, such as `public`, or to an absolute container path to change the generated httpd document root. `APACHE_DOCUMENT_ROOT` and `LANDO_WEBROOT` get the resolved absolute path. Set `allowOverride: true` on a Lando-owned stock `httpd:2.4-alpine` service to switch the generated directory block to `AllowOverride All` and load `mod_rewrite` during the build (defaults to `false`). An authored `APACHE_DOCUMENT_ROOT` environment value wins; a custom `image:`, `build.context`, `command:`, or `entrypoint:` owns its Apache modules and configuration and rejects `allowOverride:`.

With `appMount: false`, PHP, nginx, Apache, and static still accept an absolute document root for image-provided content, but suppress `LANDO_WEBROOT` app context. Their relative roots require an active mount. Tomcat's image-owned root configuration requires the Lando catalog image. With a custom Tomcat `image:` or `build.context` and no app mount, nothing uses `webroot:`, so omit it; an authored one fails planning as unused unless another composed feature handles it.

A generated start command runs as the service's planned `user:`. [Default start commands and the planned service user](./DEFAULT_COMMAND_AUDIT.md) records what each bundled default writes and which ones still assume root.

Stock Apache-served PHP supports `user: www-data` without startup writes into
root-owned configuration or log files. Set `port: 8080`
(or another port at or above 1024) for portable non-root binding. Lando prepares
`www-data`'s `/var/www` home during the image build and persists it by default;
no `home: false` workaround is needed. A fresh home volume inherits the prepared
ownership; an existing populated volume keeps its ownership.
Access and error logs reach container stdout and stderr through piped loggers
and remain available through `lando logs`. See [Run PHP as a non-root user](../../docs/guides/services/php.mdx#run-as-a-non-root-user)
for a complete example.

For PHP, a custom `image:` or normalized Compose `build.context` owns image
setup and startup across Apache, FPM, and CLI modes. Lando skips PHP-managed
prerequisites, extension and Composer binary installs, database clients,
WordPress tools/settings, and generated launchers. This applies even when the
planner carries the stock PHP image reference alongside the contextual build.
Additive `build.artifact`, `build.prepare`, and `build.app` scripts alone keep stock setup.
Custom runtimes also omit PHP's implicit console aliases and file-log redirects; container stdout
and stderr remain available, and authored log sources still apply.
Explicit `composer.packages` still installs packages using the image's Composer;
Xdebug environment and tooling still apply, but the image supplies the extension.
`extensions:` and `xhprof:` are refused there: the image owns its extensions.
See [Replace the PHP image](../../docs/guides/services/php-customization.mdx#replace-the-image).

PHP computes artifact ownership, process ownership, base-family evidence, and
log mode once during service-type resolution. Its service feature and app
features consume those facts rather than guessing from a later image reference.
Canonical aliases of the catalog Apache reference retain stock ownership;
another namespace does not. An authored `command:` or `entrypoint:` keeps stock
installers but owns startup, so it gets no generated launcher, Apache process
preparation, or implicit aliases.

Generated Apache aliases `access` to stdout and `error` to stderr. Generated FPM
aliases both names to stderr; selecting either includes all writers on that
pipe. `lando logs` reads native console once plus real followed files, and
`--source console` reads both native streams. A same-id authored file source
replaces the alias. Info reports aliases as `console/stdout` or `console/stderr`,
not invented paths. See [service logs](../../docs/guides/cli/service-logs.mdx).

Before start hooks and builds, `LANDO_NONROOT_LOW_PORT_UNVERIFIED` warns when
a declared user other than explicit root/UID 0 has a planned container port
below 1024. The warning is conditional on the identity resolving to non-root;
it neither probes bind permission nor changes ports or fails start. Provider
names and rootless mode are not proof of effective bind permission.

## Language runtime listeners

Set `port:` to change the internal HTTP endpoint and the corresponding process variables together. The generated [service listener reference](https://lando.github.io/v4-preview/reference/service-listeners/) lists default ports, port and bind variables, host defaults, secondary listeners, and launcher or custom-image requirements for each family and variant.

Each runtime exports its `ListenerContract` constants from its service module. The feature validates authored port variables through `validateEffective` before plan-cache lookup. A malformed value or one unequal to the planned port fails at `services.<name>.environment.<VAR>`, including inherited `appEnv` and env-file values. Set `port:` instead. Authored host variables still win over the ordinary defaults in the reference.

Next.js, Nuxt, Remix, Gunicorn, Rails, and Sinatra read `PORT`; Uvicorn CLI reads `UVICORN_*`, and `flask run` reads `FLASK_RUN_*`. FastAPI CLI reads `PORT`, not `UVICORN_*`: `fastapi run` binds all interfaces, while `fastapi dev` still needs `--host 0.0.0.0`. Django `runserver` needs `0.0.0.0:<port>` in argv. Vite needs matching `--port` and `--host` flags or configuration. Sinatra in development still needs `-o 0.0.0.0`. Go applications must read `os.Getenv("PORT")` themselves; net/http, Echo, and Fiber do not do so automatically.

Use `dotnet run --no-launch-profile` so a launch profile's `applicationUrl` does not override `ASPNETCORE_HTTP_PORTS` through `ASPNETCORE_URLS`. Authored `ASPNETCORE_URLS`, `--urls`, and Kestrel code remain author-owned overrides and must match the endpoint.

Presets never start an application server. Python, Ruby, Go, and .NET keep `tail -f /dev/null`; Node keeps its idle process, which exits cleanly on SIGTERM or SIGINT. Author `command:` or use tooling to run the app. These runtimes do not infer healthchecks from ports or authored commands.

## Capture PHP mail

Add a `mailpit` service and run `lando rebuild` to wire PHP's `mail()` to the app inbox. Omitted `mailFrom` selects every resolved PHP service; `false` selects none; a list selects only those PHP services, with duplicates removed in authored order. Unknown and non-PHP targets fail before provider action. Selected services receive `msmtp` plus a PHP `sendmail_path` setting. Other services keep their mail configuration. Run `lando info` to find the inbox URL and verify a message from a selected PHP service there.

A selected PHP service with `build.context` fails with
`MailpitMsmtpBaseFamilyError`, reason `replacement-build`: the Dockerfile
controls the result, so a reference cannot prove its Debian family. Exclude
it with `mailFrom: false` or a list of other PHP services, or use a known image
without a replacement build. Reason `unproven-image-family` instead calls for
a canonical reference or sender exclusion. The error carries `service`, `reason`,
and optional `image`; all selected senders are validated before wiring mutations.
Canonical upstream
`php:` images ending in `-bookworm` or `-bullseye` remain supported without a
contextual build; additive build scripts alone do not change that selection.

## Catalog boundaries

Adding or removing a canonical `type:` changes the service catalog; versions
within an existing entry follow upstream releases. What the bundled catalog
does and does not cover:

- PHP ships 8.1-8.6 on the official Hub bookworm tags. PHP uses explicit
  `webroot:` and `allowOverride:` parameters. Its WordPress preset installs
  WP-CLI on stock images without changing the webroot.
- `go:<version>` has no framework presets (Echo, Fiber, Gin, Chi) and rejects
  `framework:`.
- There are no standalone Drupal, Laravel, or Symfony service types. Those
  frameworks run on `php:*`; the bundled recipes configure the webroot,
  `allowOverride`, extensions, and tooling on the PHP service for you.

Plugins can contribute additional `ServiceType` implementations that
compose with these presets through the feature priority list; a name collision
with a canonical type is rejected at plugin load with
`ServiceTypeCollisionError`.
